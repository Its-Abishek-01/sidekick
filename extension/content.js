// Sidekick page script. Injected on demand into Claude tabs (isolated world).
// Reads the page into compact lines with refs, and runs single steps.
// The background script drives timing (settling, waits), so nothing here
// depends on timers, which Chrome throttles in background tabs.

(() => {
  if (globalThis.__wp) return;

  // ------------------------------------------------------------- refs --
  let refN = 0;
  const refToEl = new Map();
  const elToRef = new WeakMap();
  function refOf(el) {
    let r = elToRef.get(el);
    if (!r) {
      r = 'e' + ++refN;
      elToRef.set(el, r);
      refToEl.set(r, new WeakRef(el));
    }
    return r;
  }
  function elOf(ref) {
    const el = refToEl.get(ref)?.deref();
    return el && el.isConnected ? el : null;
  }

  // -------------------------------------------------- mutation tracking --
  let overlayHost = null;
  let overlayRoot = null;
  let lastMutation = performance.now();
  let mutN = 0;
  new MutationObserver(records => {
    for (const r of records) {
      if (overlayHost && (r.target === overlayHost || r.target === document.documentElement && [...r.addedNodes, ...r.removedNodes].every(n => n === overlayHost))) continue;
      lastMutation = performance.now();
      mutN++;
      return;
    }
  }).observe(document, {subtree: true, childList: true, attributes: true, characterData: true});

  // ----------------------------------------------------------- helpers --
  const clean = (s, max = 80) => {
    s = String(s ?? '').replace(/\s+/g, ' ').trim();
    return s.length > max ? s.slice(0, max - 1) + '…' : s;
  };
  const norm = s => String(s ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
  const q = s => JSON.stringify(s);

  function byIds(el, attr) {
    const ids = (el.getAttribute(attr) || '').split(/\s+/).filter(Boolean);
    if (!ids.length) return [];
    const root = el.getRootNode();
    return ids
      .map(id => (root.getElementById ? root.getElementById(id) : null) || document.getElementById(id))
      .filter(Boolean);
  }
  const textOfIds = (el, attr) => byIds(el, attr).map(n => n.innerText || n.textContent).join(' ');

  function visibleBox(el) {
    if (el.checkVisibility && !el.checkVisibility({checkVisibilityCSS: true})) return false;
    const r = el.getBoundingClientRect();
    return r.width >= 1 && r.height >= 1 && r.right > 0 && r.bottom > -20000 && r.left < innerWidth + 20000;
  }

  const INPUT_KIND = {
    hidden: null, checkbox: 'checkbox', radio: 'radio', submit: 'button', button: 'button',
    reset: 'button', image: 'button', file: 'file', range: 'slider', color: 'color',
    date: 'date', 'datetime-local': 'date', time: 'date', month: 'date', week: 'date',
    password: 'password',
  };
  const ROLE_KIND = {
    button: 'button', link: 'link', checkbox: 'checkbox', radio: 'radio', switch: 'switch',
    tab: 'tab', menuitem: 'menuitem', menuitemcheckbox: 'menuitem', menuitemradio: 'menuitem',
    option: 'option', combobox: 'combobox', textbox: 'textbox', searchbox: 'textbox',
    spinbutton: 'textbox', slider: 'slider', treeitem: 'treeitem',
    // Containers / non-interactive roles: never list on their own.
    listbox: null, menu: null, radiogroup: null, presentation: null, none: null, dialog: null,
    tablist: null, toolbar: null, group: null, tree: null, grid: null, menubar: null,
  };

  function kindOf(el) {
    const role = (el.getAttribute('role') || '').split(' ')[0];
    if (role && role in ROLE_KIND) {
      const k = ROLE_KIND[role];
      if (k) return k;
      if (el.localName !== 'input' && el.localName !== 'select' && el.localName !== 'button') return null;
    }
    switch (el.localName) {
      case 'a':
        return el.hasAttribute('href') || el.hasAttribute('onclick') ? 'link' : null;
      case 'button':
      case 'summary':
        return 'button';
      case 'select':
        return 'select';
      case 'textarea':
        return 'textarea';
      case 'input':
        return el.type in INPUT_KIND ? INPUT_KIND[el.type] : 'textbox';
    }
    if (el.hasAttribute('contenteditable') && el.isContentEditable) return 'textbox';
    if (el.hasAttribute('onclick')) return 'button';
    if (el.hasAttribute('tabindex') && el.tabIndex >= 0 && el.childElementCount < 6) {
      const t = (el.innerText || '').trim();
      if (t && t.length < 60 && getComputedStyle(el).cursor === 'pointer') return 'button';
    }
    return null;
  }

  function isShown(el, kind) {
    if (el === overlayHost) return false;
    if (el.closest('[inert]')) return false;
    if (visibleBox(el)) return true;
    // Styled checkboxes/radios hide the native input; the label is visible.
    if (kind === 'checkbox' || kind === 'radio' || kind === 'switch') {
      for (const l of el.labels || []) if (visibleBox(l)) return true;
      const p = el.parentElement;
      return Boolean(p && visibleBox(p));
    }
    // File inputs are usually hidden behind an "Upload" button.
    if (kind === 'file') {
      const p = el.closest('label') || el.parentElement;
      return Boolean(p && (visibleBox(p) || (p.parentElement && visibleBox(p.parentElement))));
    }
    return false;
  }

  function labelText(label, control) {
    let t = label.innerText || label.textContent || '';
    if (control && control.localName === 'select') {
      for (const o of control.options) t = t.replace(o.text, '');
    }
    return t;
  }

  function nearbyLabel(el) {
    let p = el;
    for (let i = 0; i < 4 && p; i++, p = p.parentElement) {
      let s = p.previousElementSibling;
      for (let j = 0; j < 2 && s; j++, s = s.previousElementSibling) {
        if (s.querySelector?.('input,select,textarea,button')) break;
        const t = clean(s.innerText, 80);
        if (t) return t;
      }
    }
    return '';
  }

  // Names for controls that have none: text right after the control (a label
  // written as a sibling), the first text of its row/card, or the heading above.
  const CONTROLS = 'input,select,textarea,button,[role=checkbox],[role=switch],[role=radio],[role=combobox]';
  function afterText(el) {
    let p = el;
    for (let i = 0; i < 3 && p && p !== document.body; i++, p = p.parentElement) {
      const s = p.nextElementSibling;
      if (s && !s.matches(CONTROLS) && !s.querySelector(CONTROLS)) {
        const t = clean(s.innerText, 60);
        if (t) return t;
      }
      let n = p.nextSibling;
      while (n && n.nodeType === 3 && !n.textContent.trim()) n = n.nextSibling;
      if (n && n.nodeType === 3) {
        const t = clean(n.textContent, 60);
        if (t) return t;
      }
    }
    return '';
  }
  // First plain text of a row/card: text that is not inside a control.
  function plainText(c) {
    for (const n of c.childNodes) {
      let t = '';
      if (n.nodeType === 3) t = clean(n.textContent, 50);
      else if (n.nodeType === 1 && !n.matches(CONTROLS) && !n.querySelector(CONTROLS) && !SKIP_TAGS.has(n.localName)) t = clean(n.innerText, 50);
      if (t && t.length > 1) return t;
    }
    return '';
  }
  function containerText(el) {
    let c = el.parentElement;
    for (let i = 0; i < 5 && c && c !== document.body; i++, c = c.parentElement) {
      if (c.querySelectorAll(CONTROLS).length > 4) break;
      const t = plainText(c);
      if (t) return t;
    }
    return '';
  }
  function headingAbove(el) {
    let p = el;
    for (let i = 0; i < 6 && p && p !== document.body; i++, p = p.parentElement) {
      let s = p.previousElementSibling;
      for (let j = 0; j < 6 && s; j++, s = s.previousElementSibling) {
        const h = s.matches('h1,h2,h3,h4,h5,h6,[role=heading]') ? s : s.querySelector?.('h1,h2,h3,h4,h5,h6,[role=heading]');
        if (h) {
          const t = clean(h.innerText, 50);
          if (t) return t;
        }
      }
    }
    return '';
  }
  const CTX_KINDS = new Set(['checkbox', 'switch', 'radio', 'button', 'link']);
  function ctxName(el, kind) {
    if (!CTX_KINDS.has(kind)) return '';
    const t = afterText(el) || containerText(el) || headingAbove(el);
    return kind === 'button' || kind === 'link' ? (t ? `(no label) ${t}` : '') : t;
  }
  // Repeated generic names ("Edit" x18): say which row/card each one belongs to.
  let dupNames = new Set();
  function dupContext(el) {
    return containerText(el) || headingAbove(el);
  }

  const NAMED_BY_CONTENT = new Set(['button', 'link', 'tab', 'menuitem', 'option', 'treeitem', 'checkbox', 'radio', 'switch']);

  function nameOf(el, kind) {
    let n = textOfIds(el, 'aria-labelledby') || el.getAttribute('aria-label') || '';
    if (!n && el.labels?.length) n = [...el.labels].map(l => labelText(l, el)).join(' ');
    if (!n && NAMED_BY_CONTENT.has(kind) && el.localName !== 'input') n = el.innerText || el.textContent || '';
    if (!n) {
      n =
        el.getAttribute('title') || el.getAttribute('placeholder') || el.getAttribute('alt') ||
        el.getAttribute('data-tooltip') || el.getAttribute('mattooltip') || el.getAttribute('aria-description') || '';
    }
    if (!n && el.localName === 'input' && ['submit', 'button', 'reset'].includes(el.type)) n = el.value;
    if (!n && el.querySelector) {
      const i = el.querySelector('img[alt],[aria-label],svg title');
      if (i) n = i.getAttribute('alt') || i.getAttribute('aria-label') || i.textContent || '';
    }
    if (!n && el.localName === 'a') n = (el.getAttribute('href') || '').slice(0, 60);
    if (!n && (kind === 'checkbox' || kind === 'switch' || kind === 'radio')) n = afterText(el);
    if (!n && kind !== 'button' && kind !== 'link') n = nearbyLabel(el);
    if (!n) n = ctxName(el, kind);
    if (!n && el.localName === 'input' && el.name) n = el.name;
    return clean(n, 80);
  }

  function isChecked(el) {
    if (el.localName === 'input') return el.checked;
    const a = el.getAttribute('aria-checked') ?? el.getAttribute('aria-pressed') ?? el.getAttribute('aria-selected');
    return a === 'true';
  }

  function comboText(el) {
    if ('value' in el && el.localName !== 'button' && el.localName !== 'li' && el.localName !== 'div') return el.value;
    let t = el.innerText || '';
    for (const l of byIds(el, 'aria-labelledby')) {
      if (!el.contains(l)) continue;
      t = t.replace(l.innerText || '', '');
    }
    return t;
  }

  function valueOf(el, kind) {
    switch (kind) {
      case 'checkbox':
      case 'switch':
        return isChecked(el) ? 'on' : 'off';
      case 'select':
        return [...el.selectedOptions].map(o => o.text.trim()).join(', ');
      case 'combobox':
        return comboText(el);
      case 'password':
        return el.value ? '••••' : '';
      case 'file':
        return [...(el.files || [])].map(f => f.name).join(', ');
      case 'textbox':
      case 'textarea':
      case 'date':
      case 'color':
      case 'slider':
        if (el.isContentEditable && !('value' in el)) return el.innerText;
        return 'value' in el ? el.value : el.getAttribute('aria-valuenow') ?? el.innerText;
    }
    return null;
  }

  const SENSITIVE =
    /pass(word|code|phrase)|\bpin\b|\botp\b|one[- ]?time|verification code|security code|auth(entication)? code|\bcvv|\bcvc|card ?(number|no\b)|credit card|debit card|expir|\biban\b|\bswift\b|routing|account (number|no\b)|sort code|\bssn\b|social security|passport|national id|aadhaar|\bpan\b( card| number)?|tax id|\btin\b|\bein\b|gstin|\bupi pin/i;

  function isSensitive(el, name) {
    if (el.localName === 'input' && el.type === 'password') return true;
    const ac = el.getAttribute('autocomplete') || '';
    if (/cc-|password|one-time-code/.test(ac)) return true;
    return SENSITIVE.test(`${name} ${el.getAttribute('name') || ''} ${el.id || ''}`);
  }

  function errorOf(el) {
    const invalid = el.getAttribute('aria-invalid') === 'true';
    const linked = [...byIds(el, 'aria-errormessage'), ...byIds(el, 'aria-describedby')].filter(
      n => visibleBox(n) && /error|invalid|warn/i.test(`${n.id} ${n.className} ${n.getAttribute('role') || ''}`),
    );
    if (linked.length) return clean(linked.map(n => n.innerText).join(' '), 100);
    if (!invalid) return '';
    let p = el.parentElement;
    for (let i = 0; i < 4 && p; i++, p = p.parentElement) {
      const e = p.querySelector('mat-error,[role=alert],[class*="error" i]');
      if (e && visibleBox(e) && clean(e.innerText)) return clean(e.innerText, 100);
    }
    return 'invalid';
  }

  function hintOf(el) {
    const n = byIds(el, 'aria-describedby').filter(
      x => visibleBox(x) && !/error|invalid/i.test(`${x.id} ${x.className}`),
    );
    const t = clean(n.map(x => x.innerText).join(' '), 90);
    return t;
  }

  // ------------------------------------------------------ radio groups --
  function radioGroupKey(el) {
    if (el.localName === 'input' && el.name) return 'n:' + (el.form ? refOf(el.form) : '') + ':' + el.name;
    const g = el.closest('[role=radiogroup]');
    return g ? 'g:' + refOf(g) : null;
  }
  function radiosOf(el) {
    if (el.localName === 'input' && el.type === 'radio' && el.name) {
      const root = el.form || el.getRootNode();
      return [...root.querySelectorAll(`input[type=radio][name="${CSS.escape(el.name)}"]`)];
    }
    const g = el.getAttribute('role') === 'radiogroup' ? el : el.closest('[role=radiogroup]') || el;
    return [...g.querySelectorAll('[role=radio],input[type=radio]')];
  }
  function groupContainer(radios) {
    const first = radios[0];
    const rg = first.closest('[role=radiogroup],fieldset');
    if (rg && radios.every(r => rg.contains(r))) return rg;
    let p = first.parentElement;
    const last = radios[radios.length - 1];
    while (p && !p.contains(last)) p = p.parentElement;
    return p || first;
  }
  function groupName(container) {
    let n = textOfIds(container, 'aria-labelledby') || container.getAttribute('aria-label') || '';
    if (!n && container.localName === 'fieldset') n = container.querySelector('legend')?.innerText || '';
    if (!n) n = nearbyLabel(container);
    return clean(n, 80);
  }

  // --------------------------------------------------------- walking --
  const SKIP_TAGS = new Set(['script', 'style', 'noscript', 'template', 'head', 'svg', 'canvas', 'video', 'audio', 'iframe', 'object']);
  function walk(root, visit) {
    const tw = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT, {
      acceptNode: n => (SKIP_TAGS.has(n.localName) || n === overlayHost ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
    });
    if (root.nodeType === 1 && !SKIP_TAGS.has(root.localName)) visitOne(root, visit);
    let n;
    while ((n = tw.nextNode())) visitOne(n, visit);
  }
  function visitOne(n, visit) {
    visit(n);
    let sr = n.shadowRoot;
    if (!sr && n.localName.includes('-') && globalThis.chrome?.dom?.openOrClosedShadowRoot) {
      try {
        sr = chrome.dom.openOrClosedShadowRoot(n);
      } catch {}
    }
    if (sr) walk(sr, visit);
  }

  const MODAL_SEL = 'dialog[open],[role=dialog],[role=alertdialog],[aria-modal="true"]';
  const OVERLAY_SEL = MODAL_SEL + ',[role=listbox],[role=menu],[popover],.cdk-overlay-pane';

  function topModal() {
    const c = [...document.querySelectorAll(MODAL_SEL)].filter(
      d => visibleBox(d) && (d.getAttribute('aria-modal') === 'true' || d.getAttribute('role') === 'alertdialog' || d.matches(':modal')),
    );
    return c[c.length - 1] || null;
  }

  function sectionLabel(el) {
    const role = el.getAttribute('role') || el.localName;
    const t = textOfIds(el, 'aria-labelledby') || el.getAttribute('aria-label') || el.querySelector('h1,h2,h3,[role=heading]')?.innerText || '';
    return `[${role === 'dialog' || role === 'alertdialog' ? 'dialog' : 'popup'}${t ? ' ' + q(clean(t, 60)) : ''}]`;
  }

  function resolveRoots(scope) {
    scope = scope || 'main';
    if (scope === 'all' || scope === 'viewport') return {roots: [{el: document.documentElement}], viewport: scope === 'viewport'};
    if (scope !== 'main') {
      const el = /^e\d+$/.test(scope) ? elOf(scope) : safeQuery(scope);
      if (!el) throw new Error(`Scope ${q(scope)} not found.`);
      return {roots: [{el}]};
    }
    const modal = topModal();
    const overlays = [...document.querySelectorAll(OVERLAY_SEL)].filter(o => visibleBox(o));
    if (modal) {
      const extra = overlays.filter(o => !modal.contains(o) && !o.contains(modal) && o.compareDocumentPosition(modal) & Node.DOCUMENT_POSITION_PRECEDING);
      return {roots: [{el: modal, label: 'Modal ' + sectionLabel(modal)}, ...topLevel(extra).map(o => ({el: o, label: sectionLabel(o)}))], note: 'A modal dialog is open; only the dialog is listed.'};
    }
    const main = document.querySelector('main,[role=main]');
    if (!main || !visibleBox(main)) return {roots: [{el: document.documentElement}]};
    const extra = topLevel(overlays.filter(o => !main.contains(o)));
    return {roots: [{el: main}, ...extra.map(o => ({el: o, label: sectionLabel(o)}))], main};
  }
  function topLevel(list) {
    return list.filter(o => !list.some(p => p !== o && p.contains(o)));
  }
  function safeQuery(sel) {
    try {
      return document.querySelector(sel);
    } catch {
      throw new Error(`Invalid CSS selector ${q(sel)}.`);
    }
  }

  // -------------------------------------------------------- collecting --
  // Section titles on sites that do not use real headings: a short bold line
  // of text that is not a control (e.g. Meta's "Budget & schedule").
  let headBudget = 0;
  function headLike(el) {
    if (el.childElementCount || headBudget <= 0) return false;
    const raw = el.textContent || '';
    if (raw.length < 3 || raw.length > 70) return false;
    if (kindOf(el) || el.closest('button,a,[role=button],[role=link],[role=tab],[role=menuitem],[role=option],label,option,select')) return false;
    headBudget--;
    const cs = getComputedStyle(el);
    if (!(parseInt(cs.fontWeight, 10) >= 600 && parseFloat(cs.fontSize) >= 15) || !visibleBox(el)) return false;
    return clean(el.innerText, 60);
  }

  function collect({scope, viewportOnly = false, headings = true, rich = false} = {}) {
    if (rich) headBudget = 4000;
    const {roots, note, main, viewport} = resolveRoots(scope);
    const inView = viewportOnly || viewport;
    const items = [];
    const groups = new Map();
    for (const {el: root, label} of roots) {
      if (label) items.push({head: label});
      walk(root, el => {
        if (headings && /^h[1-4]$/.test(el.localName) || el.getAttribute('role') === 'heading') {
          if (!visibleBox(el)) return;
          const lvl = Number(el.getAttribute('aria-level')) || Number(el.localName[1]) || 2;
          const t = clean(el.innerText, 100);
          if (t && headings) items.push({head: '#'.repeat(Math.min(lvl, 4)) + ' ' + t});
          return;
        }
        if (rich) {
          if (el.matches(MODAL_SEL) && visibleBox(el)) items.push({head: sectionLabel(el)});
          else if (el.localName === 'legend' && visibleBox(el)) {
            const t = clean(el.innerText, 80);
            if (t) items.push({head: '## ' + t});
            return;
          } else {
            const t = headLike(el);
            if (t) {
              items.push({head: '## ' + t});
              return;
            }
          }
        }
        if (isDataTable(el) && visibleBox(el)) items.push({el, kind: 'table'});
        const kind = kindOf(el);
        if (!kind || !isShown(el, kind)) return;
        if (inView) {
          const r = el.getBoundingClientRect();
          if (r.bottom < 0 || r.top > innerHeight) return;
        }
        if (kind === 'radio') {
          const key = radioGroupKey(el);
          if (key) {
            let g = groups.get(key);
            if (!g) {
              g = {kind: 'radio-group', radios: []};
              groups.set(key, g);
              items.push(g);
            }
            g.radios.push(el);
            return;
          }
        }
        items.push({el, kind});
      });
    }
    let outside = 0;
    if (main) {
      walk(document.body || document.documentElement, el => {
        if (main.contains(el)) return;
        const k = kindOf(el);
        if (k && roots.every(r => !r.el.contains(el)) && isShown(el, k)) outside++;
      });
    }
    const seen = new Map();
    for (const it of items) {
      if (it.el && (it.kind === 'button' || it.kind === 'link' || it.kind === 'checkbox' || it.kind === 'switch')) {
        const n = nameOf(it.el, it.kind);
        seen.set(n, (seen.get(n) || 0) + 1);
      }
    }
    dupNames = new Set([...seen].filter(([n, c]) => c > 1 && n).map(([n]) => n));
    return {items: items.map(finish), note, outside};
  }

  function finish(item) {
    if (item.head) return item;
    if (item.kind === 'radio-group') {
      const radios = item.radios;
      if (radios.length === 1) return finish({el: radios[0], kind: 'radio'});
      const container = groupContainer(radios);
      const ref = container.getAttribute('role') === 'radiogroup' ? refOf(container) : refOf(radios[0]);
      for (const r of radios) refOf(r);
      const opts = radios.map(r => nameOf(r, 'radio'));
      const sel = radios.find(isChecked);
      const req = radios.some(r => r.required || r.getAttribute('aria-required') === 'true') || container.getAttribute('aria-required') === 'true';
      const name = groupName(container);
      const err = errorOf(container.getAttribute('role') === 'radiogroup' ? container : radios[0]);
      let line = `${ref} radio-group ${q(name)}${req ? ' *' : ''} = ${q(sel ? nameOf(sel, 'radio') : '')} options: ${opts.join(' | ')}`;
      if (radios.every(r => r.disabled || r.getAttribute('aria-disabled') === 'true')) line += ' (disabled)';
      if (err) line += ` ⚠ ${q(err)}`;
      return {ref, line, el: radios[0], name};
    }
    const {el, kind} = item;
    const ref = refOf(el);
    if (kind === 'table') return {ref, line: `${ref} ${tableSummary(el)}`, el};
    const name = nameOf(el, kind);
    let k = kind;
    if (kind === 'textbox' && el.localName === 'input' && ['email', 'tel', 'url', 'number', 'search'].includes(el.type)) k = `textbox(${el.type})`;
    if (kind === 'textbox' && (el.localName === 'textarea' || el.getAttribute('aria-multiline') === 'true')) k = 'textarea';
    let line = `${ref} ${k} ${q(name)}`;
    if (el.required || el.getAttribute('aria-required') === 'true') line += ' *';
    const value = valueOf(el, kind);
    if (value !== null && value !== undefined) line += ` = ${q(clean(value, kind === 'textarea' ? 100 : 70))}`;
    if (kind === 'select') {
      const opts = [...el.options].map(o => clean(o.text, 40)).filter(Boolean);
      line += ` options(${opts.length}): ${opts.slice(0, 12).join(' | ')}${opts.length > 12 ? ' | …' : ''}`;
    }
    if ((kind === 'option' || kind === 'tab' || kind === 'treeitem' || kind === 'menuitem') && (el.getAttribute('aria-selected') === 'true' || el.getAttribute('aria-checked') === 'true')) line += ' (selected)';
    if (el.getAttribute('aria-expanded') === 'true') line += ' (open)';
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') line += ' (disabled)';
    if (el.readOnly && kind !== 'button') line += ' (readonly)';
    if (el.maxLength > 0 && el.maxLength < 100000) line += ` [max ${el.maxLength}]`;
    if (kind === 'file' && el.accept) line += ` [accept ${el.accept}]`;
    if (kind === 'date' && el.type) line += ` [${el.type}]`;
    const field = !NAMED_BY_CONTENT.has(kind) || kind === 'checkbox';
    if (field) {
      const err = errorOf(el);
      if (err) line += ` ⚠ ${q(err)}`;
      const hint = kind !== 'checkbox' && hintOf(el);
      if (hint && hint !== err) line += ` — ${hint}`;
    }
    if ((field || kind === 'textbox') && isSensitive(el, name)) line += ' [user fills]';
    if (name.length < 25 && ['checkbox', 'switch', 'button', 'link', 'radio'].includes(kind)) {
      const ctx = rowContext(el) || (dupNames.has(name) ? dupContext(el) : '');
      if (ctx && ctx !== name) line += ` (row: ${q(ctx)})`;
    }
    return {ref, line, el};
  }

  // ------------------------------------------------------------- tables --
  const TABLE_SEL = 'table,[role=table],[role=grid],[role=treegrid]';
  const ROW_SEL = '[role=row],tr';
  const CELL_SEL = '[role=cell],[role=gridcell],[role=columnheader],[role=rowheader],td,th';

  function isDataTable(el) {
    if (!el.matches || !el.matches(TABLE_SEL)) return false;
    if (el.localName === 'table') {
      const role = el.getAttribute('role');
      if (role === 'presentation' || role === 'none') return false;
      if (el.parentElement?.closest('[role=grid],[role=table],[role=treegrid]')) return false;
      if (!role) return Boolean(el.querySelector('th')) || (el.rows.length > 1 && el.rows[0].cells.length > 1);
    }
    return true;
  }
  function tableOf(row) {
    return row.parentElement?.closest(TABLE_SEL);
  }
  function rowsOf(t) {
    return [...t.querySelectorAll(ROW_SEL)].filter(r => tableOf(r) === t);
  }
  function cellsOf(row) {
    return [...row.querySelectorAll(CELL_SEL)].filter(c => c.closest(ROW_SEL) === row);
  }
  function isHeaderRow(row, cells) {
    if (row.closest('thead')) return true;
    return cells.length > 0 && cells.every(c => c.localName === 'th' && c.getAttribute('scope') !== 'row' || c.getAttribute('role') === 'columnheader');
  }
  function cellText(c) {
    let t = clean(c.innerText, 150);
    if (!t) {
      const i = c.querySelector('input,select,textarea,[role=switch],[role=checkbox],[aria-label]');
      if (i) t = i.type === 'checkbox' || /switch|checkbox/.test(i.getAttribute('role') || '') ? (isChecked(i) ? 'on' : 'off') : clean(i.value ?? i.getAttribute('aria-label'), 150);
    }
    return t;
  }
  function placeCells(cells) {
    const out = [];
    let pos = 0;
    for (const c of cells) {
      const ci = Number(c.getAttribute('aria-colindex'));
      if (ci > 0) pos = ci - 1;
      out[pos++] = cellText(c);
    }
    for (let i = 0; i < out.length; i++) if (out[i] === undefined) out[i] = '';
    return out;
  }
  function tableName(t) {
    const n =
      textOfIds(t, 'aria-labelledby') || t.getAttribute('aria-label') || t.querySelector?.('caption')?.innerText || nearbyLabel(t);
    return clean(n, 60);
  }
  function headerCells(t) {
    let best = [];
    for (const r of rowsOf(t)) {
      const cells = cellsOf(r);
      if (isHeaderRow(r, cells) && cells.length >= best.length) best = cells;
    }
    return best.length ? placeCells(best) : [];
  }
  function tableSummary(t) {
    if (isGeoGrid(t)) {
      const heads = [...t.querySelectorAll('[role=columnheader]')].map(c => clean((c.innerText || '').split('\n')[0], 40)).filter(Boolean);
      return `table ${q(tableName(t))} (grid; columns: ${heads.slice(0, 8).join(' | ')}${heads.length > 8 ? ` | … (${heads.length})` : ''}) - use the table tool to read it`;
    }
    const rows = rowsOf(t);
    const data = rows.filter(r => !isHeaderRow(r, cellsOf(r))).length;
    const total = Number(t.getAttribute('aria-rowcount')) || 0;
    const heads = headerCells(t).filter(Boolean);
    return (
      `table ${q(tableName(t))} (${data} rows shown${total > data ? ` of ${total - (rows.length - data)}` : ''}` +
      `${heads.length ? `; columns: ${heads.slice(0, 8).join(' | ')}${heads.length > 8 ? ` | … (${heads.length})` : ''}` : ''}) - use the table tool to read it`
    );
  }
  function rowContext(el) {
    const row = el.closest(ROW_SEL);
    if (!row || !tableOf(row)) return '';
    for (const c of cellsOf(row)) {
      if (c.contains(el)) continue;
      const t = clean(c.innerText, 50);
      if (t && t.length > 1) return t;
    }
    return '';
  }

  let tbl = null;

  function pickTable(s) {
    const all = [...document.querySelectorAll(TABLE_SEL)].filter(t => isDataTable(t) && visibleBox(t));
    let t = null;
    if (s.ref || s.selector) {
      const el = s.ref ? elOf(s.ref) : safeQuery(s.selector);
      if (!el) throw new Error(`Table ${s.ref || s.selector} not found. Call look again.`);
      t = el.matches(TABLE_SEL) ? el : el.closest(TABLE_SEL) || el.querySelector(TABLE_SEL);
    } else if (s.text) {
      const w = norm(s.text);
      t = all.find(x => norm(tableName(x)).includes(w)) || all.find(x => headerCells(x).some(h => norm(h).includes(w))) || all.find(x => norm(x.innerText).includes(w));
    } else {
      t = all.sort((a, b) => rowsOf(b).length - rowsOf(a).length)[0];
    }
    if (!t) throw new Error(all.length ? `No table matches. Tables: ${all.map(x => q(tableName(x))).join(', ')}` : 'No table found on this page.');
    return t;
  }

  function scrollerOf(t) {
    const rows = rowsOf(t);
    let p = (rows[rows.length - 1] || t).parentElement;
    while (p && p !== document.body && p !== document.documentElement) {
      const oy = getComputedStyle(p).overflowY;
      if (/(auto|scroll|overlay)/.test(oy) && p.scrollHeight > p.clientHeight + 5) return p;
      p = p.parentElement;
    }
    return document.scrollingElement || document.documentElement;
  }

  function tableCollect() {
    const t = tbl.el;
    let added = 0;
    for (const r of rowsOf(t)) {
      const cells = cellsOf(r);
      if (!cells.length) continue;
      if (isHeaderRow(r, cells)) {
        const h = placeCells(cells);
        if (h.length >= tbl.headers.length) tbl.headers = h;
        continue;
      }
      const vals = placeCells(cells);
      if (!vals.some(Boolean)) continue;
      const idx = r.getAttribute('aria-rowindex');
      const key = idx ? 'i' + idx : r.localName === 'tr' && !tbl.virtual ? 'r' + r.rowIndex : 't' + vals.join('\u0001');
      if (!tbl.rows.has(key)) {
        tbl.rows.set(key, {vals, idx: Number(idx) || 0, n: tbl.rows.size});
        added++;
      }
    }
    const s = tbl.scroller;
    const atEnd = s.scrollTop + s.clientHeight >= s.scrollHeight - 2;
    return {total: tbl.rows.size, added, atEnd, scrollable: tbl.virtual, expected: tbl.expected};
  }

  // ---- position-based grids (e.g. Meta Ads Manager) --
  // Some grids mark only the header as role=row/columnheader; data rows are
  // plain divs, and both rows and columns are virtualized (cells outside the
  // visible area are not in the DOM). Cells are found by lining their boxes up
  // with the header cells, rows by their top edge. The background script
  // scrolls the grid (sideways and down) and calls geoCollect each time.
  function isGeoGrid(t) {
    return !rowsOf(t).some(r => !isHeaderRow(r, cellsOf(r))) && Boolean(t.querySelector('[role=columnheader]'));
  }
  function geoHeaders(t) {
    return [...t.querySelectorAll('[role=columnheader]')].map(el => {
      const r = el.getBoundingClientRect();
      const text = (el.innerText || '').split('\n').map(s => s.trim()).find(Boolean) || el.getAttribute('aria-label') || '';
      return {el, t: clean(text, 80), l: r.left, w: r.width};
    });
  }
  function geoView(t) {
    const r = t.getBoundingClientRect();
    return {left: Math.max(r.left, 0), right: Math.min(r.right, innerWidth), top: Math.max(r.top, 0), bottom: Math.min(r.bottom, innerHeight)};
  }
  function geoCells(t, H) {
    const heads = new Set(H.map(h => h.el));
    const hdrRows = new Set(H.map(h => h.el.closest(ROW_SEL)).filter(Boolean));
    const out = [];
    // A column wrapper (e.g. the frozen-column pane) lines up with its header
    // too; it is much taller than a row, so look inside it instead.
    const hdrH = Math.max(...H.map(h => h.el.getBoundingClientRect().height), 20);
    const maxH = Math.min(Math.max(120, hdrH * 2.5), Math.max(60, t.getBoundingClientRect().height * 0.5));
    const tw = document.createTreeWalker(t, NodeFilter.SHOW_ELEMENT, {
      acceptNode(n) {
        if (heads.has(n) || hdrRows.has(n)) return NodeFilter.FILTER_REJECT;
        const r = n.getBoundingClientRect();
        if (!r.width || !r.height || r.height > maxH) return NodeFilter.FILTER_SKIP;
        const i = H.findIndex(h => Math.abs(h.l - r.left) < 2 && Math.abs(h.w - r.width) < 4);
        if (i < 0) return NodeFilter.FILTER_SKIP;
        out.push({i, top: r.top, el: n});
        return NodeFilter.FILTER_REJECT;
      },
    });
    while (tw.nextNode());
    return out;
  }
  function geoCollect() {
    const g = tbl.geo;
    const H = geoHeaders(tbl.el);
    if (H.length >= tbl.headers.length) tbl.headers = H.map(h => h.t);
    const cells = geoCells(tbl.el, H);
    for (const c of cells) {
      const key = Math.round(c.top / 3);
      let row = g.block.get(key);
      if (!row) g.block.set(key, (row = {top: c.top, vals: []}));
      const text = cellText(c.el);
      if (text || row.vals[c.i] === undefined) row.vals[c.i] = text;
      g.covered.add(c.i);
    }
    const v = geoView(tbl.el);
    const need = g.need.length ? g.need : H.map((_, i) => i);
    const sig = H.map(h => Math.round(h.l)).join(',') + '|' + cells.slice(0, 8).map(c => Math.round(c.top) + ':' + c.el.textContent.slice(0, 30)).join('|');
    // Point to aim the mouse wheel at: middle of the visible data rows.
    const tops = cells.map(c => c.top).filter(y => y >= v.top && y < v.bottom - 4).sort((a, b) => a - b);
    const y = tops.length ? tops[Math.floor(tops.length / 2)] + 4 : (v.top + v.bottom) / 2;
    return {
      rows: g.block.size,
      need: need.some(i => !g.covered.has(i)),
      right: H.some(h => h.l + h.w > v.right + 2),
      sig,
      point: {x: Math.round((v.left + v.right) / 2), y: Math.round(y)},
      dx: Math.max(100, Math.round((v.right - v.left) * 0.6)),
      dy: Math.max(60, Math.round(((tops.length ? Math.min(v.bottom, tops[tops.length - 1]) : v.bottom) - (tops[0] ?? v.top)) * 0.85)),
      mut: mutN,
    };
  }
  function geoFinish() {
    const g = tbl.geo;
    let added = 0;
    const width = tbl.headers.length;
    for (const row of [...g.block.values()].sort((a, b) => a.top - b.top)) {
      const vals = Array.from({length: Math.max(width, row.vals.length)}, (_, i) => row.vals[i] ?? '');
      if (!vals.some(Boolean)) continue;
      // Meta's footer line ("Results from 44 campaigns") is not a data row.
      if (vals.filter(Boolean).length === 1 && /^Results from \d+/.test(vals.find(Boolean))) continue;
      const key = 't' + vals.join('\u0001');
      if (!tbl.rows.has(key)) {
        tbl.rows.set(key, {vals, idx: 0, n: tbl.rows.size});
        added++;
      }
    }
    g.block.clear();
    g.covered.clear();
    return {total: tbl.rows.size, added};
  }
  // Try the page's own scrollbar first; returns 0 if it did not move.
  function geoNativeScroll(axis, dir, amount, hiddenToo) {
    const cell = geoCells(tbl.el, geoHeaders(tbl.el)).pop();
    if (axis === 'x' && hiddenToo) {
      // Fallback when the wheel did nothing. Meta's grid scrolls inside an overflow:hidden box: no scrollbar, but
      // scrollLeft works. Try each ancestor and keep the one that really
      // moves the cells on screen (row boxes also overflow but only clip).
      const probe = cell?.el || tbl.el;
      for (let q = probe.parentElement; q && q !== document.body && q !== document.documentElement; q = q.parentElement) {
        if (q.scrollWidth <= q.clientWidth + 5) continue;
        if (!/(auto|scroll|overlay|hidden)/.test(getComputedStyle(q).overflowX)) continue;
        const x0 = probe.getBoundingClientRect().x;
        const l0 = q.scrollLeft;
        q.scrollLeft = l0 + dir * amount;
        if (q.scrollLeft !== l0 && Math.abs(probe.getBoundingClientRect().x - x0) > 1) {
          q.dispatchEvent(new Event('scroll'));
          return Math.abs(q.scrollLeft - l0);
        }
        q.scrollLeft = l0;
        // At its edge already (e.g. back at the left): nudge the other way to
        // see whether this is the real scroller; if so report -1 so the
        // caller sends no wheel (a sideways wheel at the left edge makes the
        // browser swipe back in history).
        q.scrollLeft = l0 - dir * 2;
        const edge = q.scrollLeft !== l0 && Math.abs(probe.getBoundingClientRect().x - x0) > 1;
        q.scrollLeft = l0;
        if (edge) return -1;
      }
      return 0;
    }
    let p = (cell?.el || tbl.el).parentElement;
    const ov = axis === 'x' ? 'overflowX' : 'overflowY';
    while (p && p !== document.body && p !== document.documentElement) {
      const s = getComputedStyle(p)[ov];
      const big = axis === 'x' ? p.scrollWidth > p.clientWidth + 5 : p.scrollHeight > p.clientHeight + 5;
      if (/(auto|scroll|overlay)/.test(s) && big) break;
      p = p.parentElement;
    }
    if (!p || p === document.body || p === document.documentElement) {
      // The page itself scrolls only if the grid runs past the window.
      if (axis === 'x' || tbl.el.getBoundingClientRect().bottom <= innerHeight + 2) return 0;
      p = document.scrollingElement || document.documentElement;
    }
    const before = axis === 'x' ? p.scrollLeft : p.scrollTop;
    if (axis === 'x') p.scrollBy(dir * amount, 0);
    else p.scrollBy(0, dir * amount);
    (p === document.scrollingElement ? window : p).dispatchEvent(new Event('scroll'));
    return Math.abs((axis === 'x' ? p.scrollLeft : p.scrollTop) - before);
  }

  const tableApi = {
    tableStart(s) {
      try {
        const t = pickTable(s);
        if (isGeoGrid(t)) {
          const tr = t.getBoundingClientRect();
          if (tr.top < 0 || tr.top > innerHeight - 120) t.scrollIntoView({block: 'start', behavior: 'instant'});
          const H = geoHeaders(t);
          const need = [];
          for (const c of s.columns || []) {
            const w = norm(c);
            const i = H.findIndex(h => norm(h.t) === w);
            const j = i >= 0 ? i : H.findIndex(h => norm(h.t).includes(w));
            if (j >= 0) need.push(j);
          }
          tbl = {el: t, geo: {block: new Map(), covered: new Set(), need}, headers: H.map(h => h.t), rows: new Map(), virtual: s.scroll !== false, expected: 0, name: tableName(t), ref: refOf(t)};
          return {ok: true, virtual: tbl.virtual, geo: true};
        }
        const scroller = scrollerOf(t);
        const expected = Number(t.getAttribute('aria-rowcount')) || 0;
        const native = t.localName === 'table' && !t.getAttribute('role');
        const inner = scroller !== document.scrollingElement && scroller !== document.documentElement;
        const virtual = s.scroll !== false && (expected > rowsOf(t).length || (!native && inner));
        tbl = {el: t, scroller, headers: headerCells(t), rows: new Map(), virtual, expected, name: tableName(t), ref: refOf(t)};
        if (virtual && scroller.scrollTop > 0) scroller.scrollTop = 0;
        return {ok: true, virtual};
      } catch (e) {
        return {error: e.message};
      }
    },
    geoCollect: () => (tbl?.geo ? geoCollect() : {error: 'No grid selected.'}),
    geoFinish: () => (tbl?.geo ? geoFinish() : {error: 'No grid selected.'}),
    geoClear: () => (tbl?.geo ? (tbl.geo.block.clear(), tbl.geo.covered.clear(), true) : false),
    geoNativeScroll: (axis, dir, amount, hiddenToo) => (tbl?.geo ? geoNativeScroll(axis, dir, amount, hiddenToo) : 0),
    tableCollect: () => (tbl ? tableCollect() : {error: 'No table selected.'}),
    tableScroll() {
      const s = tbl.scroller;
      const mut = mutN;
      const before = s.scrollTop;
      s.scrollBy(0, Math.max(120, Math.round(s.clientHeight * 0.9)));
      // Nudge listeners right away instead of waiting for the next frame.
      (s === document.scrollingElement ? window : s).dispatchEvent(new Event('scroll'));
      return {moved: s.scrollTop - before, mut};
    },
    tableData({columns, filter, maxRows = 500} = {}) {
      let rows = [...tbl.rows.values()];
      if (rows.some(r => r.idx)) rows.sort((a, b) => a.idx - b.idx || a.n - b.n);
      const width = Math.max(tbl.headers.length, ...rows.map(r => r.vals.length), 0);
      const headers = Array.from({length: width}, (_, i) => tbl.headers[i] || `col${i + 1}`);
      let pick = headers.map((_, i) => i);
      if (columns?.length) {
        pick = [];
        for (const c of columns) {
          const w = norm(c);
          const i = headers.findIndex(h => norm(h) === w);
          const j = i >= 0 ? i : headers.findIndex(h => norm(h).includes(w));
          if (j < 0) return {error: `No column ${q(c)}. Columns: ${headers.join(' | ')}`};
          pick.push(j);
        }
      }
      let data = rows.map(r => pick.map(i => r.vals[i] ?? ''));
      if (filter) {
        const w = norm(filter);
        data = data.filter((_, k) => rows[k].vals.some(v => norm(v).includes(w)));
      }
      const matched = data.length;
      return {name: tbl.name, ref: tbl.ref, headers: pick.map(i => headers[i]), rows: data.slice(0, maxRows), total: rows.length, matched, expected: tbl.expected};
    },
  };

  function messages() {
    const out = [];
    const seen = new Set();
    for (const el of document.querySelectorAll('[role=alert],[role=status],[aria-live]:not([aria-live=off]),mat-error,.error-message,[role=log]')) {
      if (!visibleBox(el)) continue;
      const t = clean(el.innerText, 200);
      if (!t || seen.has(t)) continue;
      if (out.some(o => o.el.contains(el))) continue;
      seen.add(t);
      out.push({el, t});
      if (out.length >= 6) break;
    }
    return out.map(o => o.t);
  }

  function render({items, note, outside}, max = 150) {
    const lines = [];
    let n = 0;
    let hidden = 0;
    let lastHead = null;
    for (const it of items) {
      if (it.head) {
        if (n < max) lines.push((lastHead = it.head));
        continue;
      }
      if (n++ >= max) {
        hidden++;
        continue;
      }
      lines.push(it.line);
    }
    // Drop headings that have nothing under them at the end.
    while (lines.length && lines[lines.length - 1] === lastHead && lastHead?.startsWith('#')) lines.pop(), (lastHead = null);
    if (hidden) lines.push(`… ${hidden} more elements (use look with scope, or find)`);
    if (outside) lines.push(`(+${outside} elements outside the main content: navigation/header. scope:"all" lists them)`);
    if (note) lines.unshift(note);
    const msgs = messages();
    if (msgs.length) lines.push('Messages: ' + msgs.map(m => q(m)).join(' · '));
    return lines.join('\n');
  }

  // ------------------------------------------------------------ finding --
  function allItems() {
    return collect({scope: 'all', headings: false}).items;
  }

  function findByText(text, role, within) {
    const want = norm(text);
    const modal = topModal();
    let best = null;
    let bestScore = 0;
    const cands = [];
    for (const it of allItems()) {
      if (role && !it.line.split(' ')[1].startsWith(role)) continue;
      const el = it.el;
      const kind = it.line.split(' ')[1];
      const name = norm(kind === 'radio-group' ? it.name || '' : nameOf(el, kind));
      const val = kind === 'radio-group' ? '' : norm(valueOf(el, kind) ?? '');
      let s = 0;
      if (name === want) s = 100;
      else if (name.startsWith(want) || (want.length > 3 && name.endsWith(want))) s = 60;
      else if (val === want) s = 55;
      else if (want.length > 2 && name.includes(want)) s = 40;
      if (!s) continue;
      if (modal && modal.contains(el)) s += 25;
      if (!(el.disabled || el.getAttribute('aria-disabled') === 'true')) s += 5;
      if (['button', 'link', 'tab', 'menuitem', 'option'].includes(kind)) s += 2;
      if (within) cands.push({el, s});
      if (s > bestScore) (best = el), (bestScore = s);
    }
    if (within) return inRow(cands, within);
    if (best) return best;
    // Fallback: any visible element whose own text matches; climb to something clickable.
    const tw = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let t;
    while ((t = tw.nextNode())) {
      if (norm(t.nodeValue) !== want) continue;
      const p = t.parentElement;
      if (!p || !visibleBox(p)) continue;
      return p.closest('a,button,label,[role],[tabindex],[onclick]') || p;
    }
    return null;
  }

  // within: pick the match that sits in the row/block headed by this text (for pages
  // that repeat one label, e.g. many identical "Edit" buttons, one per row). The row is
  // the nearest ancestor whose text contains `within` and holds exactly one match.
  function inRow(cands, within) {
    const cmp = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
    const w = norm(within);
    let pick = null;
    let pickKey = null;
    for (const c of cands) {
      let row = c.el.parentElement;
      for (let d = 1; row && d <= 10; d++, row = row.parentElement) {
        const t = norm(row.textContent || '');
        if (!t.includes(w)) continue;
        if (cands.filter(o => row.contains(o.el)).length !== 1) break;
        const key = [t.startsWith(w) ? 0 : 1, d, -c.s];
        if (!pickKey || cmp(key, pickKey) < 0) (pick = c.el), (pickKey = key);
        break;
      }
    }
    return pick;
  }

  function suggest(text) {
    const words = norm(text).split(' ').filter(w => w.length > 2);
    const out = [];
    for (const it of allItems()) {
      const l = it.line.toLowerCase();
      if (words.some(w => l.includes(w))) out.push(it.line);
      if (out.length >= 5) break;
    }
    return out.length ? ' Similar: ' + out.join(' ; ') : '';
  }

  // ---- learned locators: a stable CSS selector remembered per site/page/label,
  // tried first so repeat steps skip the page-wide search. Verified by name.
  let learnNote = null;
  let hintUsed = false;
  const STABLE_ID = /^[A-Za-z][\w-]{2,40}$/;
  // Ids made up by a framework on each page load (Meta js_xx, React useId, Radix, MUI, Ember...).
  const GENERATED_ID = /^(js_|ember|react-|radix|mui-|headlessui|:r|«|uid|__)/i;
  function locatorFor(el) {
    if (!el || el.nodeType !== 1) return null;
    const uniq = sel => {
      try {
        return document.querySelectorAll(sel).length === 1 ? sel : null;
      } catch {
        return null;
      }
    };
    const esc = v => String(v).replace(/["\\]/g, '\\$&');
    const tid = el.getAttribute('data-testid') || el.getAttribute('data-test-id') || el.getAttribute('data-test');
    if (tid) {
      const sel = uniq(`[data-testid="${esc(tid)}"],[data-test-id="${esc(tid)}"],[data-test="${esc(tid)}"]`);
      if (sel) return sel;
    }
    if (el.id && STABLE_ID.test(el.id) && !GENERATED_ID.test(el.id) && !/\d{4,}|[0-9a-f]{8,}/i.test(el.id)) {
      const sel = uniq('#' + CSS.escape(el.id));
      if (sel) return sel;
    }
    if (el.getAttribute('name') && /^[\w.\-\[\]]{1,60}$/.test(el.getAttribute('name'))) {
      const sel = uniq(`${el.localName}[name="${esc(el.getAttribute('name'))}"]`);
      if (sel) return sel;
    }
    const al = el.getAttribute('aria-label');
    if (al && al.length < 60) {
      const sel = uniq(`${el.localName}[aria-label="${esc(al)}"]`);
      if (sel) return sel;
    }
    return null;
  }
  // The element a remembered selector points at, only if it still looks like the right control.
  function viaHint(hint, text, role) {
    if (!hint) return null;
    let el = null;
    try {
      el = document.querySelector(hint);
    } catch {}
    if (!el || !visibleBox(el)) return null;
    const kind = kindOf(el);
    if (!kind) return null;
    if (role && !String(kind).startsWith(role) && el.getAttribute('role') !== role) return null;
    const want = norm(text);
    const name = norm(nameOf(el, kind));
    if (name !== want && !(want.length > 2 && (name.includes(want) || want.includes(name) && name.length > 2))) return null;
    return el;
  }

  function target(s) {
    let el = null;
    if (s.ref) {
      el = elOf(s.ref);
      if (!el) throw new Error(`Element ${s.ref} is gone (the page changed). Call look again, or target by text.`);
    } else if (s.selector) {
      el = safeQuery(s.selector);
      if (!el) throw new Error(`No element matches selector ${q(s.selector)}.`);
    } else if (s.text) {
      el = s.within ? null : viaHint(s.hint, s.text, s.role);
      if (el) hintUsed = true;
      else {
        el = findByText(s.text, s.role, s.within);
        if (!el) throw new Error(`No element with text ${q(s.text)}${s.role ? ` and role ${s.role}` : ''}${s.within ? ` in the row ${q(s.within)}` : ''}.${suggest(s.text)}`);
        const sel = s.within ? null : locatorFor(el);
        if (sel) learnNote = {text: s.text, role: s.role || '', sel};
      }
    }
    return el;
  }

  function describe(el) {
    const kind = kindOf(el) || el.localName;
    return `${kind} ${q(nameOf(el, kind))}`;
  }

  // ------------------------------------------------------------ actions --
  function highlight(el) {
    try {
      if (!overlayHost || !overlayHost.isConnected) {
        overlayHost = document.createElement('sidekick-overlay');
        overlayHost.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647;';
        overlayRoot = overlayHost.attachShadow({mode: 'closed'});
        document.documentElement.appendChild(overlayHost);
      }
      const r = el.getBoundingClientRect();
      const box = document.createElement('div');
      box.style.cssText = `position:fixed;left:${r.left - 3}px;top:${r.top - 3}px;width:${r.width + 2}px;height:${r.height + 2}px;border:2px solid #f97316;border-radius:4px;box-shadow:0 0 0 3px rgba(249,115,22,.25);pointer-events:none;transition:opacity .4s`;
      overlayRoot.appendChild(box);
      setTimeout(() => (box.style.opacity = '0'), 500);
      setTimeout(() => box.remove(), 950);
    } catch {}
  }

  function inViewport(el) {
    const r = el.getBoundingClientRect();
    return r.top >= 0 && r.left >= 0 && r.bottom <= innerHeight && r.right <= innerWidth;
  }

  function center(el) {
    if (!inViewport(el)) el.scrollIntoView({block: 'center', inline: 'center', behavior: 'instant'});
    const r = el.getBoundingClientRect();
    return {x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2)};
  }

  function deepFromPoint(x, y) {
    let e = document.elementFromPoint(x, y);
    while (e && e.shadowRoot) {
      const inner = e.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === e) break;
      e = inner;
    }
    return e;
  }

  function click(el) {
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') throw new Error(`${describe(el)} is disabled.`);
    const {x, y} = center(el);
    highlight(el);
    const hit = deepFromPoint(x, y);
    const tgt = hit && (hit === el || el.contains(hit)) ? hit : el;
    const covered = hit && hit !== el && !el.contains(hit) && !hit.contains(el) && hit !== overlayHost;
    const base = {bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y, view: window, button: 0, detail: 1};
    const ptr = {...base, pointerId: 1, pointerType: 'mouse', isPrimary: true};
    tgt.dispatchEvent(new PointerEvent('pointerover', ptr));
    tgt.dispatchEvent(new MouseEvent('mouseover', base));
    tgt.dispatchEvent(new PointerEvent('pointerdown', {...ptr, buttons: 1}));
    tgt.dispatchEvent(new MouseEvent('mousedown', {...base, buttons: 1}));
    if (typeof el.focus === 'function') el.focus({preventScroll: true});
    tgt.dispatchEvent(new PointerEvent('pointerup', ptr));
    tgt.dispatchEvent(new MouseEvent('mouseup', base));
    tgt.dispatchEvent(new MouseEvent('click', base));
    return covered ? ` (note: it was covered by ${clean(hit.localName + (hit.className ? '.' + String(hit.className).split(' ')[0] : ''), 40)})` : '';
  }

  function nativeSetValue(el, value) {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value);
    el.dispatchEvent(new Event('input', {bubbles: true, composed: true}));
    el.dispatchEvent(new Event('change', {bubbles: true}));
  }

  function currentText(el) {
    return el.isContentEditable && !('value' in el) ? el.innerText : el.value;
  }

  function setText(el, value, {blur = true} = {}) {
    if (el.disabled || el.readOnly) throw new Error(`${describe(el)} is ${el.disabled ? 'disabled' : 'read-only'}.`);
    if (!inViewport(el)) el.scrollIntoView({block: 'center', behavior: 'instant'});
    highlight(el);
    el.focus({preventScroll: true});
    const editable = el.isContentEditable && !('value' in el);
    if (editable) {
      const r = document.createRange();
      r.selectNodeContents(el);
      const sel = getSelection();
      sel.removeAllRanges();
      sel.addRange(r);
    } else {
      try {
        el.select();
      } catch {}
    }
    let ok = false;
    try {
      ok = value === '' ? document.execCommand('delete') || currentText(el) === '' : document.execCommand('insertText', false, value);
    } catch {}
    // Editors like WhatsApp Web (Lexical) update their DOM after the event, so
    // right after a successful insertText the text can still look old. Do not
    // type it a second time with the fallback in that case.
    if (!ok || (!(editable && ok) && norm(currentText(el)) !== norm(value))) {
      if (editable) {
        el.textContent = value;
        el.dispatchEvent(new InputEvent('input', {bubbles: true, composed: true, inputType: 'insertText', data: value}));
      } else {
        nativeSetValue(el, value);
      }
    } else if (!editable) {
      el.dispatchEvent(new Event('change', {bubbles: true}));
    }
    if (blur) el.blur();
    const now = currentText(el);
    if (now !== value && norm(now) !== norm(value)) {
      if (el.maxLength > 0 && value.length > el.maxLength) return ` (cut to ${el.maxLength} chars by the field limit)`;
      return ` (field now shows ${q(clean(now, 60))})`;
    }
    return '';
  }

  function matchOption(options, want) {
    const w = norm(want);
    const tests = [
      o => o.text === String(want).trim(),
      o => norm(o.text) === w,
      o => o.value !== undefined && norm(o.value) === w,
      o => norm(o.text).startsWith(w),
      o => w.length > 1 && norm(o.text).includes(w),
    ];
    for (const t of tests) {
      const hit = options.find(t);
      if (hit) return hit;
    }
    return null;
  }
  const optionList = opts => opts.slice(0, 20).map(o => o.text).join(' | ') + (opts.length > 20 ? ` | … (${opts.length})` : '');

  function visibleOptions(el) {
    let scope = null;
    for (const c of [...byIds(el, 'aria-controls'), ...byIds(el, 'aria-owns')]) if (visibleBox(c)) scope = c;
    const pool = scope ? scope.querySelectorAll('[role=option],[role=menuitem],[role=menuitemradio],[role=menuitemcheckbox]') : document.querySelectorAll('[role=option],[role=menuitem],[role=menuitemradio],[role=menuitemcheckbox],mat-option');
    return [...pool].filter(o => visibleBox(o)).map(o => ({el: o, text: clean(o.innerText || o.textContent || o.getAttribute('aria-label'), 100), value: o.getAttribute('value') ?? o.getAttribute('data-value') ?? undefined}));
  }

  function waitFor(fn, timeout = 1500) {
    return new Promise(resolve => {
      const v = fn();
      if (v) return resolve(v);
      const start = performance.now();
      let done = false;
      const finish = val => {
        if (done) return;
        done = true;
        obs.disconnect();
        clearInterval(iv);
        resolve(val);
      };
      const check = () => {
        const r = fn();
        if (r) finish(r);
        else if (performance.now() - start > timeout) finish(null);
      };
      const obs = new MutationObserver(check);
      obs.observe(document, {subtree: true, childList: true, attributes: true});
      const iv = setInterval(check, 50);
    });
  }

  // Dropdown options seen while filling, so Sidekick can remember them per page.
  let optionsSeen = [];
  function noteOptions(el, opts) {
    try {
      const texts = opts.map(o => o.text).filter(Boolean).map(t => t.slice(0, 60)).slice(0, 40);
      if (texts.length) optionsSeen.push({label: nameOf(el, kindOf(el) || 'combobox'), opts: texts});
    } catch {}
  }

  async function pickFromPopup(el, value) {
    let opts = visibleOptions(el);
    if (!opts.length || el.getAttribute('aria-expanded') !== 'true') {
      click(el);
      const got = await waitFor(() => {
        const o = visibleOptions(el);
        return o.length ? o : null;
      }, 2000);
      opts = got || [];
    }
    if (!opts.length) throw new Error(`Opened ${describe(el)} but no options appeared.`);
    noteOptions(el, opts);
    const hit = matchOption(opts, value);
    if (!hit) {
      document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true}));
      throw new Error(`No option ${q(value)} in ${describe(el)}. Options: ${optionList(opts)}`);
    }
    click(hit.el);
    if (el.getAttribute('aria-multiselectable') === 'true' || el.getAttribute('aria-expanded') === 'true') {
      await new Promise(r => setTimeout(r, 30));
      if (el.getAttribute('aria-expanded') === 'true') {
        (document.activeElement || el).dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true}));
      }
    }
    return `chose ${q(hit.text)} in ${describe(el)}`;
  }

  async function fill(el, value) {
    let kind = kindOf(el) || (el.querySelector?.('input,textarea,select') ? 'container' : null);
    if (kind === 'container') {
      el = el.querySelector('input:not([type=hidden]),textarea,select,[role=combobox],[contenteditable]');
      kind = kindOf(el);
    }
    const name = nameOf(el, kind);
    if (isSensitive(el, name) && kind !== 'checkbox' && kind !== 'button') {
      const e = new Error(`${describe(el)} is a sensitive field (password, card/bank number, ID, or code). Leave it for the user: use ask_user.`);
      e.sensitive = true;
      throw e;
    }
    const str = typeof value === 'boolean' ? value : String(value ?? '');
    const isRadio = kind === 'radio' || el.getAttribute('role') === 'radiogroup';
    if (kind === 'checkbox' || kind === 'switch' || (kind === 'radio' && typeof value === 'boolean')) {
      return await setChecked(el, toBool(value));
    }
    if (isRadio) {
      const radios = radiosOf(el);
      const opts = radios.map(r => ({el: r, text: nameOf(r, 'radio'), value: r.value}));
      const hit = matchOption(opts, str);
      if (!hit) throw new Error(`No option ${q(str)}. Options: ${optionList(opts)}`);
      if (!isChecked(hit.el)) {
        const note = click(hit.el);
        if (!isChecked(hit.el)) for (const l of hit.el.labels || []) l.click();
        if (!isChecked(hit.el)) throw new Error(`Could not select ${q(hit.text)}.${note}`);
      }
      return `chose ${q(hit.text)}`;
    }
    if (kind === 'select') {
      if (el.disabled) throw new Error(`${describe(el)} is disabled.`);
      const opts = [...el.options].map(o => ({el: o, text: clean(o.text, 100), value: o.value}));
      const hit = matchOption(opts, str);
      if (!hit) throw new Error(`No option ${q(str)} in ${describe(el)}. Options: ${optionList(opts)}`);
      highlight(el);
      el.focus({preventScroll: true});
      nativeSetValue(el, hit.value);
      el.blur();
      return `chose ${q(hit.text)} in ${describe(el)}`;
    }
    const popup = kind === 'combobox' || (kind === 'button' && /listbox|menu|true/.test(el.getAttribute('aria-haspopup') || ''));
    if (popup) {
      const typeable = el.localName === 'input' || el.localName === 'textarea' || el.isContentEditable;
      if (!typeable) return await pickFromPopup(el, str);
      const note = setText(el, str, {blur: false});
      const opts = await waitFor(() => {
        const o = visibleOptions(el);
        return o.length ? o : null;
      }, 1200);
      if (opts) noteOptions(el, opts);
      const hit = opts && matchOption(opts, str);
      if (hit) {
        click(hit.el);
        return `typed ${q(str)} and chose ${q(hit.text)} in ${describe(el)}`;
      }
      return `typed ${q(str)} in ${describe(el)}${note}${opts ? ` (suggestions: ${optionList(opts)})` : ''}`;
    }
    if (kind === 'file') throw new Error('Use an upload step for file inputs.');
    if (kind === 'button' || kind === 'link') throw new Error(`${describe(el)} is not a field; use click.`);
    if (!(el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el.isContentEditable)) {
      throw new Error(`${describe(el)} is not a fillable field. Call look and use the field's ref.`);
    }
    const note = setText(el, str);
    return `filled ${describe(el)}${note}`;
  }

  function toBool(v) {
    if (typeof v === 'boolean') return v;
    return !/^(false|off|no|0|unchecked|)$/i.test(String(v ?? '').trim());
  }

  // Value of a plain field before a fill, so the step can be undone later
  // (text inputs, textareas, selects, checkboxes). Never for sensitive fields.
  function prevOf(el) {
    let x = el;
    if (!kindOf(x) && x.querySelector) x = x.querySelector('input:not([type=hidden]),textarea,select') || x;
    const k = kindOf(x);
    if (!k || isSensitive(x, nameOf(x, k))) return undefined;
    if (k === 'checkbox' || k === 'switch') return isChecked(x);
    if (x.localName === 'select') return x.selectedOptions[0]?.text;
    if ((x.localName === 'input' && !['file', 'password', 'hidden', 'radio', 'checkbox'].includes(x.type)) || x.localName === 'textarea') return x.value;
    return undefined;
  }

  // Frameworks such as Meta's update the checked state a moment after the click.
  // Wait for it before deciding it failed, and never click the label too: that
  // would toggle the box back.
  async function setChecked(el, want) {
    if (isChecked(el) === want) return `${describe(el)} already ${want ? 'on' : 'off'}`;
    const note = click(el);
    let ok = await waitFor(() => isChecked(el) === want, 400);
    if (!ok) {
      for (const l of el.labels || []) l.click();
      ok = await waitFor(() => isChecked(el) === want, 400);
    }
    if (!ok) throw new Error(`Could not turn ${want ? 'on' : 'off'} ${describe(el)}.${note}`);
    return `turned ${want ? 'on' : 'off'} ${describe(el)}`;
  }

  // ---------------------------------------------------------------- set --
  // Fill many fields by label in one step: {do:'set', fields:{"Budget type":"Daily", ...}}.
  // Labels may carry a section: "Budget & schedule > Daily budget".
  const NOT_FIELD = new Set(['link', 'tab', 'menuitem', 'option', 'treeitem', 'table']);

  // How alike two labels are (word overlap), used to follow a renamed field.
  const STOP_WORDS = new Set(['the', 'of', 'an', 'and', 'for', 'to', 'in', 'on', 'your']);
  const wordsOf = s => norm(s).replace(/\(.*?\)/g, ' ').split(/[^a-z0-9]+/).filter(w => w.length > 1 && !STOP_WORDS.has(w));
  function similarity(a, b) {
    const A = new Set(wordsOf(a));
    const B = new Set(wordsOf(b));
    if (!A.size || !B.size) return 0;
    let both = 0;
    for (const w of A) if (B.has(w)) both++;
    const jac = both / (A.size + B.size - both);
    if (both < 2 && jac < 0.75) return 0;
    return Math.max(jac, both === Math.min(A.size, B.size) ? 0.7 : 0);
  }

  function findField(label, hint, cache) {
    if (hint) {
      const last = String(label).split(/\s*[›>]\s*/).pop();
      const e = viaHint(hint, last, '');
      if (e) {
        hintUsed = true;
        const nm = nameOf(e, kindOf(e));
        return {hit: {s: norm(nm) === norm(last) ? 100 : 60, it: {el: e, name: nm, line: `e0 ${kindOf(e)}`}, kind: kindOf(e), section: ''}};
      }
    }
    const parts = String(label).split(/\s*[›>]\s*/).filter(Boolean);
    const want = norm(parts.pop() || '');
    const sec = parts.length ? norm(parts.join(' ')) : '';
    let section = '';
    const hits = [];
    const items = cache && cache.items ? cache.items : collect({scope: 'all', rich: true}).items;
    if (cache) cache.items = items;
    for (const it of items) {
      if (it.head) {
        section = it.head.replace(/^#+\s*/, '').replace(/^\[|\]$/g, '');
        continue;
      }
      const kind = it.line.split(' ')[1];
      if (NOT_FIELD.has(kind)) continue;
      if (kind === 'button' && !/listbox|menu|true/.test(it.el.getAttribute('aria-haspopup') || '')) continue;
      if (sec && !norm(section).includes(sec)) continue;
      const name = norm(kind === 'radio-group' ? it.name || '' : nameOf(it.el, kind));
      let s = 0;
      if (name === want) s = 100;
      else if (name.startsWith(want)) s = 60;
      else if (want.length > 2 && name.includes(want)) s = 40;
      else if (name.length > 2 && want.includes(name)) s = 35;
      else {
        const sm = similarity(name, want);
        if (sm >= 0.6) s = Math.round(20 + sm * 10);
      }
      if (s && it.el.isConnected) hits.push({s, it, kind, section});
    }
    // Labeled groups of segments (hour / minute / AM-PM, day / month / year).
    for (const g of document.querySelectorAll('[role=group],fieldset')) {
      if (!visibleBox(g) || !segmentsOf(g)) continue;
      const name = norm(textOfIds(g, 'aria-labelledby') || g.getAttribute('aria-label') || g.querySelector('legend')?.innerText || '');
      let sc = 0;
      if (name === want) sc = 100;
      else if (name && want.length > 2 && name.includes(want)) sc = 40;
      if (sc) hits.push({s: sc, it: {el: g, name, line: 'e0 group'}, kind: 'group', section: ''});
    }
    if (!hits.length && cache?.items && !cache.fresh) {
      // Fields may have appeared since the first search (conditional sections): search once more.
      cache.items = null;
      cache.fresh = true;
      return findField(label, null, cache);
    }
    if (!hits.length) return {error: `No field matches ${q(label)}.${suggest(want)}`};
    const top = Math.max(...hits.map(h => h.s));
    const best = hits.filter(h => h.s === top);
    if (top < 100 && best.length > 1) {
      // No exact match and several look alike: never guess which field to fill.
      return {error: `No field is called ${q(label)}. Close matches: ${best.map(h => q(h.it.name || nameOf(h.it.el, h.kind))).join(', ')}. Use one of these labels.`};
    }
    const secs = [...new Set(best.map(h => h.section))];
    if (secs.length > 1 && !sec) {
      return {error: `${q(label)} is ambiguous (in: ${secs.map(q).join(', ')}). Use "Section > ${label}".`};
    }
    return {hit: best[0]};
  }

  function parseTime(v) {
    const m = String(v).trim().match(/^(\d{1,2})(?::(\d{2}))?\s*([ap])?\.?m?\.?$/i);
    if (!m) return null;
    let h = Number(m[1]);
    const min = Number(m[2] ?? 0);
    let ap = m[3] ? m[3].toUpperCase() : '';
    if (min > 59 || h > 24 || (ap && (h < 1 || h > 12))) return null;
    if (!ap) ap = h >= 12 && h < 24 ? 'P' : 'A';
    const h12 = h % 12 || 12;
    const h24 = ap === 'P' ? (h % 12) + 12 : h % 12;
    return {h12, h24: m[3] ? h24 : h % 24, min, ap};
  }
  const two = n => String(n).padStart(2, '0');

  function parseDate(v) {
    const s = String(v).trim();
    let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
    if (m) return {y: +m[1], mo: +m[2], d: +m[3]};
    const t = Date.parse(s);
    if (Number.isNaN(t) || /^\d{1,2}\/\d{1,2}\/\d{2,4}$/.test(s)) return null;
    const d = new Date(t);
    return {y: d.getFullYear(), mo: d.getMonth() + 1, d: d.getDate()};
  }

  // The date pattern a field expects, from its placeholder, label or current value.
  function datePattern(el) {
    const hint = `${el.getAttribute('placeholder') || ''} ${el.getAttribute('aria-label') || ''} ${el.value || ''}`;
    const m = hint.match(/\b(dd|mm|yyyy|yy)\s*([\/.\-])\s*(dd|mm|yyyy|yy)\s*\2\s*(dd|mm|yyyy|yy)\b/i);
    if (m) return {order: [m[1], m[3], m[4]].map(x => x.toLowerCase()), sep: m[2]};
    const v = String(el.value || '').match(/^(\d{1,4})([\/.\-])(\d{1,2})\2(\d{1,4})$/);
    if (v && v[1].length === 4) return {order: ['yyyy', 'mm', 'dd'], sep: v[2]};
    return null;
  }
  function formatDate(d, p) {
    const part = {yyyy: String(d.y), yy: String(d.y).slice(2), mm: two(d.mo), dd: two(d.d)};
    return p.order.map(x => part[x]).join(p.sep);
  }

  function segmentsOf(el) {
    const segs = [...el.querySelectorAll('[role=spinbutton],input:not([type=hidden]),[contenteditable=true]')].filter(visibleBox);
    return segs.length >= 2 ? segs : null;
  }

  function typeInto(seg, text) {
    if (seg.localName === 'input' || seg.localName === 'textarea') {
      setText(seg, text);
      return;
    }
    seg.focus({preventScroll: true});
    for (const ch of text) {
      for (const type of ['keydown', 'keypress', 'keyup']) {
        seg.dispatchEvent(new KeyboardEvent(type, {key: ch, code: /\d/.test(ch) ? 'Digit' + ch : 'Key' + ch.toUpperCase(), bubbles: true, cancelable: true}));
      }
      if (/\d/.test(ch)) seg.dispatchEvent(new InputEvent('input', {bubbles: true, inputType: 'insertText', data: ch}));
    }
  }

  function setTime(el, value) {
    const t = parseTime(value);
    if (!t) throw new Error(`Cannot read the time ${q(value)}. Use e.g. "6:30 PM" or "18:30".`);
    if (el.localName === 'input' && el.type === 'time') {
      nativeSetValue(el, `${two(t.h24)}:${two(t.min)}`);
      return;
    }
    const segs = segmentsOf(el);
    if (!segs) throw new Error(`${describe(el)} is not a time field I can fill (no hour/minute segments).`);
    const by = re => segs.find(s => re.test(`${s.getAttribute('aria-label') || ''} ${s.getAttribute('placeholder') || ''}`));
    const hour = by(/hour|\bhh\b/i) || segs[0];
    const minute = by(/minute|\bmm\b/i) || segs[1];
    const period = by(/am|pm|period|meridiem/i) || (segs.length > 2 ? segs[2] : null);
    const twelve = Boolean(period);
    typeInto(hour, two(twelve ? t.h12 : t.h24));
    typeInto(minute, two(t.min));
    if (period) typeInto(period, t.ap);
  }

  function setDate(el, value) {
    const d = parseDate(value);
    if (el.localName === 'input' && el.type === 'date') {
      if (!d) throw new Error(`Cannot read the date ${q(value)}. Use YYYY-MM-DD.`);
      nativeSetValue(el, `${d.y}-${two(d.mo)}-${two(d.d)}`);
      return;
    }
    const pat = d && datePattern(el);
    const text = d && pat ? formatDate(d, pat) : String(value);
    setText(el, text);
  }

  const isTimeField = (el, name) =>
    (el.localName === 'input' && el.type === 'time') || (!el.matches?.('input,textarea,select') && /\btime\b/i.test(name) && segmentsOf(el));
  const isDateField = (el, name) =>
    (el.localName === 'input' && el.type === 'date') ||
    (el.localName === 'input' && /\bdate\b/i.test(`${name} ${el.getAttribute('placeholder') || ''}`) && !el.type?.match(/checkbox|radio/));

  async function setOne(hit, value) {
    const el = hit.it.el;
    const kind = kindOf(el) || hit.kind;
    const name = hit.it.name || nameOf(el, kind);
    if (isSensitive(el, name) && kind !== 'checkbox') {
      throw Object.assign(new Error('sensitive field: leave it for the user (ask_user)'), {sensitive: true});
    }
    const prev = prevOf(el);
    if (isTimeField(el, name)) setTime(el, value);
    else if (isDateField(el, name)) setDate(el, value);
    else await fill(el, value);
    return {prev};
  }

  async function setFields(fields, hints, typed) {
    const entries = Array.isArray(fields) ? fields.map(f => [f.label, f.value]) : Object.entries(fields || {});
    if (!entries.length) throw new Error('set needs "fields": {"Label": value, ...}.');
    const results = [];
    const undoSteps = [];
    const learn = [];
    const cache = {items: null, fresh: false};
    let trusted = null;
    for (const [label, value] of entries) {
      const found = findField(label, hints?.[label], cache);
      if (found.error) {
        results.push({label, ok: false, err: found.error});
        continue;
      }
      const {hit} = found;
      try {
        // typed: focus and select the field here; the background then types the value
        // with real keyboard input and presses Tab (for fields that ignore scripted input).
        let inner = hit.it.el;
        if (typed && !kindOf(inner) && inner.querySelector) inner = inner.querySelector('input:not([type=hidden]),textarea,[contenteditable]') || inner;
        if (typed && (inner instanceof HTMLInputElement || inner instanceof HTMLTextAreaElement || inner.isContentEditable) && !['checkbox', 'radio', 'file'].includes(inner.type)) {
          const nm = hit.it.name || nameOf(inner, kindOf(inner) || hit.kind);
          if (isSensitive(inner, nm)) throw Object.assign(new Error('sensitive field: leave it for the user (ask_user)'), {sensitive: true});
          if (inner.disabled || inner.readOnly) throw new Error(`${describe(inner)} is ${inner.disabled ? 'disabled' : 'read-only'}.`);
          const prev = prevOf(inner);
          if (!inViewport(inner)) inner.scrollIntoView({block: 'center', behavior: 'instant'});
          highlight(inner);
          inner.focus({preventScroll: true});
          try {
            inner.select();
          } catch {
            const r = document.createRange();
            r.selectNodeContents(inner);
            getSelection().removeAllRanges();
            getSelection().addRange(r);
          }
          const text = String(value ?? '');
          trusted = [text ? {type: 'insertText', text} : {type: 'key', key: 'Delete'}, {type: 'key', key: 'Tab'}];
          const ref = refOf(inner);
          results.push({label, ok: true, ref, kind: hit.kind, typed: true, ...(hit.s < 100 ? {healed: true, used: hit.it.name || nameOf(hit.it.el, hit.kind)} : {})});
          if (prev !== undefined && String(prev) !== text) undoSteps.push({do: 'fill', ref, value: prev});
          break;
        }
        const {prev} = await setOne(hit, value);
        const ref = refOf(hit.it.el);
        const used = hit.it.name || nameOf(hit.it.el, hit.kind);
        results.push({label, ok: true, ref, kind: hit.kind, ...(hit.s < 100 ? {healed: true, used} : {})});
        const sel = locatorFor(hit.it.el);
        if (sel && sel !== hints?.[label]) learn.push({label, sel});
        if (prev !== undefined && String(prev) !== String(value)) undoSteps.push({do: 'fill', ref, value: prev});
      } catch (e) {
        results.push({label, ok: false, sensitive: Boolean(e.sensitive), err: String(e.message || e)});
      }
    }
    return {results, undoSteps, learn, trusted};
  }

  // Saved value + error of a field after the page has reacted.
  function fieldState(ref) {
    const el = elOf(ref);
    if (!el) return {gone: true};
    const kind = kindOf(el) || 'group';
    let value;
    if (kind === 'group' || (!kindOf(el) && el.querySelector)) {
      const segs = segmentsOf(el);
      value = segs ? segs.map(s => ('value' in s && s.localName !== 'div' ? s.value : '') || clean(s.innerText || s.textContent, 10)).join(':').replace(/:([AP]M?)$/i, ' $1') : clean(el.innerText, 60);
    } else {
      value = el.getAttribute('role') === 'radiogroup' ? clean(([...el.querySelectorAll('[role=radio]')].find(isChecked)?.innerText) || '', 60) : valueOf(el, kind);
    }
    let err = errorOf(el);
    if (!err && el.parentElement) err = errorOf(el.parentElement) || '';
    return {value: value ?? '', err};
  }

  const KEYS = {
    Enter: [13, 'Enter'], Tab: [9, 'Tab'], Escape: [27, 'Escape'], Esc: [27, 'Escape'], Backspace: [8, 'Backspace'],
    Delete: [46, 'Delete'], ArrowUp: [38, 'ArrowUp'], ArrowDown: [40, 'ArrowDown'], ArrowLeft: [37, 'ArrowLeft'],
    ArrowRight: [39, 'ArrowRight'], Home: [36, 'Home'], End: [35, 'End'], PageUp: [33, 'PageUp'], PageDown: [34, 'PageDown'],
    Space: [32, 'Space', ' '], ' ': [32, 'Space', ' '],
  };
  function parseKey(combo) {
    const parts = combo.split('+');
    const key = parts.pop();
    const mods = parts.map(p => p.toLowerCase());
    let keyCode, code, k;
    if (KEYS[key]) [keyCode, code, k = KEYS[key][1] === 'Space' ? ' ' : KEYS[key][1]] = KEYS[key];
    else if (key.length === 1) {
      k = key;
      keyCode = key.toUpperCase().charCodeAt(0);
      code = /[a-z]/i.test(key) ? 'Key' + key.toUpperCase() : /\d/.test(key) ? 'Digit' + key : '';
    } else {
      k = key;
      keyCode = 0;
      code = key;
    }
    return {
      key: k, code, keyCode,
      ctrlKey: mods.includes('control') || mods.includes('ctrl'), shiftKey: mods.includes('shift'),
      altKey: mods.includes('alt'), metaKey: mods.includes('meta') || mods.includes('cmd'),
    };
  }

  function focusables() {
    return [...document.querySelectorAll('a[href],button,input,select,textarea,[tabindex],[contenteditable]')].filter(
      e => e.tabIndex >= 0 && !e.disabled && visibleBox(e),
    );
  }

  function press(el, combo) {
    const t = el || document.activeElement || document.body;
    if (el) el.focus({preventScroll: true});
    const k = parseKey(combo);
    const init = {...k, which: k.keyCode, bubbles: true, cancelable: true, composed: true, view: window};
    const notPrevented = t.dispatchEvent(new KeyboardEvent('keydown', init));
    if (k.key.length === 1 && !k.ctrlKey && !k.metaKey) t.dispatchEvent(new KeyboardEvent('keypress', {...init, charCode: k.key.charCodeAt(0)}));
    if (notPrevented) {
      if (k.key === 'Enter' && t.localName === 'input' && t.form) t.form.requestSubmit();
      else if (k.key === 'Enter' && (t.localName === 'button' || t.localName === 'a')) t.click();
      else if (k.key === ' ' && (t.localName === 'button' || /checkbox|radio/.test(t.type || ''))) t.click();
      else if (k.key === 'Tab') {
        const f = focusables();
        const i = f.indexOf(t);
        const next = f[(i + (k.shiftKey ? -1 : 1) + f.length) % f.length];
        next?.focus();
      } else if (k.key === 'a' && (k.ctrlKey || k.metaKey)) document.execCommand('selectAll');
      else if (k.key.length === 1 && !k.ctrlKey && !k.metaKey && (t.isContentEditable || 'value' in t)) document.execCommand('insertText', false, k.key);
      else if (k.key === 'Backspace') document.execCommand('delete');
    }
    t.dispatchEvent(new KeyboardEvent('keyup', init));
    return `pressed ${combo}${el ? ' on ' + describe(el) : ''}`;
  }

  function hover(el) {
    const {x, y} = center(el);
    const base = {bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y, view: window};
    for (const [T, type] of [[PointerEvent, 'pointerover'], [PointerEvent, 'pointerenter'], [MouseEvent, 'mouseover'], [MouseEvent, 'mouseenter'], [PointerEvent, 'pointermove'], [MouseEvent, 'mousemove']]) {
      el.dispatchEvent(new T(type, {...base, bubbles: !type.endsWith('enter')}));
    }
    return `hovered ${describe(el)}`;
  }

  function b64ToBytes(b64) {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  function upload(el, files) {
    let input = el.localName === 'input' && el.type === 'file' ? el : el.control?.type === 'file' ? el.control : el.querySelector?.('input[type=file]');
    for (let p = el.parentElement, i = 0; !input && p && i < 4; p = p.parentElement, i++) input = p.querySelector('input[type=file]');
    const dt = new DataTransfer();
    for (const f of files) dt.items.add(new File([b64ToBytes(f.b64)], f.name, {type: f.mime}));
    if (input) {
      input.files = dt.files;
      input.dispatchEvent(new Event('input', {bubbles: true, composed: true}));
      input.dispatchEvent(new Event('change', {bubbles: true}));
      return `attached ${files.map(f => f.name).join(', ')} to ${describe(input)}`;
    }
    const {x, y} = center(el);
    for (const type of ['dragenter', 'dragover', 'drop']) {
      el.dispatchEvent(new DragEvent(type, {bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y, dataTransfer: dt}));
    }
    return `dropped ${files.map(f => f.name).join(', ')} on ${describe(el)}`;
  }

  // ---------------------------------------------------- change tracking --
  let baselineMap = null;
  let baselineMsgs = [];
  let baselineModal = null;
  function snapshotMap() {
    const m = new Map();
    for (const it of allItems()) if (it.ref) m.set(it.ref, it.line);
    return m;
  }

  // --------------------------------------------------------------- API --
  let sweepState = null;
  const api = {
    ...tableApi,
    ping: () => true,
    quietFor: () => Math.round(performance.now() - lastMutation),
    settleInfo: () => ({quiet: Math.round(performance.now() - lastMutation), mut: mutN}),
    vis: () => ({state: document.visibilityState, focus: document.hasFocus()}),
    fieldStates: ({refs = []} = {}) => refs.map(fieldState),
    // The whole page as one structured view: summary, errors, dialogs, then every
    // field and button grouped by section, with value and error state.
    form({max = 400} = {}) {
      try {
        const res = collect({scope: 'all', rich: true});
        const lines = res.items.filter(i => i.line).map(i => i.line);
        const fieldRe = /^\S+ (button|link|tab|menuitem|option|treeitem|table)\b/;
        const fields = lines.filter(l => !fieldRe.test(l));
        const buttons = lines.length - fields.length;
        const errors = [];
        for (const l of lines) {
          const m = l.match(/^(\S+) \S+ "([^"]*)".* ⚠ "([^"]*)"/);
          if (m) errors.push(`${m[1]} "${m[2]}": ${m[3]}`);
        }
        const emptyReq = fields.filter(l => / \* = ""/.test(l)).map(l => (l.match(/^(\S+) \S+ "([^"]*)"/) || [])[0]).filter(Boolean);
        const dialogs = [...document.querySelectorAll(MODAL_SEL)].filter(visibleBox).map(d => sectionLabel(d));
        const head = [`Form view: ${fields.length} fields, ${buttons} buttons/links${errors.length ? `, ${errors.length} with errors` : ''}${emptyReq.length ? `, ${emptyReq.length} required still empty` : ''}.`];
        if (dialogs.length) head.push(`Open: ${dialogs.join(' ')}`);
        if (errors.length) head.push('Errors:', ...errors.map(e => '  ' + e));
        if (emptyReq.length) head.push(`Required and empty: ${emptyReq.map(x => x.replace(/^\S+ /, '')).join('; ')}`);
        return {text: head.join('\n') + '\n\n' + render({items: res.items, note: res.note, outside: 0}, max), count: res.items.length, url: location.href};
      } catch (e) {
        return {error: e.message};
      }
    },
    // Scroll the page's main scroll container so lazily drawn sections render.
    // Driven step by step from the background script (no timers here).
    sweep({mode} = {}) {
      if (mode === 'init') {
        let best = null;
        let score = 0;
        const se = document.scrollingElement;
        if (se && se.scrollHeight > innerHeight + 40) {
          best = se;
          score = se.scrollHeight - innerHeight;
        }
        for (const el of document.body ? document.body.querySelectorAll('*') : []) {
          if (el.scrollHeight <= el.clientHeight + 40 || el.clientHeight < 150) continue;
          const oy = getComputedStyle(el).overflowY;
          if (oy !== 'auto' && oy !== 'scroll' && oy !== 'overlay') continue;
          if (!visibleBox(el)) continue;
          const sc = el.scrollHeight - el.clientHeight;
          if (sc > score) {
            best = el;
            score = sc;
          }
        }
        if (!best) return {max: 0};
        sweepState = {el: best, start: best.scrollTop};
        best.scrollTop = 0;
        return {max: score, h: best.scrollHeight, client: best === se ? innerHeight : best.clientHeight};
      }
      const st = sweepState;
      if (!st) return {max: 0};
      if (mode === 'step') {
        const ch = st.el === document.scrollingElement ? innerHeight : st.el.clientHeight;
        const mut = mutN;
        st.el.scrollTop += Math.max(100, Math.round(ch * 0.85));
        const max = st.el.scrollHeight - ch;
        return {top: st.el.scrollTop, h: st.el.scrollHeight, atEnd: st.el.scrollTop >= max - 2, mut};
      }
      st.el.scrollTop = st.start;
      sweepState = null;
      return {restored: true};
    },
    look({scope, max} = {}) {
      try {
        const res = collect({scope});
        return {text: render(res, max ?? 150), count: res.items.length, url: location.href};
      } catch (e) {
        return {error: e.message};
      }
    },
    baseline() {
      baselineMap = snapshotMap();
      baselineMsgs = messages();
      baselineModal = topModal();
      return true;
    },
    diff({touched = []} = {}) {
      const now = snapshotMap();
      const before = baselineMap || new Map();
      const added = [];
      const changed = [];
      for (const [ref, line] of now) {
        if (!before.has(ref)) added.push(line);
        else if (before.get(ref) !== line && (!touched.includes(ref) || /⚠/.test(line))) changed.push(line);
      }
      let gone = 0;
      for (const ref of before.keys()) if (!now.has(ref)) gone++;
      const msgs = messages().filter(m => !baselineMsgs.includes(m));
      const modal = topModal();
      let dialog = '';
      if (modal && modal !== baselineModal) dialog = `Modal ${sectionLabel(modal)} opened. Only its elements matter until it closes.`;
      else if (!modal && baselineModal) dialog = 'The modal dialog closed.';
      baselineMap = now;
      baselineMsgs = messages();
      baselineModal = modal;
      return {added, changed, gone, msgs, dialog, total: now.size};
    },
    read({scope, maxChars = 6000, offset = 0} = {}) {
      try {
        let root;
        if (!scope || scope === 'main') root = topModal() || document.querySelector('main,[role=main]') || document.body;
        else if (scope === 'all') root = document.body;
        else root = /^e\d+$/.test(scope) ? elOf(scope) : safeQuery(scope);
        if (!root) return {error: `Scope ${q(scope)} not found.`};
        const text = (root.innerText || '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
        const part = text.slice(offset, offset + maxChars);
        const more = text.length > offset + maxChars ? `\n… (${text.length - offset - maxChars} more chars; read with offset ${offset + maxChars})` : '';
        return {text: part + more};
      } catch (e) {
        return {error: e.message};
      }
    },
    find({query}) {
      const w = norm(query);
      const lines = [];
      for (const it of allItems()) {
        if (it.line.toLowerCase().includes(w)) lines.push(it.line);
        if (lines.length >= 15) break;
      }
      const texts = [];
      const tw = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      let t;
      const seen = new Set();
      while ((t = tw.nextNode()) && texts.length < 10) {
        const v = t.nodeValue;
        const i = v.toLowerCase().indexOf(w);
        if (i < 0) continue;
        const p = t.parentElement;
        if (!p || SKIP_TAGS.has(p.localName) || !visibleBox(p)) continue;
        const snip = clean(v.slice(Math.max(0, i - 50), i + w.length + 60), 140);
        if (seen.has(snip)) continue;
        seen.add(snip);
        const host = p.closest('a,button,label,[role],[tabindex]');
        texts.push(`text ${q(snip)} (in ${refOf(host || p)}${host ? ' ' + describe(host) : ''})`);
      }
      if (!lines.length && !texts.length) return {text: `Nothing matches ${q(query)} on this page.`};
      return {text: [...lines, ...texts].join('\n')};
    },
    check(s) {
      const body = norm(document.body?.innerText || '');
      if (s.until) return body.includes(norm(s.until)) || [...document.querySelectorAll('input,textarea')].some(i => norm(i.value).includes(norm(s.until)));
      if (s.gone) return !body.includes(norm(s.gone));
      if (s.selector) {
        const el = safeQuery(s.selector);
        return Boolean(el && visibleBox(el));
      }
      if (s.ref) return Boolean(elOf(s.ref));
      return true;
    },
    async step(s) {
      const mut = mutN;
      learnNote = null;
      hintUsed = false;
      optionsSeen = [];
      const r = await api.runStep(s);
      r.mut = mut;
      if (optionsSeen.length) r.optionsSeen = optionsSeen;
      if (r.ok && learnNote) r.learn = learnNote;
      if (hintUsed) r.fast = true;
      return r;
    },
    async runStep(s) {
      try {
        const el = target(s);
        const need = () => {
          if (!el) throw new Error(`Step "${s.do}" needs ref, text or selector.`);
          return el;
        };
        switch (s.do) {
          case 'click': {
            const e = need();
            if (s.trusted) {
              highlight(e);
              return {ok: true, trusted: {type: 'click', ...center(e)}, msg: `clicked ${describe(e)} (trusted)`, ref: refOf(e)};
            }
            const note = click(e);
            return {ok: true, msg: `clicked ${describe(e)}${note}`, ref: refOf(e)};
          }
          case 'fill': {
            const e = need();
            const prev = prevOf(e);
            if (s.trusted && kindOf(e) !== 'select') {
              const name = nameOf(e, kindOf(e));
              if (isSensitive(e, name)) throw Object.assign(new Error(`${describe(e)} is a sensitive field. Leave it for the user: use ask_user.`), {sensitive: true});
              setText(e, '', {blur: false});
              return {ok: true, trusted: {type: 'insertText', text: String(s.value ?? '')}, msg: `filled ${describe(e)} (trusted)`, ref: refOf(e)};
            }
            return {ok: true, msg: await fill(e, s.value), ref: refOf(e), prev};
          }
          case 'set': {
            const {results, undoSteps, learn, trusted} = await setFields(s.fields, s.hints, s.typed);
            const bad = results.filter(r => !r.ok && !r.sensitive);
            return {
              ok: bad.length === 0,
              sensitive: bad.length === 0 && results.some(r => r.sensitive),
              msg: `set ${results.filter(r => r.ok).length} of ${results.length} fields`,
              set: results,
              undoSteps,
              learnFields: learn,
              ...(trusted ? {trusted} : {}),
            };
          }
          case 'check':
          case 'uncheck': {
            const prev = isChecked(need());
            return {ok: true, msg: await setChecked(el, s.do === 'check'), ref: refOf(el), prev};
          }
          case 'press':
            if (!s.key) throw new Error('press needs "key".');
            if (s.trusted) {
              el?.focus();
              return {ok: true, trusted: {type: 'key', key: s.key}, msg: `pressed ${s.key} (trusted)`};
            }
            return {ok: true, msg: press(el, s.key)};
          case 'hover':
            return {ok: true, msg: hover(need())};
          case 'focus':
            need().focus();
            return {ok: true, msg: `focused ${describe(el)}`};
          case 'scroll':
            if (el && !s.amount) {
              el.scrollIntoView({block: 'center', behavior: 'instant'});
              return {ok: true, msg: `scrolled to ${describe(el)}`};
            }
            (el || document.scrollingElement || document.documentElement).scrollBy(0, s.amount ?? Math.round(innerHeight * 0.8));
            return {ok: true, msg: `scrolled ${s.amount ?? 'one screen'}`};
          case 'upload':
            return {ok: true, msg: upload(need(), s.files || [])};
          default:
            throw new Error(`Unknown step ${q(s.do)}.`);
        }
      } catch (e) {
        return {ok: false, msg: e.message, sensitive: Boolean(e.sensitive)};
      }
    },
  };

  Object.defineProperty(globalThis, '__wp', {value: api, configurable: false});
})();
