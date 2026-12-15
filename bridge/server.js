#!/usr/bin/env node
// Sidekick bridge: an MCP server (stdio) for Claude Code that forwards
// browser commands to the Sidekick Chrome extension over a local WebSocket.

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

import {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {StdioServerTransport} from '@modelcontextprotocol/sdk/server/stdio.js';
import {WebSocketServer} from 'ws';
import * as z from 'zod';

const VERSION = '0.1.24';
const BASE_PORT = 17345;
// A fresh session waits this long for the extension to find the bridge (it
// probes every few seconds), so the user never has to scan or reload.
const CONNECT_WAIT_MS = 35_000;
const MAX_AUTO_PORT = 17354;
function argValue(flag) {
  const i = process.argv.indexOf(flag);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : '';
}
const EXPLICIT_PORT = Number(argValue('--port') || process.env.SIDEKICK_PORT || process.env.WEB_PILOT_PORT || 0) || null;
const EXPLICIT_NAME = (argValue('--name') || process.env.SIDEKICK_NAME || process.env.WEB_PILOT_NAME || '').trim().slice(0, 24);
// Pairing code and state live in ~/.sidekick. The project was called Web Pilot
// before: carry its folder over once so existing browsers stay paired.
const HOME = process.env.SIDEKICK_HOME || process.env.WEB_PILOT_HOME || path.join(os.homedir(), '.sidekick');
const MEMORY_DIR = path.join(HOME, 'memory');
// Playbooks and learned locators live next to the notes, so one private repo
// (the memory repo) versions and backs up everything Sidekick knows about sites.
const WF_DIR = path.join(MEMORY_DIR, 'playbooks');
const LOC_DIR = path.join(MEMORY_DIR, 'locators');
const LOC_MAX = 300;
const LEGACY_HOME = path.join(os.homedir(), '.web-pilot');
if (!process.env.SIDEKICK_HOME && !process.env.WEB_PILOT_HOME && !fs.existsSync(HOME) && fs.existsSync(LEGACY_HOME)) {
  try {
    fs.cpSync(LEGACY_HOME, HOME, {recursive: true});
  } catch {}
}
const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
let activePort = EXPLICIT_PORT || BASE_PORT;
let clientAgent = '';

const KNOWN_AGENTS = {
  'claude-code': 'Claude',
  claude: 'Claude',
  antigravity: 'Antigravity',
  codex: 'Codex',
  cursor: 'Cursor',
  gemini: 'Gemini',
  'gemini-cli': 'Gemini',
  windsurf: 'Windsurf',
};
function formatAgentName(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  return KNOWN_AGENTS[s.toLowerCase()] || (s[0].toUpperCase() + s.slice(1)).slice(0, 24);
}
const agentName = () => EXPLICIT_NAME || clientAgent || 'Claude';

const log = (...a) => process.stderr.write(`[sidekick] ${a.join(' ')}\n`);

// ---------------------------------------------------------------- pairing --

function loadOrCreateCode() {
  const file = path.join(HOME, 'pairing-code');
  try {
    const c = fs.readFileSync(file, 'utf8').trim();
    if (c) return c;
  } catch {}
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(8);
  let code = '';
  for (let i = 0; i < 8; i++) {
    code += alphabet[bytes[i] % alphabet.length];
    if (i === 3) code += '-';
  }
  fs.mkdirSync(HOME, {recursive: true});
  fs.writeFileSync(file, code + '\n', {mode: 0o600});
  return code;
}

const PAIRING_CODE = loadOrCreateCode();

if (process.argv.includes('--print-code')) {
  console.log(PAIRING_CODE);
  process.exit(0);
}

// ------------------------------------------------------ extension channel --
// Several browsers can be connected at once (Chrome, Edge, Brave, other
// profiles). Claude works in one "current" browser at a time; pause and the
// user's notes are shared across all of them.

const conns = new Map(); // instanceId -> {id, ws, name, label, version, focusedAt}
let currentId = null;
let paused = false;
const notes = []; // {text, from}
let listenState = 'starting'; // listening | busy
let nextId = 1;
const pending = new Map(); // call id -> {resolve, reject, timer, conn}
const connectWaiters = new Set();

const labelOf = c => c.label || c.name;
function displayName(c) {
  const same = [...conns.values()].filter(x => labelOf(x) === labelOf(c));
  return same.length < 2 ? labelOf(c) : `${labelOf(c)} #${same.indexOf(c) + 1}`;
}
const names = () => [...conns.values()].map(displayName).join(', ');

function safeSend(ws, obj) {
  try {
    if (ws.readyState === 1) ws.send(JSON.stringify(obj));
  } catch {}
}

function broadcastState() {
  const cur = conns.get(currentId);
  const browsers = [...conns.values()].map(displayName);
  for (const c of conns.values()) {
    safeSend(c.ws, {
      type: 'state',
      paused,
      active: c.id === currentId,
      current: cur ? displayName(cur) : null,
      browsers,
      self: displayName(c),
    });
  }
}

function startWs(port = EXPLICIT_PORT || BASE_PORT) {
  const wss = new WebSocketServer({
    host: '127.0.0.1',
    port,
    maxPayload: 64 * 1024 * 1024,
    // Browsers always send Origin; only extensions get chrome-extension://.
    verifyClient: info => String(info.origin || '').startsWith('chrome-extension://'),
  });
  wss.on('listening', () => {
    activePort = port;
    listenState = 'listening';
    log(`listening on 127.0.0.1:${activePort} (${agentName()})`);
  });
  wss.on('error', err => {
    if (err.code === 'EADDRINUSE') {
      if (!EXPLICIT_PORT && port < MAX_AUTO_PORT) {
        startWs(port + 1);
        return;
      }
      if (listenState !== 'busy') {
        log(EXPLICIT_PORT ? `port ${port} busy - retrying` : `ports ${BASE_PORT}-${MAX_AUTO_PORT} all busy - retrying`);
      }
      listenState = 'busy';
      setTimeout(() => startWs(EXPLICIT_PORT || BASE_PORT), 3000);
    } else {
      log('ws error', err.message);
    }
  });
  wss.on('connection', ws => {
    let conn = null;
    const helloTimer = setTimeout(() => ws.close(), 5000);
    ws.on('message', raw => {
      let msg;
      try {
        msg = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (!conn) {
        if (msg.type !== 'hello') return;
        clearTimeout(helloTimer);
        if (typeof msg.code !== 'string' || normalizeCode(msg.code) !== normalizeCode(PAIRING_CODE)) {
          safeSend(ws, {type: 'unpaired'});
          ws.close();
          return;
        }
        const id = String(msg.instanceId || crypto.randomUUID());
        const old = conns.get(id);
        if (old && old.ws !== ws) old.ws.close();
        conn = {
          id,
          ws,
          name: String(msg.name || 'Browser'),
          label: String(msg.label || ''),
          version: msg.version,
          focusedAt: msg.focused ? Date.now() : old?.focusedAt || 0,
        };
        conns.set(id, conn);
        for (const t of msg.notes || []) notes.push({text: String(t), from: displayName(conn)});
        safeSend(ws, {type: 'welcome', version: VERSION, port: activePort, agent: agentName()});
        for (const [pid, p] of pending) {
          if (p.conn || p.connId !== id) continue;
          clearTimeout(p.grace);
          p.conn = conn;
          if (!(msg.running || []).includes(pid)) safeSend(ws, {type: 'call', id: pid, method: p.method, params: p.params});
        }
        log(`${displayName(conn)} connected (extension v${msg.version})`);
        broadcastState();
        for (const w of connectWaiters) w();
        connectWaiters.clear();
        return;
      }
      switch (msg.type) {
        case 'result': {
          const p = pending.get(msg.id);
          if (!p) return;
          pending.delete(msg.id);
          clearTimeout(p.timer);
          if (msg.error) p.reject(new Error(msg.error));
          else p.resolve(msg.result);
          break;
        }
        case 'note':
          if (msg.text) notes.push({text: String(msg.text), from: displayName(conn)});
          break;
        case 'pause':
          paused = Boolean(msg.paused);
          log(paused ? `paused from ${displayName(conn)}` : 'resumed');
          broadcastState();
          break;
        case 'focus':
          conn.focusedAt = Date.now();
          break;
        case 'use':
          currentId = conn.id;
          log(`user chose ${displayName(conn)}`);
          broadcastState();
          break;
        case 'label':
          conn.label = String(msg.label || '').slice(0, 40);
          broadcastState();
          break;
      }
    });
    ws.on('close', () => {
      clearTimeout(helloTimer);
      if (!conn || conns.get(conn.id)?.ws !== ws) return;
      conns.delete(conn.id);
      log(`${labelOf(conn)} disconnected`);
      for (const [id, p] of pending) {
        if (p.conn !== conn) continue;
        if (p.method === 'ask_user') {
          // The user may still be answering: give the extension 45 s to reconnect
          // (a sleeping MV3 worker does this) and then hand the question back to it.
          p.conn = null;
          p.grace = setTimeout(() => {
            clearTimeout(p.timer);
            p.reject(new Error(`${labelOf(conn)} disconnected while waiting for the user (browser closed or extension reloaded).`));
            pending.delete(id);
          }, 45_000);
          continue;
        }
        clearTimeout(p.timer);
        p.reject(new Error(`${labelOf(conn)} disconnected (browser closed or extension reloaded).`));
        pending.delete(id);
      }
      broadcastState();
    });
  });
}

function normalizeCode(c) {
  return c.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function waitForExtension(ms) {
  if (conns.size) return Promise.resolve(true);
  return new Promise(resolve => {
    const done = () => {
      clearTimeout(t);
      resolve(true);
    };
    const t = setTimeout(() => {
      connectWaiters.delete(done);
      resolve(false);
    }, ms);
    connectWaiters.add(done);
  });
}

function notConnectedText() {
  if (listenState === 'busy') {
    return EXPLICIT_PORT
      ? `Port ${EXPLICIT_PORT} is already in use by another session. Use another --port or stop that session.`
      : `All auto ports (${BASE_PORT}-${MAX_AUTO_PORT}) are in use. Pass --port <N> or stop a running session.`;
  }
  const lines = [
    `No browser with the Sidekick extension is connected on 127.0.0.1:${activePort}.`,
    'Ask the user to check that:',
    '1. The browser (Chrome, Edge, Brave...) is open and the Sidekick extension is installed and enabled.',
    `2. It is paired: open the Sidekick side panel and enter the pairing code ${PAIRING_CODE}`,
  ];
  if (activePort > MAX_AUTO_PORT || (EXPLICIT_PORT && EXPLICIT_PORT !== BASE_PORT)) {
    lines.push(`3. Port ${activePort} is listed under Settings -> Ports in the side panel (auto-discovery covers ${BASE_PORT}-${MAX_AUTO_PORT}).`);
  }
  return lines.join('\n');
}

function findConn(name) {
  const w = String(name).trim().toLowerCase();
  const list = [...conns.values()];
  return (
    list.find(c => c.id === name) ||
    list.find(c => displayName(c).toLowerCase() === w) ||
    list.find(c => labelOf(c).toLowerCase() === w) ||
    list.find(c => c.name.toLowerCase() === w) ||
    list.find(c => displayName(c).toLowerCase().startsWith(w)) ||
    list.find(c => displayName(c).toLowerCase().includes(w))
  );
}

function chooseText() {
  const list = [...conns.values()].sort((a, b) => b.focusedAt - a.focusedAt);
  let t = `Several browsers are connected: ${list.map(displayName).join(', ')}. Pick one with the browsers tool (action "use"), or pass browser to open.`;
  if (list[0]?.focusedAt) t += ` The user was most recently active in ${displayName(list[0])}.`;
  return t + ' If the user did not say which browser, ask them.';
}

async function pickConn(browser) {
  if (!conns.size && !(await waitForExtension(CONNECT_WAIT_MS))) throw new Error(notConnectedText());
  if (browser) {
    const c = findConn(browser);
    if (!c) throw new Error(`No connected browser called "${browser}". Connected: ${names()}.`);
    if (currentId !== c.id) {
      currentId = c.id;
      broadcastState();
    }
    return c;
  }
  const cur = conns.get(currentId);
  if (cur) return cur;
  if (currentId) {
    throw new Error(`The browser Claude was using is no longer connected. Connected now: ${names()}. Use the browsers tool to pick one, or ask the user.`);
  }
  if (conns.size === 1) {
    const [only] = conns.values();
    currentId = only.id;
    broadcastState();
    return only;
  }
  throw new Error(chooseText());
}

function callConn(conn, method, params = {}, timeoutMs = 90_000) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`Timed out after ${Math.round(timeoutMs / 1000)}s waiting for ${displayName(conn)} (${method}).`));
    }, timeoutMs);
    pending.set(id, {resolve, reject, timer, conn, connId: conn.id, method, params});
    safeSend(conn.ws, {type: 'call', id, method, params});
  });
}

// ------------------------------------------------------------------ trail --
// Sidekick keeps a local trail of what it did: host, masked path, step labels
// and errors. Never typed values, page text, titles or code: those can hold
// personal data. The trail is raw material the AI turns into general
// checklists (memory action "trail"); it stays on this PC (~/.sidekick/trails).
const TRAIL_DIR = path.join(HOME, 'trails');
const TRAIL_DAYS = 14;
const ID_SEGMENT = /^(\d{4,}|[0-9a-f]{16,}|[0-9a-f]{8}-[0-9a-f-]{20,})$/i;

function pruneTrails() {
  try {
    const cutoff = Date.now() - TRAIL_DAYS * 86_400_000;
    for (const f of fs.readdirSync(TRAIL_DIR)) {
      const p = path.join(TRAIL_DIR, f);
      if (fs.statSync(p).mtimeMs < cutoff) fs.unlinkSync(p);
    }
  } catch {}
}

// The page the last reply was about; used when a reply (e.g. act) does not repeat its URL.
let lastWhere = null;
function maskedUrl(method, params, result) {
  const head = String(result?.text || '').slice(0, 400);
  const m = head.match(/(?:^|\s)(https?:\/\/\S+)/);
  const raw = m ? m[1] : method === 'open' ? params?.url : '';
  try {
    const u = new URL(raw);
    const segs = u.pathname.split('/').filter(Boolean).map(x => (ID_SEGMENT.test(x) ? ':id' : x.slice(0, 40)));
    lastWhere = {host: u.hostname, path: '/' + segs.slice(0, 8).join('/')};
    return lastWhere;
  } catch {
    return lastWhere;
  }
}

// In-memory log of this session (richer than the file trail), used by the
// history / report / stats actions of the memory tool.
const runLog = [];
const SESSION_START = Date.now();
const estTokens = result => Math.ceil(String(result?.text || '').length / 4) + (result?.image ? 1200 : 0);

function recordTrail(method, params, result, err, ms = 0) {
  try {
    const where = maskedUrl(method, params, result);
    if (!where) return;
    const entry = {t: new Date().toISOString(), tool: method, ...where, ok: !err && !result?.isError, ms, tok: estTokens(result)};
    if (method === 'act' && Array.isArray(params?.steps)) {
      // Step kind and the visible label of the target; never the typed value.
      entry.steps = params.steps.slice(0, 12).map(s => ({do: s.do, target: String(s.do === 'set' ? Object.keys(s.fields || {}).join(', ') : s.text || s.key || '').slice(0, 60)}));
    }
    if (err || result?.isError) entry.err = String(err?.message || err || result?.text || '').replace(/\d{5,}/g, '#').slice(0, 160);
    runLog.push(entry);
    if (runLog.length > 1000) runLog.shift();
    fs.mkdirSync(TRAIL_DIR, {recursive: true});
    fs.appendFileSync(path.join(TRAIL_DIR, `${entry.t.slice(0, 10)}.jsonl`), JSON.stringify(entry) + '\n');
  } catch {}
}

// Notes say which sites they cover with a line "sites: host1, host2".
const hintedHosts = new Set();
function memoryHint(host) {
  if (!host || hintedHosts.has(host)) return '';
  try {
    const names = [];
    for (const f of fs.readdirSync(MEMORY_DIR).filter(x => x.endsWith('.md'))) {
      const head = fs.readFileSync(path.join(MEMORY_DIR, f), 'utf8').split('\n').slice(0, 8).join('\n');
      const line = head.match(/^sites:\s*(.+)$/im);
      if (line && line[1].split(/[,\s]+/).some(h => h && (host === h || host.endsWith('.' + h)))) names.push(f.slice(0, -3));
    }
    let flows = [];
    try {
      flows = fs.readdirSync(WF_DIR).filter(f => f.endsWith('.json')).map(f => JSON.parse(fs.readFileSync(path.join(WF_DIR, f), 'utf8'))).filter(w => w.site && (host === w.site || host.endsWith('.' + w.site))).map(w => w.name);
    } catch {}
    const parts = [];
    if (names.length) parts.push(`Notes exist for ${host}: ${names.join(', ')}. Read them first with the memory tool (action "read").`);
    if (flows.length) parts.push(`Saved routines for ${host}: ${flows.join(', ')} (workflow tool: show, then run).`);
    if (!parts.length) return '';
    hintedHosts.add(host); // mention each site once, and only once something exists for it
    return `\n\n[Sidekick memory] ${parts.join(' ')}`;
  } catch {
    return '';
  }
}

// ---- learned locators: label -> stable selector, per host, in the memory repo.
// Written by the bridge from what the extension reports, sent back as hints.
const locFile = host => path.join(LOC_DIR, `${String(host).toLowerCase().replace(/[^a-z0-9.-]/g, '_')}.json`);
function readLoc(host) {
  try {
    return JSON.parse(fs.readFileSync(locFile(host), 'utf8'));
  } catch {
    return {};
  }
}
function hintsFor(host, pagePath) {
  const out = {};
  for (const [k, v] of Object.entries(readLoc(host))) if (v.sel && k.startsWith(pagePath + '|')) out[k] = v.sel;
  return out;
}
function saveLearned(list) {
  try {
    const byHost = new Map();
    for (const e of list) if (e?.host && e.key && (e.sel || e.opts?.length)) (byHost.get(e.host) || byHost.set(e.host, []).get(e.host)).push(e);
    fs.mkdirSync(LOC_DIR, {recursive: true});
    for (const [host, items] of byHost) {
      const store = readLoc(host);
      let changed = false;
      for (const e of items) {
        const t = new Date().toISOString().slice(0, 10);
        if (e.opts) {
          if (JSON.stringify(store[e.key]?.opts) === JSON.stringify(e.opts)) continue;
          store[e.key] = {opts: e.opts.slice(0, 40), t};
        } else {
          if (store[e.key]?.sel === e.sel) continue;
          store[e.key] = {sel: e.sel, t};
        }
        changed = true;
      }
      if (!changed) continue;
      const keep = Object.entries(store).sort((a, b) => String(b[1].t).localeCompare(String(a[1].t))).slice(0, LOC_MAX);
      fs.writeFileSync(locFile(host), JSON.stringify(Object.fromEntries(keep.sort((a, b) => a[0].localeCompare(b[0]))), null, 1) + '\n');
    }
  } catch {}
}

// Dropdown options remembered per page (from fills and from form views), shown
// next to dropdowns whose options are only visible when they are open.
const optKey = (pagePath, label) => `${pagePath}|${String(label).toLowerCase().replace(/\s+/g, ' ').trim()}|~options`;
function learnOptionsFromForm(text) {
  if (!lastWhere?.host) return;
  const list = [];
  for (const line of String(text).split('\n')) {
    let m = line.match(/^\S+ select "([^"]+)".* options\(\d+\): (.+)$/);
    if (!m) m = line.match(/^\S+ radio-group "([^"]+)".* options: (.+)$/);
    if (!m || /\| …$/.test(m[2])) continue;
    const opts = m[2].split(' | ').map(x => x.trim()).filter(Boolean);
    if (opts.length > 1) list.push({host: lastWhere.host, key: optKey(lastWhere.path, m[1]), opts});
  }
  if (list.length) saveLearned(list);
}
function annotateOptions(text) {
  if (!lastWhere?.host) return text;
  const store = readLoc(lastWhere.host);
  return String(text)
    .split('\n')
    .map(line => {
      const m = line.match(/^\S+ combobox "([^"]+)"/);
      const known = m && store[optKey(lastWhere.path, m[1])]?.opts;
      return known ? `${line} [known options: ${known.join(' | ')}]` : line;
    })
    .join('\n');
}

// Playbooks used to live in ~/.sidekick/workflows: move them next to the notes.
(function migrateWorkflows() {
  try {
    const old = path.join(HOME, 'workflows');
    if (!fs.existsSync(old)) return;
    fs.mkdirSync(WF_DIR, {recursive: true});
    for (const f of fs.readdirSync(old).filter(x => x.endsWith('.json'))) {
      if (!fs.existsSync(path.join(WF_DIR, f))) fs.renameSync(path.join(old, f), path.join(WF_DIR, f));
    }
  } catch {}
})();

// look/read replies that are identical to the previous one are replaced by a
// one-line note (saves tokens on re-checks). full:true forces the full text.
// Recent act batches (kept in memory only, with typed values) for undo and for
// saving a workflow from what just worked.
const lastActs = [];
let suppressActLog = false;
const lastReply = new Map();
const SAME_MS = 10 * 60_000;
const SLOW_MS = 6000;
const NO_SLOW_NOTE = new Set(['ask_user', 'table', 'downloads', 'status']);

let shotCount = 0; // screenshots in a row without another tool in between
const SCREENSHOT_HINT =
  '(Sidekick: a screenshot costs far more tokens than text. Try look (form:true for a form), find, or read first; a section that is empty in look usually needs act scroll, then look again. Use screenshots only for layout or visuals.)';
async function call(method, params = {}, timeoutMs = 90_000, {browser} = {}) {
  const conn = await pickConn(browser);
  const {full, ...sendParams} = params;
  if (method === 'act' && lastWhere?.host) {
    const map = hintsFor(lastWhere.host, lastWhere.path);
    if (Object.keys(map).length) sendParams.loc = {host: lastWhere.host, map};
  }
  const t0 = Date.now();
  let result;
  try {
    result = (await callConn(conn, method, sendParams, timeoutMs)) || {};
  } catch (err) {
    recordTrail(method, sendParams, null, err, Date.now() - t0);
    throw err;
  }
  const ms = Date.now() - t0;
  if (result.learned) {
    saveLearned(result.learned);
    delete result.learned;
  }
  delete sendParams.loc;
  result.browser = displayName(conn);
  recordTrail(method, sendParams, result, null, ms);
  if ((method === 'look' || method === 'read') && typeof result.text === 'string' && !result.isError) {
    const key = `${conn.id}|${method}|${JSON.stringify(sendParams)}`;
    const prev = lastReply.get(key);
    if (!full && prev && prev.text === result.text && Date.now() - prev.t < SAME_MS) {
      result.text = `Unchanged since the previous ${method} (${ago(prev.t)}). Pass full:true to see it again.`;
    } else {
      lastReply.set(key, {text: result.text, t: Date.now()});
    }
  }
  if (method === 'act' && !suppressActLog && Array.isArray(sendParams.steps)) {
    lastActs.push({
      steps: sendParams.steps.map(({files, ...x}) => x),
      undo: result.undo || [],
      irreversible: result.irreversible || [],
      browser: conn.id,
    });
    if (lastActs.length > 20) lastActs.shift();
  }
  const host = maskedUrl(method, sendParams, result)?.host;
  if (method === 'look' && sendParams.form && typeof result.text === 'string' && !result.isError) {
    learnOptionsFromForm(result.text);
    result.text = annotateOptions(result.text);
  }
  const nudge = method === 'act' && typeof result.text === 'string' && !result.isError ? nudgeAfterAct(host, sendParams, result) : '';
  if (nudge) result.text += nudge;
  if (method === 'screenshot' && !result.isError) {
    // A picture costs far more tokens than text: point back at the text tools
    // on the first screenshot and then on every third one, so it does not nag.
    if (shotCount++ % 3 === 0) {
      result.text = (result.text ? result.text + '\n' : '') + SCREENSHOT_HINT;
    }
  } else if (method !== 'ask_user' && method !== 'status') {
    shotCount = 0;
  }
  const hint = host ? memoryHint(host) : '';
  if (hint && typeof result.text === 'string') result.text += hint;
  if (ms > SLOW_MS && !NO_SLOW_NOTE.has(method) && typeof result.text === 'string') result.text += `\n(took ${(ms / 1000).toFixed(1)}s)`;
  return result;
}

// ---------------------------------------------------------------- helpers --

// Every reply carries the user's panel notes, and says which browser it came
// from whenever more than one is connected.
function toContent(result) {
  const content = [];
  let text = '';
  if (notes.length) {
    const many = conns.size > 1;
    text +=
      'NOTE FROM THE USER (typed in the Sidekick side panel):\n' +
      notes.map(n => `- ${n.text}${many ? ` (from ${n.from})` : ''}`).join('\n') +
      '\n\n';
    notes.length = 0;
    for (const c of conns.values()) safeSend(c.ws, {type: 'notesDelivered'});
  }
  if (paused) text += '(The user has paused Sidekick from the side panel.)\n';
  const body = result?.text || '';
  if (body) text += conns.size > 1 && result.browser ? `[${result.browser}] ${body}` : body;
  if (text) content.push({type: 'text', text});
  if (result?.image) {
    content.push({type: 'image', data: result.image, mimeType: result.mime || 'image/jpeg'});
  }
  if (!content.length) content.push({type: 'text', text: 'OK'});
  return {content, isError: Boolean(result?.isError)};
}

const errorContent = err => toContent({text: String(err?.message || err), isError: true});

function tool(method, timeoutMs, prepare) {
  return async args => {
    try {
      const {browser, ...rest} = args;
      const params = prepare ? await prepare(rest) : rest;
      const t = typeof timeoutMs === 'function' ? timeoutMs(rest) : timeoutMs;
      return toContent(await call(method, params, t, {browser}));
    } catch (err) {
      return errorContent(err);
    }
  };
}

const MIME = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.svg': 'image/svg+xml', '.pdf': 'application/pdf',
  '.txt': 'text/plain', '.csv': 'text/csv', '.json': 'application/json',
  '.zip': 'application/zip', '.apk': 'application/vnd.android.package-archive',
  '.aab': 'application/octet-stream', '.mp4': 'video/mp4', '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
};

async function prepareSteps(args) {
  const steps = [];
  for (const step of args.steps) {
    if (step.do !== 'upload') {
      steps.push(step);
      continue;
    }
    const paths = Array.isArray(step.path) ? step.path : [step.path ?? step.value];
    const files = [];
    for (const p of paths) {
      if (typeof p !== 'string' || !p) throw new Error('upload step needs "path".');
      const abs = path.resolve(p);
      const stat = await fs.promises.stat(abs).catch(() => null);
      if (!stat?.isFile()) throw new Error(`upload: file not found: ${abs}`);
      if (stat.size > MAX_UPLOAD_BYTES) throw new Error(`upload: ${abs} is larger than 25 MB.`);
      files.push({
        name: path.basename(abs),
        mime: MIME[path.extname(abs).toLowerCase()] || 'application/octet-stream',
        b64: (await fs.promises.readFile(abs)).toString('base64'),
      });
    }
    steps.push({...step, path: undefined, files});
  }
  return {...args, steps};
}

// ------------------------------------------------------------------ tools --

const server = new McpServer(
  {name: 'sidekick', version: VERSION},
  {
    instructions:
      'Sidekick keeps notes about sites it has worked on (steps, answers, quirks, ids) in its memory. ' +
      'Before working on a site such as Play Console, Meta Ads Manager, GitHub or WhatsApp Web, call the memory tool (action "list", then "read"). ' +
      'After finishing something new or learning a quirk, save it with action "save". Never save passwords, codes, card or ID numbers. ' +
      'For a flow you have done before, check the workflow tool (list for the site) and run a saved routine instead of redoing it step by step. ' +
      'For a new form page: call look with form:true ONCE (whole page, sections, errors), then fill it with act steps of do:"set" and fields:{"Label":"value"} (many fields per step, read-back and errors come back); avoid screenshots and run_js unless these fail. ' +
      'When a flow worked, save it with workflow save (use ask for steps that spend money or publish). When something needs the human (login, code, file picker, payment, window to front), say so with ask_user and note it in memory.',
  },
);

const target = {
  ref: z.string().optional().describe('Element ref from look, e.g. "e12" (or "f3e12" in a frame).'),
  text: z.string().optional().describe('Or target by visible text / label, e.g. "Next". Exact match preferred.'),
  selector: z.string().optional().describe('Or target by CSS selector.'),
  role: z.string().optional().describe('With text: restrict to a role, e.g. "button", "link", "textbox".'),
  within: z.string().optional().describe('With text: only the match inside the row/block headed by this text, e.g. text "Edit" within "Budget" when a page has many identical Edit buttons.'),
};

// Models often write the step name differently ("key" for "press", "type" for
// "fill"). Accept the common ones instead of failing a whole batch.
const DO_ALIAS = {key: 'press', keypress: 'press', press_key: 'press', type: 'fill', input: 'fill', select: 'fill', choose: 'fill', tap: 'click', open: 'goto', navigate: 'goto', tick: 'check', untick: 'uncheck'};
function normalizeStep(s) {
  if (!s || typeof s !== 'object' || Array.isArray(s)) return s;
  const o = {...s};
  if (typeof o.do === 'string') o.do = DO_ALIAS[o.do.toLowerCase()] || o.do.toLowerCase();
  if (o.do === 'press' && !o.key && typeof o.value === 'string') {
    o.key = o.value;
    delete o.value;
  }
  if (o.do === 'goto' && !o.url && typeof o.value === 'string') {
    o.url = o.value;
    delete o.value;
  }
  return o;
}

const StepShape = z.object({
  do: z
    .enum(['click', 'fill', 'set', 'check', 'uncheck', 'press', 'hover', 'focus', 'scroll', 'upload', 'wait', 'goto', 'back', 'reload'])
    .describe('Action to run. set fills many fields by label in one step (see fields).'),
  fields: z
    .record(z.union([z.string(), z.number(), z.boolean()]))
    .optional()
    .describe('set: {"Field label": value, ...}. Works for text, select, custom dropdown/combobox, radio group (option text), checkbox (true/false), time ("6:30 PM", also segmented hour/minute inputs) and date ("2026-12-30", converted to the field\'s format). Prefix a section to disambiguate: "Budget & schedule > Daily budget". The reply gives each saved value and any validation error.'),
  ...target,
  value: z
    .union([z.string(), z.number(), z.boolean()])
    .optional()
    .describe('fill: text for inputs; option text for select/combobox/radio group; true/false for checkbox.'),
  key: z.string().optional().describe('press: key such as "Enter", "Tab", "Escape", "ArrowDown", "Control+a".'),
  path: z.union([z.string(), z.array(z.string())]).optional().describe('upload: absolute local file path(s).'),
  url: z.string().optional().describe('goto: URL to load in the current tab.'),
  until: z.string().optional().describe('wait: resolve when this text appears on the page.'),
  gone: z.string().optional().describe('wait: resolve when this text disappears.'),
  ms: z.number().optional().describe('wait: fixed pause in ms (avoid; prefer until/gone).'),
  download: z.boolean().optional().describe('wait: wait until a download started during this act finishes; reports its file path.'),
  amount: z.number().optional().describe('scroll: pixels (negative = up). Without ref/amount scrolls one screen down.'),
  timeout: z.number().optional().describe('Max ms for this step (wait default 10000).'),
  trusted: z.boolean().optional().describe('Use real OS-level input via the Chrome debugger (shows a debugging bar). Only for sites that ignore normal clicks/keys. On a set step: type every text field with real keystrokes (select all, type, Tab).'),
  typed: z.array(z.string()).optional().describe('set: labels of the fields to type with real keystrokes (select all, type, Tab) because the page ignores a plain fill, e.g. a budget amount that reads back right but is not saved.'),
  optional: z.boolean().optional().describe('Continue the batch even if this step fails.'),
  ask: z.string().optional().describe('Saved routines only: this step needs the user\'s OK first (say why, e.g. "Tracking section: pixel and events"). It is skipped on run unless included.'),
  section: z.string().optional().describe('Saved routines only: group name; each group runs as its own act, and groups can be run on their own.'),
});
const Step = z.preprocess(normalizeStep, StepShape);

server.registerTool(
  'open',
  {
    description:
      'Open a URL in the user\'s browser, in a tab inside the orange "Claude" tab group, and return a compact view of the page (same as look). newTab:false reuses the current Claude tab. ' +
      'When several browsers are connected (e.g. Chrome, Edge, Brave), pass browser to choose one; it stays selected for later calls.',
    inputSchema: {
      url: z.string().describe('URL to open.'),
      newTab: z.boolean().optional().describe('Default true.'),
      browser: z.string().optional().describe('Which connected browser to use, e.g. "Edge", "Brave", "Chrome", or a name the user gave it.'),
    },
  },
  tool('open', 60_000),
);

server.registerTool(
  'look',
  {
    description:
      'Compact view of the current Claude tab: headings, errors, dialogs, and every interactive element as one line "ref kind \\"name\\" = value". ' +
      'Fields marked [user fills] are sensitive (passwords, card/bank numbers, IDs, codes) and must be left for the user (use ask_user). ' +
      'By default only the main content is listed when the page has a main landmark; use scope "all" for everything.',
    inputSchema: {
      scope: z.string().optional().describe('"main" (default), "all", "viewport", a ref, or a CSS selector.'),
      max: z.number().optional().describe('Max elements to list (default 150).'),
      full: z.boolean().optional().describe('Show the full view even if nothing changed since the last look.'),
      sweep: z.boolean().optional().describe('Scroll through the page once first so lazily drawn sections render (automatic on Facebook/Meta; also shows a hidden tab).'),
      form: z.boolean().optional().describe('Whole-page form view in ONE call: summary, errors, required-and-empty fields, open dialogs, then every field and button by section with value and error state. Scrolls through the page first (sweep) and ignores scope.'),
    },
  },
  tool('look', 30_000),
);

server.registerTool(
  'act',
  {
    description:
      'Run a batch of steps in the current Claude tab, in order, stopping at the first failure. Batch as many steps as you can (fill a whole form, then click) - each call costs a round trip. ' +
      'Target elements by ref (from look), text, or selector. fill works on text inputs, textareas, selects, custom dropdowns/comboboxes, radio groups (value = option text) and checkboxes (true/false). ' +
      'Returns per-step results plus what changed on the page (new elements, errors, URL). After a full page load, refs from the old page are invalid; steps using text/selector still work. ' +
      'Do not put irreversible steps (submit, pay, delete, publish) in a batch unless the user approved them.',
    inputSchema: {
      steps: z.array(Step).min(1).describe('Steps to run in order.'),
      look: z.boolean().optional().describe('Return a full look of the page afterwards instead of the change summary.'),
    },
  },
  tool('act', args => 30_000 + args.steps.reduce((t, s) => t + (s.timeout ?? (s.do === 'wait' ? (s.download ? 60_000 : 10_000) : 15_000)), 0), prepareSteps),
);

function csvCell(v) {
  const s = String(v ?? '');
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function tsvCell(v) {
  return String(v ?? '').replace(/[\t\n\r]+/g, ' ');
}

server.registerTool(
  'table',
  {
    description:
      'Read a data table or grid from the current page as rows, scrolling through virtualized grids (e.g. Ads Manager, dashboards; down and sideways) to collect every row. ' +
      'look lists tables as "eN table ...". Pick columns and filter to keep the output small. saveTo writes all rows to a CSV file and returns a preview.',
    inputSchema: {
      ref: z.string().optional().describe('Table ref from look (default: the biggest table on the page).'),
      text: z.string().optional().describe('Or pick the table whose name/headers contain this text.'),
      selector: z.string().optional(),
      columns: z.array(z.string()).optional().describe('Only these columns (header names, partial match ok).'),
      filter: z.string().optional().describe('Only rows containing this text in any cell.'),
      maxRows: z.number().optional().describe('Default 500, max 5000.'),
      scroll: z.boolean().optional().describe('Scroll virtualized grids to load all rows (default true).'),
      saveTo: z.string().optional().describe('Absolute path of a .csv file to write all rows to.'),
    },
  },
  async args => {
    try {
      const {saveTo, ...params} = args;
      const r = await call('table', params, 300_000);
      if (r?.isError) return toContent(r);
      const t = r.table;
      let head = `Table ${JSON.stringify(t.name || '')} (${t.ref}): ${t.matched} row${t.matched === 1 ? '' : 's'}`;
      if (args.filter) head += ` matching ${JSON.stringify(args.filter)} (of ${t.total})`;
      if (t.expected && t.total < t.expected) head += ` - the grid reports ${t.expected}; some rows may not have loaded`;
      const tsv = rows => [t.headers, ...rows].map(row => row.map(tsvCell).join('\t')).join('\n');
      let body;
      if (saveTo) {
        const file = path.resolve(saveTo);
        await fs.promises.mkdir(path.dirname(file), {recursive: true});
        const csv = [t.headers, ...t.rows].map(row => row.map(csvCell).join(',')).join('\r\n') + '\r\n';
        await fs.promises.writeFile(file, '﻿' + csv, 'utf8');
        body = `Saved ${t.rows.length} rows x ${t.headers.length} columns to ${file}\nPreview:\n${tsv(t.rows.slice(0, 5))}`;
      } else {
        body = tsv(t.rows);
        if (body.length > 20_000) {
          let n = t.rows.length;
          while (n > 1 && tsv(t.rows.slice(0, n)).length > 20_000) n = Math.floor(n * 0.8);
          body = `${tsv(t.rows.slice(0, n))}\n… ${t.rows.length - n} more rows not shown. Use columns/filter, or saveTo for the full table.`;
        }
      }
      return toContent({...r, text: `${head}\n${body}`});
    } catch (err) {
      return errorContent(err);
    }
  },
);

const TEXT_EXT = /\.(csv|tsv|txt|json|xml|html?|md|log)$/i;

server.registerTool(
  'downloads',
  {
    description:
      'Browser downloads. list: recent downloads. wait: wait for a download (started in the last minute, or after `since`) to finish and get its file path. ' +
      'read: return the text of a downloaded CSV/TXT/JSON file (latest finished one, or by id). Tip: an act batch can end with {do:"wait", download:true} after clicking Export.',
    inputSchema: {
      action: z.enum(['list', 'wait', 'read']),
      id: z.number().optional().describe('Download id (read).'),
      timeoutSec: z.number().optional().describe('wait: default 60.'),
      since: z.number().optional().describe('wait: epoch ms; only downloads started after this.'),
      maxChars: z.number().optional().describe('read: default 20000.'),
      offset: z.number().optional().describe('read: character offset.'),
    },
  },
  async args => {
    try {
      if (args.action !== 'read') {
        return toContent(await call('downloads', args, ((args.timeoutSec ?? 60) + 15) * 1000));
      }
      const r = await call('downloads', {action: 'info', id: args.id});
      const d = r.download;
      if (d.state !== 'complete') return toContent({...r, text: `${r.text}\nNot finished yet; use downloads wait first.`, isError: true});
      if (!TEXT_EXT.test(d.filename)) {
        return toContent({...r, text: `${r.text}\nNot a text file; open it with your own file tools if needed.`});
      }
      const text = (await fs.promises.readFile(d.filename, 'utf8')).replace(/^﻿/, '');
      const offset = args.offset ?? 0;
      const max = args.maxChars ?? 20_000;
      const part = text.slice(offset, offset + max);
      const more = text.length > offset + max ? `\n… ${text.length - offset - max} more chars (offset ${offset + max}).` : '';
      return toContent({...r, text: `${r.text}\n---\n${part}${more}`});
    } catch (err) {
      return errorContent(err);
    }
  },
);

server.registerTool(
  'read',
  {
    description: 'Read the visible text of the page or part of it (tables come out tab-separated). Use for content, instructions, lists, data.',
    inputSchema: {
      scope: z.string().optional().describe('"main" (default), "all", a ref, or a CSS selector.'),
      maxChars: z.number().optional().describe('Default 6000.'),
      offset: z.number().optional().describe('Character offset to continue a long text.'),
      full: z.boolean().optional().describe('Show the full text even if nothing changed since the last read.'),
      sweep: z.boolean().optional().describe('Scroll through the page once first so lazily drawn sections render.'),
    },
  },
  tool('read', 30_000),
);

server.registerTool(
  'find',
  {
    description: 'Find elements and text on the current page matching a query (case-insensitive). Faster and smaller than a full look.',
    inputSchema: {
      query: z.string().describe('Text to search for.'),
      sweep: z.boolean().optional().describe('Scroll through the page once first so lazily drawn sections render.'),
    },
  },
  tool('find', 30_000),
);

server.registerTool(
  'tabs',
  {
    description:
      'Manage Claude tabs. list: tabs in the Claude group (and the user\'s active tab). switch/close: by tab id. share_active: add the user\'s currently active tab to the Claude group so you can work in it (only when the user asked).',
    inputSchema: {
      action: z.enum(['list', 'switch', 'close', 'share_active']),
      tab: z.number().optional().describe('Tab id for switch/close.'),
    },
  },
  tool('tabs', 30_000),
);

server.registerTool(
  'screenshot',
  {
    description: 'Screenshot of the visible part of the current Claude tab. Use only when layout/visuals matter; look is faster.',
    inputSchema: {quality: z.number().optional().describe('JPEG quality 10-90, default 60.')},
  },
  tool('screenshot', 30_000),
);

server.registerTool(
  'ask_user',
  {
    description:
      'Show a "Needs you" request in the Sidekick side panel (plus a desktop notification) and wait for the user to answer or click Done. ' +
      'Use for sign-in, passwords, payments, ID/tax numbers, verification codes, CAPTCHAs, or a choice only the user can make.',
    inputSchema: {
      message: z.string().describe('What the user needs to do or answer.'),
      timeoutSec: z.number().optional().describe('Default 300.'),
    },
  },
  tool('ask_user', args => ((args.timeoutSec ?? 300) + 15) * 1000),
);

server.registerTool(
  'run_js',
  {
    description:
      'Evaluate JavaScript in the page (main world) and return the JSON result. Escape hatch for things the other tools cannot do. Uses the Chrome debugger briefly (a bar may flash).',
    inputSchema: {code: z.string().describe('Expression or function body; "return" and "await" are allowed.')},
  },
  tool('run_js', 60_000),
);

function ago(t) {
  if (!t) return '';
  const s = Math.round((Date.now() - t) / 1000);
  return s < 60 ? `${s}s ago` : s < 3600 ? `${Math.round(s / 60)} min ago` : `${Math.round(s / 3600)} h ago`;
}

async function browserLines() {
  const list = [...conns.values()];
  const lastFocused = list.reduce((a, c) => (c.focusedAt > (a?.focusedAt || 0) ? c : a), null);
  return Promise.all(
    list.map(async c => {
      let detail = '';
      try {
        detail = (await callConn(c, 'status', {}, 4000))?.text || '';
      } catch (e) {
        detail = `(not responding: ${e.message})`;
      }
      const tags = [c.id === currentId ? 'IN USE' : '', c === lastFocused && c.focusedAt ? `user last active here ${ago(c.focusedAt)}` : '', `extension v${c.version}`]
        .filter(Boolean)
        .join(', ');
      return `- ${displayName(c)}${tags ? ` [${tags}]` : ''}: ${detail}`;
    }),
  );
}

server.registerTool(
  'browsers',
  {
    description:
      'List the connected browsers (Chrome, Edge, Brave, other profiles) and which one Claude is working in, or switch with action "use". ' +
      'Each browser has its own Claude tab group, logins and tabs.',
    inputSchema: {
      action: z.enum(['list', 'use']).optional().describe('Default list.'),
      name: z.string().optional().describe('use: browser name, e.g. "Edge" or a name the user gave it.'),
    },
  },
  async ({action = 'list', name}) => {
    try {
      if (!conns.size && !(await waitForExtension(CONNECT_WAIT_MS))) throw new Error(notConnectedText());
      if (action === 'use') {
        if (!name) throw new Error('use needs "name".');
        const c = await pickConn(name);
        return toContent({text: `Now working in ${displayName(c)}.\n${(await browserLines()).join('\n')}`});
      }
      if (!conns.get(currentId) && conns.size === 1) await pickConn();
      return toContent({text: `Connected browsers:\n${(await browserLines()).join('\n')}${conns.get(currentId) ? '' : '\nNo browser chosen yet.'}`});
    } catch (err) {
      return errorContent(err);
    }
  },
);

// Refuse to store things that look like secrets (card numbers, codes, tokens).
function luhn(d) {
  let sum = 0;
  for (let i = 0; i < d.length; i++) {
    let n = Number(d[d.length - 1 - i]);
    if (i % 2) n = n * 2 > 9 ? n * 2 - 9 : n * 2;
    sum += n;
  }
  return sum % 10 === 0;
}
function secretLike(text) {
  if (/(password|passcode|passwd|otp|one[- ]time code|secret|api[_ -]?key|token)\s*(is|:|=)\s*\S{4,}/i.test(text)) return 'a password, code or key';
  if (/\b(AKIA[0-9A-Z]{12,}|gh[pousr]_[A-Za-z0-9]{20,}|sk-[A-Za-z0-9]{20,}|eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,})/.test(text)) return 'an access token';
  for (const m of text.matchAll(/\b(?:\d[ -]?){13,19}\b/g)) {
    const d = m[0].replace(/\D/g, '');
    if (d.length >= 13 && d.length <= 19 && luhn(d) && !/^(act|id)/i.test(text.slice(Math.max(0, m.index - 4), m.index))) return 'a card number';
  }
  return '';
}

// Compact view of the local trail: pages seen, steps used, errors met.
function trailSummary(site) {
  let files = [];
  try {
    files = fs.readdirSync(TRAIL_DIR).filter(f => f.endsWith('.jsonl')).sort().slice(-TRAIL_DAYS);
  } catch {}
  const hosts = new Map();
  for (const f of files) {
    for (const line of fs.readFileSync(path.join(TRAIL_DIR, f), 'utf8').split('\n')) {
      if (!line) continue;
      let e;
      try {
        e = JSON.parse(line);
      } catch {
        continue;
      }
      if (site && !e.host.includes(site)) continue;
      const h = hosts.get(e.host) || {pages: new Map(), steps: new Map(), errs: new Map(), n: 0};
      hosts.set(e.host, h);
      h.n++;
      h.pages.set(e.path, (h.pages.get(e.path) || 0) + 1);
      for (const s of e.steps || []) {
        const k = s.target ? `${s.do} "${s.target}"` : s.do;
        h.steps.set(k, (h.steps.get(k) || 0) + 1);
      }
      if (e.err) h.errs.set(e.err, (h.errs.get(e.err) || 0) + 1);
    }
  }
  if (!hosts.size) return site ? `No trail for "${site}".` : 'No trail yet.';
  const top = (m, k) => [...m].sort((a, b) => b[1] - a[1]).slice(0, k);
  return [...hosts]
    .map(([host, h]) =>
      [
        `${host} (${h.n} calls)`,
        `pages: ${top(h.pages, 12).map(([p, c]) => `${p} x${c}`).join(', ')}`,
        `steps: ${top(h.steps, 15).map(([p, c]) => `${p} x${c}`).join(', ') || '-'}`,
        `errors: ${top(h.errs, 6).map(([p, c]) => `${p} x${c}`).join(' | ') || '-'}`,
      ].join('\n'),
    )
    .join('\n\n');
}


// ---- history / stats / report (built from the run log and the trail files) --
const hhmm = iso => iso.slice(11, 19);
const secs = ms => (ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${ms}ms`);
const stepLabel = e => (e.steps?.length ? ' ' + e.steps.map(x => (x.target ? `${x.do}"${x.target}"` : x.do)).join(',') : '');

function loadTrail(days = TRAIL_DAYS) {
  const out = [];
  try {
    for (const f of fs.readdirSync(TRAIL_DIR).filter(x => x.endsWith('.jsonl')).sort().slice(-days)) {
      for (const line of fs.readFileSync(path.join(TRAIL_DIR, f), 'utf8').split('\n')) {
        if (!line) continue;
        try {
          out.push(JSON.parse(line));
        } catch {}
      }
    }
  } catch {}
  return out;
}

function historyText(site, limit = 25) {
  const list = runLog.filter(e => !site || e.host.includes(site)).slice(-limit);
  if (!list.length) return 'No steps recorded in this session yet.';
  return list
    .map(e => `${hhmm(e.t)} ${e.ok ? 'ok ' : 'ERR'} ${e.tool}${stepLabel(e)} ${e.host}${e.path === '/' ? '' : e.path} ${secs(e.ms)} ~${e.tok}tok${e.err ? ` - ${e.err}` : ''}`)
    .join('\n');
}

function statsText(site) {
  const list = loadTrail().filter(e => e.ms != null && (!site || e.host.includes(site)));
  if (!list.length) return 'No timing data yet (it is recorded from this version on).';
  const by = new Map();
  for (const e of list) {
    const b = by.get(e.tool) || {n: 0, ms: 0, tok: 0, max: 0, err: 0};
    by.set(e.tool, b);
    b.n++;
    b.ms += e.ms;
    b.tok += e.tok || 0;
    b.max = Math.max(b.max, e.ms);
    if (!e.ok) b.err++;
  }
  const rows = [...by].sort((a, b) => b[1].tok - a[1].tok).map(([k, b]) => `${k}: ${b.n} calls, avg ${secs(Math.round(b.ms / b.n))}, max ${secs(b.max)}, avg ~${Math.round(b.tok / b.n)}tok, total ~${b.tok}tok${b.err ? `, ${b.err} errors` : ''}`);
  const slow = [...list].sort((a, b) => b.ms - a.ms).slice(0, 5).map(e => `${secs(e.ms)} ${e.tool}${stepLabel(e)} ${e.host}${e.path}`);
  const big = [...list].sort((a, b) => (b.tok || 0) - (a.tok || 0)).slice(0, 5).map(e => `~${e.tok}tok ${e.tool} ${e.host}${e.path}`);
  return `${list.length} calls, last ${TRAIL_DAYS} days${site ? ` on ${site}` : ''}\nBy tool (most tokens first):\n${rows.join('\n')}\nSlowest:\n${slow.join('\n')}\nLargest replies:\n${big.join('\n')}`;
}

function reportText(site) {
  const list = runLog.filter(e => !site || e.host.includes(site));
  if (!list.length) return 'Nothing done in this session yet.';
  const total = list.reduce((a, e) => a + e.ms, 0);
  const tok = list.reduce((a, e) => a + (e.tok || 0), 0);
  const errs = list.filter(e => !e.ok);
  const lines = [`Session report: ${list.length} calls over ${secs(Date.now() - SESSION_START)} (${secs(total)} waiting on the browser), ~${tok} tokens of replies, ${errs.length} failed.`];
  const hosts = new Map();
  for (const e of list) {
    const h = hosts.get(e.host) || {pages: new Set(), acts: [], n: 0};
    hosts.set(e.host, h);
    h.n++;
    h.pages.add(e.path);
    for (const x of e.steps || []) if (x.do !== 'wait') h.acts.push(x.target ? `${x.do} "${x.target}"` : x.do);
  }
  for (const [host, h] of hosts) {
    lines.push(`\n${host}: ${h.n} calls, ${h.pages.size} page${h.pages.size === 1 ? '' : 's'}`);
    lines.push(`  pages: ${[...h.pages].slice(0, 8).join(', ')}`);
    if (h.acts.length) lines.push(`  actions (${h.acts.length}): ${h.acts.slice(0, 25).join(', ')}${h.acts.length > 25 ? ', ...' : ''}`);
  }
  if (errs.length) lines.push('\nFailures:', ...errs.slice(-8).map(e => `  ${hhmm(e.t)} ${e.tool}${stepLabel(e)}: ${e.err}`));
  const slow = [...list].sort((a, b) => b.ms - a.ms).slice(0, 3).filter(e => e.ms > 2000);
  if (slow.length) lines.push('\nSlowest:', ...slow.map(e => `  ${secs(e.ms)} ${e.tool}${stepLabel(e)} ${e.host}${e.path}`));
  return lines.join('\n');
}

// Memory: per-user notes about sites, kept in ~/.sidekick/memory (not in the repo).
const memName = n => String(n || '').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
server.registerTool(
  'memory',
  {
    description:
      'Sidekick\'s own notes about sites and tasks it has done before (how to do them, answers used, quirks, ids). ' +
      'list: names + first line. read: one note. save: write a note (replaces it; use append to add to the end). ' +
      'trail: a compact summary of what Sidekick did recently on a site (pages, steps, errors; no typed values). ' +
      'Check notes before working on a known site. After a task, turn the trail into a SHORT GENERAL checklist (where to go, what to prepare first, order and blockers, quirks) ' +
      'and save it; put a line "sites: host1, host2" at the top so the note is found again. Never store passwords, codes, card or ID numbers.',
    inputSchema: {
      action: z.enum(['list', 'read', 'save', 'trail', 'history', 'report', 'stats']).describe('list, read, save, trail (recent work on a site, to turn into a checklist), history (this session\'s steps with results and timing), report (summary of this session), stats (timing and token use by tool, last 14 days).'),
      site: z.string().optional().describe('trail/history/report/stats: host to look at, e.g. "play.google.com" (default: all).'),
      limit: z.number().optional().describe('history: how many recent steps (default 25).'),
      name: z.string().optional().describe('Note name, e.g. "play-console-new-app" or "meta-ads-manager".'),
      text: z.string().optional().describe('save: the note, in short markdown.'),
      append: z.boolean().optional().describe('save: add to the end of the note instead of replacing it.'),
    },
  },
  async ({action, name, text, append, site, limit}) => {
    try {
      fs.mkdirSync(MEMORY_DIR, {recursive: true});
      if (action === 'list') {
        const files = fs.readdirSync(MEMORY_DIR).filter(f => f.endsWith('.md')).sort();
        if (!files.length) return toContent({text: 'No notes yet.'});
        return toContent({
          text: files
            .map(f => {
              const first = fs.readFileSync(path.join(MEMORY_DIR, f), 'utf8').split('\n').find(l => l.trim() && !/^sites:/i.test(l)) || '';
              return `${f.slice(0, -3)} - ${first.replace(/^#+\s*/, '').slice(0, 100)}`;
            })
            .join('\n'),
        });
      }
      if (action === 'trail') return toContent({text: trailSummary(site)});
      if (action === 'history') return toContent({text: historyText(site, limit)});
      if (action === 'report') return toContent({text: reportText(site)});
      if (action === 'stats') return toContent({text: statsText(site)});
      const n = memName(name);
      if (!n) throw new Error(`${action} needs "name".`);
      const file = path.join(MEMORY_DIR, `${n}.md`);
      if (action === 'read') {
        if (!fs.existsSync(file)) throw new Error(`No note called "${n}". Use list.`);
        return toContent({text: fs.readFileSync(file, 'utf8')});
      }
      if (!text) throw new Error('save needs "text".');
      const bad = secretLike(text);
      if (bad) throw new Error(`Not saved: the note looks like it holds ${bad}. Remove it and save again.`);
      if (append && fs.existsSync(file)) fs.appendFileSync(file, `\n${text}\n`);
      else fs.writeFileSync(file, text.endsWith('\n') ? text : `${text}\n`);
      return toContent({text: `Saved note "${n}" (${fs.statSync(file).size} bytes).`});
    } catch (err) {
      return errorContent(err);
    }
  },
);

// ---------------------------------------------------------------- workflows --
// A workflow is a saved list of act steps, optionally with {{params}}, that runs
// as ONE call. Stored in ~/.sidekick/workflows (this PC only).
const RISKY_STEP = /\b(submit|pay|purchase|buy|place order|order|delete|remove|publish|send|confirm|approve|transfer|checkout|post)\b/i;
const wfFile = n => path.join(WF_DIR, `${memName(n)}.json`);
const riskySteps = steps => steps.filter(st => st.do === 'click' && RISKY_STEP.test(String(st.text || st.selector || '')));
const actTimeout = steps => 30_000 + steps.reduce((t, x) => t + (x.timeout ?? (x.do === 'wait' ? (x.download ? 60_000 : 10_000) : 15_000)), 0);

function placeholders(steps) {
  return [...new Set([...JSON.stringify(steps).matchAll(/\{\{\s*([\w-]+)\s*\}\}/g)].map(m => m[1]))];
}

function substitute(steps, args = {}) {
  const missing = placeholders(steps).filter(k => args[k] === undefined);
  if (missing.length) throw new Error(`Missing args: ${missing.join(', ')}.`);
  const fix = v => {
    if (typeof v === 'string') {
      const whole = v.match(/^\{\{\s*([\w-]+)\s*\}\}$/);
      if (whole) return args[whole[1]];
      return v.replace(/\{\{\s*([\w-]+)\s*\}\}/g, (_, k) => String(args[k]));
    }
    if (Array.isArray(v)) return v.map(fix);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fix(x)]));
    return v;
  };
  return fix(steps);
}

const stepText = x => {
  const t = x.do === 'set' ? Object.entries(x.fields || {}).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(', ') : x.text || x.selector || x.ref || x.url || x.key || x.until || '';
  return `${x.do} ${t}`.trim() + (x.ask ? `  [ASK FIRST: ${x.ask}]` : '');
};

function groupBySection(steps) {
  const groups = [];
  for (const st of steps) {
    const name = st.section ?? st.__s ?? '';
    const last = groups[groups.length - 1];
    if (last && last.name === name) last.steps.push(st);
    else groups.push({name, steps: [st]});
  }
  return groups;
}

// ---- playbook files: versions, history, patches, aliases --------------------
const WF_HIST = path.join(WF_DIR, '.history');
const WF_KEEP = 5;

function readPlaybook(n) {
  if (!fs.existsSync(wfFile(n))) throw new Error(`No routine called "${n}". Use list.`);
  return JSON.parse(fs.readFileSync(wfFile(n), 'utf8'));
}

// Every write bumps the version, appends to a short change log, keeps the old
// version in playbooks/.history (last 5) and replaces the file atomically.
function writePlaybook(w, change) {
  const file = wfFile(w.name);
  let prev = null;
  try {
    prev = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {}
  w.version = (prev?.version || 0) + 1;
  w.log = [...(prev?.log || []), {v: w.version, t: new Date().toISOString().slice(0, 10), change}].slice(-20);
  fs.mkdirSync(WF_DIR, {recursive: true});
  if (prev) {
    fs.mkdirSync(WF_HIST, {recursive: true});
    fs.writeFileSync(path.join(WF_HIST, `${w.name}.v${prev.version || 0}.json`), JSON.stringify(prev, null, 2));
    const olds = fs
      .readdirSync(WF_HIST)
      .filter(f => f.startsWith(`${w.name}.v`))
      .map(f => ({f, v: Number(f.match(/\.v(\d+)\.json$/)?.[1] || 0)}))
      .sort((a, b) => b.v - a.v)
      .slice(WF_KEEP);
    for (const o of olds) fs.unlinkSync(path.join(WF_HIST, o.f));
  }
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(w, null, 2));
  fs.renameSync(tmp, file);
  return w;
}

function applyAliases(steps, aliases = {}) {
  if (!Object.keys(aliases).length) return steps;
  return steps.map(st =>
    st.do === 'set' && st.fields
      ? {...st, fields: Object.fromEntries(Object.entries(st.fields).map(([k, v]) => [aliases[k] || k, v])), ...(st.typed ? {typed: st.typed.map(k => aliases[k] || k)} : {})}
      : st,
  );
}

// A small, reviewable edit of one step. Never changes ask-first items or adds a
// risky click unless the user approved it.
function patchPlaybook(w, {step, change, rename, dropFields, remove, add}, approve) {
  const steps = w.steps;
  const check = x => {
    const r = StepShape.safeParse(normalizeStep(x));
    if (!r.success) throw new Error(`Invalid step: ${r.error.issues[0]?.path.join('.') || ''} ${r.error.issues[0]?.message}`);
    const bad = secretLike(JSON.stringify(r.data));
    if (bad) throw new Error(`Not saved: the step looks like it holds ${bad}. Use a {{param}} for it.`);
    return r.data;
  };
  if (add) {
    const st = check(add);
    if (riskySteps([st]).length && !approve) throw new Error('That step clicks something risky (submit, pay, delete, publish...). Ask the user, then patch again with approve:true.');
    const idx = Math.max(0, Math.min(steps.length, Number(step ?? steps.length)));
    steps.splice(idx, 0, st);
    return `added as step ${idx + 1}: ${stepText(st)}`;
  }
  const i = Number(step) - 1;
  if (!(i >= 0 && i < steps.length)) throw new Error(`step must be 1-${steps.length}.`);
  const old = steps[i];
  if (remove) {
    if ((old.ask || riskySteps([old]).length) && !approve) throw new Error('That step is ask-first or a risky click. Ask the user, then patch again with approve:true.');
    steps.splice(i, 1);
    return `removed step ${step}: ${stepText(old)}`;
  }
  let next = {...old};
  if (rename) {
    if (old.do === 'set' && old.fields) {
      let used = 0;
      next.fields = Object.fromEntries(Object.entries(old.fields).map(([k, v]) => [rename[k] !== undefined ? (used++, rename[k]) : k, v]));
      if (!used) throw new Error(`Step ${step} has no field called ${Object.keys(rename).map(k => `"${k}"`).join(' or ')}.`);
    } else if (old.text && rename[old.text] !== undefined) next.text = rename[old.text];
    else throw new Error(`Nothing to rename in step ${step}.`);
  }
  if (change) {
    const {fields, ...rest} = change;
    Object.assign(next, rest);
    if (fields) next.fields = {...(next.fields || {}), ...fields};
  }
  for (const k of dropFields || []) if (next.fields) delete next.fields[k];
  if (next.do === 'set' && next.fields && !Object.keys(next.fields).length) throw new Error('That would leave the step with no fields; use remove:true instead.');
  next = check(next);
  if ((next.ask || '') !== (old.ask || '') && !approve) throw new Error('This changes an ask-first item. Ask the user, then patch again with approve:true.');
  if (riskySteps([next]).length && !riskySteps([old]).length && !approve) throw new Error('That makes the step a risky click. Ask the user, then patch again with approve:true.');
  steps[i] = next;
  return `step ${step}: ${stepText(old)}  ->  ${stepText(next)}`;
}

// ---- run statistics (local, not in the memory repo) and one-line nudges ------
const STATS_FILE = path.join(HOME, 'playbook-stats.json');
function readStats() {
  try {
    return JSON.parse(fs.readFileSync(STATS_FILE, 'utf8'));
  } catch {
    return {};
  }
}
function recordRun(name, {ok, failStep = 0, healed = 0}) {
  try {
    const all = readStats();
    const e = all[name] || {runs: 0, recent: []};
    e.runs++;
    e.recent = [...e.recent, {t: new Date().toISOString(), ok, step: failStep, healed}].slice(-8);
    all[name] = e;
    fs.mkdirSync(HOME, {recursive: true});
    fs.writeFileSync(STATS_FILE, JSON.stringify(all, null, 1));
  } catch {}
}
// Short status for list/show: how often it ran, and whether it needs attention.
function runStatus(name) {
  const e = readStats()[name];
  if (!e?.recent?.length) return '';
  const last = e.recent[e.recent.length - 1];
  const lastOk = [...e.recent].reverse().find(r => r.ok);
  const fails = e.recent.slice(-5).filter(r => !r.ok);
  let flag = '';
  if (!last.ok) flag = `NEEDS REVIEW: last run failed at step ${last.step || '?'}`;
  else if (fails.length >= 2) flag = `unstable: ${fails.length} of the last ${Math.min(5, e.recent.length)} runs failed (step ${fails[fails.length - 1].step || '?'})`;
  const healed = e.recent.reduce((n, r) => n + (r.healed || 0), 0);
  return `${e.runs} run${e.runs > 1 ? 's' : ''}${lastOk ? `, last ok ${lastOk.t.slice(0, 10)}` : ', never ok'}${healed ? `, ${healed} label change${healed > 1 ? 's' : ''} auto-handled` : ''}${flag ? `; ${flag}` : ''}`;
}

let inRoutine = false;
const flowState = new Map(); // host -> {steps, acts, nudged}
const routineHosts = new Set(); // hosts where a routine was saved or run this session
let pendingRepair = null; // {name, step, host}
function nudgeAfterAct(host, params) {
  if (!host || suppressActLog || inRoutine) return '';
  let out = '';
  const sameHost = (a, b) => a && b && (a === b || a.endsWith('.' + b) || b.endsWith('.' + a));
  if (pendingRepair && sameHost(pendingRepair.host, host)) {
    const {name: rn, step: rs} = pendingRepair;
    pendingRepair = null;
    out += `\n(Sidekick: routine "${rn}" failed at step ${rs} earlier. If this act fixed it, record the fix so it stays fixed: workflow patch name:"${rn}" step:${rs} rename:{...} or change:{...}.)`;
  }
  const f = flowState.get(host) || {steps: 0, acts: 0, nudged: false};
  flowState.set(host, f);
  f.steps += Array.isArray(params.steps) ? params.steps.filter(x => !['wait', 'back', 'reload', 'scroll'].includes(x.do)).length : 0;
  f.acts++;
  if (!f.nudged && f.steps >= 6 && !routineHosts.has(host)) {
    f.nudged = true;
    out += `\n(Sidekick: ${f.steps} steps worked on ${host}. If you will repeat this flow, save it: workflow save name:"<name>" fromLast:${Math.min(f.acts, 5)}.)`;
  }
  return out;
}

async function runUndo() {
  const idx = [...lastActs.keys()].reverse().find(i => lastActs[i].undo.length || lastActs[i].irreversible.length);
  if (idx === undefined) return {text: 'Nothing to undo: no recent act step can be reversed.'};
  const [entry] = lastActs.splice(idx, 1);
  const notes = entry.irreversible.length ? `\nNot undone (cannot be reversed): ${entry.irreversible.join('; ')}.` : '';
  if (!entry.undo.length) return {text: `Nothing could be reversed.${notes}`};
  const steps = [...entry.undo].reverse();
  suppressActLog = true;
  try {
    const r = await call('act', {steps}, actTimeout(steps));
    return {...r, text: `Undid ${steps.length} step${steps.length > 1 ? 's' : ''} (field values and checkboxes restored, page navigation reversed).${notes}\n${r.text}`};
  } finally {
    suppressActLog = false;
  }
}

server.registerTool(
  'workflow',
  {
    description:
      'Saved routines and undo. save: store act steps that worked as a named routine (steps, or fromLast: N recent act batches); use {{name}} in values that change. ' +
      'run: replay a routine as ONE call (args fills {{name}}); routines with submit/pay/delete/publish-type clicks need approve:true. list, delete. ' +
      'patch: fix one step of a routine after the site changed (rename a field label, change values, remove or add a step); every change is versioned (history, restore). ' +
      'A routine is a per-site playbook: steps by label and value, grouped with "section", optional or risky items marked "ask" (skipped on run and listed until the user agrees; then run with include). show prints one. ' +
      'undo: reverse the last act batch where possible (restores typed values, checkboxes, back after goto); clicks and key presses cannot be undone and are listed.',
    inputSchema: {
      action: z.enum(['list', 'show', 'save', 'patch', 'history', 'restore', 'run', 'delete', 'undo']),
      name: z.string().optional().describe('Routine name, e.g. "meta-daily-spend".'),
      description: z.string().optional().describe('save: one line about what it does and where it starts.'),
      steps: z.array(Step).optional().describe('save: the steps (same as act).'),
      fromLast: z.number().optional().describe('save: take the steps of the last N act batches in this session.'),
      args: z.record(z.union([z.string(), z.number(), z.boolean()])).optional().describe('run: values for {{name}} placeholders.'),
      approve: z.boolean().optional().describe('run: the user approved the risky clicks in this routine.'),
      step: z.number().optional().describe('patch: step number as shown by show (add: insert before this number; default end).'),
      change: StepShape.partial().optional().describe('patch: fields of the step to change (fields: merged per label).'),
      rename: z.record(z.string()).optional().describe('patch: {"old label": "new label"} for the field labels or the text of the step.'),
      dropFields: z.array(z.string()).optional().describe('patch: field labels to remove from a set step.'),
      remove: z.boolean().optional().describe('patch: delete the step.'),
      add: Step.optional().describe('patch: a new step to insert.'),
      append: z.boolean().optional().describe('save: add the steps to the end of an existing routine instead of replacing it.'),
      version: z.number().optional().describe('restore: version number from history.'),
      site: z.string().optional().describe('save: host this routine is for (default: the page just used); list: only routines for this host.'),
      sections: z.array(z.string()).optional().describe('run: only these groups (default all).'),
      include: z.union([z.literal('all'), z.array(z.string())]).optional().describe('run: run steps marked ask for these reasons (text match) or "all" - only after the user said yes. Others are skipped and listed.'),
      browser: z.string().optional(),
    },
  },
  async ({action, name, description, steps, fromLast, args, approve, browser, site, sections, include, step, change, rename, dropFields, remove, add, append, version}) => {
    try {
      if (action === 'undo') {
        await pickConn(browser);
        return toContent(await runUndo());
      }
      fs.mkdirSync(WF_DIR, {recursive: true});
      if (action === 'list') {
        const all = fs.readdirSync(WF_DIR).filter(f => f.endsWith('.json')).sort().map(f => JSON.parse(fs.readFileSync(path.join(WF_DIR, f), 'utf8')));
        const list = all.filter(w => !site || (w.site && (w.site === site || w.site.endsWith('.' + site) || site.endsWith('.' + w.site))));
        if (!list.length) return toContent({text: site ? `No saved routines for ${site}.` : 'No saved routines yet.'});
        return toContent({
          text: list
            .map(w => {
              const ph = placeholders(w.steps);
              const asks = w.steps.filter(x => x.ask).length;
              const st = runStatus(w.name);
              return `${w.name}${w.site ? ` [${w.site}]` : ''} v${w.version || 1} - ${w.description || ''} (${w.steps.length} steps${ph.length ? `; args: ${ph.join(', ')}` : ''}${asks ? `; ${asks} ask-first` : ''})${st ? ` - ${st}` : ''}`;
            })
            .join('\n'),
        });
      }
      const n = memName(name);
      if (!n) throw new Error(`${action} needs "name".`);
      if (action === 'show') {
        const w = readPlaybook(n);
        const ph = placeholders(w.steps);
        const al = Object.entries(w.aliases || {});
        const out = [`${w.name}${w.site ? ` [${w.site}]` : ''} v${w.version || 1}${runStatus(w.name) ? ` (${runStatus(w.name)})` : ''}: ${w.description || ''}${ph.length ? `\nargs: ${ph.join(', ')}` : ''}${al.length ? `\naliases (auto-learned label changes): ${al.map(([a, b]) => `"${a}" -> "${b}"`).join('; ')}` : ''}`];
        let i = 0;
        for (const g of groupBySection(w.steps)) {
          out.push(g.name ? `## ${g.name}` : '##');
          for (const x of g.steps) out.push(`${++i}. ${stepText(x)}`);
        }
        return toContent({text: out.join('\n')});
      }
      if (action === 'patch') {
        const w = readPlaybook(n);
        const what = patchPlaybook(w, {step, change, rename, dropFields, remove, add}, approve);
        writePlaybook(w, `patch ${what}`.slice(0, 200));
        if (pendingRepair?.name === n) pendingRepair = null;
        return toContent({text: `Routine "${n}" is now v${w.version}.\n${what}\n(workflow restore name:"${n}" version:${w.version - 1} undoes this.)`});
      }
      if (action === 'history') {
        const w = readPlaybook(n);
        const vers = fs.existsSync(WF_HIST) ? fs.readdirSync(WF_HIST).filter(f => f.startsWith(`${n}.v`)).map(f => Number(f.match(/\.v(\d+)\.json$/)?.[1])).sort((a, b) => b - a) : [];
        return toContent({text: `${n}: current v${w.version || 1}; restorable: ${vers.map(v => `v${v}`).join(', ') || 'none'}\n${(w.log || []).slice(-10).map(l => `v${l.v} ${l.t} ${l.change}`).join('\n')}`});
      }
      if (action === 'restore') {
        const w = readPlaybook(n);
        const f = path.join(WF_HIST, `${n}.v${version}.json`);
        if (!version || !fs.existsSync(f)) throw new Error(`No saved version ${version ?? ''} of "${n}". Use history.`);
        const old = JSON.parse(fs.readFileSync(f, 'utf8'));
        writePlaybook({...old, log: w.log}, `restored v${version}`);
        return toContent({text: `Routine "${n}" restored to the content of v${version} (saved as a new version).`});
      }
      if (action === 'delete') {
        if (!fs.existsSync(wfFile(n))) throw new Error(`No routine called "${n}".`);
        fs.unlinkSync(wfFile(n));
        return toContent({text: `Deleted routine "${n}".`});
      }
      if (action === 'save') {
        let list = steps;
        if (!list && fromLast) list = lastActs.slice(-fromLast).flatMap(a => a.steps);
        if (!list?.length) throw new Error('save needs "steps" or "fromLast".');
        list = list.map(({files, ...x}) => x);
        const bad = secretLike(JSON.stringify(list));
        if (bad) throw new Error(`Not saved: the steps look like they hold ${bad}. Use a {{param}} for it.`);
        let w;
        if (append && fs.existsSync(wfFile(n))) {
          w = readPlaybook(n);
          w.steps = [...w.steps, ...list];
          writePlaybook(w, `appended ${list.length} step${list.length > 1 ? 's' : ''}`);
          list = w.steps;
        } else {
          routineHosts.add(site || lastWhere?.host || '');
          w = {name: n, description: description || '', site: site || lastWhere?.host || '', steps: list, ...(fs.existsSync(wfFile(n)) ? {aliases: readPlaybook(n).aliases} : {})};
          writePlaybook(w, `saved ${list.length} steps`);
        }
        const risky = riskySteps(list);
        const ph = placeholders(list);
        return toContent({
          text:
            `Saved routine "${n}"${w.site ? ` for ${w.site}` : ''} (${list.length} steps${ph.length ? `; args: ${ph.join(', ')}` : ''}${list.some(x => x.ask) ? `; ${list.filter(x => x.ask).length} ask-first` : ''}).` +
            (risky.length ? ` It has risky clicks (${risky.map(x => x.text).join(', ')}): run will need approve:true.` : '') +
            (!ph.length && list.some(x => x.do === 'fill') ? ' Typed values were saved as given; use {{name}} for any that change between runs.' : ''),
        });
      }
      // run
      const w = readPlaybook(n);
      const all = substitute(applyAliases(w.steps, w.aliases), args).map((x, i) => ({...x, __n: i + 1}));
      const wantsAsk = x => include === 'all' || (Array.isArray(include) && include.some(k => x.ask.toLowerCase().includes(k.toLowerCase())));
      const skipped = all.filter(x => x.ask && !wantsAsk(x));
      const list = all.filter(x => !x.ask || wantsAsk(x)).filter(x => !sections || sections.some(k => (x.section || '').toLowerCase() === k.toLowerCase()));
      routineHosts.add(w.site || lastWhere?.host || '');
      const risky = riskySteps(list);
      if (risky.length && !approve) {
        throw new Error(`Routine "${n}" clicks ${risky.map(x => `"${x.text}"`).join(', ')}. Ask the user, then run again with approve:true.`);
      }
      const groups = groupBySection(list.map(({ask, section, ...x}) => ({...x, __s: section || '', __a: ask})));
      const out = [];
      const healed = [];
      let last = null;
      let ran = 0;
      let failNote = '';
      let failStep = 0;
      for (const g of groups) {
        const gs = g.steps.map(({__s, __a, __n, ...x}) => x);
        inRoutine = true;
        try {
          last = await call('act', await prepareSteps({steps: gs}), actTimeout(gs), {browser});
        } finally {
          inRoutine = false;
        }
        ran += gs.length;
        healed.push(...(last.healed || []));
        out.push(`${groups.length > 1 || g.steps[0].__s ? `## ${g.steps[0].__s || 'steps'}\n` : ''}${last.text}`);
        if (last.isError) {
          const k = Number(String(last.text).match(/^✗ (\d+)\./m)?.[1] || 0);
          const stepNo = k ? g.steps[k - 1]?.__n : null;
          failStep = stepNo || 0;
          failNote = stepNo
            ? `FAILED at playbook step ${stepNo}${g.steps[0].__s ? ` (${g.steps[0].__s})` : ''}: ${stepText(w.steps[stepNo - 1])}\nThe steps after it did not run. Read the page now (look with form:true), then repair it for good with workflow patch name:"${n}" step:${stepNo} rename:{"old label":"new label"} (or change / remove / add), and run again.`
            : 'FAILED: a step could not run. Read the page (look with form:true), then fix the routine with workflow patch.';
          break;
        }
      }
      // Label changes the page accepted on its own are remembered, so the next run is exact.
      let healNote = '';
      if (healed.length) {
        const fresh = readPlaybook(n);
        const aliases = {...(fresh.aliases || {})};
        const done = [];
        for (const h of healed) {
          const orig = Object.keys(aliases).find(k => aliases[k] === h.label) || h.label;
          const prefix = String(h.label).split(/\s*[›>]\s*/).slice(0, -1).join(' > ');
          const to = prefix ? `${prefix} > ${h.used}` : h.used;
          if (aliases[orig] !== to) {
            aliases[orig] = to;
            done.push(`"${orig}" -> "${to}"`);
          }
        }
        if (done.length) {
          fresh.aliases = aliases;
          writePlaybook(fresh, `auto alias: ${done.join('; ')}`.slice(0, 200));
          healNote = `Label changes handled automatically (saved as aliases in the routine): ${done.join('; ')}.`;
        }
      }
      recordRun(n, {ok: !last?.isError, failStep, healed: healed.length});
      if (last?.isError) pendingRepair = {name: n, step: failStep, host: w.site || lastWhere?.host || ''};
      else if (pendingRepair?.name === n) pendingRepair = null;
      const warn = (out.join('\n').match(/⚠/g) || []).length;
      let text = `Routine "${n}" v${w.version || 1}: ran ${ran} of ${all.length} steps${last?.isError ? ' (stopped at a failure)' : ''}${warn ? `, ${warn} validation warning${warn > 1 ? 's' : ''}` : ''}.`;
      if (failNote) text += `\n${failNote}`;
      if (healNote) text += `\n${healNote}`;
      if (skipped.length) text += `\nSkipped, ask the user first:\n${skipped.map(x => `- ${x.ask}  [${stepText({...x, ask: ''})}]`).join('\n')}\nTo run them after a yes: include:["<reason text>"] or "all".`;
      return toContent({...(last || {}), text: `${text}\n${out.join('\n')}`.trim(), isError: Boolean(last?.isError)});
    } catch (err) {
      return errorContent(err);
    }
  },
);

server.registerTool(
  'status',
  {
    description: 'Connection status of Sidekick (which browsers are connected), and the pairing code to give the user if a browser is not paired.',
    inputSchema: {},
  },
  async () => {
    const lines = [`Sidekick bridge v${VERSION} (${agentName()}) on 127.0.0.1:${activePort} (${listenState}). Pairing code: ${PAIRING_CODE}`];
    if (conns.size) {
      lines.push(`${conns.size} browser${conns.size > 1 ? 's' : ''} connected${paused ? ' (PAUSED by the user)' : ''}:`, ...(await browserLines()));
    } else {
      lines.push(notConnectedText());
    }
    return toContent({text: lines.join('\n')});
  },
);

// Slash command: /mcp__sidekick__browser - start working in the browser from any session.
server.registerPrompt(
  'browser',
  {
    title: 'Work in my browser',
    description: 'Connect to my own browser (Chrome, Edge, Brave) with Sidekick and do a task there.',
    argsSchema: {task: z.string().optional().describe('What to do in the browser, e.g. "read yesterday\'s Ads Manager spend".')},
  },
  ({task}) => ({
    messages: [
      {
        role: 'user',
        content: {
          type: 'text',
          text:
            'Use the sidekick tools to work in my own browser. First call the status tool. If a browser is connected, continue; ' +
            'if not, tell me the one thing to do (open the browser, reload the Sidekick extension, or enter the pairing code in its side panel). ' +
            'If several browsers are connected, ask me which one. Stay in the Claude tab group, never fill passwords, card or ID fields, and ask before submit, pay, delete or publish.' +
            (task ? `\n\nTask: ${task}` : '\n\nThen ask me what to do.'),
        },
      },
    ],
  }),
);

const shutdown = () => process.exit(0);
const transport = new StdioServerTransport();
transport.onclose = shutdown;
process.stdin.on('end', shutdown);
process.stdin.on('close', shutdown);

server.server.oninitialized = () => {
  const info = server.server.getClientVersion?.();
  const detected = formatAgentName(info?.title || info?.name);
  if (detected && !EXPLICIT_NAME && detected !== clientAgent) {
    clientAgent = detected;
    for (const c of conns.values()) safeSend(c.ws, {type: 'agent', agent: agentName(), port: activePort});
  }
};

pruneTrails();
startWs();
await server.connect(transport);
log(`bridge v${VERSION} ready`);

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

// Auto-clean: on Windows, stdin often never closes when the parent Claude
// session dies, leaving stale bridges that hold the ports. Exit when the
// parent process is gone.
const PARENT_PID = process.ppid;
if (PARENT_PID) {
  setInterval(() => {
    try {
      process.kill(PARENT_PID, 0);
    } catch (e) {
      if (e.code === 'ESRCH') {
        log('parent process gone, exiting');
        shutdown();
      }
    }
  }, 5000).unref?.();
}
