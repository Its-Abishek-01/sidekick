// Several browsers at once: Chrome, Edge and Brave (whichever are installed),
// each with its own temporary profile and the Sidekick extension.
//   node test/multi.mjs

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import puppeteer from 'puppeteer-core';

const root = path.resolve(import.meta.dirname, '..');
const PORT = 17397;
const CODE = 'MULT-CODE';
const CANDIDATES = {
  Chrome: ['C:/Program Files/Google/Chrome/Application/chrome.exe', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome'],
  Edge: ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe', '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'],
  Brave: ['C:/Program Files/BraveSoftware/Brave-Browser/Application/brave.exe', '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser'],
};

const fixtureDir = path.join(root, 'test/fixture');
const server = http.createServer((req, res) => {
  const p = path.join(fixtureDir, new URL(req.url, 'http://x').pathname.replace(/^\/+/, '') || 'index.html');
  if (!p.startsWith(fixtureDir) || !fs.existsSync(p)) return res.writeHead(404).end();
  res.writeHead(200, {'content-type': 'text/html'}).end(fs.readFileSync(p));
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const BASE = `http://127.0.0.1:${server.address().port}`;

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sidekick-multi-'));
fs.writeFileSync(path.join(home, 'pairing-code'), CODE);
const client = new Client({name: 'multi', version: '1'});
await client.connect(
  new StdioClientTransport({
    command: process.execPath,
    args: [path.join(root, 'bridge/server.js')],
    env: {...process.env, SIDEKICK_HOME: home, SIDEKICK_PORT: String(PORT)},
    stderr: 'inherit',
  }),
);

const browsers = {}; // name -> {browser, panel}
for (const [name, paths] of Object.entries(CANDIDATES)) {
  const exe = paths.find(p => fs.existsSync(p));
  if (!exe) continue;
  const browser = await puppeteer.launch({
    executablePath: exe,
    headless: !process.env.HEADFUL,
    pipe: true,
    enableExtensions: [path.join(root, 'extension')],
    userDataDir: fs.mkdtempSync(path.join(os.tmpdir(), `sidekick-${name}-`)),
    args: ['--no-first-run', '--no-default-browser-check', '--window-size=1200,850'],
    defaultViewport: null,
  });
  const sw = await browser.waitForTarget(t => t.type() === 'service_worker' && t.url().endsWith('/background.js'), {timeout: 15000});
  await (await sw.worker()).evaluate(port => chrome.storage.local.set({port}), PORT);
  const panel = await browser.newPage();
  await panel.goto(`chrome-extension://${new URL(sw.url()).host}/panel.html`);
  await panel.type('#code', CODE);
  await panel.click('#pairForm button');
  await panel.waitForFunction(() => document.getElementById('conn').textContent.includes('connected to'), {timeout: 10000});
  browsers[name] = {browser, panel};
}
const names = Object.keys(browsers);
console.log('Browsers launched:', names.join(', '));
assert.ok(names.length >= 2, 'need at least two browsers installed');

async function tool(name, args = {}) {
  const r = await client.callTool({name, arguments: args}, undefined, {timeout: 120000});
  const text = r.content.filter(c => c.type === 'text').map(c => c.text).join('\n');
  if (process.env.VERBOSE) console.log(`\n=== ${name} ${JSON.stringify(args)}\n${text}`);
  return {text, isError: r.isError};
}
async function pagesWith(name, part) {
  return (await browsers[name].browser.pages()).filter(p => p.url().includes(part)).length;
}
const results = [];
async function check(label, fn) {
  try {
    await fn();
    results.push(['PASS', label]);
  } catch (e) {
    results.push(['FAIL', label, e.message.split('\n').slice(0, 8).join('\n')]);
  }
}
const [A, B, C] = names; // e.g. Chrome, Edge, Brave
const wait = ms => new Promise(r => setTimeout(r, ms));
await wait(300);

await check('each browser identifies itself', async () => {
  const r = await tool('browsers');
  for (const n of names) assert.match(r.text, new RegExp(`- ${n}`), r.text);
  assert.match(r.text, /No browser chosen yet/);
});

await check('with several browsers, Claude must choose (no guessing)', async () => {
  const r = await tool('open', {url: `${BASE}/index.html`});
  assert.ok(r.isError);
  assert.match(r.text, /Several browsers are connected/);
});

await check(`open in ${B}: result is labelled and the tab really is in ${B}`, async () => {
  const r = await tool('open', {url: `${BASE}/index.html`, browser: B.toLowerCase()});
  assert.ok(!r.isError, r.text);
  assert.ok(r.text.startsWith(`[${B}] Tab `), r.text.slice(0, 80));
  assert.equal(await pagesWith(B, 'index.html'), 1);
  for (const n of names) if (n !== B) assert.equal(await pagesWith(n, 'index.html'), 0, `leaked into ${n}`);
  const l = await tool('look', {max: 3});
  assert.ok(l.text.startsWith(`[${B}]`));
});

await check(`switch to ${C ?? A} with the browsers tool`, async () => {
  const target = C ?? A;
  const u = await tool('browsers', {action: 'use', name: target});
  assert.match(u.text, new RegExp(`Now working in ${target}`));
  assert.match(u.text, new RegExp(`- ${target} \\[IN USE`));
  const r = await tool('open', {url: `${BASE}/ads.html`});
  assert.ok(r.text.startsWith(`[${target}]`), r.text.slice(0, 80));
  assert.equal(await pagesWith(target, 'ads.html'), 1);
  assert.equal(await pagesWith(B, 'ads.html'), 0);
});

const cur = C ?? A;
const other = names.find(n => n !== cur);
await check(`${other}'s panel shows Claude is working elsewhere`, async () => {
  const p = browsers[other].panel;
  await p.waitForFunction(c => document.getElementById('whereText').textContent.includes(`working in ${c}`), {timeout: 3000}, cur);
  assert.equal(await p.$eval('#use', b => b.hidden), false);
  const pc = browsers[cur].panel;
  assert.match(await pc.$eval('#whereText', e => e.textContent), /working in this browser/);
});

await check(`a note typed in ${other}'s panel reaches Claude while it works in ${cur}`, async () => {
  const p = browsers[other].panel;
  await p.type('#note', 'Only check the Diwali ad');
  await p.keyboard.press('Enter');
  await wait(150);
  const r = await tool('look', {max: 2});
  assert.match(r.text, new RegExp(`Only check the Diwali ad \\(from ${other}\\)`));
  assert.ok(r.text.includes(`[${cur}]`));
  await p.waitForFunction(() => document.getElementById('pending').textContent === '', {timeout: 3000});
});

await check(`pause in ${other} stops Claude in ${cur}; resume from ${A}`, async () => {
  await browsers[other].panel.click('#pause');
  await browsers[cur].panel.waitForFunction(() => document.getElementById('pause').textContent === 'Resume', {timeout: 3000});
  const t0 = Date.now();
  const pending = tool('look', {max: 2});
  await wait(900);
  await browsers[A].panel.click('#pause');
  await pending;
  assert.ok(Date.now() - t0 >= 800);
});

await check(`"Use this browser" button in ${other}'s panel switches Claude there`, async () => {
  await browsers[other].panel.click('#use');
  await wait(200);
  const r = await tool('browsers');
  assert.match(r.text, new RegExp(`- ${other} \\[IN USE`));
  const l = await tool('look');
  assert.ok(l.text.startsWith(`[${other}]`), l.text.slice(0, 80));
});

await check('rename a browser from its panel', async () => {
  const p = browsers[A].panel;
  await p.evaluate(() => (document.getElementById('settings').open = true));
  await p.type('#label', `${A} - work`);
  await p.click('#labelForm button');
  await wait(200);
  const r = await tool('browsers', {action: 'use', name: `${A} - work`});
  assert.match(r.text, new RegExp(`Now working in ${A} - work`));
  assert.match(await p.$eval('#name', e => e.textContent), new RegExp(`${A} - work`));
});

await check('if the browser in use closes, Claude is told instead of silently switching', async () => {
  await tool('browsers', {action: 'use', name: B});
  await browsers[B].browser.close();
  await wait(500);
  const r = await tool('look');
  assert.ok(r.isError);
  assert.match(r.text, /no longer connected/);
});

console.log('\nResults');
for (const [s, n, e] of results) console.log(`${s === 'PASS' ? '✓' : '✗'} ${n}${e ? '\n    ' + e.replace(/\n/g, '\n    ') : ''}`);
await client.close();
for (const n of names) await browsers[n].browser.close().catch(() => {});
server.close();
process.exit(results.some(r => r[0] === 'FAIL') ? 1 : 0);
