// Sidekick: Meta Ads vocabulary for the recorder.
// Plain script (no imports) so the background (importScripts), the side panel
// (<script>), Node (scripts/rec-summary.mjs, tests) can all use it.
//
// It only ever reads what the recorder has ALREADY sanitised (control labels,
// safe short values). It tags events with a fixed vocabulary: step, level,
// topic and a "pick" taken from a fixed list (objective, CTA, placement, pixel
// event, column name ...). It never adds free text from the page, and it
// reduces URLs to host + path + utm_* values (every other query key is dropped).
(function (g) {
  // The Meta Ads order from docs/handoff.md ("Recorder: what to capture for Meta Ads").
  const ORDER = [
    ['account', 'Accounts and access (portfolio, page, Instagram, WhatsApp, ad account, payment, domain)'],
    ['create', 'Create (campaign / ad set / ad names)'],
    ['objective', 'Objective'],
    ['budget', 'Budget level and type (daily / lifetime)'],
    ['special', 'Special ad category'],
    ['audience', 'Audience and placements'],
    ['schedule', 'Schedule and optimization event'],
    ['creative', 'Ad creative (text, headline, destination, CTA)'],
    ['utm', 'UTM parameters'],
    ['preview', 'Preview'],
    ['publish', 'Publish (a human approves)'],
  ];
  const STEP_IDS = ORDER.map(s => s[0]);
  const SIDE = ['tracking', 'report', 'followup']; // not part of the creation order

  const OBJECTIVES = ['Awareness', 'Traffic', 'Engagement', 'Leads', 'App promotion', 'Sales'];
  const CTAS = ['Learn more', 'Shop now', 'Sign up', 'Send message', 'WhatsApp message', 'Call now', 'Contact us', 'Get quote', 'Book now', 'Apply now', 'Download', 'Order now', 'Subscribe', 'Get offer', 'No button'];
  const PIXEL_EVENTS = ['PageView', 'ViewContent', 'AddToCart', 'InitiateCheckout', 'AddPaymentInfo', 'Purchase', 'Lead', 'CompleteRegistration', 'Contact', 'Search'];
  const PLACEMENTS = ['Facebook Feed', 'Instagram Feed', 'Facebook Stories', 'Instagram Stories', 'Facebook Reels', 'Instagram Reels', 'Explore', 'Messenger', 'Audience Network', 'Marketplace', 'Search results', 'Right column', 'Profile feed', 'Stories', 'Reels'];
  const COLUMNS = ['Campaign', 'Ad Set', 'Ad', 'Amount spent', 'Results', 'Cost per result', 'Purchase ROAS', 'Reach', 'Link clicks', 'Frequency', 'Impressions'];
  const FOLLOWUP = ['New', 'Replied', 'Qualified', 'Won', 'Lost', 'Lead', 'Follow up', 'New order', 'Pending payment', 'Paid', 'Order complete'];
  const SPECIAL = ['Credit', 'Employment', 'Housing', 'Social issues, elections or politics', 'None'];
  const NAME_WORDS = new Set(
    ['campaign', 'ad set', 'adset', 'ad', 'copy', 'broad', 'retargeting', 'lookalike', 'interest', 'advantage+', 'test', 'cbo', 'abo', 'reels', 'stories', 'feed', 'video', 'image', 'carousel', ...OBJECTIVES.map(x => x.toLowerCase())],
  );

  const lc = s => String(s || '').toLowerCase();
  const exact = (list, label) => list.find(x => lc(x) === lc(label).trim());
  const inside = (list, label) => list.find(x => lc(label).includes(lc(x)));

  // name -> pattern: only fixed words are kept; dates -> {date}; numbers -> {n}; the rest -> {text}.
  function namePattern(name) {
    return String(name || '')
      .split(/(\s[-|:]\s|_|\|)/)
      .map(part => {
        const p = part.trim();
        if (!p) return part;
        if (/^(\s[-|:]\s|_|\|)$/.test(part)) return part;
        if (/^\d{1,4}[/.-]\d{1,2}([/.-]\d{1,4})?$/.test(p)) return '{date}';
        if (/^\d+$/.test(p)) return '{n}';
        if (NAME_WORDS.has(lc(p))) return p;
        return '{text}';
      })
      .join('')
      .slice(0, 80);
  }

  function pathLevel(path) {
    const p = lc(path);
    if (/\/adsets?(\/|$)/.test(p)) return 'adset';
    if (/\/ads(\/|$)/.test(p)) return 'ad';
    if (/\/campaigns?(\/|$)/.test(p)) return 'campaign';
    return null;
  }

  // Reduce a URL or "a=b&c=d" string to host/path (ids masked) plus utm_* only.
  function urlInfo(value) {
    const v = String(value || '').trim();
    let q = '';
    let where = '';
    if (/^https?:\/\//i.test(v)) {
      try {
        const u = new URL(v);
        q = u.search.slice(1);
        const segs = u.pathname.split('/').filter(Boolean).map(x => (/^(\d{4,}|[0-9a-f]{16,})$/i.test(x) ? ':id' : x.slice(0, 30)));
        where = u.hostname + '/' + segs.slice(0, 4).join('/');
      } catch {
        return null;
      }
    } else if (/(^|[?&])utm_/i.test(v)) {
      q = v.replace(/^\?/, '');
    } else {
      return null;
    }
    const utm = {};
    for (const [k, val] of new URLSearchParams(q)) {
      if (/^utm_(source|medium|campaign|content|term)$/i.test(k)) utm[lc(k)] = String(val).slice(0, 40);
    }
    const qs = Object.entries(utm).map(([k, val]) => `${k}=${val}`).join('&');
    return {value: (where + (qs ? '?' + qs : '')).slice(0, 60) || '[utm]', utm: Object.keys(utm).length ? utm : null};
  }

  // ctx = {level, inCreate} is carried by the caller between events.
  // ev = {kind, host, path, role, label, value}. Returns meta or null.
  function classify(ev, ctx) {
    ctx = ctx || {};
    const label = String(ev.label || '');
    const l = lc(label);
    const path = ev.path || '';
    const host = ev.host || '';
    const value = ev.value;
    let m = null;
    const tag = (step, topic, extra) => (m = {step, topic, ...extra});
    // Select / text fields carry the choice in the value ("Objective" = "Leads").
    const val = ev.kind === 'change' && value && !String(value).startsWith('[') && !/^(on|off)$/.test(value) ? String(value) : '';
    const pick = list => exact(list, label) || exact(list, val) || (val ? undefined : inside(list, label));

    if (ev.kind === 'page') {
      const lv = pathLevel(path);
      if (lv) ctx.level = lv;
      if (/events_manager|pixel|dataset|datasets/.test(lc(path))) tag('tracking', 'events-manager');
      else if (host === 'business.facebook.com' && /settings|billing|payment|business_info|accounts|pages|instagram|whatsapp|domains/.test(lc(path))) tag('account', 'business-settings');
      else if (/\/(edit|create)/.test(lc(path))) {
        ctx.inCreate = true;
        tag('create', 'editor');
      } else if (lv) tag('report', 'manage-' + lv);
      return withLevel(m, ctx);
    }
    if (!l || l.startsWith('[')) return null;

    const nameField = /^(campaign|ad ?set|ad) name\b/.exec(l);
    if (nameField && ev.kind === 'change') {
      ctx.inCreate = true;
      const lv = nameField[1] === 'campaign' ? 'campaign' : nameField[1] === 'ad' ? 'ad' : 'adset';
      ctx.level = lv;
      tag('create', 'naming', {level: lv, pattern: namePattern(value)});
    } else if (/^create( new| campaign| ad)?$|^\+? ?create$/.test(l)) {
      ctx.inCreate = true;
      tag('create', 'create');
    } else if (/^(publish|review and publish|confirm)$/.test(l)) {
      tag('publish', 'publish');
      ctx.inCreate = false;
    } else if (/preview/.test(l)) {
      tag('preview', 'preview');
    } else if (/utm|url parameters|build a url parameter/.test(l)) {
      tag('utm', 'utm', {level: 'ad'});
    } else if (/pixel|events? manager|conversions? api|\bcapi\b|test events|data ?set|data source|standard event/.test(l) || (ctx.inCreate && inside(PIXEL_EVENTS, label) && /event/.test(l))) {
      tag('tracking', 'tracking', {pick: inside(PIXEL_EVENTS, label) || (val ? inside(PIXEL_EVENTS, val) : undefined)});
    } else if (/conversion event|performance goal|optimi[sz]ation|bid strategy|cost cap|delivery type|attribution|start date|end date|schedule|run ads/.test(l)) {
      tag('schedule', 'schedule-optimization', {level: 'adset'});
    } else if (/special ad categor/.test(l) || (ctx.inCreate && pick(SPECIAL) && lc(pick(SPECIAL)) !== 'none')) {
      tag('special', 'special-ad-category', {level: 'campaign', pick: pick(SPECIAL)});
    } else if (/objective/.test(l) || (ctx.inCreate && exact(OBJECTIVES, label))) {
      tag('objective', 'objective', {level: 'campaign', pick: pick(OBJECTIVES)});
    } else if (/budget|daily|lifetime/.test(l + ' ' + lc(val))) {
      const bl = l + ' ' + lc(val);
      const lvl = /campaign budget/.test(bl) ? 'campaign' : /ad ?set budget/.test(bl) ? 'adset' : ctx.level;
      tag('budget', 'budget', {
        level: lvl,
        pick: /lifetime/.test(bl) ? 'lifetime' : /daily/.test(bl) ? 'daily' : /campaign budget/.test(bl) ? 'campaign-level' : /ad ?set budget/.test(bl) ? 'adset-level' : undefined,
        ...(ev.kind === 'change' && /^\d{1,9}([.,]\d{1,2})?$/.test(String(value || '')) ? {amount: String(value)} : {}),
      });
    } else if (inside(PLACEMENTS, label) || /placements?/.test(l)) {
      tag('audience', 'placements', {level: 'adset', pick: exact(PLACEMENTS, label) || inside(PLACEMENTS, label) || exact(PLACEMENTS, val), ...(value === 'on' || value === 'off' ? {on: value} : {})});
    } else if (/advantage\+? audience|audience|location|\bage\b|gender|detailed targeting|custom audience|lookalike|languages?/.test(l)) {
      tag('audience', 'audience', {level: 'adset'});
    } else if (/call to action|^cta$/.test(l) || (ctx.inCreate && exact(CTAS, label))) {
      tag('creative', 'cta', {level: 'ad', pick: pick(CTAS)});
    } else if (/website url|destination|display link|website$/.test(l)) {
      tag('creative', 'destination', {level: 'ad'});
    } else if (/primary text|headline|description|single image|carousel|video|media|creative|format|facebook page|instagram account|identity/.test(l)) {
      tag('creative', 'creative', {level: 'ad'});
    } else if (/whatsapp|business suite|\bpage\b|instagram|ad account|payment|domain|portfolio|business settings|verification/.test(l) && host === 'business.facebook.com') {
      tag('account', 'accounts');
    } else if (!ctx.inCreate && (exact(COLUMNS, label) || /columns|breakdown|date range|export/.test(l))) {
      tag('report', 'report-columns', {pick: exact(COLUMNS, label)});
    } else if (/whatsapp/.test(host) && exact(FOLLOWUP, label)) {
      tag('followup', 'lead-label', {pick: exact(FOLLOWUP, label)});
    } else if (/^(close|discard|cancel)$/.test(l)) {
      ctx.inCreate = false;
    }
    return withLevel(m, ctx);
  }

  function withLevel(m, ctx) {
    if (!m) return null;
    if (m.level) ctx.level = m.level;
    else if (ctx.level) m.level = ctx.level;
    for (const k of Object.keys(m)) if (m[k] === undefined) delete m[k];
    return m;
  }

  // Summary of a recording mapped onto the Meta Ads order.
  function summarize(events) {
    const first = {};
    const count = {};
    const c = {
      objective: null,
      budget: {type: null, level: null, amount: null},
      specialAdCategory: null,
      placements: {on: [], off: []},
      cta: null,
      destination: null,
      utm: {},
      names: {},
      tracking: [],
      columns: [],
      followup: [],
      publishClicks: 0,
    };
    const levels = {campaign: 0, adset: 0, ad: 0};
    const push = (arr, x) => x && !arr.includes(x) && arr.push(x);
    let tagged = 0;
    events.forEach((ev, i) => {
      const m = ev.meta;
      if (!m) return;
      tagged++;
      first[m.step] ??= i;
      count[m.step] = (count[m.step] || 0) + 1;
      if (m.level) levels[m.level]++;
      if (m.topic === 'objective' && m.pick) c.objective = m.pick;
      if (m.topic === 'budget') {
        if (m.pick === 'daily' || m.pick === 'lifetime') c.budget.type = m.pick;
        if (m.pick === 'campaign-level') c.budget.level = 'campaign';
        if (m.pick === 'adset-level') c.budget.level = 'adset';
        if (m.amount) c.budget.amount = m.amount;
      }
      if (m.topic === 'special-ad-category' && m.pick) c.specialAdCategory = m.pick;
      if (m.topic === 'placements' && m.pick) push(m.on === 'off' ? c.placements.off : c.placements.on, m.pick);
      if (m.topic === 'cta' && m.pick) c.cta = m.pick;
      if (m.topic === 'destination' && ev.value && !String(ev.value).startsWith('[')) c.destination = String(ev.value).split('?')[0];
      if (m.utm) Object.assign(c.utm, m.utm);
      if (m.topic === 'naming' && m.pattern) c.names[m.level || 'campaign'] = m.pattern;
      if (m.step === 'tracking') push(c.tracking, m.pick);
      if (m.topic === 'report-columns') push(c.columns, m.pick);
      if (m.step === 'followup') push(c.followup, m.pick);
      if (m.step === 'publish') c.publishClicks++;
    });
    const seen = STEP_IDS.filter(id => first[id] !== undefined);
    const lastIdx = seen.length ? Math.max(...seen.map(id => STEP_IDS.indexOf(id))) : -1;
    const steps = ORDER.map(([id, label], idx) => ({
      id,
      label,
      count: count[id] || 0,
      firstEvent: first[id] ?? null,
      // seen = done, missing = skipped (a later step was reached), pending = not reached yet
      state: first[id] !== undefined ? 'seen' : idx < lastIdx ? 'skipped' : 'pending',
    }));
    // Out of order: a step first seen before an earlier step in the Meta order was seen.
    const outOfOrder = [];
    for (let a = 0; a < seen.length; a++)
      for (let b = a + 1; b < seen.length; b++)
        if (first[seen[b]] < first[seen[a]] && !outOfOrder.includes(seen[a])) outOfOrder.push(seen[a]);
    const side = Object.fromEntries(SIDE.map(id => [id, count[id] || 0]));
    return {
      events: events.length,
      tagged,
      levels,
      steps,
      outOfOrder,
      side,
      settings: c,
      note: 'Maps a recording onto the Meta Ads order. Publishing is always approved by a human.',
    };
  }

  function summaryText(s) {
    const L = [];
    const mark = {seen: '[x]', skipped: '[ ] skipped', pending: '[ ]'};
    L.push(`Meta Ads recording: ${s.events} events, ${s.tagged} tagged. Levels: campaign ${s.levels.campaign}, ad set ${s.levels.adset}, ad ${s.levels.ad}.`);
    s.steps.forEach((st, i) => L.push(`${i + 1}. ${mark[st.state]} ${st.label}${st.count ? ` (${st.count})` : ''}`));
    if (s.outOfOrder.length) L.push(`Out of order: ${s.outOfOrder.join(', ')}`);
    const c = s.settings;
    const kv = [];
    if (c.objective) kv.push(`objective ${c.objective}`);
    if (c.budget.type || c.budget.level || c.budget.amount) kv.push(`budget ${[c.budget.type, c.budget.level && c.budget.level + '-level', c.budget.amount].filter(Boolean).join(' ')}`);
    if (c.specialAdCategory) kv.push(`special category ${c.specialAdCategory}`);
    if (c.placements.on.length || c.placements.off.length) kv.push(`placements on [${c.placements.on.join(', ')}] off [${c.placements.off.join(', ')}]`);
    if (c.cta) kv.push(`CTA ${c.cta}`);
    if (c.destination) kv.push(`destination ${c.destination}`);
    if (Object.keys(c.utm).length) kv.push(`utm ${Object.entries(c.utm).map(([k, v]) => `${k.replace('utm_', '')}=${v}`).join(' ')}`);
    for (const [lv, p] of Object.entries(c.names)) kv.push(`${lv} name pattern "${p}"`);
    if (c.tracking.length) kv.push(`tracking events ${c.tracking.join(', ')}`);
    if (c.columns.length) kv.push(`report columns ${c.columns.join(', ')}`);
    if (c.followup.length) kv.push(`follow-up labels ${c.followup.join(', ')}`);
    if (c.publishClicks) kv.push(`publish clicked ${c.publishClicks}x (human approval)`);
    L.push(kv.length ? kv.join('; ') : 'No Meta settings recognised yet.');
    return L.join('\n');
  }

  g.metaAds = {ORDER, classify, summarize, summaryText, urlInfo, namePattern, pathLevel};
})(typeof self !== 'undefined' ? self : globalThis);
