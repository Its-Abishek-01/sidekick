// End-to-end test: real Chrome + the Sidekick extension + the bridge,
// driven through an MCP client exactly like Claude Code drives it.
//   node test/e2e.mjs            (headless)
//   HEADFUL=1 node test/e2e.mjs  (watch it)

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
const PORT = 17399;
const CODE = 'TEST-CODE';

// --------------------------------------------------------------- fixture --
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

// ---------------------------------------------------------------- bridge --
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sidekick-test-'));
fs.writeFileSync(path.join(home, 'pairing-code'), CODE);
const client = new Client({name: 'e2e', version: '1'});
await client.connect(
  new StdioClientTransport({
    command: process.execPath,
    args: [path.join(root, 'bridge/server.js')],
    env: {...process.env, SIDEKICK_HOME: home, SIDEKICK_PORT: String(PORT)},
    stderr: 'inherit',
  }),
);

// ---------------------------------------------------------------- chrome --
const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: !process.env.HEADFUL,
  pipe: true,
  enableExtensions: [path.join(root, 'extension')],
  userDataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'sidekick-chrome-')),
  args: ['--no-first-run', '--no-default-browser-check', '--window-size=1280,900'],
  defaultViewport: null,
});
const dlDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sidekick-dl-'));
await (await browser.target().createCDPSession()).send('Browser.setDownloadBehavior', {behavior: 'allow', downloadPath: dlDir});
const swTarget = await browser.waitForTarget(t => t.type() === 'service_worker' && t.url().endsWith('/background.js'), {timeout: 15000});
const extId = new URL(swTarget.url()).host;
const sw = await swTarget.worker();
await sw.evaluate(port => chrome.storage.local.set({port}), PORT);

// Pair through the real side panel UI (opened as a tab).
const panel = await browser.newPage();
await panel.goto(`chrome-extension://${extId}/panel.html`);
await panel.waitForSelector('#code', {visible: true});
await panel.type('#code', CODE);
await panel.click('#pairForm button');
await panel.waitForFunction(() => document.getElementById('conn').textContent.includes('onnected to'), {timeout: 10000});

// --------------------------------------------------------------- helpers --
const timings = [];
let calls = 0;
async function tool(name, args = {}, label = name) {
  const t0 = performance.now();
  const r = await client.callTool({name, arguments: args}, undefined, {timeout: 600000});
  const ms = Math.round(performance.now() - t0);
  calls++;
  const text = r.content.filter(c => c.type === 'text').map(c => c.text).join('\n');
  timings.push({label, ms, chars: text.length});
  if (process.env.VERBOSE) console.log(`\n=== ${label} (${ms} ms) ===\n${text}`);
  return {text, isError: r.isError, content: r.content};
}
const refFor = (text, re) => {
  const line = text.split('\n').find(l => re.test(l));
  assert.ok(line, `no line matching ${re} in:\n${text}`);
  return line.split(' ')[0];
};
async function claudePage(urlPart) {
  for (let i = 0; i < 50; i++) {
    const p = (await browser.pages()).find(pg => pg.url().includes(urlPart));
    if (p) return p;
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error('page not found: ' + urlPart);
}
const results = [];
async function check(name, fn) {
  try {
    await fn();
    results.push(['PASS', name]);
  } catch (e) {
    results.push(['FAIL', name, e.message.split('\n').slice(0, 6).join('\n')]);
    if (process.env.DBG) console.log(e.stack);
  }
}

// ----------------------------------------------------------------- tests --
let look;
await check('status shows connected', async () => {
  const r = await tool('status');
  assert.match(r.text, /1 browser connected:\n- Chrome/);
});

await check('open + compact view of a multi-step form', async () => {
  look = await tool('open', {url: `${BASE}/index.html`}, 'open page');
  assert.match(look.text, /textbox "App name" \* = "" \[max 30\] — This is how/);
  assert.match(look.text, /combobox "Default language" \* = "Select a language"/);
  assert.match(look.text, /radio-group "App or game" \* = "" options: App \| Game/);
  assert.match(look.text, /radio-group "Free or paid" = "" options: Free \| Paid/);
  assert.match(look.text, /checkbox "Developer Program Policies/);
  assert.match(look.text, /button "Create app" \(disabled\)/);
  assert.match(look.text, /elements outside the main content/);
});

let r1;
await check('batch: fill name, custom dropdown, radios, email, checkboxes in ONE call', async () => {
  const t = look.text;
  r1 = await tool(
    'act',
    {
      steps: [
        {do: 'fill', ref: refFor(t, /"App name"/), value: 'Valam Properties'},
        {do: 'fill', ref: refFor(t, /"Default language"/), value: 'English (United States)'},
        {do: 'fill', ref: refFor(t, /"App or game"/), value: 'App'},
        {do: 'fill', ref: refFor(t, /"Free or paid"/), value: 'Paid'},
        {do: 'fill', ref: refFor(t, /"Contact email"/), value: 'hello@example.com'},
        {do: 'check', ref: refFor(t, /Developer Program/)},
        {do: 'check', text: 'US export laws: this app may be subject to US export laws'},
      ],
    },
    'act: 7 form steps',
  );
  assert.ok(!r1.isError, r1.text);
  assert.match(r1.text, /New:\n.*textbox\(number\) "Price \(USD\)"/s);
  assert.match(r1.text, /Paid apps need a payments profile/);
  assert.match(r1.text, /\(Sidekick: \d+ steps worked on 127\.0\.0\.1\. If you will repeat this flow, save it: workflow save name:"<name>" fromLast:/, 'save nudge after a long working batch');
  const page = await claudePage('index.html');
  const s = await page.evaluate(() => window.__state);
  assert.equal(s.name, 'Valam Properties');
  assert.equal(s.lang, 'English (United States) – en-US');
  assert.equal(s.type, 'app');
  assert.equal(s.price, 'paid');
  assert.equal(s.email, 'hello@example.com');
  assert.ok(s.declare1 && s.declare2);
});

let r2;
await check('fill a field that appeared + click Create (SPA route change)', async () => {
  r2 = await tool('act', {steps: [{do: 'fill', ref: refFor(r1.text, /"Price \(USD\)"/), value: '4.99'}, {do: 'click', text: 'Create app'}]}, 'act: price + create');
  assert.ok(!r2.isError, r2.text);
  assert.doesNotMatch(r2.text, /If you will repeat this flow/, 'the save nudge comes once per site');
  assert.match(r2.text, /#\/listing/);
  assert.match(r2.text, /"Short description"/);
  const page = await claudePage('index.html');
  assert.equal((await page.evaluate(() => window.__state.created)).amount, '4.99');
});

const iconPath = path.join(root, 'extension/icons/128.png');
let r3;
await check('listing page: text, long text, select, autocomplete, upload, sensitive skip, save, wait', async () => {
  const t = r2.text;
  const long = 'Find homes, plots and rental properties near you. '.repeat(30).trim();
  r3 = await tool(
    'act',
    {
      steps: [
        {do: 'fill', ref: refFor(t, /"Short description"/), value: 'Buy, sell and rent properties easily'},
        {do: 'fill', ref: refFor(t, /"Full description"/), value: long},
        {do: 'fill', ref: refFor(t, /"Category"/), value: 'business'},
        {do: 'fill', ref: refFor(t, /"Website"/), value: 'https://example.com'},
        {do: 'fill', ref: refFor(t, /"Tags"/), value: 'Real estate agents'},
        {do: 'upload', ref: refFor(t, /file "/), path: iconPath},
        {do: 'fill', ref: refFor(t, /"Account password/), value: 'should-not-type'},
        {do: 'click', text: 'Save'},
        {do: 'wait', until: 'Changes saved'},
      ],
    },
    'act: 9 listing steps',
  );
  assert.match(r3.text, /🔒 7\. .*sensitive/);
  assert.match(r3.text, /✓ 9\. waited for "Changes saved"/);
  const page = await claudePage('index.html');
  const saved = await page.evaluate(() => window.__state.saved);
  assert.equal(saved.short, 'Buy, sell and rent properties easily');
  assert.equal(saved.full, long);
  assert.equal(saved.cat, 'Business');
  assert.equal(saved.site, 'https://example.com');
  assert.deepEqual(saved.tags, ['Real estate agents']);
  assert.equal(saved.icon.name, '128.png');
  assert.ok(saved.icon.size > 100);
  assert.equal(saved.pw, 0, 'password must stay empty');
});

await check('look marks sensitive fields', async () => {
  const r = await tool('look', {}, 'look');
  assert.match(r.text, /password "Account password.*\[user fills\]/);
});

await check('read + find', async () => {
  const r = await tool('read', {}, 'read');
  assert.match(r.text, /Main store listing/);
  const f = await tool('find', {query: 'content rating'}, 'find');
  assert.match(f.text, /link "Continue to content rating"/);
});

let r4;
await check('full page load, then modal dialog handling', async () => {
  r4 = await tool('act', {steps: [{do: 'click', text: 'Continue to content rating'}]}, 'act: navigate');
  assert.match(r4.text, /page2\.html/);
  assert.match(r4.text, /# Content rating/);
  const r5 = await tool('act', {steps: [{do: 'check', text: 'The app contains violence'}, {do: 'click', text: 'Start questionnaire'}]}, 'act: check + open modal');
  assert.match(r5.text, /Modal \[dialog "Start questionnaire\?"\] opened/);
  const lk = await tool('look', {}, 'look (modal)');
  assert.match(lk.text, /A modal dialog is open/);
  assert.doesNotMatch(lk.text, /Users can share/);
  await tool('act', {steps: [{do: 'click', text: 'Start', role: 'button'}]}, 'act: confirm modal');
  const page = await claudePage('page2.html');
  assert.equal(await page.evaluate(() => window.__started), true);
});

await check('new tab from a Claude tab joins the group and becomes current', async () => {
  const r = await tool('act', {steps: [{do: 'click', text: 'Open help in a new tab'}]}, 'act: new tab');
  assert.match(r.text, /A new tab opened/);
  const l = await tool('tabs', {action: 'list'}, 'tabs list');
  assert.equal(l.text.split('\n').filter(x => /^\d+/.test(x)).length, 2);
  assert.match(l.text, /\(current\): Demo Developer Console/);
});

await check('screenshot', async () => {
  const r = await tool('screenshot', {}, 'screenshot');
  const img = r.content.find(c => c.type === 'image');
  assert.ok(img && img.data.length > 1000);
  // The reply nudges toward text tools: on the first screenshot, not the 2nd/3rd in a row, again on the 4th.
  const hint = /costs far more tokens than text/;
  const texts = [r.content.filter(c => c.type === 'text').map(c => c.text).join('')];
  for (let i = 0; i < 3; i++) {
    await new Promise(res => setTimeout(res, 700)); // Chrome allows about 2 captures a second
    const n = await tool('screenshot', {}, 'screenshot hint ' + i);
    texts.push(n.content.filter(c => c.type === 'text').map(c => c.text).join(''));
  }
  assert.deepEqual(texts.map(t => hint.test(t)), [true, false, false, true], 'hint on 1st and 4th screenshot in a row: ' + JSON.stringify(texts.map(t => t.slice(-60))));
});

await check('side panel note reaches Claude on the next call', async () => {
  await panel.bringToFront();
  await panel.type('#note', 'Use the company email, not my personal one');
  await panel.keyboard.press('Enter');
  const r = await tool('look', {max: 5}, 'look + note');
  assert.match(r.text, /NOTE FROM THE USER.*company email/s);
  const r2b = await tool('look', {max: 5}, 'look');
  assert.doesNotMatch(r2b.text, /NOTE FROM THE USER/);
});

await check('pause blocks Claude until resumed', async () => {
  await panel.click('#pause');
  const t0 = performance.now();
  const pending = tool('look', {max: 3}, 'look while paused');
  await new Promise(r => setTimeout(r, 1000));
  await panel.click('#pause');
  await pending;
  assert.ok(performance.now() - t0 >= 900);
});

await check('ask_user waits for the user in the panel', async () => {
  const pending = tool('ask_user', {message: 'Please sign in, then click Done', timeoutSec: 30}, 'ask_user');
  await panel.waitForSelector('#ask:not([hidden])');
  await panel.type('#askReply', 'signed in');
  await panel.click('#askForm button');
  const r = await pending;
  assert.match(r.text, /The user answered: signed in/);
});

await check('ask_user survives a dropped connection: the question stays and the answer arrives', async () => {
  const pending = tool('ask_user', {message: 'Sign in, then click Done (connection will drop)', timeoutSec: 60}, 'ask_user + reconnect');
  await panel.waitForSelector('#ask:not([hidden])');
  await sw.evaluate(() => [...sessions.values()].forEach(s => s.ws?.close())); // like a sleeping worker / Brave
  await new Promise(r => setTimeout(r, 300));
  await panel.waitForFunction(() => document.getElementById('conn').textContent.includes('onnected to'), {timeout: 15000});
  await panel.waitForSelector('#ask:not([hidden])');
  await panel.type('#askReply', 'back again');
  await panel.click('#askForm button');
  const r = await pending;
  assert.match(r.text, /The user answered: back again/);
});

await check('run_js', async () => {
  const r = await tool('run_js', {code: 'return document.title + " / " + location.hash'}, 'run_js');
  assert.match(r.text, /Demo Developer Console/);
  const r2 = await tool('run_js', {code: 'await Promise.resolve(6 * 7)'}, 'run_js (top-level await)');
  assert.equal(r2.text, '42');
});

await check('errors are actionable', async () => {
  const r = await tool('act', {steps: [{do: 'click', text: 'Publish to production'}]}, 'act: missing element');
  assert.ok(r.isError);
  assert.match(r.text, /No element with text "Publish to production"/);
});

let adsLook;
await check('look lists tables, and row context for row buttons', async () => {
  adsLook = await tool('open', {url: `${BASE}/ads.html`}, 'open ads report');
  assert.match(adsLook.text, /table "Account summary" \(3 rows shown; columns: Metric \| Last 7 days\)/);
  assert.match(adsLook.text, /table "Ads table" \(\d+ rows shown of 300; columns: Off\/On \| Ad name \| Delivery \| Results/);
  assert.match(adsLook.text, /switch "On\/Off" = "on" \(row: "Ad 002 - Plot lead form"\)/);
});

await check('table: virtualized grid, all 300 rows, chosen columns', async () => {
  const r = await tool('table', {text: 'Ads table', columns: ['Ad name', 'Results', 'Amount spent']}, 'table: 300-row grid');
  assert.match(r.text, /: 300 rows/);
  const lines = r.text.split('\n');
  assert.equal(lines[1], 'Ad name\tResults\tAmount spent');
  const page = await claudePage('ads.html');
  const ads = await page.evaluate(() => window.__ads);
  assert.equal(lines[2], `${ads[0].name}\t${ads[0].results}\t${ads[0].spent}`);
  assert.equal(lines[301], `${ads[299].name}\t${ads[299].results}\t${ads[299].spent}`);
});

await check('table: filter finds one ad', async () => {
  const r = await tool('table', {text: 'Ads table', filter: 'diwali', columns: ['Ad name', 'Delivery', 'Results', 'Cost per result', 'CTR']}, 'table: filter');
  assert.match(r.text, /1 row matching "diwali" \(of 300\)/);
  assert.match(r.text, /Valam Diwali Plots - Trichy\tActive\t\d+\t₹/);
});

await check('table: saveTo CSV', async () => {
  const file = path.join(dlDir, 'saved', 'ads.csv');
  const r = await tool('table', {text: 'Ads table', saveTo: file}, 'table: save CSV');
  assert.match(r.text, /Saved 300 rows x 7 columns/);
  const csv = fs.readFileSync(file, 'utf8').trim().split('\r\n');
  assert.equal(csv.length, 301);
  assert.match(csv[0], /Off\/On,Ad name,Delivery,Results,Cost per result,Amount spent,CTR/);
});

await check('table: normal HTML table', async () => {
  const r = await tool('table', {text: 'Account summary'}, 'table: html table');
  assert.match(r.text, /Metric\tLast 7 days\nAmount spent\t₹42,350\nLeads\t1,284\nCost per lead\t₹32\.98/);
});

await check('downloads: export in one act, then read the file', async () => {
  const r = await tool('act', {steps: [{do: 'click', text: 'Export CSV'}, {do: 'wait', download: true}]}, 'act: export + wait download');
  assert.ok(!r.isError, r.text);
  assert.match(r.text, /✓ 2\. download \d+: downloaded .*ads-report\.csv/);
  const d = await tool('downloads', {action: 'read'}, 'downloads read');
  assert.match(d.text, /Ad name,Results,Amount spent/);
  assert.match(d.text, /Valam Diwali Plots - Trichy/);
  const l = await tool('downloads', {action: 'list'}, 'downloads list');
  assert.match(l.text, /ads-report\.csv/);
});

await check('table: div grid like Meta Ads Manager (rows + columns virtualized, trusted wheel only)', async () => {
  const o = await tool('open', {url: `${BASE}/metagrid.html`}, 'open meta-like grid');
  assert.match(o.text, /table "Ads" \(grid; columns: Ad \| Delivery \| Results \| Cost per result \| Budget \| Amount spent/);
  const page = await claudePage('metagrid.html');
  // Leave the grid scrolled somewhere in the middle, like a user would.
  const box = await page.$eval('#grid', e => {
    const r = e.getBoundingClientRect();
    return {x: r.left + r.width / 2, y: r.top + r.height / 2};
  });
  await page.mouse.move(box.x, box.y);
  await page.mouse.wheel({deltaX: 500});
  await page.waitForFunction(() => window.__scroll().sx > 0);
  await page.mouse.wheel({deltaY: 400});
  await page.waitForFunction(() => window.__scroll().sy > 0);
  const data = await page.evaluate(() => window.__data);
  const row = d => [d['Ad'], d['Results'].replace(/\n/g, ' '), d['Amount spent'], d['Ad set name']].join('\t');

  const r = await tool('table', {text: 'Amount spent', columns: ['Ad', 'Results', 'Amount spent', 'Ad set name']}, 'table: meta-like grid, 4 columns');
  assert.match(r.text, /: 60 rows\n/);
  const lines = r.text.split('\n');
  assert.equal(lines[1], 'Ad\tResults\tAmount spent\tAd set name');
  assert.equal(lines[2], row(data[0]));
  assert.equal(lines[61], row(data[59]));

  const all = await tool('table', {text: 'Amount spent'}, 'table: meta-like grid, all columns');
  assert.match(all.text, /: 60 rows\n/);
  const al = all.text.split('\n');
  assert.equal(al[1], 'Ad\tDelivery\tResults\tCost per result\tBudget\tAmount spent\tImpressions\tReach\tEnds\tBid strategy\tAd set name');
  assert.equal(al[31].split('\t')[7], data[29]['Reach']);
});

await check('act: fill a radio group by its label text', async () => {
  await tool('open', {url: `${BASE}/index.html`}, 'open form again');
  const r = await tool('act', {steps: [{do: 'fill', text: 'App or game', value: 'Game'}]}, 'act: radio group by text');
  assert.ok(!r.isError, r.text);
  assert.match(r.text, /chose "Game"/);
  const pages = (await browser.pages()).filter(p => p.url().includes('index.html'));
  assert.equal(await pages[pages.length - 1].evaluate(() => window.__state.type), 'game');
});

await check('memory: trail has pages and step labels but no typed values', async () => {
  const r = await tool('memory', {action: 'trail', site: '127.0.0.1'}, 'memory trail');
  assert.ok(!r.isError, r.text);
  assert.match(r.text, /pages: .*\/index\.html/);
  assert.match(r.text, /fill "App or game"/);
  assert.doesNotMatch(r.text, /Game|company email|NOTE FROM/);
});

await check('memory: save refuses secrets, accepts a general note, hints on a known site', async () => {
  const bad = await tool('memory', {action: 'save', name: 'bad', text: 'login password: hunter2xyz'}, 'memory save (secret)');
  assert.ok(bad.isError, 'secret-like note must be refused');
  const card = await tool('memory', {action: 'save', name: 'bad', text: 'card 4111 1111 1111 1111'}, 'memory save (card)');
  assert.ok(card.isError, 'card number must be refused');
  const ok = await tool('memory', {action: 'save', name: 'local-test-site', text: 'sites: 127.0.0.1\n# Local test site\n- Radio groups: fill with the option text.'}, 'memory save');
  assert.ok(!ok.isError, ok.text);
  const list = await tool('memory', {action: 'list'}, 'memory list');
  assert.match(list.text, /local-test-site/);
  const o = await tool('open', {url: `${BASE}/index.html`}, 'open known site');
  assert.match(o.text, /\[Sidekick memory\] Notes exist for 127\.0\.0\.1: local-test-site/);
  const o2 = await tool('open', {url: `${BASE}/index.html`}, 'open known site again');
  assert.doesNotMatch(o2.text, /\[Sidekick memory\]/, 'hint only once per site');
});

await check('memory: history, report and stats show steps, timing and tokens', async () => {
  const h = await tool('memory', {action: 'history', limit: 10}, 'memory history');
  assert.match(h.text, /ok\s+\w+.* \d+(ms|\.\ds) ~\d+tok/);
  const r = await tool('memory', {action: 'report'}, 'memory report');
  assert.match(r.text, /Session report: \d+ calls/);
  const st = await tool('memory', {action: 'stats'}, 'memory stats');
  assert.match(st.text, /By tool/);
});

await check('lazy sections: sweep renders them, unlabeled controls get names from nearby text', async () => {
  await tool('open', {url: `${BASE}/adset.html`}, 'open ad set editor');
  const plain = await tool('look', {full: true}, 'look without sweep');
  assert.match(plain.text, /Headline/);
  assert.doesNotMatch(plain.text, /Daily budget/, 'budget section is lazy: not drawn before it is scrolled to');
  const swept = await tool('look', {sweep: true, full: true}, 'look with sweep');
  assert.match(swept.text, /Scrolled through the page/);
  assert.match(swept.text, /textbox "Daily budget"/);
  assert.match(swept.text, /checkbox "Messenger" = "off"/);
  assert.match(swept.text, /checkbox "Instagram" = "on"/);
  assert.match(swept.text, /checkbox "WhatsApp"/);
  assert.match(swept.text, /button "Edit" \(row: "Diwali Plots - Trichy"\)/);
  assert.match(swept.text, /button "Edit" \(row: "Weekend Offer"\)/);
  assert.match(swept.text, /button "\(no label\) Diwali Plots - Trichy"/);
  const f = await tool('find', {query: 'Daily budget'}, 'find lazy field');
  assert.match(f.text, /Daily budget/);
});

await check('form view: whole page in one call with summary, errors, required fields and sections', async () => {
  await tool('open', {url: `${BASE}/adset.html`}, 'open ad set editor for form view');
  const f = await tool('look', {form: true}, 'form view');
  assert.ok(!f.isError, f.text);
  assert.match(f.text, /Form view: \d+ fields, \d+ buttons\/links, 1 with errors, 1 required still empty/);
  assert.match(f.text, /Errors:\n\s+e\d+ "Daily budget": Budget must be at least INR 279\.66/);
  assert.match(f.text, /Required and empty: textbox "Website URL"/);
  assert.match(f.text, /## Conversion location\ne\d+ textbox "Website URL" \*/, 'a bold div works as a section title');
  assert.match(f.text, /## Budget & schedule/);
  assert.match(f.text, /checkbox "WhatsApp"/);
  const again = await tool('look', {form: true}, 'form view repeat');
  assert.match(again.text, /^Unchanged since the previous look/);
});

await check('set: many fields by label in one step, with saved values and validation errors', async () => {
  await tool('open', {url: `${BASE}/adset.html`}, 'open ad set editor for set');
  await tool('look', {form: true}, 'prime lazy sections');
  const r1 = await tool(
    'act',
    {steps: [{do: 'set', fields: {'Budget type': 'Lifetime budget', 'Daily budget': '100', 'End date': '2026-12-30', 'End time': '6:30 PM', Messenger: true, 'No such field': 'x'}}]},
    'set fields (one invalid amount, one missing field)',
  );
  assert.match(r1.text, /set 5 of 6 fields/);
  assert.match(r1.text, /✓ Budget type = "Lifetime budget"/);
  assert.match(r1.text, /⚠ Daily budget = "100" - Budget must be at least INR 279\.66/);
  assert.match(r1.text, /✓ End date = "12\/30\/2026"/);
  assert.match(r1.text, /✓ End time = "06:30 PM"/);
  assert.match(r1.text, /✓ Messenger = "on"/);
  assert.match(r1.text, /✗ No such field: No field matches/);
  const r2 = await tool('act', {steps: [{do: 'set', fields: {'Budget & schedule > Daily budget': '400'}}]}, 'set with section prefix');
  assert.match(r2.text, /✓ Budget & schedule > Daily budget = "400"/);
  assert.doesNotMatch(r2.text, /⚠/);
  const u = await tool('workflow', {action: 'undo'}, 'undo set');
  assert.match(u.text, /Undid 1 step/);
  const f = await tool('find', {query: 'Daily budget'}, 'find after undo');
  assert.match(f.text, /= "100"/);
});

await check('learned locators: the second step on the same label uses the remembered selector', async () => {
  await tool('open', {url: `${BASE}/adset.html`}, 'open ad set editor for locators');
  const fast = () => sw.evaluate(() => [...sessions.values()].reduce((n, s) => n + (s.stats?.fast || 0), 0));
  const before = await fast();
  const a = await tool('act', {steps: [{do: 'click', text: 'Save draft'}, {do: 'set', fields: {Headline: 'One'}}]}, 'first click + set (learns)');
  assert.ok(!a.isError, a.text);
  const locFile = path.join(home, 'memory', 'locators', '127.0.0.1.json');
  let stored;
  for (let i = 0; i < 20 && !stored; i++) {
    try {
      stored = JSON.parse(fs.readFileSync(locFile, 'utf8'));
    } catch {}
  }
  const keys = Object.keys(stored);
  assert.ok(keys.some(k => k.endsWith('|save draft|')), keys.join(', '));
  assert.ok(keys.some(k => k.endsWith('|headline|')), keys.join(', '));
  assert.ok(!JSON.stringify(stored).includes('One'), 'typed values are never stored');
  const b = await tool('act', {steps: [{do: 'click', text: 'Save draft'}, {do: 'set', fields: {Headline: 'Two'}}]}, 'second click + set (known)');
  assert.ok(!b.isError, b.text);
  assert.match(b.text, /✓ Headline = "Two"/);
  assert.ok((await fast()) - before >= 2, 'both steps used remembered selectors');
  // A stale selector falls back to the normal search, then is replaced by the right one.
  const key = Object.keys(stored).find(k => k.endsWith('|save draft|'));
  fs.writeFileSync(locFile, JSON.stringify({[key]: {sel: '#nope', t: '2026-01-01'}}));
  const c = await tool('act', {steps: [{do: 'click', text: 'Save draft'}]}, 'stale selector falls back');
  assert.ok(!c.isError, c.text);
  assert.equal(JSON.parse(fs.readFileSync(locFile, 'utf8'))[key].sel, '#saveDraft', 'the right selector replaced the stale one');
});

await check('playbook: sections, ask-first steps are skipped and listed, then included on request', async () => {
  await tool('open', {url: `${BASE}/adset.html`}, 'open ad set editor for playbook');
  await tool('look', {form: true}, 'prime lazy sections');
  const steps = [
    {do: 'set', fields: {Headline: '{{headline}}'}, section: 'Ad creative'},
    {do: 'set', fields: {'Daily budget': '{{budget}}', 'Budget type': 'Lifetime budget'}, section: 'Budget'},
    {do: 'set', fields: {Messenger: true}, section: 'Destination', ask: 'Messenger destination: only if the user wants it'},
  ];
  const saved = await tool('workflow', {action: 'save', name: 'e2e-playbook', description: 'ad set basics', site: '127.0.0.1', steps}, 'save playbook');
  assert.match(saved.text, /for 127\.0\.0\.1.*1 ask-first/);
  assert.ok(fs.existsSync(path.join(home, 'memory', 'playbooks', 'e2e-playbook.json')), 'playbooks are stored next to the notes');
  const list = await tool('workflow', {action: 'list', site: '127.0.0.1'}, 'list for site');
  assert.match(list.text, /e2e-playbook \[127\.0\.0\.1\].*1 ask-first/);
  const show = await tool('workflow', {action: 'show', name: 'e2e-playbook'}, 'show');
  assert.match(show.text, /## Budget\n2\. set Daily budget="\{\{budget\}\}"/);
  assert.match(show.text, /ASK FIRST: Messenger destination/);
  const run = await tool('workflow', {action: 'run', name: 'e2e-playbook', args: {headline: 'Hello', budget: '350'}}, 'run playbook');
  assert.ok(!run.isError, run.text);
  assert.match(run.text, /ran 2 of 3 steps/);
  assert.match(run.text, /## Ad creative/);
  assert.match(run.text, /✓ Daily budget = "350"/);
  assert.match(run.text, /Skipped, ask the user first:\n- Messenger destination/);
  const f1 = await tool('find', {query: 'Messenger'}, 'messenger still off');
  assert.match(f1.text, /"Messenger" = "off"/);
  const only = await tool('workflow', {action: 'run', name: 'e2e-playbook', args: {headline: 'x', budget: '400'}, include: ['messenger'], sections: ['Destination']}, 'run included section');
  assert.match(only.text, /ran 1 of 3 steps/);
  assert.match(only.text, /✓ Messenger = "on"/);
  const miss = await tool('workflow', {action: 'run', name: 'e2e-playbook', args: {headline: 'x'}}, 'missing arg');
  assert.ok(miss.isError && /Missing args: budget/.test(miss.text));
  await tool('workflow', {action: 'delete', name: 'e2e-playbook'}, 'delete playbook');
});

await check('self-correcting playbook: label healing, failure report, patch, history and restore', async () => {
  await tool('open', {url: `${BASE}/adset.html`}, 'open v1');
  await tool('look', {form: true}, 'prime');
  const steps = [
    {do: 'set', fields: {Headline: 'Drift test'}, section: 'Creative'},
    {do: 'set', fields: {'Daily budget': '400', 'End date': '2026-12-30'}, section: 'Budget'},
  ];
  await tool('workflow', {action: 'save', name: 'e2e-drift', site: '127.0.0.1', steps}, 'save drift playbook');
  const ok = await tool('workflow', {action: 'run', name: 'e2e-drift'}, 'run on v1');
  assert.ok(!ok.isError, ok.text);
  assert.match(ok.text, /v1: ran 2 of 2 steps/);

  // The site renames "Daily budget" (close) and "End date" (not close).
  await tool('open', {url: `${BASE}/adset.html?v=2`}, 'open v2');
  await tool('look', {form: true}, 'prime v2');
  const r = await tool('workflow', {action: 'run', name: 'e2e-drift'}, 'run on v2');
  assert.ok(r.isError, r.text);
  assert.match(r.text, /FAILED at playbook step 2 \(Budget\)/);
  const flagged = await tool('workflow', {action: 'list', site: '127.0.0.1'}, 'list shows needs review');
  assert.match(flagged.text, /e2e-drift.*2 runs.*NEEDS REVIEW: last run failed at step 2/);
  assert.match(r.text, /workflow patch name:"e2e-drift" step:2/);
  assert.match(r.text, /✓ Daily budget \(matched "Daily budget \(INR\)"\)/);
  assert.match(r.text, /Label changes handled automatically.*"Daily budget" -> "Daily budget \(INR\)"/);
  assert.match(r.text, /✗ End date: No field matches/);
  const shown = await tool('workflow', {action: 'show', name: 'e2e-drift'}, 'show with alias');
  assert.match(shown.text, /v2/);
  assert.match(shown.text, /aliases.*"Daily budget" -> "Daily budget \(INR\)"/);

  // Fixing it by hand triggers one reminder to record the fix.
  const byHand = await tool('act', {steps: [{do: 'set', fields: {'Finish date': '2026-12-30'}}]}, 'fix by hand');
  assert.match(byHand.text, /routine "e2e-drift" failed at step 2 earlier.*workflow patch name:"e2e-drift" step:2/);
  const byHand2 = await tool('act', {steps: [{do: 'set', fields: {'Finish date': '2026-12-31'}}]}, 'fix by hand again');
  assert.doesNotMatch(byHand2.text, /failed at step 2 earlier/, 'the reminder comes once');

  // Repair once; the next run is clean and exact.
  const patch = await tool('workflow', {action: 'patch', name: 'e2e-drift', step: 2, rename: {'End date': 'Finish date'}}, 'patch');
  assert.ok(!patch.isError, patch.text);
  assert.match(patch.text, /is now v3/);
  const again = await tool('workflow', {action: 'run', name: 'e2e-drift'}, 'run after patch');
  assert.ok(!again.isError, again.text);
  assert.doesNotMatch(again.text, /matched/, 'aliases make the labels exact');
  assert.match(again.text, /✓ Finish date = "12\/30\/2026"/);
  const healthy = await tool('workflow', {action: 'list', site: '127.0.0.1'}, 'list after repair');
  assert.match(healthy.text, /e2e-drift.*3 runs, last ok \d{4}-\d\d-\d\d, 1 label change auto-handled/);
  assert.doesNotMatch(healthy.text, /NEEDS REVIEW/);

  // Guards and history.
  const noAsk = await tool('workflow', {action: 'patch', name: 'e2e-drift', step: 1, change: {ask: 'new gate'}}, 'patch ask without approval');
  assert.ok(noAsk.isError && /approve:true/.test(noAsk.text));
  const risky = await tool('workflow', {action: 'patch', name: 'e2e-drift', add: {do: 'click', text: 'Publish now'}}, 'add risky without approval');
  assert.ok(risky.isError && /approve:true/.test(risky.text));
  const hist = await tool('workflow', {action: 'history', name: 'e2e-drift'}, 'history');
  assert.match(hist.text, /current v\d+; restorable: v\d+/);
  assert.match(hist.text, /auto alias/);
  const back = await tool('workflow', {action: 'restore', name: 'e2e-drift', version: 1}, 'restore v1');
  assert.ok(!back.isError, back.text);
  const sh2 = await tool('workflow', {action: 'show', name: 'e2e-drift'}, 'show after restore');
  assert.match(sh2.text, /End date/);
  assert.ok(fs.existsSync(path.join(home, 'memory', 'playbooks', '.history')), 'old versions are kept');
  await tool('workflow', {action: 'delete', name: 'e2e-drift'}, 'delete');
});

await check('dropdown options are remembered and shown next to the dropdown', async () => {
  await tool('open', {url: `${BASE}/adset.html`}, 'open for options');
  const first = await tool('look', {form: true, full: true}, 'form view before options are known');
  assert.match(first.text, /combobox "Call to action"/);
  assert.doesNotMatch(first.text, /known options/);
  const set = await tool('act', {steps: [{do: 'set', fields: {'Call to action': 'Sign up'}}]}, 'set the dropdown (learns its options)');
  assert.match(set.text, /✓ Call to action = "Sign up"/);
  const file = JSON.parse(fs.readFileSync(path.join(home, 'memory', 'locators', '127.0.0.1.json'), 'utf8'));
  const entry = Object.entries(file).find(([k]) => k.endsWith('|call to action|~options'));
  assert.deepEqual(entry?.[1].opts, ['Learn more', 'Sign up', 'Send message']);
  const select = Object.entries(file).find(([k]) => k.endsWith('|budget type|~options'));
  assert.deepEqual(select?.[1].opts, ['Daily budget', 'Lifetime budget'], 'native selects are learned from the form view');
  const again = await tool('look', {form: true, full: true}, 'form view with remembered options');
  assert.match(again.text, /combobox "Call to action".*\[known options: Learn more \| Sign up \| Send message\]/);
});

await check('set typed: a field that ignores scripted input is typed with real keystrokes', async () => {
  await tool('open', {url: `${BASE}/adset.html`}, 'open for typed set');
  await tool('look', {form: true}, 'prime typed');
  const r = await tool('act', {steps: [{do: 'set', fields: {Headline: 'Typed test', 'Bid cap': '55'}, typed: ['Bid cap']}]}, 'set with typed');
  assert.ok(!r.isError, r.text);
  assert.match(r.text, /✓ Bid cap = "55"/);
  // Old tabs of the same page may still be open: find the one Claude just used.
  let page;
  for (const pg of await browser.pages()) if (pg.url().includes('adset.html') && (await pg.evaluate(() => document.getElementById('headline')?.value).catch(() => '')) === 'Typed test') page = pg;
  assert.ok(page, 'the page that was filled');
  assert.equal(await page.evaluate(() => window.__bidSaved), '55', 'real keystrokes reached the page');
});

await check('within: one of many identical Edit buttons, picked by its row heading', async () => {
  await tool('open', {url: `${BASE}/review.html`}, 'open review page');
  const r = await tool('act', {steps: [{do: 'click', text: 'Edit', role: 'button', within: 'Budget'}, {do: 'wait', until: 'edited: Budget'}]}, 'click Edit within Budget');
  assert.ok(!r.isError, r.text);
  const q = await tool('act', {steps: [{do: 'click', text: 'Edit', role: 'button', within: 'Audience'}, {do: 'wait', until: 'edited: Audience'}]}, 'click Edit within Audience');
  assert.ok(!q.isError, q.text);
  const bad = await tool('act', {steps: [{do: 'click', text: 'Edit', role: 'button', within: 'No such row'}]}, 'within a row that does not exist');
  assert.match(bad.text, /in the row "No such row"/);
});

await check('steps: "key" works as "press", "type" as "fill"', async () => {
  await tool('open', {url: `${BASE}/adset.html`}, 'open for aliases');
  await tool('look', {form: true}, 'prime lazy sections');
  const r = await tool('act', {steps: [{do: 'type', text: 'Headline', value: 'Alias'}, {do: 'key', key: 'Tab'}, {do: 'key', value: 'Escape'}]}, 'aliases');
  assert.ok(!r.isError, r.text);
  assert.match(r.text, /✓ 1\. filled textbox "Headline"/);
  assert.match(r.text, /✓ 2\. pressed Tab/);
  assert.match(r.text, /✓ 3\. pressed Escape/);
});

await check('hidden tab: Sidekick shows it before reading and says so', async () => {
  await tool('open', {url: `${BASE}/adset.html`}, 'open ad set editor again');
  await panel.bringToFront();
  const r = await tool('act', {steps: [{do: 'reload'}]}, 'reload while hidden');
  assert.ok(!r.isError, r.text);
  const v = await tool('look', {full: true}, 'look while hidden');
  assert.match(v.text, /background|front/);
  assert.match(v.text, /Headline/, 'sections draw once the tab renders');
  const shot = await tool('screenshot', {}, 'screenshot of a background tab');
  assert.ok(!shot.isError, shot.text);
  await (await claudePage('adset.html')).bringToFront();
});

await check('workflow: undo restores a typed value, save and run a routine with args', async () => {
  await tool('open', {url: `${BASE}/index.html`}, 'open for workflow');
  await tool('act', {steps: [{do: 'fill', text: 'App name', value: 'First name'}]}, 'fill first');
  const a = await tool('act', {steps: [{do: 'fill', text: 'App name', value: 'Second name'}, {do: 'click', text: 'Cancel'}]}, 'fill second + click');
  assert.ok(!a.isError, a.text);
  const u = await tool('workflow', {action: 'undo'}, 'workflow undo');
  assert.match(u.text, /Undid 1 step/);
  assert.match(u.text, /Not undone.*click/);
  const v = await tool('find', {query: 'App name'}, 'find after undo');
  assert.match(v.text, /First name/);
  const saved = await tool('workflow', {action: 'save', name: 'e2e-name', description: 'sets the app name', steps: [{do: 'fill', text: 'App name', value: '{{title}}'}]}, 'workflow save');
  assert.match(saved.text, /args: title/);
  const run = await tool('workflow', {action: 'run', name: 'e2e-name', args: {title: 'Routine name'}}, 'workflow run');
  assert.ok(!run.isError, run.text);
  const v2 = await tool('find', {query: 'App name'}, 'find after run');
  assert.match(v2.text, /Routine name/);
  const miss = await tool('workflow', {action: 'run', name: 'e2e-name'}, 'workflow run missing arg');
  assert.ok(miss.isError && /Missing args: title/.test(miss.text));
  await tool('workflow', {action: 'save', name: 'e2e-risky', steps: [{do: 'click', text: 'Publish to production'}]}, 'save risky');
  const risky = await tool('workflow', {action: 'run', name: 'e2e-risky'}, 'run risky');
  assert.ok(risky.isError && /approve:true/.test(risky.text));
  await tool('workflow', {action: 'delete', name: 'e2e-name'}, 'delete');
  await tool('workflow', {action: 'delete', name: 'e2e-risky'}, 'delete');
});

await check('look and read: an identical repeat is a one-line note, full:true forces the text', async () => {
  await tool('look', {full: true}, 'look prime');
  const same = await tool('look', {}, 'look repeat');
  assert.match(same.text, /^Unchanged since the previous look/);
  const full = await tool('look', {full: true}, 'look full');
  assert.doesNotMatch(full.text, /^Unchanged/);
  await tool('read', {full: true}, 'read prime');
  const r2 = await tool('read', {}, 'read repeat');
  assert.match(r2.text, /^Unchanged since the previous read/);
});

await check('recorder: opt-in, allowlisted, keeps clicks and safe values only', async () => {
  const events = () => sw.evaluate(() => rec.events);
  await panel.bringToFront();
  await panel.evaluate(() => (document.getElementById('settings').open = true));
  await panel.$eval('#recSites', e => (e.value = '127.0.0.1')); // field is prefilled with the default sites
  await panel.click('#recSitesForm button');
  await panel.waitForFunction(() => document.getElementById('recText').textContent.includes('127.0.0.1') || document.getElementById('recSites').value.includes('127.0.0.1'));
  // Off by default: nothing is recorded.
  const page = await browser.newPage();
  await page.goto(`${BASE}/rec.html`);
  await page.click('#save');
  assert.equal((await events()).length, 0, 'must not record before opt-in');
  // Opt in through the inline confirmation (newPage() fronted the fixture tab; a click on a
  // background tab hangs in puppeteer, so bring the panel forward first).
  await panel.bringToFront();
  await panel.click('#recToggle');
  await panel.waitForSelector('#recConfirm:not([hidden])');
  assert.match(await panel.$eval('#recConfirmText', e => e.textContent), /never recorded/);
  await panel.click('#recStart');
  await panel.waitForSelector('#recBadge:not([hidden])');
  await page.bringToFront();
  await page.reload();
  await page.waitForFunction(() => document.readyState === 'complete');
  for (let i = 0; i < 50 && !(await events()).some(e => e.kind === 'page'); i++) await new Promise(r => setTimeout(r, 100));
  await new Promise(r => setTimeout(r, 500));
  await page.type('#cn', 'Spring sale');
  await page.type('#pw', 'hunter2pass');
  await page.type('#em', 'someone@example.com');
  await page.focus('#obj');
  await page.keyboard.press('ArrowDown');
  await page.focus('#bt');
  await page.keyboard.press('ArrowDown');
  await page.click('#pl');
  await page.focus('#cta');
  await page.keyboard.press('ArrowDown');
  await page.type('#url', 'https://a.co/x?utm_source=meta&utm_medium=paid&tok=zed9');
  await page.click('#save');
  await page.click('#lead');
  let ev = [];
  for (let i = 0; i < 50; i++) {
    ev = await events();
    if (ev.some(e => e.label === '[in list]')) break;
    await new Promise(r => setTimeout(r, 100));
  }
  const by = l => ev.find(e => e.label === l);
  assert.equal(by('Campaign name')?.value, 'Spring sale');
  assert.equal(by('Password')?.value, '[not recorded]');
  assert.equal(by('Email')?.value, '[not recorded]');
  assert.equal(by('Objective')?.value, 'Leads');
  // Meta Ads tagging: fixed vocabulary only, URLs cut to host/path/utm.
  assert.deepEqual([by('Objective').meta.step, by('Objective').meta.pick, by('Objective').meta.level], ['objective', 'Leads', 'campaign']);
  assert.equal(by('Campaign name').meta.pattern, '{text}');
  assert.equal(by('Budget type').meta.pick, 'daily');
  assert.ok(ev.some(e => e.meta?.topic === 'placements' && e.meta.pick === 'Instagram Stories' && e.meta.on === 'on'));
  assert.equal(by('Call to action').meta.pick, 'Learn more');
  assert.equal(by('Website URL').value, 'a.co/x?utm_source=meta&utm_medium=paid');
  assert.equal(by('Website URL').meta.utm.utm_medium, 'paid');
  assert.doesNotMatch(JSON.stringify(ev), /zed9|tok=/);
  const sum = await sw.evaluate(() => self.metaAds.summarize(rec.events));
  assert.equal(sum.settings.objective, 'Leads');
  assert.equal(sum.settings.budget.type, 'daily');
  assert.equal(sum.settings.cta, 'Learn more');
  assert.deepEqual(sum.settings.placements.on, ['Instagram Stories']);
  assert.ok(sum.steps.find(s => s.id === 'objective').state === 'seen');
  assert.ok(ev.some(e => e.kind === 'click' && e.label === 'Save draft'));
  assert.ok(ev.some(e => e.kind === 'click' && e.label === '[in list]'));
  const all = JSON.stringify(ev);
  assert.doesNotMatch(all, /hunter2pass|someone@example|Priya/);
  assert.ok(ev.every(e => e.host === '127.0.0.1' && !('query' in e) && !e.path?.includes('?')));
  // Claude's own (synthetic) clicks are not recorded.
  const n = ev.length;
  await page.evaluate(() => document.getElementById('save').click());
  await new Promise(r => setTimeout(r, 300));
  assert.equal((await events()).length, n, 'synthetic clicks must not be recorded');
  // Stop: nothing more is recorded.
  await panel.bringToFront();
  await panel.click('#recToggle');
  await panel.waitForSelector('#recBadge', {hidden: true});
  await page.bringToFront();
  await page.click('#save');
  await new Promise(r => setTimeout(r, 300));
  assert.equal((await events()).length, n, 'must not record after stop');
  await panel.bringToFront();
  await panel.click('#recClear');
  await panel.waitForFunction(() => document.getElementById('recTools').hidden);
  await page.close();
});

// --------------------------------------------------------------- report --
console.log('\nResults');
for (const [s, n, e] of results) console.log(`${s === 'PASS' ? '✓' : '✗'} ${n}${e ? '\n    ' + e.replace(/\n/g, '\n    ') : ''}`);
console.log('\nTimings (MCP round trip incl. browser work)');
for (const t of timings) console.log(`${String(t.ms).padStart(6)} ms  ${String(t.chars).padStart(5)} chars  ${t.label}`);
const total = timings.reduce((a, t) => a + t.ms, 0);
console.log(`\n${calls} calls, ${total} ms total browser-side time`);

await client.close();
await browser.close();
server.close();
process.exit(results.some(r => r[0] === 'FAIL') ? 1 : 0);
