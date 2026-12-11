// Sidekick recorder (page side). Injected only while the user has "Record my
// work" switched on, and only on the sites they allowed. Reports the user's own
// clicks and field changes to the background script, which re-checks the site
// and stores them on this PC.
//
// Privacy rules (product features, keep them):
//  - never passwords, card/bank/ID numbers, codes (same detector as content.js)
//  - never values of personal fields (email, phone, names, messages, notes...)
//  - never text inside lists, tables, chats or feeds (lead names, messages);
//    those clicks are recorded as "[in list]"
//  - only real user input (isTrusted), so Claude's own actions are not recorded
(() => {
  if (window.__sidekickRec) {
    window.__sidekickRec.on = true;
    return;
  }
  const rec = (window.__sidekickRec = {on: true});

  const SENSITIVE =
    /pass(word|code|phrase)|\bpin\b|\botp\b|one[- ]?time|verification code|security code|auth(entication)? code|\bcvv|\bcvc|card ?(number|no\b)|credit card|debit card|expir|\biban\b|\bswift\b|routing|account (number|no\b)|sort code|\bssn\b|social security|passport|national id|aadhaar|\bpan\b( card| number)?|tax id|\btin\b|\bein\b|gstin|\bupi pin/i;
  const PERSONAL =
    /e-?mail|phone|mobile|whatsapp|address|message|chat|comment|note|first name|last name|full name|surname|customer|lead|contact|birth|dob/i;
  const PERSONAL_VALUE = /[\w.+-]+@[\w-]+\.\w+|\+?\d[\d\s().-]{8,}/;
  const CLICKABLE =
    'button,a,[role=button],[role=tab],[role=menuitem],[role=option],[role=link],[role=switch],[role=radio],[role=checkbox],summary,input[type=checkbox],input[type=radio],input[type=submit],input[type=button]';
  const LISTY = 'tr,[role=row],[role=gridcell],[role=listitem],[role=log],[role=feed],[role=article],li';

  const clip = (s, n) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, n);

  function labelOf(el) {
    const aria = el.getAttribute('aria-label');
    if (aria) return clip(aria, 60);
    const by = el.getAttribute('aria-labelledby');
    if (by) {
      const t = by.split(/\s+/).map(id => document.getElementById(id)?.textContent || '').join(' ');
      if (t.trim()) return clip(t, 60);
    }
    if (el.id) {
      const l = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
      if (l) return clip(l.textContent, 60);
    }
    const wrap = el.closest('label');
    if (wrap) return clip(wrap.textContent, 60);
    return clip(el.getAttribute('placeholder') || el.getAttribute('name') || el.title || '', 60);
  }

  function send(ev) {
    try {
      chrome.runtime.sendMessage({type: 'rec', ev: {t: Date.now(), ...ev}});
    } catch {}
  }

  document.addEventListener(
    'click',
    e => {
      if (!rec.on || !e.isTrusted) return;
      const el = e.target instanceof Element ? e.target.closest(CLICKABLE) : null;
      if (!el) return;
      const role = el.getAttribute('role') || el.localName;
      if (el.closest(LISTY)) return send({kind: 'click', role, label: '[in list]'});
      let label = labelOf(el) || clip(el.innerText || el.value, 60);
      if (el.localName === 'input' && (el.type === 'checkbox' || el.type === 'radio')) label = labelOf(el);
      send({kind: 'click', role, label});
    },
    true,
  );

  document.addEventListener(
    'change',
    e => {
      if (!rec.on || !e.isTrusted) return;
      const el = e.target;
      if (!(el instanceof HTMLElement)) return;
      const tag = el.localName;
      if (tag !== 'input' && tag !== 'select' && tag !== 'textarea') return;
      const label = labelOf(el);
      const type = tag === 'input' ? el.type : tag;
      const ev = {kind: 'change', role: type, label: label || '[unlabelled field]'};
      const hidden =
        type === 'password' ||
        SENSITIVE.test(`${label} ${el.getAttribute('name') || ''} ${el.id || ''}`) ||
        /cc-|password|one-time-code/.test(el.getAttribute('autocomplete') || '');
      if (hidden) {
        ev.value = '[not recorded]';
      } else if (type === 'checkbox' || type === 'radio') {
        ev.value = el.checked ? 'on' : 'off';
      } else if (tag === 'select') {
        ev.value = PERSONAL.test(label) ? '[not recorded]' : clip(el.selectedOptions?.[0]?.textContent, 60);
      } else {
        const v = String(el.value || '');
        // URL fields (website URL, URL parameters) may be long: the background cuts them
        // down to host + path + utm_* values and drops every other query key.
        const urlField = /url|link|website|destination|parameter/i.test(label) && /^https?:\/\/|utm_/i.test(v) && !/[\w.+-]+@[\w-]+\.\w+/.test(decodeURIComponent(v.replace(/%(?![0-9a-f]{2})/gi, '')));
        const bad = PERSONAL.test(label) || /^(email|tel)$/.test(type) || (!urlField && (PERSONAL_VALUE.test(v) || v.length > 60)) || v.length > 400;
        ev.value = bad ? '[not recorded]' : urlField ? v.slice(0, 400) : clip(v, 60);
      }
      send(ev);
    },
    true,
  );

  chrome.runtime.onMessage.addListener(msg => {
    if (msg?.type === 'recState') rec.on = Boolean(msg.on);
  });
})();
