// Unit test for the recorder's Meta Ads tagging and summary (no browser).
//   node test/metaads.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';

const self = {};
new Function('self', fs.readFileSync(new URL('../extension/metaads.js', import.meta.url), 'utf8'))(self);
const {classify, summarize, summaryText, urlInfo, namePattern} = self.metaAds;

// Replay a typical lead-ad creation session.
const host = 'adsmanager.facebook.com';
const path = '/adsmanager/manage/campaigns';
const raw = [
  {kind: 'page', host, path},
  {kind: 'click', host, path, role: 'button', label: 'Create'},
  {kind: 'click', host, path, role: 'radio', label: 'Leads'},
  {kind: 'change', host, path, role: 'text', label: 'Campaign name', value: 'Sumathi Borewell - 14/11/2026'},
  {kind: 'click', host, path, role: 'switch', label: 'Advantage+ campaign budget'},
  {kind: 'change', host, path, role: 'select', label: 'Budget type', value: 'Daily budget'},
  {kind: 'change', host, path, role: 'text', label: 'Daily budget', value: '500'},
  {kind: 'change', host, path, role: 'text', label: 'Ad set name', value: 'Broad - Trichy'},
  {kind: 'change', host, path, role: 'checkbox', label: 'Facebook Feed', value: 'on'},
  {kind: 'change', host, path, role: 'checkbox', label: 'Audience Network', value: 'off'},
  {kind: 'click', host, path, role: 'button', label: 'Performance goal'},
  {kind: 'change', host, path, role: 'text', label: 'Primary text', value: 'Get a free quote'},
  {kind: 'change', host, path, role: 'select', label: 'Call to action', value: 'WhatsApp message'},
  {kind: 'change', host, path, role: 'text', label: 'Website URL', value: 'https://shop.example.com/offer/12345678?utm_source=meta&utm_medium=paid&email=x'},
  {kind: 'click', host, path, role: 'button', label: '[in list]'},
  {kind: 'click', host, path, role: 'button', label: 'Publish'},
];
const ctx = {};
const events = raw.map(e => {
  const u = urlInfo(e.value);
  const ev = {...e, ...(u ? {value: u.value} : {})};
  const meta = classify(ev, ctx);
  if (meta) ev.meta = u?.utm ? {...meta, utm: u.utm} : meta;
  return ev;
});

const s = summarize(events);
const c = s.settings;
assert.equal(c.objective, 'Leads');
assert.deepEqual([c.budget.type, c.budget.level, c.budget.amount], ['daily', 'campaign', '500']);
assert.deepEqual(c.placements, {on: ['Facebook Feed'], off: ['Audience Network']});
assert.equal(c.cta, 'WhatsApp message');
assert.deepEqual(c.utm, {utm_source: 'meta', utm_medium: 'paid'});
assert.deepEqual(c.names, {campaign: '{text} - {date}', adset: 'Broad - {text}'});
assert.equal(c.publishClicks, 1);
assert.equal(s.steps.find(x => x.id === 'objective').state, 'seen');
assert.equal(s.steps.find(x => x.id === 'special').state, 'skipped', 'skipped step is flagged');
assert.equal(s.steps.find(x => x.id === 'preview').state, 'skipped');
assert.ok(s.levels.campaign > 0 && s.levels.adset > 0 && s.levels.ad > 0);

// Privacy: only fixed vocabulary + safe values; no query keys other than utm_*.
const blob = JSON.stringify(events);
assert.doesNotMatch(blob, /email=|12345678/);
assert.equal(urlInfo('hello'), null);
assert.equal(namePattern('Massclick - Ad - 9/12/26'), '{text} - Ad - {date}');
// Untagged / sensitive labels get no tag.
assert.equal(classify({kind: 'change', label: 'Password', value: '[not recorded]'}, {}), null);
assert.equal(classify({kind: 'click', label: '[in list]'}, {}), null);
// Reporting outside the editor.
assert.equal(classify({kind: 'click', host, path, label: 'Amount spent'}, {}).topic, 'report-columns');
// Out of order detection.
const ooo = summarize([{meta: {step: 'creative', topic: 'cta'}}, {meta: {step: 'objective', topic: 'objective'}}]);
assert.deepEqual(ooo.outOfOrder, ['objective'], 'a step that came after a later step is flagged');
assert.match(summaryText(s), /objective Leads; budget daily campaign-level 500/);
console.log('metaads: ok');
