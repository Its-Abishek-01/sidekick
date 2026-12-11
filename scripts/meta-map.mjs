// Read-only map of every Meta business portfolio the token can see:
// portfolio -> ad accounts -> campaigns -> ad sets -> ads (+ 30-day insights).
//
//   node scripts/meta-map.mjs --check          who am I, which permissions, which portfolios
//   node scripts/meta-map.mjs                  full map
//   node scripts/meta-map.mjs --max-accounts 2 try it on 2 ad accounts first
//   node scripts/meta-map.mjs --resume <dir>  continue a run: skips ad accounts already saved there
//   --per-business also lists every portfolio's owned/client accounts (hundreds of extra calls; slow)
//
// The token is read from the user environment variable META_ADS_TOKEN. It is never
// printed, logged or written to a file. Only GET requests are made (nothing is changed).
// Output goes to ~/.sidekick/meta-map/<timestamp>/ (outside any git repo): raw JSON per
// ad account (includes ad copy and ids: keep it private) plus summary.md (no secrets).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TOKEN = process.env.META_ADS_TOKEN;
const VERSION = process.env.META_API_VERSION || 'v27.0';
const args = process.argv.slice(2);
const flag = n => args.includes(n);
const opt = (n, d) => (args.includes(n) ? args[args.indexOf(n) + 1] : d);

if (!TOKEN) {
  console.error('META_ADS_TOKEN is not set. Store it with:\n  [Environment]::SetEnvironmentVariable("META_ADS_TOKEN","<token>","User")\nthen open a new terminal.');
  process.exit(1);
}
const scrub = s => String(s).split(TOKEN).join('[token]');
const sleep = ms => new Promise(r => setTimeout(r, ms));
let calls = 0;
let lastCall = 0;
const GAP_MS = Number(opt('--gap-ms', 350)); // pause between calls to stay under Meta's limits

async function get(pathAndQuery, tries = 7) {
  const url = `https://graph.facebook.com/${VERSION}/${pathAndQuery}${pathAndQuery.includes('?') ? '&' : '?'}access_token=${encodeURIComponent(TOKEN)}`;
  for (let i = 0; i < tries; i++) {
    const wait = lastCall + GAP_MS - Date.now();
    if (wait > 0) await sleep(wait);
    lastCall = Date.now();
    calls++;
    let res;
    try {
      res = await fetch(url);
    } catch (e) {
      if (i === tries - 1) throw new Error(scrub(e.message));
      await sleep(1500 * (i + 1));
      continue;
    }
    const body = await res.json().catch(() => ({}));
    if (res.ok) return body;
    const err = body.error || {};
    // rate limits / transient: back off and retry
    if ([4, 17, 32, 613, 80004, 80000, 80003, 2].includes(err.code) && i < tries - 1) {
      const secs = err.code === 4 || err.code === 17 ? 120 * (i + 1) : 10 * (i + 1); // app/user limit: wait minutes
      console.error(`  (rate limit ${err.code}, waiting ${secs}s)`);
      await sleep(secs * 1000);
      continue;
    }
    throw new Error(scrub(`${err.type || 'Error'} ${err.code || res.status}: ${err.message || res.statusText}`));
  }
}

async function getAll(pathAndQuery, cap = 5000) {
  const out = [];
  let next = pathAndQuery;
  let first = true;
  while (next && out.length < cap) {
    let body;
    if (first) body = await get(next);
    else {
      // paging.next is a full URL that already carries the token: strip it, use our own call
      const u = new URL(next);
      u.searchParams.delete('access_token');
      body = await get(u.pathname.replace(/^\/v[\d.]+\//, '') + u.search);
    }
    first = false;
    out.push(...(body.data || []));
    next = body.paging?.next || null;
  }
  return out;
}

const safe = async (label, fn, fallback = []) => {
  try {
    return await fn();
  } catch (e) {
    console.error(`  ! ${label}: ${e.message}`);
    return fallback;
  }
};

const ACCOUNT_FIELDS = 'id,account_id,name,account_status,currency,amount_spent,spend_cap,disable_reason,business{id,name},timezone_name';

async function listBusinesses() {
  return safe('businesses', () => getAll(`me/businesses?fields=id,name,verification_status,created_time&limit=100`));
}

if (flag('--check')) {
  const me = await get('me?fields=id,name');
  const perms = await safe('permissions', () => get('me/permissions').then(b => b.data));
  const biz = await listBusinesses();
  console.log(`Token works for: ${me.name}`);
  console.log('Granted:', perms.filter(p => p.status === 'granted').map(p => p.permission).join(', '));
  console.log('Declined:', perms.filter(p => p.status !== 'granted').map(p => p.permission).join(', ') || '-');
  console.log(`Business portfolios visible: ${biz.length}`);
  for (const b of biz) console.log(`  - ${b.name}`);
  const direct = await safe('adaccounts', () => getAll(`me/adaccounts?fields=${ACCOUNT_FIELDS}&limit=200`));
  console.log(`Ad accounts visible to you directly: ${direct.length}`);
  process.exit(0);
}

const resumeDir = opt('--resume', '');
const stamp = resumeDir ? path.basename(resumeDir) : new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const outDir = resumeDir || path.join(os.homedir(), '.sidekick', 'meta-map', stamp);
fs.mkdirSync(path.join(outDir, 'accounts'), {recursive: true});
const write = (f, o) => fs.writeFileSync(path.join(outDir, f), typeof o === 'string' ? o : JSON.stringify(o, null, 2));

console.log('Listing portfolios and ad accounts ...');
const businesses = await listBusinesses();
const accounts = new Map(); // act id -> {account, owner, access}
for (const b of flag('--per-business') ? businesses : []) {
  const own = await safe(`${b.name} owned accounts`, () => getAll(`${b.id}/owned_ad_accounts?fields=${ACCOUNT_FIELDS}&limit=200`));
  const client = await safe(`${b.name} client accounts`, () => getAll(`${b.id}/client_ad_accounts?fields=${ACCOUNT_FIELDS}&limit=200`));
  b.owned = own.map(a => a.id);
  b.client = client.map(a => a.id);
  for (const a of own) accounts.set(a.id, {account: a, portfolio: b.name, access: 'owned'});
  for (const a of client) if (!accounts.has(a.id)) accounts.set(a.id, {account: a, portfolio: b.name, access: 'client (shared by another portfolio)'});
}
const direct = await safe('adaccounts', () => getAll(`me/adaccounts?fields=${ACCOUNT_FIELDS}&limit=200`));
for (const a of direct) if (!accounts.has(a.id)) accounts.set(a.id, {account: a, portfolio: a.business?.name || '(no portfolio)', access: 'direct'});
write('businesses.json', businesses);
console.log(`${businesses.length} portfolios, ${accounts.size} ad accounts (${calls} calls so far).`);

function summarise(portfolio, access, account, campaigns, adsets, ads, insights) {
  const live = ads.filter(a => a.effective_status === 'ACTIVE').length;
  const spend = insights.reduce((s, r) => s + Number(r.spend || 0), 0);
  return {portfolio, name: account.name, access, status: account.account_status, currency: account.currency, campaigns: campaigns.length, activeCampaigns: campaigns.filter(c => c.effective_status === 'ACTIVE').length, adsets: adsets.length, ads: ads.length, liveAds: live, spend30d: Math.round(spend)};
}
const maxAccounts = Number(opt('--max-accounts', 0)) || Infinity;
const summary = [];
let n = 0;
for (const [id, info] of accounts) {
  if (n++ >= maxAccounts) break;
  const file = `accounts/${id.replace('act_', '')}.json`;
  if (resumeDir && fs.existsSync(path.join(outDir, file))) {
    const old = JSON.parse(fs.readFileSync(path.join(outDir, file), 'utf8'));
    summary.push(summarise(old.portfolio, old.access, old.account, old.campaigns, old.adsets, old.ads, old.insights));
    console.log(`[${n}] skip (already saved) ${info.account.name}`);
    continue;
  }
  console.log(`[${n}/${Math.min(accounts.size, maxAccounts)}] ${info.portfolio} / ${info.account.name}`);
  const campaigns = await safe('campaigns', () => getAll(`${id}/campaigns?fields=id,name,status,effective_status,objective,buying_type,start_time,stop_time,special_ad_categories&limit=200`));
  const adsets = await safe('adsets', () => getAll(`${id}/adsets?fields=id,name,campaign_id,status,effective_status,daily_budget,lifetime_budget,optimization_goal,destination_type,billing_event,bid_strategy,start_time,end_time,targeting&limit=200`));
  const ads = await safe('ads', () => getAll(`${id}/ads?fields=id,name,adset_id,campaign_id,status,effective_status,created_time,creative{id,object_type,call_to_action_type,title,body,link_url}&limit=200`));
  const insights = await safe('insights', () => getAll(`${id}/insights?level=campaign&date_preset=last_30d&fields=campaign_id,campaign_name,spend,impressions,reach,actions&limit=200`));
  write(file, {...info, campaigns, adsets, ads, insights});
  summary.push(summarise(info.portfolio, info.access, info.account, campaigns, adsets, ads, insights));
}

// summary.md: counts and names only (no ids of ads, no ad copy, no tokens)
const byPortfolio = new Map();
for (const s of summary) byPortfolio.set(s.portfolio, [...(byPortfolio.get(s.portfolio) || []), s]);
const withAccounts = new Set([...accounts.values()].map(a => a.portfolio));
const noAccounts = businesses.filter(b => !withAccounts.has(b.name)).map(b => b.name);
let md = `# Meta map ${stamp}\n\nPortfolios visible: ${businesses.length}. Ad accounts read: ${summary.length} of ${accounts.size}. API calls: ${calls}.\n\n`;
for (const [p, list] of byPortfolio) {
  md += `## ${p}\n`;
  for (const s of list) md += `- ${s.name} [${s.access}, status ${s.status}, ${s.currency}]: ${s.campaigns} campaigns (${s.activeCampaigns} active), ${s.adsets} ad sets, ${s.ads} ads (${s.liveAds} live), spend last 30 days ${s.spend30d}\n`;
  md += '\n';
}
md += `## Portfolios with no ad account visible to this token: ${noAccounts.length} of ${businesses.length} (names in businesses.json; ask the owner to share only if they should have ads)\n`;
write('summary.md', md);
write('summary.json', summary);
console.log(`\nDone. Files: ${outDir}\n`);
console.log(md);
