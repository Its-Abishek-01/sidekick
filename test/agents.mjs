// Two AI agents working simultaneously on different sites in the same browser
// over different ports, without disturbing each other.
//   node test/agents.mjs

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import puppeteer from 'puppeteer-core';

const root = path.resolve(import.meta.dirname, '..');
const CHROME = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const PORT_A = 17410;
const PORT_B = 17411;
const CODE = 'AGNT-CODE';

const fixtureDir = path.join(root, 'test/fixture');
const server = http.createServer((req, res) => {
  const p = path.join(fixtureDir, decodeURIComponent(new URL(req.url, 'http://x').pathname).replace(/^\/+/, '') || 'index.html');
  if (!p.startsWith(fixtureDir) || !fs.existsSync(p) || fs.statSync(p).isDirectory()) {
    res.writeHead(404).end('not found');
    return;
  }
  res.writeHead(200, {'content-type': p.endsWith('.html') ? 'text/html' : 'application/octet-stream'}).end(fs.readFileSync(p));
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const BASE = `http://127.0.0.1:${server.address().port}`;

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sidekick-agents-'));
fs.writeFileSync(path.join(home, 'pairing-code'), CODE);

async function startAgent(clientName, port) {
  const client = new Client({name: clientName, version: '1'});
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [path.join(root, 'bridge/server.js'), '--port', String(port)],
      env: {...process.env, SIDEKICK_HOME: home},
      stderr: 'inherit',
    }),
  );
  return client;
}

const claude = await startAgent('claude-code', PORT_A);
const antigravity = await startAgent('antigravity', PORT_B);

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: !process.env.HEADFUL,
  pipe: true,
  enableExtensions: [path.join(root, 'extension')],
  userDataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'sidekick-agents-chrome-')),
  args: ['--no-first-run', '--no-default-browser-check', '--window-size=1280,900'],
  defaultViewport: null,
});
const swTarget = await browser.waitForTarget(t => t.type() === 'service_worker' && t.url().endsWith('/background.js'), {timeout: 15000});
const extId = new URL(swTarget.url()).host;
const sw = await swTarget.worker();

const panel = await browser.newPage();
await panel.goto(`chrome-extension://${extId}/panel.html`);
await panel.evaluate(() => (document.getElementById('settings').open = true));
await panel.type('#ports', `${PORT_A}, ${PORT_B}`);
await panel.click('#portsForm button[type="submit"]');
await panel.waitForSelector('#code', {visible: true});
await panel.type('#code', CODE);
await panel.click('#pairForm button');
await panel.waitForFunction(() => document.getElementById('conn').textContent.includes('onnected to 2 agents'), {timeout: 10000});

const callTool = async (client, name, args = {}) => {
  const r = await client.callTool({name, arguments: args}, undefined, {timeout: 60000});
  return {
    text: r.content.filter(c => c.type === 'text').map(c => c.text).join('\n'),
    isError: r.isError,
  };
};

const results = [];
async function check(name, fn) {
  try {
    await fn();
    results.push(['PASS', name]);
  } catch (e) {
    results.push(['FAIL', name, e.message.split('\n').slice(0, 6).join('\n')]);
  }
}

await check('side panel shows both agents with distinct pills', async () => {
  // Agents that did nothing yet are folded under "+N unused"; open it.
  await panel.evaluate(() => [...document.querySelectorAll('#agents .linkBtn')].find(b => /unused/.test(b.textContent))?.click());
  const pills = await panel.$$eval('#agents .agent-pill', els => els.map(e => e.textContent.trim()));
  assert.equal(pills.length, 2, pills.join(', '));
  assert.ok(pills.some(p => p.includes(`Claude :${PORT_A}`)), pills);
  assert.ok(pills.some(p => p.includes(`Antigravity :${PORT_B}`)), pills);
});

await check('each agent gets its own site and isolated tab group', async () => {
  const r1 = await callTool(claude, 'open', {url: `${BASE}/index.html`});
  const r2 = await callTool(antigravity, 'open', {url: `${BASE}/ads.html`});
  assert.match(r1.text, /index\.html/);
  assert.match(r2.text, /ads\.html/);

  const t1 = await callTool(claude, 'tabs', {action: 'list'});
  const t2 = await callTool(antigravity, 'tabs', {action: 'list'});
  assert.match(t1.text, /index\.html/);
  assert.doesNotMatch(t1.text, /ads\.html/);
  assert.match(t2.text, /ads\.html/);
  assert.doesNotMatch(t2.text, /index\.html/);

  const groups = await sw.evaluate(() => chrome.tabGroups.query({}));
  const titles = groups.map(g => `${g.title}:${g.color}`).sort();
  assert.deepEqual(titles, ['Antigravity:blue', 'Claude:orange']);
});

await check('both agents act simultaneously on their own sites without interference', async () => {
  const [actRes, tblRes] = await Promise.all([
    callTool(claude, 'act', {steps: [{do: 'fill', text: 'App name', value: 'Isolated App'}]}),
    callTool(antigravity, 'table', {text: 'Account summary'}),
  ]);
  assert.ok(!actRes.isError, actRes.text);
  assert.ok(!tblRes.isError, tblRes.text);
  assert.match(tblRes.text, /Amount spent\t₹42,350/);

  const lk1 = await callTool(claude, 'look', {max: 5});
  const lk2 = await callTool(antigravity, 'look', {max: 5});
  assert.match(lk1.text, /Isolated App/);
  assert.doesNotMatch(lk2.text, /Isolated App/);
});

await check('pause and notes in the panel are scoped per agent', async () => {
  await panel.bringToFront();
  // Select Antigravity pill, pause it, and send it a note.
  const pills = await panel.$$('#agents .agent-pill');
  for (const p of pills) {
    if (await p.evaluate(el => el.textContent.includes('Antigravity'))) await p.click();
  }
  await panel.waitForFunction(() => document.getElementById('note').placeholder.includes('Antigravity'));
  await panel.click('#pause');
  await panel.type('#note', 'Check last 7 days');
  await panel.keyboard.press('Enter');

  // Claude keeps working immediately and does NOT receive Antigravity's note.
  const t0 = performance.now();
  const cLook = await callTool(claude, 'look', {max: 3});
  assert.ok(performance.now() - t0 < 4000,'Claude should not be paused by Antigravity pause');
  assert.doesNotMatch(cLook.text, /Check last 7 days/);

  // Antigravity waits while paused, then resumes and gets its note.
  const pending = callTool(antigravity, 'look', {max: 3});
  await new Promise(r => setTimeout(r, 900));
  await panel.click('#pause');
  const aLook = await pending;
  assert.match(aLook.text, /NOTE FROM THE USER.*Check last 7 days/s);
});

console.log('\nResults');
for (const [s, n, e] of results) console.log(`${s === 'PASS' ? '✓' : '✗'} ${n}${e ? '\n    ' + e.replace(/\n/g, '\n    ') : ''}`);

await claude.close();
await antigravity.close();
await browser.close();
server.close();
process.exit(results.some(r => r[0] === 'FAIL') ? 1 : 0);
