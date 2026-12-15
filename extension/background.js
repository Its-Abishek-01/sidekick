// Sidekick background service worker.
// - Keeps isolated WebSocket connections to one or more local agent bridges.
// - Runs each agent's tool calls only against tabs in its own tab group.
// - Feeds the side panel (agents, status, log, notes, pause, "Needs you").

importScripts('metaads.js'); // Meta Ads vocabulary for the recorder (self.metaAds)
const VERSION = chrome.runtime.getManifest().version;
const DEFAULT_PORT = 17345;
const MAX_AUTO_PORT = 17354;
const GROUP_COLORS = ['orange', 'blue', 'green', 'purple', 'cyan', 'pink', 'yellow', 'red'];

// ------------------------------------------------------------------ state --

const sessions = new Map(); // port -> session
const state = {
  browserName: 'Browser', // detected: Chrome, Edge, Brave...
  label: '', // optional name the user gave this browser
  selectedPort: DEFAULT_PORT,
  configuredPorts: [], // explicit ports from Settings -> Ports
  log: [],
};
// Recorder ("Record my work"): opt-in, allowlisted sites, local log. See recorder.js.
const REC_DEFAULT_SITES = ['adsmanager.facebook.com', 'business.facebook.com'];
const REC_MAX = 5000;
const rec = {on: false, sites: [...REC_DEFAULT_SITES], events: [], saveTimer: null, ctx: {}};
let instanceId = null;
let savedSessionData = {};

function makeSession(port) {
  const saved = savedSessionData[port] || {};
  return {
    port,
    agent: saved.agent || 'Claude',
    groupTitle: saved.groupTitle || 'Claude',
    groupColor: saved.groupColor || 'orange',
    conn: 'disconnected', // disconnected | connecting | connected | unpaired | badcode
    ws: null,
    rejectedCode: null,
    backoff: 1000,
    retryTimer: null,
    paused: saved.paused ?? false,
    activity: 'Idle',
    notes: saved.notes ?? [], // undelivered notes from the user
    notesSent: 0,
    ask: null, // {id, message}
    askResolvers: new Map(),
    currentTabId: saved.currentTabId ?? null,
    openedTabs: [],
    seenDownloads: new Set(),
    claudeHere: null,
    current: null,
    browsers: [],
    self: '',
    queue: Promise.resolve(),
    everConnected: false,
  };
}

function getSession(port) {
  let s = sessions.get(port);
  if (!s) {
    s = makeSession(port);
    sessions.set(port, s);
  }
  return s;
}

async function detectBrowser() {
  const brands = (navigator.userAgentData?.brands || []).map(b => b.brand).join(' ');
  try {
    if (navigator.brave && (await navigator.brave.isBrave())) return 'Brave';
  } catch {}
  if (/Brave/i.test(brands)) return 'Brave';
  if (/Edge/i.test(brands) || /Edg\//.test(navigator.userAgent)) return 'Edge';
  if (/Opera/i.test(brands) || /OPR\//.test(navigator.userAgent)) return 'Opera';
  if (/Vivaldi/i.test(brands)) return 'Vivaldi';
  if (/Google Chrome/i.test(brands)) return 'Chrome';
  return 'Chromium';
}

const ready = Promise.all([
  chrome.storage.session.get(['sessionData', 'log', 'selectedPort', 'recOn']),
  chrome.storage.local.get(['instanceId', 'label', 'port', 'ports', 'recSites', 'recLog']),
  detectBrowser(),
]).then(([s, l, name]) => {
  savedSessionData = s.sessionData || {};
  state.log = s.log ?? [];
  state.browserName = name;
  state.label = l.label || '';
  state.configuredPorts = Array.isArray(l.ports) ? l.ports : [];
  state.selectedPort = s.selectedPort ?? l.port ?? state.configuredPorts[0] ?? DEFAULT_PORT;
  rec.on = Boolean(s.recOn); // session storage: recording is off again after a browser restart
  rec.sites = Array.isArray(l.recSites) && l.recSites.length ? l.recSites : [...REC_DEFAULT_SITES];
  rec.events = Array.isArray(l.recLog) ? l.recLog : [];
  instanceId = l.instanceId;
  if (!instanceId) {
    instanceId = crypto.randomUUID();
    chrome.storage.local.set({instanceId});
  }
});

function persist() {
  const sessionData = {};
  for (const [port, s] of sessions) {
    if (s.everConnected || s.currentTabId != null || s.notes.length || s.paused) {
      sessionData[port] = {
        agent: s.agent,
        groupTitle: s.groupTitle,
        groupColor: s.groupColor,
        paused: s.paused,
        notes: s.notes,
        currentTabId: s.currentTabId,
      };
    }
  }
  chrome.storage.session.set({sessionData, log: state.log, selectedPort: state.selectedPort});
}

function visibleSessions() {
  const list = [...sessions.values()].filter(
    s => s.conn === 'connected' || s.conn === 'unpaired' || s.conn === 'badcode' || s.everConnected || state.configuredPorts.includes(s.port),
  );
  if (list.length) return list.sort((a, b) => a.port - b.port);
  const first = sessions.get(state.selectedPort) || [...sessions.values()][0] || getSession(DEFAULT_PORT);
  return [first];
}

function updateBadge() {
  const list = [...sessions.values()];
  const text = list.some(s => s.ask) ? '!' : rec.on ? 'REC' : list.some(s => s.conn === 'connected') ? '' : list.some(s => s.conn === 'connecting') ? '' : '·';
  if (text === 'REC') chrome.action.setBadgeBackgroundColor({color: '#dc2626'});
  chrome.action.setBadgeText({text});
}

const panels = new Set();
let broadcastQueued = false;
function broadcast() {
  if (broadcastQueued) return;
  broadcastQueued = true;
  queueMicrotask(() => {
    broadcastQueued = false;
    const vis = visibleSessions();
    if (!vis.some(s => s.port === state.selectedPort) && vis.length) {
      state.selectedPort = vis[0].port;
    }
    const msg = {
      type: 'state',
      state: {
        browserName: state.browserName,
        label: state.label,
        selectedPort: state.selectedPort,
        configuredPorts: state.configuredPorts,
        rec: {on: rec.on, count: rec.events.length, sites: rec.sites},
        log: state.log,
        sessions: vis.map(s => ({
          port: s.port,
          agent: s.agent,
          groupTitle: s.groupTitle,
          groupColor: s.groupColor,
          conn: s.conn,
          paused: s.paused,
          activity: s.activity,
          stats: s.stats,
          notes: s.notes.length + s.notesSent,
          ask: s.ask,
          claudeHere: s.claudeHere,
          current: s.current,
          browsers: s.browsers,
          self: s.self,
        })),
      },
    };
    for (const p of panels) {
      try {
        p.postMessage(msg);
      } catch {}
    }
  });
}

function addLog(s, kind, text) {
  state.log.push({t: Date.now(), kind, text: String(text).slice(0, 400), port: s?.port, agent: s?.agent});
  if (state.log.length > 150) state.log.splice(0, state.log.length - 150);
  persist();
  broadcast();
}

function setActivity(s, text) {
  s.activity = text;
  broadcast();
}

function setConn(s, c) {
  if (s.conn === c) return;
  s.conn = c;
  updateBadge();
  broadcast();
}

async function assignGroup(s, newAgent) {
  const base = String(newAgent || 'Claude').trim() || 'Claude';
  s.agent = base;
  const others = [...sessions.values()].filter(x => x !== s && (x.conn === 'connected' || x.everConnected));
  const usedTitles = new Set(others.map(x => x.groupTitle));
  const nextTitle = usedTitles.has(base) ? `${base} :${s.port}` : base;
  const usedColors = new Set(others.map(x => x.groupColor));
  const nextColor =
    nextTitle === 'Claude' && !usedColors.has('orange')
      ? 'orange'
      : GROUP_COLORS.find(c => !usedColors.has(c) && (c !== 'orange' || nextTitle === 'Claude')) ||
        GROUP_COLORS.find(c => !usedColors.has(c)) ||
        GROUP_COLORS[others.length % GROUP_COLORS.length];

  const oldTitle = s.groupTitle;
  const oldColor = s.groupColor;
  s.groupTitle = nextTitle;
  s.groupColor = nextColor;
  persist();
  broadcast();

  if (oldTitle && (oldTitle !== nextTitle || oldColor !== nextColor) && !usedTitles.has(oldTitle)) {
    const groups = await chrome.tabGroups.query({title: oldTitle}).catch(() => []);
    for (const g of groups) {
      await chrome.tabGroups.update(g.id, {title: nextTitle, color: nextColor}).catch(() => {});
    }
  }
}

// ------------------------------------------------------------- connection --

async function desiredPorts(scanAll = false) {
  const {port, ports} = await chrome.storage.local.get(['port', 'ports']);
  state.configuredPorts = Array.isArray(ports) ? ports.filter(n => n > 0 && n <= 65535) : [];
  if (state.configuredPorts.length) {
    const set = new Set(state.configuredPorts);
    if (set.has(DEFAULT_PORT)) {
      if (scanAll) {
        for (let p = DEFAULT_PORT; p <= MAX_AUTO_PORT; p++) set.add(p);
      } else {
        for (const s of sessions.values()) {
          if (s.port >= DEFAULT_PORT && s.port <= MAX_AUTO_PORT && (s.conn === 'connected' || s.everConnected)) set.add(s.port);
        }
        if (sessions.get(DEFAULT_PORT)?.conn === 'connected') {
          const maxConn = Math.max(DEFAULT_PORT, ...[...sessions.values()].filter(s => s.conn === 'connected' && s.port <= MAX_AUTO_PORT).map(s => s.port));
          if (maxConn < MAX_AUTO_PORT) set.add(maxConn + 1);
        }
      }
    }
    return [...set];
  }
  // Explicit non-auto single port (e.g. test/e2e.mjs and test/multi.mjs): no extra probes.
  if (port && (port < DEFAULT_PORT || port > MAX_AUTO_PORT)) {
    return [port];
  }
  const base = port || DEFAULT_PORT;
  const set = new Set([base]);
  for (const s of sessions.values()) {
    if (s.port >= DEFAULT_PORT && s.port <= MAX_AUTO_PORT && (s.conn === 'connected' || s.everConnected)) set.add(s.port);
  }
  if (scanAll) {
    for (let p = DEFAULT_PORT; p <= MAX_AUTO_PORT; p++) set.add(p);
  } else if (sessions.get(base)?.conn === 'connected') {
    const maxConn = Math.max(base, ...[...sessions.values()].filter(s => s.conn === 'connected' && s.port <= MAX_AUTO_PORT).map(s => s.port));
    if (maxConn < MAX_AUTO_PORT) set.add(maxConn + 1);
  }
  return [...set];
}

async function connectAll(scanAll = false) {
  await ready;
  const list = await desiredPorts(scanAll);
  for (const p of list) connectPort(p, scanAll);
}

async function connectPort(port, isProbe = false) {
  const s = getSession(port);
  if (s.ws && (s.ws.readyState === WebSocket.CONNECTING || s.ws.readyState === WebSocket.OPEN)) return;
  clearTimeout(s.retryTimer);
  const {code} = await chrome.storage.local.get(['code']);
  if (!code) {
    setConn(s, 'unpaired');
    return;
  }
  if (code === s.rejectedCode) {
    setConn(s, 'badcode');
    return;
  }
  let sock;
  try {
    sock = new WebSocket(`ws://127.0.0.1:${port}`);
  } catch {
    return scheduleRetry(s);
  }
  s.ws = sock;
  if (s.conn !== 'connected' && s.everConnected) setConn(s, 'connecting');
  sock.onopen = async () => {
    await ready;
    const win = await chrome.windows.getLastFocused().catch(() => null);
    sock.send(
      JSON.stringify({
        type: 'hello',
        code,
        version: VERSION,
        instanceId,
        name: state.browserName,
        label: state.label,
        focused: Boolean(win?.focused),
        notes: s.notes.map(n => n.text),
        running: [...(s.running || [])],
      }),
    );
  };
  sock.onmessage = async e => {
    let msg;
    try {
      msg = JSON.parse(e.data);
    } catch {
      return;
    }
    if (msg.type === 'welcome') {
      s.backoff = 1000;
      s.everConnected = true;
      s.notesSent += s.notes.length;
      s.notes = [];
      await assignGroup(s, msg.agent || s.agent);
      if (sessions.get(state.selectedPort)?.conn !== 'connected') state.selectedPort = s.port;
      setConn(s, 'connected');
      addLog(s, 'sys', `${s.agent} connected (:${s.port})`);
      for (const m of s.unsent?.values() || []) send(s, m);
      s.unsent?.clear();
      // Probe the next port right away in case another agent is waiting.
      connectAll(false);
    } else if (msg.type === 'agent') {
      await assignGroup(s, msg.agent);
    } else if (msg.type === 'state') {
      const wasHere = s.claudeHere;
      Object.assign(s, {paused: msg.paused, claudeHere: msg.active, current: msg.current, browsers: msg.browsers, self: msg.self});
      if (wasHere !== msg.active && msg.browsers.length > 1) {
        addLog(s, 'sys', msg.active ? `${s.agent} is now working in this browser` : msg.current ? `${s.agent} is now working in ${msg.current}` : 'No browser chosen yet');
      }
      persist();
      broadcast();
    } else if (msg.type === 'notesDelivered') {
      if (s.notesSent) addLog(s, 'sys', `Your note was delivered to ${s.agent}`);
      s.notesSent = 0;
      broadcast();
    } else if (msg.type === 'unpaired') {
      s.rejectedCode = code;
      s.everConnected = true;
      setConn(s, 'badcode');
      addLog(s, 'err', 'Pairing code was rejected. Enter the current code from the agent.');
    } else if (msg.type === 'call') {
      handleCall(s, msg);
    }
  };
  sock.onclose = () => {
    if (s.ws !== sock) return;
    s.ws = null;
    s.claudeHere = null;
    s.browsers = [];
    if (s.conn === 'connected') addLog(s, 'sys', `${s.agent} disconnected (:${s.port})`);
    if (!s.everConnected && !state.configuredPorts.includes(port) && port !== DEFAULT_PORT && isProbe) {
      sessions.delete(port);
      updateBadge();
      broadcast();
      return;
    }
    if (s.conn !== 'badcode' && s.conn !== 'unpaired') setConn(s, 'disconnected');
    scheduleRetry(s);
  };
  sock.onerror = () => {};
}

function scheduleRetry(s) {
  clearTimeout(s.retryTimer);
  s.retryTimer = setTimeout(async () => {
    const active = await desiredPorts(false);
    if (active.includes(s.port)) connectPort(s.port);
    else if (!s.everConnected) sessions.delete(s.port);
  }, s.backoff);
  s.backoff = Math.min(s.backoff * 1.5, 5000);
}

// Keep the service worker alive while Chrome is open so agents can connect quickly.
setInterval(() => {
  chrome.runtime.getPlatformInfo();
  for (const s of sessions.values()) {
    if (s.ws?.readyState === WebSocket.OPEN) s.ws.send('{"type":"ping"}');
  }
}, 20_000);
// Look for a newly started agent every few seconds (base port + the next free
// one); the alarm below still scans the whole range every 30 s.
setInterval(() => connectAll(false), 4000);
chrome.alarms.create('wake', {periodInMinutes: 0.5});
chrome.alarms.onAlarm.addListener(() => connectAll(true));
chrome.runtime.onStartup.addListener(() => connectAll(true));
chrome.runtime.onInstalled.addListener(() => {
  chrome.sidePanel.setPanelBehavior({openPanelOnActionClick: true}).catch(() => {});
  connectAll(true);
});
chrome.action.setBadgeBackgroundColor({color: '#f97316'});
ready.then(() => connectAll(true));

// Tell connected bridges which browser the user is using right now.
chrome.windows.onFocusChanged.addListener(id => {
  if (id === chrome.windows.WINDOW_ID_NONE) return;
  for (const s of sessions.values()) send(s, {type: 'focus'});
});

function send(s, obj) {
  if (s?.ws?.readyState === WebSocket.OPEN) s.ws.send(JSON.stringify(obj));
}

// ------------------------------------------------------------ call routing --

function handleCall(s, msg) {
  // One call at a time per agent, in order.
  s.queue = s.queue.then(() => runCall(s, msg)).catch(() => {});
}

async function runCall(s, {id, method, params}) {
  await ready;
  let result;
  const t0 = Date.now();
  (s.running ||= new Set()).add(id);
  try {
    const fn = METHODS[method];
    if (!fn) throw new Error(`Unknown method ${method}`);
    if (method !== 'status' && method !== 'ask_user') await waitIfPaused(s);
    result = (await fn(params || {}, s)) || {};
  } catch (e) {
    result = {text: String(e?.message || e), isError: true};
    addLog(s, 'err', result.text.split('\n')[0]);
  }
  const ms = Date.now() - t0;
  const st = (s.stats ||= {calls: 0, ms: 0, err: 0, since: Date.now()});
  if (method !== 'ask_user' && method !== 'status') {
    st.calls++;
    st.ms += ms;
    if (result.isError) st.err++;
    // Attach the duration and outcome to this call's log line.
    for (let i = state.log.length - 1; i >= 0 && state.log[i].t >= t0 - 50; i--) {
      const e = state.log[i];
      if ((e.kind === 'claude' || e.kind === 'err') && e.port === s.port && e.ms == null) {
        e.ms = ms;
        e.ok = !result.isError;
        break;
      }
    }
  }
  setActivity(s, s.paused ? 'Paused' : `Idle - waiting for ${s.agent}`);
  s.running.delete(id);
  // If the socket dropped meanwhile (service worker restart, Brave), keep the
  // answer and send it as soon as the bridge is back.
  if (s.ws?.readyState === WebSocket.OPEN) send(s, {type: 'result', id, result});
  else (s.unsent ||= new Map()).set(id, {type: 'result', id, result});
}

async function waitIfPaused(s) {
  if (!s.paused) return;
  setActivity(s, `Paused - ${s.agent} is waiting`);
  const until = Date.now() + 120_000;
  while (s.paused && Date.now() < until) await sleep(250);
  if (s.paused) {
    throw new Error('Paused by the user in the Sidekick side panel. Wait, or ask the user in chat whether to continue.');
  }
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

function withTimeout(p, ms, what) {
  let t;
  return Promise.race([
    p,
    new Promise((_, rej) => (t = setTimeout(() => rej(new Error(what)), ms))),
  ]).finally(() => clearTimeout(t));
}

// ------------------------------------------------------------------- tabs --

async function sessionGroupIds(s) {
  const groups = await chrome.tabGroups.query({title: s.groupTitle});
  return new Set(groups.map(g => g.id));
}

async function otherAgentGroupIds(s) {
  const ids = new Set();
  for (const other of sessions.values()) {
    if (other === s) continue;
    for (const id of await sessionGroupIds(other)) ids.add(id);
  }
  return ids;
}

async function sessionTabs(s) {
  const ids = await sessionGroupIds(s);
  if (!ids.size) return [];
  return (await chrome.tabs.query({})).filter(t => ids.has(t.groupId));
}

async function addToGroup(s, tab) {
  if (tab.pinned) await chrome.tabs.update(tab.id, {pinned: false});
  const groups = await chrome.tabGroups.query({title: s.groupTitle, windowId: tab.windowId});
  if (groups.length) {
    await chrome.tabs.group({tabIds: [tab.id], groupId: groups[0].id});
  } else {
    const gid = await chrome.tabs.group({tabIds: [tab.id], createProperties: {windowId: tab.windowId}});
    await chrome.tabGroups.update(gid, {title: s.groupTitle, color: s.groupColor || 'orange'});
  }
}

function setCurrent(s, tabId) {
  s.currentTabId = tabId;
  persist();
}

async function currentTab(s) {
  if (s.currentTabId != null) {
    try {
      const t = await chrome.tabs.get(s.currentTabId);
      if ((await sessionGroupIds(s)).has(t.groupId)) return t;
    } catch {}
  }
  const tabs = await sessionTabs(s);
  if (!tabs.length) {
    throw new Error(`No ${s.agent} tab is open. Use open with a URL (or the user can click "Let ${s.agent} use this tab" in the side panel).`);
  }
  const t = tabs.find(x => x.active) || tabs[tabs.length - 1];
  setCurrent(s, t.id);
  return t;
}

// Serialize operations that briefly need a tab activated in a window (table scroll, screenshot)
// so two agents in different tabs of the same window don't fight over window focus.
const windowLocks = new Map(); // windowId -> Promise
async function withWindowActive(windowId, fn) {
  const prev = windowLocks.get(windowId) || Promise.resolve();
  let release;
  const gate = new Promise(r => (release = r));
  const tail = prev.then(() => gate);
  windowLocks.set(windowId, tail);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (windowLocks.get(windowId) === tail) windowLocks.delete(windowId);
  }
}

// New tabs opened from an agent tab (target=_blank, window.open) join that agent's group.
chrome.tabs.onCreated.addListener(async tab => {
  if (tab.openerTabId == null) return;
  try {
    const opener = await chrome.tabs.get(tab.openerTabId);
    for (const s of sessions.values()) {
      if ((await sessionGroupIds(s)).has(opener.groupId)) {
        await addToGroup(s, tab);
        s.openedTabs.push(tab.id);
        return;
      }
    }
  } catch {}
});
chrome.tabs.onRemoved.addListener(tabId => {
  nav.delete(tabId);
  for (const s of sessions.values()) {
    if (s.currentTabId === tabId) setCurrent(s, null);
  }
});

// ------------------------------------------------------------- navigation --

const nav = new Map(); // tabId -> {loads, phase}
const navWaiters = new Set();
function navState(tabId) {
  let n = nav.get(tabId);
  if (!n) nav.set(tabId, (n = {loads: 0, phase: 'complete'}));
  return n;
}
function navEvent(tabId, phase) {
  const n = navState(tabId);
  if (phase === 'start') n.loads++;
  n.phase = phase;
  for (const w of navWaiters) w();
}
chrome.webNavigation.onBeforeNavigate.addListener(d => d.frameId === 0 && navEvent(d.tabId, 'start'));
chrome.webNavigation.onDOMContentLoaded.addListener(d => d.frameId === 0 && navEvent(d.tabId, 'dom'));
chrome.webNavigation.onCompleted.addListener(d => d.frameId === 0 && navEvent(d.tabId, 'complete'));
chrome.webNavigation.onErrorOccurred.addListener(d => d.frameId === 0 && navEvent(d.tabId, 'error'));

function waitNav(tabId, cond, timeout) {
  return new Promise(resolve => {
    if (cond()) return resolve(true);
    const w = () => {
      if (cond()) done(true);
    };
    const done = v => {
      navWaiters.delete(w);
      clearTimeout(t);
      resolve(v);
    };
    const t = setTimeout(() => done(false), timeout);
    navWaiters.add(w);
  });
}

// Wait until a navigation that started after `loadsBefore` has a DOM.
async function waitForPage(tabId, loadsBefore, timeout = 20_000) {
  const n = navState(tabId);
  await waitNav(tabId, () => n.loads > loadsBefore && n.phase !== 'start', timeout);
  await settle(tabId, 250, 3000);
}

// Wait for the page to finish reacting. If `since` (a mutation count from
// before the action) is given, first wait up to `react` ms for the page to
// start changing, since many apps update a moment after the event.
async function settle(tabId, quiet = 100, max = 1000, {since, react = 0} = {}) {
  const end = Date.now() + max;
  const reactEnd = Date.now() + react;
  let reacted = since == null || react <= 0;
  while (Date.now() < end) {
    let s;
    try {
      s = await callFrame(tabId, 0, 'settleInfo', [], 3000);
    } catch {
      await sleep(80);
      continue;
    }
    if (!reacted) {
      if (s.mut > since) reacted = true;
      else if (Date.now() < reactEnd) {
        await sleep(25);
        continue;
      } else return;
    }
    if (s.quiet >= quiet) return;
    await sleep(Math.min(quiet - s.quiet + 5, 60));
  }
}

// -------------------------------------------------------- script injection --

async function execIn(target, fn, args) {
  return await chrome.scripting.executeScript({
    target,
    func: (fn, args) => (globalThis.__wp ? globalThis.__wp[fn](...args) : {__missing: true}),
    args: [fn, args],
  });
}

async function callFrame(tabId, frameId, fn, args = [], timeout = 20_000) {
  const target = {tabId, frameIds: [frameId]};
  const run = () =>
    withTimeout(execIn(target, fn, args), timeout, 'The page is not responding (a JavaScript alert/confirm dialog may be open - ask the user to close it).');
  let [r] = await run().catch(e => {
    throw friendlyInjectError(e);
  });
  if (r?.result?.__missing) {
    await chrome.scripting.executeScript({target, files: ['content.js']}).catch(e => {
      throw friendlyInjectError(e);
    });
    [r] = await run();
  }
  return r?.result;
}

async function callAllFrames(tabId, fn, args = []) {
  const run = () => withTimeout(execIn({tabId, allFrames: true}, fn, args), 20_000, 'The page is not responding (a dialog may be open).');
  let results = await run().catch(e => {
    throw friendlyInjectError(e);
  });
  const missing = results.filter(r => r.result?.__missing).map(r => r.frameId);
  if (missing.length) {
    await chrome.scripting.executeScript({target: {tabId, frameIds: missing}, files: ['content.js']}).catch(() => {});
    const again = await withTimeout(execIn({tabId, frameIds: missing}, fn, args), 20_000, 'The page is not responding.').catch(() => []);
    results = results.filter(r => !missing.includes(r.frameId)).concat(again);
  }
  return results;
}

function friendlyInjectError(e) {
  const m = String(e?.message || e);
  if (/Cannot access|cannot be scripted|chrome:\/\/|extensions gallery|Cannot access contents/i.test(m)) {
    return new Error(`Chrome does not allow extensions on this page (${m}). Ask the user to do this step.`);
  }
  if (/No tab with id|Frame with ID/i.test(m)) return new Error('The tab or frame went away. Call tabs list or look again.');
  return new Error(m);
}

function parseRef(ref) {
  const m = /^f(\d+)(e\d+)$/.exec(ref || '');
  return m ? {frameId: Number(m[1]), ref: m[2]} : {frameId: 0, ref};
}

// ------------------------------------------------------------- page views --

async function pageView(tab, {scope, max, form} = {}) {
  const n = navState(tab.id);
  if (n.phase === 'start') await waitNav(tab.id, () => n.phase !== 'start', 15_000);
  tab = await chrome.tabs.get(tab.id);
  let header = `Tab ${tab.id}: ${tab.title || '(untitled)'}\n${tab.url}`;
  if (scope && /^f\d+e\d+$/.test(scope)) {
    const {frameId, ref} = parseRef(scope);
    const r = await callFrame(tab.id, frameId, 'look', [{scope: ref, max}]);
    if (r?.error) throw new Error(r.error);
    return `${header}\n${prefixRefs(r.text, frameId)}`;
  }
  const frames = await callAllFrames(tab.id, form ? 'form' : 'look', [form ? {max} : {scope, max}]);
  const main = frames.find(f => f.frameId === 0)?.result;
  if (!main) throw new Error('Could not read the page.');
  if (main.error) throw new Error(main.error);
  let out = `${header}\n${main.text || '(no interactive elements)'}`;
  if (!scope || scope === 'main' || scope === 'all' || scope === 'viewport') {
    for (const f of frames) {
      if (f.frameId === 0 || !f.result?.count || f.result.error || !f.result.text) continue;
      const host = (() => {
        try {
          return new URL(f.result.url).host;
        } catch {
          return f.result.url;
        }
      })();
      out += `\n--- frame f${f.frameId} (${host}) ---\n${prefixRefs(f.result.text, f.frameId)}`;
    }
  }
  return out;
}

// Make the page ready to be read: a hidden tab renders nothing on sites like
// Meta Ads, so show it (focus emulation first, bring to front if that is not
// enough); optionally scroll through the page so lazy sections get drawn.
const LAZY_HOSTS = /(^|\.)(facebook\.com|business\.facebook\.com|adsmanager\.facebook\.com)$/i;
async function prepareTab(tab, {sweep} = {}) {
  let note = '';
  const v = await callFrame(tab.id, 0, 'vis').catch(() => null);
  if (v && v.state !== 'visible') {
    try {
      const send = await dbg(tab.id);
      await send('Emulation.setFocusEmulationEnabled', {enabled: true});
    } catch {}
    let now = await callFrame(tab.id, 0, 'vis').catch(() => null);
    if (now?.state === 'visible') {
      note = '(The tab was in the background; Sidekick made it render without taking focus.)\n';
    } else {
      await withWindowActive(tab.windowId, async () => {
        await chrome.tabs.update(tab.id, {active: true});
        const end = Date.now() + 1500;
        while (Date.now() < end) {
          now = await callFrame(tab.id, 0, 'vis').catch(() => null);
          if (now?.state === 'visible') break;
          await sleep(40);
        }
      });
      note = now?.state === 'visible'
        ? '(The tab was in the background; Sidekick brought it to the front so the page renders.)\n'
        : '(The tab is hidden and could not be shown; sections may be empty. Ask the user to bring it to the front.)\n';
    }
  }
  let doSweep = sweep;
  if (doSweep == null) {
    try {
      doSweep = LAZY_HOSTS.test(new URL(tab.url).hostname);
    } catch {
      doSweep = false;
    }
  }
  if (doSweep) {
    const steps = await sweepPage(tab.id).catch(() => 0);
    if (steps) note += `(Scrolled through the page once (${steps} steps) so lazy sections are drawn.)\n`;
  }
  return note;
}

async function sweepPage(tabId) {
  const init = await callFrame(tabId, 0, 'sweep', [{mode: 'init'}]);
  if (!init || !(init.max > 40)) return 0;
  let steps = 0;
  let lastH = init.h;
  await settle(tabId, 60, 700);
  for (; steps < 40; steps++) {
    const r = await callFrame(tabId, 0, 'sweep', [{mode: 'step'}]);
    if (!r) break;
    // Give the page a moment to react to the scroll (lazy sections draw on the next frame).
    await settle(tabId, 60, 900, {since: r.mut, react: 150});
    if (r.atEnd && r.h === lastH) {
      steps++;
      break;
    }
    lastH = r.h;
  }
  await settle(tabId, 60, 700);
  await callFrame(tabId, 0, 'sweep', [{mode: 'restore'}]).catch(() => {});
  return steps;
}

function prefixRefs(text, frameId) {
  if (!frameId) return text;
  return text.replace(/^(e\d+) /gm, `f${frameId}$1 `);
}

// ----------------------------------------------------------- debugger input --

const attached = new Map(); // tabId -> detach timer
async function dbg(tabId) {
  if (!attached.has(tabId)) {
    await chrome.debugger.attach({tabId}, '1.3');
    attached.set(tabId, 0);
  }
  // Detach only when idle: the 15 s timer must not run while a command is
  // still waiting for the page (a slow page answered a wheel after 15 s and
  // the command failed with "Detached while handling command").
  const arm = () => {
    clearTimeout(attached.get(tabId));
    attached.set(
      tabId,
      setTimeout(() => {
        attached.delete(tabId);
        chrome.debugger.detach({tabId}).catch(() => {});
      }, 15_000),
    );
  };
  arm();
  return async (method, params) => {
    clearTimeout(attached.get(tabId));
    try {
      return await chrome.debugger.sendCommand({tabId}, method, params);
    } finally {
      if (attached.has(tabId)) arm();
    }
  };
}
chrome.debugger.onDetach.addListener((src, reason) => {
  // Say why (target_closed, canceled_by_user, replaced_with_devtools...) in the panel log.
  if (attached.has(src.tabId) && reason !== 'target_closed') for (const s of sessions.values()) addLog(s, 'err', `Debugger detached from tab ${src.tabId}: ${reason}`);
  clearTimeout(attached.get(src.tabId));
  attached.delete(src.tabId);
});

const KEYCODES = {Enter: 13, Tab: 9, Escape: 27, Backspace: 8, Delete: 46, ArrowUp: 38, ArrowDown: 40, ArrowLeft: 37, ArrowRight: 39, Home: 36, End: 35, PageUp: 33, PageDown: 34, Space: 32};

async function trustedInput(tabId, t) {
  const cdp = await dbg(tabId);
  if (t.type === 'click') {
    await cdp('Input.dispatchMouseEvent', {type: 'mouseMoved', x: t.x, y: t.y});
    await cdp('Input.dispatchMouseEvent', {type: 'mousePressed', x: t.x, y: t.y, button: 'left', clickCount: 1});
    await cdp('Input.dispatchMouseEvent', {type: 'mouseReleased', x: t.x, y: t.y, button: 'left', clickCount: 1});
  } else if (t.type === 'insertText') {
    if (t.text) await cdp('Input.insertText', {text: t.text});
  } else if (t.type === 'key') {
    const parts = t.key.split('+');
    const key = parts.pop();
    const mods = parts.reduce((m, p) => m | ({alt: 1, control: 2, ctrl: 2, meta: 4, cmd: 4, shift: 8}[p.toLowerCase()] || 0), 0);
    const single = key.length === 1;
    const k = key === 'Space' ? ' ' : key;
    const base = {
      key: k,
      code: single ? (/[a-z]/i.test(k) ? 'Key' + k.toUpperCase() : /\d/.test(k) ? 'Digit' + k : '') : key,
      windowsVirtualKeyCode: single ? k.toUpperCase().charCodeAt(0) : KEYCODES[key] || 0,
      modifiers: mods,
    };
    const text = k === 'Enter' ? '\r' : single && !(mods & 6) ? k : undefined;
    await cdp('Input.dispatchKeyEvent', {type: text ? 'keyDown' : 'rawKeyDown', text, ...base});
    await cdp('Input.dispatchKeyEvent', {type: 'keyUp', ...base});
  }
}

// Real mouse wheel through the debugger, for grids that ignore synthetic
// wheel events and have no scrollbar of their own (e.g. Meta Ads Manager).
async function trustedWheel(tabId, {x, y}, deltaX, deltaY) {
  const cdp = await dbg(tabId);
  // Meta scrolls the area it thinks the pointer is over: hover there first.
  await cdp('Input.dispatchMouseEvent', {type: 'mouseMoved', x, y});
  // A wheel the page never answers must not stall or fail the whole read.
  await Promise.race([
    cdp('Input.dispatchMouseEvent', {type: 'mouseWheel', x, y, deltaX, deltaY}),
    new Promise(r => setTimeout(r, 6000)),
  ]);
}

// Read a position-based grid (see geoCollect in content.js): for each screen
// of rows, sweep sideways until every wanted column has been seen (alternating
// direction, so no sweep back), then scroll down one screen.
// Wheel events move one axis at a time: Meta's grid follows only the main
// direction of a wheel event.
async function readGeoGrid(s, tab, frameId, call, cap, virtual) {
  let info = await call('geoCollect');
  if (!virtual) return call('geoFinish');
  let dir = 1;
  let idle = 0;
  let steps = 0;
  const scrollGrid = async (axis, sign, amount, react = 600) => {
    const before = info.sig;
    amount ??= axis === 'x' ? info.dx : info.dy;
    let moved = await call('geoNativeScroll', [axis, sign, amount]);
    // Meta's grid scrolls sideways inside an overflow:hidden box: setting
    // scrollLeft works. Do that before any wheel: a sideways wheel at the
    // left edge makes the browser swipe back in history (page leaves,
    // debugger detaches).
    if (!moved && axis === 'x') moved = await call('geoNativeScroll', [axis, sign, amount, true]);
    if (moved === -1) return false; // at the edge of the real scroller: nothing more to scroll
    if (!moved) {
      if (frameId !== 0) return false;
      await trustedWheel(tab.id, info.point, axis === 'x' ? sign * amount : 0, axis === 'y' ? sign * amount : 0);
    }
    await settle(tab.id, 80, 2000, {since: info.mut, react});
    info = await call('geoCollect');
    steps++;
    return info.sig !== before;
  };
  // Start from the top-left corner, wherever the user left the grid.
  for (const axis of ['x', 'y']) {
    for (let i = 0; i < 20 && (await scrollGrid(axis, -1, 5000, 200)); i++);
  }
  await call('geoClear');
  info = await call('geoCollect');
  while (steps < 600) {
    setActivity(s, `Reading a grid: ${info.rows} rows on screen`);
    // Sweep on in the current direction; if columns are still missing
    // (e.g. they are behind us), sweep the other way.
    for (const d of [dir, -dir]) {
      while (info.need && steps < 600) {
        if (d > 0 && !info.right) break;
        if (!(await scrollGrid('x', d))) break;
        dir = d;
      }
      if (!info.need) break;
    }
    const fin = await call('geoFinish');
    setActivity(s, `Reading a grid: ${fin.total} rows`);
    if (fin.total >= cap) break;
    idle = fin.added ? 0 : idle + 1;
    if (idle >= 2) break;
    dir = -dir;
    if (!(await scrollGrid('y', 1))) break;
  }
  // Every full screen was saved by geoFinish above; what is left is a
  // re-read of the last screen at another sideways position (partial rows).
  await call('geoClear');
}

// -------------------------------------------------------------- downloads --

const dlWaiters = new Set();
const fireDl = () => {
  for (const w of dlWaiters) w();
};
chrome.downloads.onCreated.addListener(fireDl);
chrome.downloads.onChanged.addListener(fireDl);

async function downloadsSince(t) {
  const items = await chrome.downloads.search({orderBy: ['-startTime'], limit: 20});
  return items.filter(d => Date.parse(d.startTime) >= t - 500);
}

function describeDownload(d) {
  const size = d.fileSize > 0 ? d.fileSize : d.totalBytes;
  const kb = size > 0 ? ` (${size >= 1048576 ? (size / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(size / 1024)) + ' KB'})` : '';
  const where = d.filename || '(choosing a location)';
  const state = d.state === 'complete' ? 'downloaded' : d.state === 'interrupted' ? `FAILED (${d.error || 'interrupted'})` : 'downloading';
  return `download ${d.id}: ${state} ${where}${kb}`;
}

// Wait for a download that started at/after `since` to finish.
async function waitDownload(since, timeoutMs) {
  const end = Date.now() + timeoutMs;
  while (true) {
    const list = await downloadsSince(since);
    const done = list.find(d => d.state === 'complete');
    if (done) return {ok: true, item: done};
    const failed = list.find(d => d.state === 'interrupted');
    if (failed) return {ok: false, item: failed};
    const left = end - Date.now();
    if (left <= 0) return {ok: false, item: list[0] || null};
    await new Promise(resolve => {
      const w = () => {
        dlWaiters.delete(w);
        clearTimeout(t);
        resolve();
      };
      const t = setTimeout(w, Math.min(left, 1000));
      dlWaiters.add(w);
    });
  }
}

// ---------------------------------------------------------------- methods --

const METHODS = {
  async status(_, s) {
    const tabs = await sessionTabs(s);
    let cur = '';
    try {
      const t = await currentTab(s);
      cur = `Current tab ${t.id}: ${t.title} (${t.url})`;
    } catch {
      cur = `No ${s.agent} tab open.`;
    }
    return {text: `${s.paused ? 'PAUSED by the user. ' : ''}${tabs.length} tab(s) in the ${s.groupTitle} group. ${cur}`};
  },

  async open({url, newTab = true}, s) {
    if (!/^[a-z][a-z0-9+.-]*:/i.test(url)) url = 'https://' + url;
    setActivity(s, `Opening ${url}`);
    addLog(s, 'claude', `Open ${url}`);
    let tab;
    let existing = null;
    if (!newTab) existing = await currentTab(s).catch(() => null);
    const before = existing ? navState(existing.id).loads : 0;
    if (existing) {
      tab = await chrome.tabs.update(existing.id, {url});
    } else {
      const win = await chrome.windows.getLastFocused({windowTypes: ['normal']}).catch(() => null);
      tab = win
        ? await chrome.tabs.create({url, windowId: win.id, active: !windowLocks.has(win.id)})
        : (await chrome.windows.create({url, focused: true})).tabs[0];
      await addToGroup(s, tab);
    }
    setCurrent(s, tab.id);
    await waitForPage(tab.id, before);
    return {text: await pageView(tab)};
  },

  async look({scope, max, sweep, form}, s) {
    const tab = await currentTab(s);
    setActivity(s, form ? 'Reading the whole form' : 'Looking at the page');
    const note = await prepareTab(tab, {sweep: sweep ?? (form ? true : undefined)});
    return {text: note + (await pageView(tab, {scope: form ? undefined : scope, max, form}))};
  },

  async act({steps, look, loc}, s) {
    let tab = await currentTab(s);
    const lines = [];
    const touched = new Set();
    const undo = [];
    const irreversible = [];
    const learned = [];
    const healed = [];
    let navigated = false;
    let failed = false;
    const opened = s.openedTabs.length;
    const actStart = Date.now();
    addLog(s, 'claude', `Running ${steps.length} step${steps.length > 1 ? 's' : ''}`);
    await callFrame(tab.id, 0, 'baseline').catch(() => {});

    for (let i = 0; i < steps.length; i++) {
      const step = steps[i];
      if (s.paused) {
        try {
          await waitIfPaused(s);
        } catch (e) {
          lines.push(`✗ ${i + 1}. ${e.message}`);
          failed = true;
          break;
        }
      }
      const label = stepLabel(step);
      setActivity(s, `Step ${i + 1}/${steps.length}: ${label}`);
      if (navigated && step.ref) {
        lines.push(`– ${i + 1}+. Skipped the remaining steps: the page navigated, so refs from before are invalid. Call look and continue.`);
        break;
      }
      const n = navState(tab.id);
      const loadsBefore = n.loads;
      let r;
      try {
        if (step.do === 'wait' && step.download) {
          const w = await waitDownload(actStart, step.timeout ?? 60_000);
          r = w.item ? {ok: w.ok, msg: describeDownload(w.item)} : {ok: false, msg: 'No download started.'};
          if (w.item) s.seenDownloads.add(w.item.id);
        } else {
          r = await runStep(tab, await withHints(tab, step, loc));
          if (r.ok) await learnLocators(tab, r, learned);
          if (r.fast) {
            const st = (s.stats ||= {calls: 0, ms: 0, err: 0, since: Date.now()});
            st.fast = (st.fast || 0) + 1;
          }
        }
      } catch (e) {
        r = {ok: false, msg: String(e?.message || e)};
      }
      if (r.ref) touched.add(r.ref);
      if (r.ok || step.do === 'set') recordUndo(step, r, undo, irreversible);
      const lineIdx = lines.length;
      lines.push(`${r.ok ? '✓' : r.sensitive ? '🔒' : '✗'} ${i + 1}. ${r.msg}`);
      addLog(s, r.ok ? 'claude' : 'err', `${r.ok ? '' : '✗ '}${r.msg}`);

      // Let the page react; follow full navigations.
      if (step.do !== 'wait' && step.do !== 'goto' && step.do !== 'back' && step.do !== 'reload') {
        const quiet = step.do === 'set' ? 150 : step.do === 'fill' || step.do === 'check' || step.do === 'uncheck' ? 50 : 120;
        const clicky = step.do === 'click' || step.do === 'press';
        await settle(tab.id, quiet, clicky ? 1500 : step.do === 'set' ? 1500 : 500, {since: r.mut, react: clicky && r.ok ? 250 : 0}).catch(() => {});
      }
      if (r.set) {
        // Read the saved values and validation errors once the page has reacted.
        const refs = r.set.filter(f => f.ref).map(f => f.ref);
        const states = refs.length ? await callFrame(tab.id, 0, 'fieldStates', [{refs}]).catch(() => []) : [];
        const byRef = new Map(refs.map((ref, i) => [ref, states[i] || {}]));
        const out = r.set.map(f => {
          if (!f.ok) return `    ${f.sensitive ? '🔒' : '✗'} ${f.label}: ${f.err}`;
          const st = byRef.get(f.ref) || {};
          if (st.gone) return `    ✓ ${f.label} (set, but the field re-rendered; check with look)`;
          const as = f.healed ? ` (matched "${f.used}")` : '';
          return `    ${st.err ? '⚠' : '✓'} ${f.label}${as} = ${JSON.stringify(st.value ?? '')}${st.err ? ` - ${st.err}` : ''}`;
        });
        for (const f of r.set) if (f.ok && f.healed) healed.push({label: f.label, used: f.used});
        lines[lineIdx] = `${r.ok ? '✓' : '✗'} ${i + 1}. ${r.msg}:\n${out.join('\n')}`;
      }
      if (n.loads !== loadsBefore) {
        navigated = true;
        await waitForPage(tab.id, loadsBefore);
      }
      if (!r.ok && !step.optional && !r.sensitive) {
        failed = true;
        break;
      }
    }

    tab = await chrome.tabs.get(tab.id);
    let out = lines.join('\n');
    const dls = (await downloadsSince(actStart).catch(() => [])).filter(d => !s.seenDownloads.has(d.id));
    if (dls.length) out += '\n' + dls.map(d => describeDownload(d) + (d.state === 'in_progress' ? ' (use downloads wait)' : '')).join('\n');
    s.seenDownloads.clear();
    if (s.openedTabs.length > opened) {
      const newId = s.openedTabs[s.openedTabs.length - 1];
      try {
        const nt = await chrome.tabs.get(newId);
        out += `\nA new tab opened (${nt.id}: ${nt.url}). It is now the current tab.`;
        setCurrent(s, nt.id);
        tab = nt;
        navigated = true;
        await waitNav(nt.id, () => navState(nt.id).phase !== 'start', 10_000);
        await settle(nt.id, 250, 3000).catch(() => {});
      } catch {}
    }
    if (navigated || look) {
      out += '\n\n' + (await pageView(tab));
      return {text: out, isError: failed, undo, irreversible, learned, healed};
    }
    const d = await callFrame(tab.id, 0, 'diff', [{touched: [...touched]}]).catch(() => null);
    out += `\n\nPage: ${tab.title} - ${tab.url}`;
    if (d) {
      if (d.added.length > 40) {
        out += `\nThe page changed a lot (${d.added.length} new elements):\n` + (await pageView(tab));
        return {text: out, isError: failed, undo, irreversible, learned, healed};
      }
      if (d.dialog) out += `\n${d.dialog}`;
      if (d.added.length) out += `\nNew:\n${d.added.join('\n')}`;
      if (d.changed.length) out += `\nChanged:\n${d.changed.join('\n')}`;
      if (d.gone) out += `\n(${d.gone} element${d.gone > 1 ? 's' : ''} disappeared)`;
      if (d.msgs.length) out += `\nMessages: ${d.msgs.map(m => JSON.stringify(m)).join(' · ')}`;
      if (!d.dialog && !d.added.length && !d.changed.length && !d.gone && !d.msgs.length) out += '\nNo other visible changes.';
    }
    return {text: out, isError: failed, undo, irreversible, learned, healed};
  },

  async table({ref, text, selector, columns, filter, maxRows = 500, scroll = true}, s) {
    const tab = await currentTab(s);
    setActivity(s, 'Reading a table');
    addLog(s, 'claude', `Read table${text ? ` "${text}"` : ''}`);
    const {frameId, ref: r} = parseRef(ref);
    const call = (fn, args = []) => callFrame(tab.id, frameId, fn, args);
    const start = await call('tableStart', [{ref: r, text, selector, scroll, columns}]);
    if (start?.error) throw new Error(start.error);
    const runRead = async () => {
      // Hidden tabs get no scroll events or animation frames, so virtualized
      // grids never render new rows there. Show the tab while scrolling.
      let restoreTab = null;
      const curTab = await chrome.tabs.get(tab.id);
      if (start.virtual && !curTab.active) {
        const [prev] = await chrome.tabs.query({active: true, windowId: tab.windowId});
        restoreTab = prev?.id ?? null;
        await chrome.tabs.update(tab.id, {active: true});
      }
      try {
        if (start.virtual) await settle(tab.id, 150, 1500);
        if (start.geo) {
          await readGeoGrid(s, tab, frameId, call, Math.min(maxRows, 5000), start.virtual);
          const data = await call('tableData', [{columns, filter, maxRows: Math.min(maxRows, 5000)}]);
          if (data?.error) throw new Error(data.error);
          return {table: data, text: ''};
        }
        let info = await call('tableCollect');
        let idle = 0;
        let rounds = 0;
        const cap = Math.min(maxRows, 5000);
        while (start.virtual && !info.atEnd && info.total < cap && idle < 3 && rounds < 400) {
          setActivity(s, `Reading a table: ${info.total} rows${info.expected ? ` of ${info.expected}` : ''}`);
          const m = await call('tableScroll');
          await settle(tab.id, 80, 2000, {since: m.mut, react: m.moved > 0 ? 1000 : 0});
          info = await call('tableCollect');
          idle = info.added ? 0 : idle + 1;
          rounds++;
          if (m.moved <= 0 && !info.added) break;
        }
        const data = await call('tableData', [{columns, filter, maxRows: cap}]);
        if (data?.error) throw new Error(data.error);
        return {table: data, text: ''};
      } finally {
        if (restoreTab != null) chrome.tabs.update(restoreTab, {active: true}).catch(() => {});
      }
    };
    return start.virtual ? withWindowActive(tab.windowId, runRead) : runRead();
  },

  async downloads({action = 'list', id, since, timeoutSec = 60}, s) {
    if (action === 'list') {
      const items = await chrome.downloads.search({orderBy: ['-startTime'], limit: 10});
      const recent = items.filter(d => Date.now() - Date.parse(d.startTime) < 3_600_000);
      return {text: recent.map(describeDownload).join('\n') || 'No downloads in the last hour.'};
    }
    if (action === 'wait') {
      setActivity(s, 'Waiting for a download');
      const r = await waitDownload(since ?? Date.now() - 60_000, timeoutSec * 1000);
      if (!r.item) return {text: `No download started within ${timeoutSec}s.`, isError: true};
      return {text: describeDownload(r.item), isError: !r.ok, download: r.item};
    }
    if (action === 'info') {
      const [d] = id != null ? await chrome.downloads.search({id}) : await chrome.downloads.search({orderBy: ['-startTime'], limit: 1, state: 'complete'});
      if (!d) throw new Error(id != null ? `No download ${id}.` : 'No finished downloads.');
      return {text: describeDownload(d), download: d};
    }
    throw new Error(`Unknown downloads action ${action}.`);
  },

  async read({scope, maxChars, offset, sweep}, s) {
    const tab = await currentTab(s);
    setActivity(s, 'Reading the page');
    const note = await prepareTab(tab, {sweep});
    const {frameId, ref} = parseRef(scope);
    const r = await callFrame(tab.id, frameId, 'read', [{scope: ref, maxChars, offset}]);
    if (r?.error) throw new Error(r.error);
    return {text: note + (r.text || '(no text)')};
  },

  async find({query, sweep}, s) {
    const tab = await currentTab(s);
    setActivity(s, `Finding "${query}"`);
    const note = await prepareTab(tab, {sweep});
    const frames = await callAllFrames(tab.id, 'find', [{query}]);
    const parts = [];
    for (const f of frames) {
      const t = f.result?.text;
      if (!t || t.startsWith('Nothing matches')) continue;
      parts.push(f.frameId ? `--- frame f${f.frameId} ---\n${prefixRefs(t, f.frameId)}` : t);
    }
    return {text: note + (parts.join('\n') || `Nothing matches "${query}" on this page.${sweep ? '' : ' If a section looks empty, retry with sweep:true.'}`)};
  },

  async tabs({action, tab: tabId}, s) {
    if (action === 'list') {
      const tabs = await sessionTabs(s);
      const cur = s.currentTabId;
      const lines = tabs.map(t => `${t.id}${t.id === cur ? ' (current)' : ''}: ${t.title} - ${t.url}`);
      const [active] = await chrome.tabs.query({active: true, lastFocusedWindow: true});
      if (active && !tabs.some(t => t.id === active.id) && !(await otherAgentGroupIds(s)).has(active.groupId)) {
        lines.push(`User's active tab (not shared with ${s.agent}): ${active.title} - ${active.url}`);
      }
      return {text: lines.join('\n') || `No ${s.agent} tabs.`};
    }
    if (action === 'share_active') {
      const [active] = await chrome.tabs.query({active: true, lastFocusedWindow: true});
      if (!active) throw new Error('No active tab.');
      await addToGroup(s, active);
      setCurrent(s, active.id);
      addLog(s, 'sys', `${s.agent} now uses tab: ${active.title}`);
      return {text: await pageView(active)};
    }
    if (tabId == null) throw new Error(`tabs ${action} needs "tab".`);
    const t = await chrome.tabs.get(tabId).catch(() => null);
    if (!t || !(await sessionGroupIds(s)).has(t.groupId)) throw new Error(`Tab ${tabId} is not a ${s.groupTitle} tab.`);
    if (action === 'switch') {
      setCurrent(s, t.id);
      return {text: await pageView(t)};
    }
    if (action === 'close') {
      await chrome.tabs.remove(t.id);
      return {text: `Closed tab ${t.id}.`};
    }
    throw new Error(`Unknown tabs action ${action}.`);
  },

  async screenshot({quality = 60}, s) {
    const tab = await currentTab(s);
    setActivity(s, 'Taking a screenshot');
    if (!(await chrome.tabs.get(tab.id)).active) {
      // A background tab: capture through the debugger so it need not be activated.
      try {
        const note = await prepareTab(tab);
        const send = await dbg(tab.id);
        const shot = await send('Page.captureScreenshot', {format: 'jpeg', quality: Math.max(10, Math.min(90, quality))});
        return {text: `${note}Screenshot of tab ${tab.id}: ${tab.title}`, image: shot.data, mime: 'image/jpeg'};
      } catch {}
    }
    return withWindowActive(tab.windowId, async () => {
      const cur = await chrome.tabs.get(tab.id);
      if (!cur.active) {
        await chrome.tabs.update(tab.id, {active: true});
        await sleep(200);
      }
      const url = await chrome.tabs.captureVisibleTab(tab.windowId, {format: 'jpeg', quality: Math.max(10, Math.min(90, quality))});
      return {text: `Screenshot of tab ${tab.id}: ${cur.title}`, image: url.slice(url.indexOf(',') + 1), mime: 'image/jpeg'};
    });
  },

  async ask_user({message, timeoutSec = 300}, s) {
    const id = Date.now();
    s.ask = {id, message};
    updateBadge();
    addLog(s, 'ask', message);
    setActivity(s, 'Waiting for you');
    chrome.notifications
      .create(`ask-${s.port}`, {type: 'basic', iconUrl: 'icons/128.png', title: `${s.agent} needs you`, message: message.slice(0, 300), priority: 2, requireInteraction: true})
      .catch(() => {});
    let answer;
    try {
      answer = await new Promise(resolve => {
        s.askResolvers.set(id, resolve);
        setTimeout(() => resolve(null), timeoutSec * 1000);
      });
    } finally {
      s.askResolvers.delete(id);
      s.ask = null;
      updateBadge();
      chrome.notifications.clear(`ask-${s.port}`).catch(() => {});
      broadcast();
    }
    if (answer == null) return {text: `No answer from the user after ${timeoutSec}s.`};
    return {text: answer === '' ? 'The user clicked Done.' : `The user answered: ${answer}`};
  },

  async run_js({code}, s) {
    const tab = await currentTab(s);
    setActivity(s, 'Running a script');
    addLog(s, 'claude', 'Run script in page');
    const cdp = await dbg(tab.id);
    const wrap = /\breturn\b/.test(code);
    const expression = wrap ? `(async () => {\n${code}\n})()` : code;
    const r = await cdp('Runtime.evaluate', {expression, awaitPromise: true, returnByValue: true, userGesture: true, replMode: !wrap});
    if (r.exceptionDetails) {
      return {text: 'Error: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text), isError: true};
    }
    const v = r.result?.value;
    let text = v === undefined ? String(r.result?.description ?? 'undefined') : typeof v === 'string' ? v : JSON.stringify(v, null, 1);
    if (text.length > 8000) text = text.slice(0, 8000) + `… (${text.length} chars)`;
    return {text};
  },
};

// What it takes to reverse a step that worked (kept only in the bridge's memory).
function recordUndo(step, r, undo, irreversible) {
  const where = {ref: step.ref, text: step.text, selector: step.selector, role: step.role};
  if (step.do === 'set') undo.push(...(r.undoSteps || []));
  else if (step.do === 'fill' && r.prev !== undefined && r.prev !== step.value && String(r.prev) !== String(step.value)) undo.push({do: 'fill', ...where, value: r.prev});
  else if ((step.do === 'check' || step.do === 'uncheck') && r.prev !== undefined && r.prev !== (step.do === 'check')) undo.push({do: step.do === 'check' ? 'uncheck' : 'check', ...where});
  else if (step.do === 'goto') undo.push({do: 'back'});
  else if (step.do === 'click' || step.do === 'press' || step.do === 'upload') irreversible.push(stepLabel(step));
}

function stepLabel(s) {
  if (s.do === 'set') return `set ${Object.keys(s.fields || {}).join(', ')}`;
  const t = s.ref || (s.text ? JSON.stringify(s.text) : s.selector || '');
  switch (s.do) {
    case 'fill':
      return `fill ${t}`;
    case 'goto':
      return `go to ${s.url}`;
    case 'wait':
      return s.download ? 'wait for the download' : s.until ? `wait for "${s.until}"` : s.gone ? `wait until "${s.gone}" is gone` : `wait ${s.ms ?? ''}ms`;
    case 'press':
      return `press ${s.key}`;
    default:
      return `${s.do} ${t}`.trim();
  }
}

// ---- learned locators ------------------------------------------------------
// After a text/label step finds a control, its stable CSS selector (id,
// data-testid, name, aria-label) is reported to the bridge, which keeps it per
// site in the memory repo and sends it back as a hint (`loc`) with later acts.
// The page script verifies the name, so a stale selector just falls back to the
// normal search. Only labels and selectors travel, never typed values.
const ID_SEG = /^(\d{4,}|[0-9a-f]{16,}|[0-9a-f]{8}-[0-9a-f-]{20,})$/i;
const locLabel = x => String(x).toLowerCase().replace(/\s+/g, ' ').trim();

function locWhere(url) {
  try {
    const u = new URL(url);
    const segs = u.pathname.split('/').filter(Boolean).map(x => (ID_SEG.test(x) ? ':id' : x.slice(0, 40)));
    return {host: u.hostname, path: '/' + segs.slice(0, 8).join('/')};
  } catch {
    return null;
  }
}

async function withHints(tab, step, loc) {
  if (!loc?.map) return step;
  const needsText = step.text && !step.ref && !step.selector && step.do !== 'wait' && step.do !== 'goto';
  if (!needsText && !(step.do === 'set' && step.fields)) return step;
  const cur = await chrome.tabs.get(tab.id).catch(() => tab);
  const w = locWhere(cur.url);
  if (!w || w.host !== loc.host) return step;
  if (step.do === 'set') {
    const hints = {};
    for (const label of Object.keys(step.fields)) {
      const sel = loc.map[`${w.path}|${locLabel(label)}|`];
      if (sel) hints[label] = sel;
    }
    return Object.keys(hints).length ? {...step, hints} : step;
  }
  const sel = loc.map[`${w.path}|${locLabel(step.text)}|${step.role || ''}`];
  return sel ? {...step, hint: sel} : step;
}

async function learnLocators(tab, r, learned) {
  if (!r.learn && !r.learnFields?.length && !r.optionsSeen?.length) return;
  const cur = await chrome.tabs.get(tab.id).catch(() => tab);
  const w = locWhere(cur.url);
  if (!w) return;
  if (r.learn) learned.push({host: w.host, key: `${w.path}|${locLabel(r.learn.text)}|${r.learn.role || ''}`, sel: r.learn.sel});
  for (const f of r.learnFields || []) learned.push({host: w.host, key: `${w.path}|${locLabel(f.label)}|`, sel: f.sel});
  for (const o of r.optionsSeen || []) learned.push({host: w.host, key: `${w.path}|${locLabel(o.label)}|~options`, opts: o.opts});
}

async function runStep(tab, s) {
  switch (s.do) {
    case 'goto': {
      if (!s.url) return {ok: false, msg: 'goto needs "url".'};
      const url = /^[a-z][a-z0-9+.-]*:/i.test(s.url) ? s.url : 'https://' + s.url;
      const before = navState(tab.id).loads;
      await chrome.tabs.update(tab.id, {url});
      await waitForPage(tab.id, before);
      return {ok: true, msg: `went to ${url}`};
    }
    case 'back':
    case 'reload': {
      const before = navState(tab.id).loads;
      if (s.do === 'back') await chrome.tabs.goBack(tab.id);
      else await chrome.tabs.reload(tab.id);
      await waitForPage(tab.id, before);
      return {ok: true, msg: s.do === 'back' ? 'went back' : 'reloaded'};
    }
    case 'wait': {
      if (!s.until && !s.gone && !s.selector && !s.ref) {
        await sleep(Math.min(s.ms ?? 500, 30_000));
        return {ok: true, msg: `waited ${s.ms ?? 500}ms`};
      }
      const end = Date.now() + (s.timeout ?? 10_000);
      const {frameId, ref} = parseRef(s.ref);
      while (Date.now() < end) {
        const n = navState(tab.id);
        if (n.phase !== 'start') {
          const ok = await callFrame(tab.id, frameId, 'check', [{...s, ref}]).catch(() => false);
          if (ok) return {ok: true, msg: stepLabel(s).replace('wait', 'waited')};
        }
        await sleep(120);
      }
      return {ok: false, msg: `Timed out: ${stepLabel(s)}`};
    }
    default: {
      const {frameId, ref} = parseRef(s.ref);
      if (s.do === 'set' && s.fields && !Array.isArray(s.fields) && (s.trusted || s.typed?.length) && frameId === 0) return trustedSet(tab, s);
      const r = await callFrame(tab.id, frameId, 'step', [{...s, ref}], (s.timeout ?? 15_000) + 2000);
      if (!r) return {ok: false, msg: 'No response from the page.'};
      if (r.ok && r.trusted) {
        if (frameId !== 0 && r.trusted.type === 'click') return {ok: false, msg: 'trusted clicks only work in the main frame.'};
        await trustedInput(tab.id, r.trusted);
      }
      if (r.ref && frameId) r.ref = `f${frameId}${r.ref}`;
      return r;
    }
  }
}

// set with typed fields: ordinary fields go in one batch, each typed field is
// focused and selected by the page script, then typed with real keystrokes + Tab.
async function trustedSet(tab, s) {
  const typedSet = new Set((s.typed || []).map(x => String(x).toLowerCase()));
  const isTyped = label => s.trusted === true || typedSet.has(String(label).toLowerCase());
  const out = {ok: true, sensitive: false, set: [], undoSteps: [], learnFields: []};
  let anyBad = false;
  let anySensitive = false;
  const run = async (fields, typed) => {
    const r = await callFrame(tab.id, 0, 'step', [{...s, fields, trusted: undefined, typed: typed ? true : undefined}], (s.timeout ?? 15_000) + 2000);
    if (!r) return void (anyBad = true);
    for (const f of r.set || []) if (!f.ok && !f.sensitive) anyBad = true;
    if (r.set?.some(f => f.sensitive)) anySensitive = true;
    out.set.push(...(r.set || []));
    out.undoSteps.push(...(r.undoSteps || []));
    out.learnFields.push(...(r.learnFields || []));
    if (r.mut != null) out.mut = r.mut;
    if (r.optionsSeen) out.optionsSeen = [...(out.optionsSeen || []), ...r.optionsSeen];
    if (r.ok && r.trusted) {
      for (const t of [].concat(r.trusted)) await trustedInput(tab.id, t);
      await sleep(60);
    }
  };
  let chunk = {};
  for (const [label, value] of Object.entries(s.fields)) {
    if (!isTyped(label)) {
      chunk[label] = value;
      continue;
    }
    if (Object.keys(chunk).length) await run(chunk, false);
    chunk = {};
    await run({[label]: value}, true);
  }
  if (Object.keys(chunk).length) await run(chunk, false);
  out.ok = !anyBad;
  out.sensitive = !anyBad && anySensitive;
  out.msg = `set ${out.set.filter(f => f.ok).length} of ${out.set.length} fields`;
  return out;
}

// ------------------------------------------------------------- side panel --

function targetSession(portNum) {
  return sessions.get(portNum ?? state.selectedPort) || visibleSessions()[0];
}

// ---------------------------------------------------------------- recorder --
const REC_ID_SEGMENT = /^(\d{4,}|[0-9a-f]{16,}|[0-9a-f]{8}-[0-9a-f-]{20,})$/i;

function recSiteAllowed(url) {
  try {
    const h = new URL(url).hostname;
    return rec.sites.some(x => h === x || h.endsWith('.' + x));
  } catch {
    return false;
  }
}

function recWhere(url) {
  const u = new URL(url);
  const segs = u.pathname.split('/').filter(Boolean).map(x => (REC_ID_SEGMENT.test(x) ? ':id' : x.slice(0, 40)));
  return {host: u.hostname, path: '/' + segs.slice(0, 8).join('/')};
}

function recAdd(ev) {
  // Meta Ads tagging: fixed vocabulary only (step, level, topic, pick), URLs cut to host/path/utm.
  try {
    if (ev.value && !String(ev.value).startsWith('[')) {
      const u = self.metaAds.urlInfo(ev.value);
      if (u) {
        ev.value = u.value;
        if (u.utm) ev.utmFound = u.utm;
      } else {
        ev.value = String(ev.value).slice(0, 60);
      }
    }
    const meta = self.metaAds.classify(ev, rec.ctx);
    if (meta) ev.meta = ev.utmFound ? {...meta, utm: ev.utmFound} : meta;
    delete ev.utmFound;
  } catch {}
  rec.events.push(ev);
  if (rec.events.length > REC_MAX) rec.events.splice(0, rec.events.length - REC_MAX);
  clearTimeout(rec.saveTimer);
  rec.saveTimer = setTimeout(() => chrome.storage.local.set({recLog: rec.events}), 1500);
  broadcast();
}

async function recInject(tabId) {
  try {
    await chrome.scripting.executeScript({target: {tabId, allFrames: true}, files: ['recorder.js']});
  } catch {}
}

async function recSetOn(on) {
  rec.on = on;
  await chrome.storage.session.set({recOn: on});
  const tabs = await chrome.tabs.query({});
  for (const t of tabs) {
    if (!t.url || !recSiteAllowed(t.url)) continue;
    if (on) recInject(t.id);
    else chrome.tabs.sendMessage(t.id, {type: 'recState', on: false}).catch(() => {});
  }
  updateBadge();
  broadcast();
}

chrome.runtime.onMessage.addListener((msg, sender) => {
  if (msg?.type !== 'rec' || !rec.on) return;
  const url = sender.tab?.url;
  if (!url || !recSiteAllowed(url)) return; // re-check here, never trust the page script
  const ev = msg.ev || {};
  try {
    recAdd({
      t: Number(ev.t) || Date.now(),
      kind: ['click', 'change'].includes(ev.kind) ? ev.kind : 'click',
      ...recWhere(url),
      role: String(ev.role || '').slice(0, 30),
      label: String(ev.label || '').slice(0, 60),
      ...(ev.value != null ? {value: String(ev.value).slice(0, 400)} : {}),
    });
  } catch {}
});

function recPage(d) {
  if (!rec.on || d.frameId !== 0 || !recSiteAllowed(d.url)) return;
  try {
    recAdd({t: Date.now(), kind: 'page', ...recWhere(d.url)});
  } catch {}
  recInject(d.tabId);
}
chrome.webNavigation.onCompleted.addListener(recPage);
chrome.webNavigation.onHistoryStateUpdated.addListener(d => {
  if (!rec.on || d.frameId !== 0 || !recSiteAllowed(d.url)) return;
  try {
    recAdd({t: Date.now(), kind: 'page', ...recWhere(d.url)});
  } catch {}
});

chrome.runtime.onConnect.addListener(port => {
  if (port.name !== 'panel') return;
  panels.add(port);
  ready.then(() => {
    broadcast();
    connectAll(true);
  });
  port.onDisconnect.addListener(() => panels.delete(port));
  port.onMessage.addListener(async msg => {
    await ready;
    const s = targetSession(msg.port);
    switch (msg.type) {
      case 'select': {
        if (sessions.has(msg.port)) {
          state.selectedPort = msg.port;
          persist();
          broadcast();
        }
        break;
      }
      case 'note': {
        const text = String(msg.text || '').trim();
        if (!text || !s) return;
        if (s.ws?.readyState === WebSocket.OPEN && s.conn === 'connected') {
          send(s, {type: 'note', text});
          s.notesSent++;
        } else {
          s.notes.push({text, t: Date.now()});
        }
        addLog(s, 'you', text);
        break;
      }
      case 'pause':
        if (!s) return;
        s.paused = Boolean(msg.paused);
        send(s, {type: 'pause', paused: s.paused});
        addLog(s, 'sys', s.paused ? 'Paused by you' : 'Resumed');
        setActivity(s, s.paused ? 'Paused' : `Idle - waiting for ${s.agent}`);
        persist();
        break;
      case 'use':
        if (s) send(s, {type: 'use'});
        break;
      case 'label': {
        state.label = String(msg.label || '').trim().slice(0, 40);
        await chrome.storage.local.set({label: state.label});
        for (const sess of sessions.values()) send(sess, {type: 'label', label: state.label});
        broadcast();
        break;
      }
      case 'answer': {
        const r = s?.askResolvers.get(msg.id);
        if (r) {
          addLog(s, 'you', msg.text ? msg.text : 'Done');
          r(String(msg.text || ''));
        }
        break;
      }
      case 'pair': {
        const code = String(msg.code || '').trim().toUpperCase();
        await chrome.storage.local.set({code});
        for (const sess of sessions.values()) {
          sess.rejectedCode = null;
          sess.backoff = 1000;
          sess.ws?.close();
          sess.ws = null;
          setConn(sess, 'connecting');
        }
        connectAll(true);
        break;
      }
      case 'ports': {
        const parsed = String(msg.ports || '')
          .split(/[\s,;]+/)
          .map(x => Number(x.trim()))
          .filter(n => Number.isInteger(n) && n >= 1024 && n <= 65535);
        const unique = [...new Set(parsed)];
        state.configuredPorts = unique;
        if (unique.length) {
          await chrome.storage.local.set({ports: unique, port: unique[0]});
        } else {
          await chrome.storage.local.remove(['ports', 'port']);
        }
        for (const [p, sess] of sessions) {
          if (!unique.length) continue;
          if (!unique.includes(p) && !(unique.includes(DEFAULT_PORT) && p >= DEFAULT_PORT && p <= MAX_AUTO_PORT)) {
            sess.ws?.close();
            clearTimeout(sess.retryTimer);
            sessions.delete(p);
          }
        }
        if (unique.length && !unique.includes(state.selectedPort)) state.selectedPort = unique[0];
        broadcast();
        connectAll(true);
        break;
      }
      case 'scan':
        connectAll(true);
        break;
      case 'share': {
        if (!s) return;
        const [active] = await chrome.tabs.query({active: true, windowId: msg.windowId});
        if (!active) return;
        try {
          await addToGroup(s, active);
          setCurrent(s, active.id);
          addLog(s, 'sys', `${s.agent} can now use: ${active.title}`);
        } catch (e) {
          addLog(s, 'err', `Could not share the tab: ${e.message}`);
        }
        break;
      }
      case 'recStart':
        await recSetOn(true);
        addLog(s || getSession(state.selectedPort), 'sys', 'Recording started');
        break;
      case 'recStop':
        await recSetOn(false);
        addLog(s || getSession(state.selectedPort), 'sys', 'Recording stopped');
        break;
      case 'recSites': {
        const sites = String(msg.sites || '')
          .split(/[\s,;]+/)
          .map(x => x.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, ''))
          .filter(x => /^[a-z0-9.-]+$/.test(x));
        rec.sites = sites.length ? [...new Set(sites)] : [...REC_DEFAULT_SITES];
        await chrome.storage.local.set({recSites: rec.sites});
        broadcast();
        break;
      }
      case 'recExport':
        await chrome.storage.local.set({recLog: rec.events});
        port.postMessage({type: 'recLog', events: rec.events, person: state.label || state.browserName, summary: self.metaAds.summarize(rec.events)});
        break;
      case 'recSummary':
        port.postMessage({type: 'recSummary', text: self.metaAds.summaryText(self.metaAds.summarize(rec.events))});
        break;
      case 'recClear':
        rec.events = [];
        rec.ctx = {};
        await chrome.storage.local.set({recLog: []});
        broadcast();
        break;
      case 'clear':
        state.log = [];
        persist();
        broadcast();
        break;
    }
  });
});

chrome.notifications.onClicked.addListener(async () => {
  try {
    const win = await chrome.windows.getLastFocused();
    await chrome.sidePanel.open({windowId: win.id});
  } catch {}
});
