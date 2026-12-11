// Turn the raw files of scripts/meta-map.mjs into a readable report, offline (no API calls):
//   node scripts/meta-report.mjs [map-folder]     (default: the newest ~/.sidekick/meta-map/<date>)
// Writes campaigns.csv (one row per campaign, only portfolios that have ad accounts) and
// report.md (portfolio -> ad account -> counts and status). Stays in the same private folder.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = path.join(os.homedir(), '.sidekick', 'meta-map');
const dir = process.argv[2] || path.join(root, fs.readdirSync(root).sort().at(-1));
const files = fs.readdirSync(path.join(dir, 'accounts')).filter(f => f.endsWith('.json'));

const ACCOUNT_STATUS = {1: 'active', 2: 'disabled', 3: 'unsettled', 7: 'pending review', 8: 'grace period', 9: 'grace period', 100: 'pending closure', 101: 'closed', 201: 'any active', 202: 'any closed'};
const RESULT_TYPES = ['onsite_conversion.messaging_conversation_started_7d', 'lead', 'offsite_conversion.fb_pixel_lead', 'click_to_call_native_call_placed', 'link_click'];
const csv = v => `"${String(v ?? '').replace(/"/g, '""')}"`;
const rows = [['portfolio', 'ad_account', 'account_status', 'campaign', 'status', 'objective', 'destination', 'optimization_goal', 'daily_budget_total', 'start', 'stop', 'ad_sets', 'ads', 'live_ads', 'spend_30d', 'results_30d', 'cost_per_result']];
let md = `# Meta report (${path.basename(dir)})\n\n`;
const byPortfolio = new Map();

for (const f of files) {
  const d = JSON.parse(fs.readFileSync(path.join(dir, 'accounts', f), 'utf8'));
  const cur = d.account.currency || '';
  const accStatus = ACCOUNT_STATUS[d.account.account_status] || d.account.account_status;
  const ins = new Map((d.insights || []).map(r => [r.campaign_id, r]));
  let live = 0;
  for (const c of d.campaigns) {
    const sets = d.adsets.filter(s => s.campaign_id === c.id);
    const ads = d.ads.filter(a => a.campaign_id === c.id);
    const i = ins.get(c.id);
    const spend = Number(i?.spend || 0);
    let results = 0;
    for (const a of i?.actions || []) if (RESULT_TYPES.includes(a.action_type) && a.action_type !== 'link_click') results += Number(a.value || 0);
    const budget = sets.reduce((s, x) => s + Number(x.daily_budget || 0), 0) / 100;
    const goals = [...new Set(sets.map(s => s.optimization_goal).filter(Boolean))].join('+');
    const dest = [...new Set(sets.map(s => s.destination_type).filter(Boolean))].join('+');
    const liveAds = ads.filter(a => a.effective_status === 'ACTIVE').length;
    live += liveAds;
    rows.push([d.portfolio, d.account.name, accStatus, c.name, c.effective_status, c.objective, dest, goals, budget ? `${budget} ${cur}` : '', (c.start_time || '').slice(0, 10), (c.stop_time || '').slice(0, 10), sets.length, ads.length, liveAds, spend ? `${Math.round(spend)} ${cur}` : '', results || '', results ? (spend / results).toFixed(2) : '']);
  }
  const act = d.campaigns.filter(c => c.effective_status === 'ACTIVE').length;
  const spend = (d.insights || []).reduce((s, r) => s + Number(r.spend || 0), 0);
  byPortfolio.set(d.portfolio, [...(byPortfolio.get(d.portfolio) || []), `- ${d.account.name} [${accStatus}, ${cur}]: ${d.campaigns.length} campaigns (${act} active), ${d.adsets.length} ad sets, ${d.ads.length} ads (${live} live), spend 30d ${Math.round(spend)} ${cur}`]);
}
for (const [p, lines] of byPortfolio) md += `## ${p}\n${lines.join('\n')}\n\n`;
md += `Portfolios with ad accounts: ${byPortfolio.size}. Ad accounts: ${files.length}. Campaigns: ${rows.length - 1}.\n`;
fs.writeFileSync(path.join(dir, 'campaigns.csv'), '﻿' + rows.map(r => r.map(csv).join(',')).join('\r\n'));
fs.writeFileSync(path.join(dir, 'report.md'), md);
console.log(md);
console.log(`Saved: ${path.join(dir, 'campaigns.csv')}`);
