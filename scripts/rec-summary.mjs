// Map a saved Sidekick recording onto the Meta Ads order.
//   npm run rec-summary -- path/to/sidekick-recording-NAME-DATE.json [--json]
import fs from 'node:fs';

const file = process.argv[2];
if (!file) {
  console.error('usage: npm run rec-summary -- <recording.json> [--json]');
  process.exit(1);
}
const self = {};
new Function('self', fs.readFileSync(new URL('../extension/metaads.js', import.meta.url), 'utf8'))(self);
const data = JSON.parse(fs.readFileSync(file, 'utf8'));
const events = Array.isArray(data) ? data : data.events || [];
const s = self.metaAds.summarize(events);
console.log(process.argv.includes('--json') ? JSON.stringify(s, null, 2) : self.metaAds.summaryText(s));
