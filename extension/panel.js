const $ = id => document.getElementById(id);
let port;
let currentState = null;
let activeSession = null;
let lastLogKey = '';
let recState = {on: false, count: 0, sites: []};

const GROUP_HEX = {
  orange: '#f97316',
  blue: '#3b82f6',
  green: '#22c55e',
  purple: '#a855f7',
  cyan: '#06b6d4',
  pink: '#ec4899',
  yellow: '#eab308',
  red: '#ef4444',
};

function connectPort() {
  port = chrome.runtime.connect({name: 'panel'});
  port.onMessage.addListener(msg => {
    if (msg.type === 'state') render(msg.state);
    else if (msg.type === 'recLog') downloadRecording(msg);
    else if (msg.type === 'recSummary') showSummary(msg.text);
  });
  port.onDisconnect.addListener(() => setTimeout(connectPort, 500));
}
connectPort();

const CONN_TEXT = {
  connecting: 'connecting…',
  disconnected: 'agent not running',
  unpaired: 'not paired',
  badcode: 'pairing code rejected',
};

// Theme: Auto follows the browser; the pick is remembered.
function applyTheme(t) {
  const v = t === 'light' || t === 'dark' ? t : 'auto';
  if (v === 'auto') delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = v;
  for (const b of document.querySelectorAll('#theme button')) b.classList.toggle('on', b.dataset.theme === v);
}
chrome.storage.local.get('panelTheme').then(r => applyTheme(r.panelTheme));
$('theme').addEventListener('click', e => {
  const t = e.target.dataset?.theme;
  if (!t) return;
  applyTheme(t);
  chrome.storage.local.set({panelTheme: t});
});

let showAll = false;
let showUnused = false;
const RECENT = 6;
let say = null; // {text, mood, until}: a short-lived line, such as "Done" or "Got it"
function sayFor(text, mood, ms) {
  say = {text, mood, until: Date.now() + ms};
  setTimeout(() => currentState && render(currentState), ms + 50);
  if (currentState) render(currentState);
}
function setBot(mood, text) {
  $('botSvg').dataset.mood = mood;
  $('bot').className = 'bot m-' + mood;
  $('activity').textContent = text.length > 140 ? text.slice(0, 137) + '…' : text;
}
const wasBusy = new Map();
const fmtMs = ms => (ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${ms}ms`);

function render(s) {
  currentState = s;
  const sessions = s.sessions || [];
  const live = sessions.filter(x => x.conn === 'connected');
  const pool = live.length ? live : sessions;
  let active = pool.find(x => x.port === s.selectedPort) || pool[0];
  const needing = live.find(x => x.ask);
  if (active && !active.ask && needing) active = needing;
  activeSession = active;

  const conn = active?.conn || 'disconnected';
  const unpaired = conn === 'unpaired' || conn === 'badcode';
  document.body.classList.toggle('unpaired', unpaired);
  $('pairing').hidden = !unpaired;
  $('pairError').hidden = conn !== 'badcode';

  const agent = active?.agent || 'Claude';
  const me = active?.self || s.label || s.browserName;
  $('name').textContent = me ? `Sidekick · ${me}` : 'Sidekick';
  $('ver').textContent = `v${chrome.runtime.getManifest().version}`;
  $('conn').textContent =
    conn === 'connected'
      ? live.length > 1
        ? `Connected to ${live.length} agents`
        : `Connected to ${agent}`
      : CONN_TEXT[conn] || conn;
  $('dot').className = 'dot ' + (conn === 'connected' ? 'connected' : conn === 'connecting' ? 'connecting' : conn === 'badcode' ? 'bad' : '');
  if (document.activeElement !== $('label')) $('label').value = s.label || '';
  if (document.activeElement !== $('ports')) $('ports').value = (s.configuredPorts || []).join(', ');

  recState = s.rec || recState;
  $('recBadge').hidden = !recState.on;
  if (unpaired) {
    $('stats').hidden = true;
    setBot('idle', "Hi, I'm Sidekick. Paste the pairing code and I'll get to work.");
    return;
  }

  $('noagent').hidden = true;
  $('agents').hidden = live.length <= 1;
  if (live.length > 1) {
    // Agents that never did anything (old sessions left open) are folded away.
    const used = x => x.ask || x.port === active.port || x.stats?.calls > 0 || (x.activity && !/^(Idle|Paused)/.test(x.activity));
    const unused = live.filter(x => !used(x));
    const shownAgents = showUnused ? live : live.filter(used);
    const pausedN = live.filter(x => x.paused).length;
    $('agents').replaceChildren(
      ...shownAgents.map(x => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'agent-pill' + (x.port === active.port ? ' active' : '');
        const sw = document.createElement('span');
        sw.className = 'agent-swatch';
        sw.style.background = GROUP_HEX[x.groupColor] || '#f97316';
        const nm = document.createElement('span');
        nm.className = 'agent-name';
        nm.textContent = `${x.agent} :${x.port}`;
        btn.append(sw, nm);
        const state = x.ask ? ['needs you', 'ask'] : x.paused ? ['paused', 'paused'] : null;
        if (state) {
          const badge = document.createElement('span');
          badge.className = 'badge ' + state[1];
          badge.textContent = state[0];
          btn.append(badge);
        }
        btn.title = `${x.agent} on port ${x.port}`;
        btn.addEventListener('click', () => port.postMessage({type: 'select', port: x.port}));
        return btn;
      }),
      ...(unused.length
        ? [Object.assign(document.createElement('button'), {type: 'button', className: 'linkBtn inline', textContent: showUnused ? 'Hide unused' : `+${unused.length} unused`, onclick: () => ((showUnused = !showUnused), render(currentState))})]
        : []),
      ...(pausedN > 1
        ? [Object.assign(document.createElement('button'), {type: 'button', className: 'btn small', textContent: 'Resume all', onclick: () => live.filter(x => x.paused).forEach(x => port.postMessage({type: 'pause', port: x.port, paused: false}))})]
        : []),
    );
  }

  const many = conn === 'connected' && (active.browsers?.length || 0) > 1 && !active.claudeHere;
  $('where').hidden = !many;
  if (many) {
    $('whereText').textContent = active.current ? `${agent} is working in ${active.current}, not here.` : `${agent} hasn't picked a browser yet.`;
    $('use').hidden = false;
  }

  $('rec').classList.toggle('on', recState.on);
  $('recText').textContent = recState.on
    ? `Recording: ${recState.count} step${recState.count === 1 ? '' : 's'} on ${recState.sites.join(', ')}`
    : recState.count
      ? `Record my work: off (${recState.count} saved steps)`
      : 'Record my work: off';
  $('recToggle').textContent = recState.on ? 'Stop recording' : 'Record my work';
  $('recTools').hidden = !recState.count;
  if (document.activeElement !== $('recSites')) $('recSites').value = (recState.sites || []).join(', ');

  const paused = Boolean(active?.paused);
  $('pause').textContent = paused ? 'Resume' : 'Pause';
  $('pause').classList.toggle('on', paused);
  $('pause').hidden = conn !== 'connected';

  const activity = active?.activity || 'Idle';
  const busy = !paused && !/^Idle/.test(activity);
  const st0 = active?.stats;
  const key = active?.port;
  if (wasBusy.get(key) && !busy && !paused && st0?.calls && !active?.ask) {
    const lastBad = [...s.log].reverse().find(e => e.ms != null);
    if (lastBad && !lastBad.ok) say = {text: `That step failed: ${lastBad.text}`, mood: 'error', until: Date.now() + 15000};
    else say = {text: `Done. ${st0.calls} step${st0.calls > 1 ? 's' : ''}, ${fmtMs(st0.ms)}.`, mood: 'happy', until: Date.now() + 8000};
    setTimeout(() => currentState && render(currentState), say.until - Date.now() + 50);
  }
  wasBusy.set(key, busy);
  if (say && Date.now() >= say.until) say = null;
  if (active?.ask) setBot('ask', 'I need you for this one.');
  else if (paused) setBot('paused', `Paused. I'll wait until you press Resume.`);
  else if (!live.length) setBot('paused', conn === 'connecting' ? 'Connecting…' : "Nobody's here yet. Start Claude Code and I'll connect.");
  else if (busy) setBot('work', activity);
  else if (say) setBot(say.mood, say.text);
  else setBot('idle', `Ready when ${agent} is.`);

  $('ask').hidden = !active?.ask;
  $('askTitle').textContent = `${agent} needs you`;
  if (active?.ask && $('ask').dataset.id !== `${active.port}:${active.ask.id}`) {
    $('ask').dataset.id = `${active.port}:${active.ask.id}`;
    $('askMsg').textContent = active.ask.message;
    $('askReply').value = '';
    $('askReply').focus();
  }

  $('share').textContent = `Let ${agent} use this tab`;
  $('note').placeholder = `Tell ${agent} something…`;
  const nNotes = active?.notes || 0;
  $('pending').textContent = nNotes ? `${nNotes} note${nNotes > 1 ? 's' : ''} waiting. ${agent} sees ${nNotes > 1 ? 'them' : 'it'} at its next step.` : '';

  const st = active?.stats;
  const statsEl = $('stats');
  statsEl.hidden = !st?.calls;
  if (st?.calls) statsEl.textContent = `${st.calls} step${st.calls > 1 ? 's' : ''} · ${fmtMs(st.ms)} total${st.err ? ` · ${st.err} failed` : ''}`;

  const showTags = live.length > 1;
  const entries = s.log.filter(e => e.kind !== 'sys' || showAll);
  const shown = showAll ? entries : entries.slice(-RECENT);
  $('logMore').hidden = entries.length <= RECENT;
  $('logMore').textContent = showAll ? 'Show fewer' : `Show earlier steps (${entries.length - RECENT})`;
  const logKey = `${showTags}:${showAll}:${s.log.length}:${s.log[s.log.length - 1]?.t || 0}:${s.log.reduce((n, e) => n + (e.ms != null ? 1 : 0), 0)}`;
  if (logKey !== lastLogKey) {
    lastLogKey = logKey;
    const log = $('log');
    const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
    log.replaceChildren(
      ...shown.map(e => {
        const div = document.createElement('div');
        div.className = 'entry ' + e.kind;
        div.dataset.t = String(e.t);
        const time = document.createElement('time');
        time.textContent = new Date(e.t).toLocaleTimeString([], {hour: '2-digit', minute: '2-digit'});
        const text = document.createElement('span');
        text.className = 'text';
        if (showTags && e.agent) {
          const tag = document.createElement('span');
          tag.className = 'tag';
          tag.textContent = `${e.agent}:`;
          text.append(tag);
        }
        text.append(document.createTextNode((e.kind === 'you' ? 'You: ' : e.kind === 'ask' ? 'Needs you: ' : '') + e.text));
        div.append(time, text);
        if (e.ms != null) {
          const ms = document.createElement('span');
          ms.className = 'ms ' + (e.ok ? 'ok' : 'bad') + (e.ms > 6000 ? ' slow' : '');
          ms.textContent = fmtMs(e.ms);
          div.append(ms);
        }
        return div;
      }),
    );
    if (atBottom) log.scrollTop = log.scrollHeight;
  }
}
$('logMore').addEventListener('click', () => {
  showAll = !showAll;
  lastLogKey = '';
  if (currentState) render(currentState);
});

$('pause').addEventListener('click', () => port.postMessage({type: 'pause', port: activeSession?.port, paused: !activeSession?.paused}));

$('pairForm').addEventListener('submit', e => {
  e.preventDefault();
  const code = $('code').value.trim();
  if (code) port.postMessage({type: 'pair', code});
});

function sendNote() {
  const text = $('note').value.trim();
  if (!text) return;
  port.postMessage({type: 'note', port: activeSession?.port, text});
  $('note').value = '';
  sayFor(`Got it. I'll pass that to ${activeSession?.agent || 'Claude'}.`, 'happy', 4000);
}
$('noteForm').addEventListener('submit', e => {
  e.preventDefault();
  sendNote();
});
$('note').addEventListener('keydown', e => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    sendNote();
  }
});

$('askForm').addEventListener('submit', e => {
  e.preventDefault();
  if (!activeSession?.ask) return;
  port.postMessage({type: 'answer', port: activeSession.port, id: activeSession.ask.id, text: $('askReply').value.trim()});
});
$('askReply').addEventListener('keydown', e => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    $('askForm').requestSubmit();
  }
});

$('share').addEventListener('click', async () => {
  const win = await chrome.windows.getCurrent();
  port.postMessage({type: 'share', port: activeSession?.port, windowId: win.id});
});
$('clear').addEventListener('click', () => port.postMessage({type: 'clear'}));
$('use').addEventListener('click', () => port.postMessage({type: 'use', port: activeSession?.port}));
$('labelForm').addEventListener('submit', e => {
  e.preventDefault();
  port.postMessage({type: 'label', label: $('label').value});
  $('label').blur();
});
$('repairForm').addEventListener('submit', e => {
  e.preventDefault();
  const code = $('recode').value.trim();
  if (code) port.postMessage({type: 'pair', code});
  $('recode').value = '';
});
$('portsForm').addEventListener('submit', e => {
  e.preventDefault();
  port.postMessage({type: 'ports', ports: $('ports').value});
  $('ports').blur();
});
$('scanPorts').addEventListener('click', () => port.postMessage({type: 'scan'}));

// ---- Recorder (opt-in "Record my work") ----
function showSummary(text) {
  $('recSummaryText').textContent = text;
  $('recSummaryText').hidden = false;
}
function downloadRecording({events, person, summary}) {
  const safe = String(person || 'browser').replace(/[^\w-]+/g, '-').slice(0, 30);
  const blob = new Blob([JSON.stringify({person, saved: new Date().toISOString(), summary, events}, null, 2)], {type: 'application/json'});
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `sidekick-recording-${safe}-${new Date().toISOString().slice(0, 10)}.json`;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}
$('recToggle').addEventListener('click', () => {
  if (recState.on) return port.postMessage({type: 'recStop'});
  $('recConfirmText').textContent = `Sidekick will record your clicks and field entries on ${recState.sites.join(', ')} and save them on this PC. Passwords, card numbers, codes, personal fields, messages and lists are never recorded. Tell anyone who shares this computer.`;
  $('recConfirm').hidden = false;
});
$('recStart').addEventListener('click', () => {
  $('recConfirm').hidden = true;
  port.postMessage({type: 'recStart'});
});
$('recCancel').addEventListener('click', () => ($('recConfirm').hidden = true));
$('recSummary').addEventListener('click', () => {
  if (!$('recSummaryText').hidden) return ($('recSummaryText').hidden = true);
  port.postMessage({type: 'recSummary'});
});
$('recSave').addEventListener('click', () => port.postMessage({type: 'recExport'}));
$('recClear').addEventListener('click', () => port.postMessage({type: 'recClear'}));
$('recSitesForm').addEventListener('submit', e => {
  e.preventDefault();
  port.postMessage({type: 'recSites', sites: $('recSites').value});
  $('recSites').blur();
});
