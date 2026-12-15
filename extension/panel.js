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

function render(s) {
  currentState = s;
  const sessions = s.sessions || [];
  let active = sessions.find(x => x.port === s.selectedPort) || sessions[0];
  if (active && !active.ask) {
    const needing = sessions.find(x => x.ask);
    if (needing) active = needing;
  }
  activeSession = active;

  const conn = active?.conn || 'disconnected';
  const connectedCount = sessions.filter(x => x.conn === 'connected').length;
  $('conn').textContent =
    conn === 'connected'
      ? connectedCount > 1
        ? `connected to ${connectedCount} agents`
        : `connected to ${active.agent} :${active.port}`
      : CONN_TEXT[conn] || conn;
  $('dot').className = 'dot ' + (conn === 'connected' ? 'connected' : conn === 'connecting' ? 'connecting' : conn === 'badcode' ? 'bad' : '');
  $('pairing').hidden = !(conn === 'unpaired' || conn === 'badcode');
  $('pairError').hidden = conn !== 'badcode';

  $('agents').hidden = sessions.length <= 1;
  if (sessions.length > 1) {
    $('agents').replaceChildren(
      ...sessions.map(x => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'agent-pill' + (x.port === active.port ? ' active' : '');
        const sw = document.createElement('span');
        sw.className = 'agent-swatch';
        sw.style.background = GROUP_HEX[x.groupColor] || '#f97316';
        const body = document.createElement('span');
        body.className = 'agent-body';
        const nm = document.createElement('div');
        nm.className = 'agent-name';
        nm.textContent = `${x.agent} :${x.port}`;
        const sub = document.createElement('div');
        sub.className = 'agent-sub';
        sub.textContent = x.conn !== 'connected' ? CONN_TEXT[x.conn] || x.conn : x.activity || 'Idle';
        body.append(nm, sub);
        btn.append(sw, body);
        const state = x.ask ? ['needs you', 'ask'] : x.paused ? ['paused', 'paused'] : x.conn !== 'connected' ? ['off', ''] : x.claudeHere ? ['working here', 'ok'] : null;
        if (state) {
          const badge = document.createElement('span');
          badge.className = 'badge ' + state[1];
          badge.textContent = state[0];
          btn.append(badge);
        }
        btn.addEventListener('click', () => port.postMessage({type: 'select', port: x.port}));
        return btn;
      }),
    );
  }

  const me = active?.self || s.label || s.browserName;
  const agent = active?.agent || 'Claude';
  $('name').textContent = me ? `Sidekick · ${me}` : 'Sidekick';
  $('ver').textContent = `v${chrome.runtime.getManifest().version}`;
  if (document.activeElement !== $('label')) $('label').value = s.label || '';
  if (document.activeElement !== $('ports')) $('ports').value = (s.configuredPorts || []).join(', ');

  const many = conn === 'connected' && (active.browsers?.length || 0) > 1;
  $('where').hidden = !many;
  if (many) {
    const others = active.browsers.filter(b => b !== me);
    $('where').className = 'where ' + (active.claudeHere ? 'here' : 'elsewhere');
    $('whereText').textContent = active.claudeHere
      ? `${agent} is working in this browser. Also connected: ${others.join(', ')}`
      : active.current
        ? `${agent} is working in ${active.current}, not here.`
        : `${agent} hasn't picked a browser yet (${active.browsers.join(', ')}).`;
    $('use').hidden = Boolean(active.claudeHere);
  }

  recState = s.rec || recState;
  $('recBadge').hidden = !recState.on;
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

  const activity = active?.activity || 'Idle';
  $('activity').textContent = paused ? `Paused - ${agent} will wait until you resume` : activity;
  $('activity').classList.toggle('busy', !paused && !/^Idle/.test(activity));

  $('ask').hidden = !active?.ask;
  $('askTitle').textContent = `${agent} needs you`;
  if (active?.ask && $('ask').dataset.id !== `${active.port}:${active.ask.id}`) {
    $('ask').dataset.id = `${active.port}:${active.ask.id}`;
    $('askMsg').textContent = active.ask.message;
    $('askReply').value = '';
    $('askReply').focus();
  }

  $('share').textContent = `Let ${agent} use this tab`;
  $('note').placeholder = `Tell ${agent} something… (Enter to send)`;
  const nNotes = active?.notes || 0;
  $('pending').textContent = nNotes ? `${nNotes} note${nNotes > 1 ? 's' : ''} waiting - ${agent} sees ${nNotes > 1 ? 'them' : 'it'} at its next step` : '';

  const st = active?.stats;
  const statsEl = $('stats');
  statsEl.hidden = !st?.calls;
  if (st?.calls) {
    const fmt = ms => (ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${ms}ms`);
    statsEl.textContent = `${st.calls} step${st.calls > 1 ? 's' : ''} · ${fmt(st.ms)} total · avg ${fmt(Math.round(st.ms / st.calls))}${st.err ? ` · ${st.err} failed` : ''}`;
  }

  const showTags = sessions.length > 1;
  const logKey = `${showTags}:${s.log.length}:${s.log[s.log.length - 1]?.t || 0}:${s.log.reduce((n, e) => n + (e.ms != null ? 1 : 0), 0)}`;
  if (logKey !== lastLogKey) {
    lastLogKey = logKey;
    const log = $('log');
    const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
    log.replaceChildren(
      ...s.log.map(e => {
        const div = document.createElement('div');
        div.className = 'entry ' + e.kind;
        div.dataset.t = String(e.t);
        const time = document.createElement('time');
        time.textContent = new Date(e.t).toLocaleTimeString([], {hour: '2-digit', minute: '2-digit', second: '2-digit'});
        const text = document.createElement('span');
        text.className = 'text';
        if (showTags && e.agent) {
          const tag = document.createElement('span');
          tag.className = 'tag';
          tag.textContent = `[${e.agent}:${e.port}]`;
          text.append(tag);
        }
        text.append(document.createTextNode((e.kind === 'you' ? 'You: ' : e.kind === 'ask' ? 'Needs you: ' : '') + e.text));
        div.append(time, text);
        if (e.ms != null) {
          const ms = document.createElement('span');
          ms.className = 'ms ' + (e.ok ? 'ok' : 'bad') + (e.ms > 6000 ? ' slow' : '');
          ms.textContent = e.ms >= 1000 ? `${(e.ms / 1000).toFixed(1)}s` : `${e.ms}ms`;
          div.append(ms);
        }
        return div;
      }),
    );
    if (atBottom) log.scrollTop = log.scrollHeight;
  }
}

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
