# Handoff - where Sidekick stands (2026-12-15, v0.1.24)

Read this first if you are an AI (Claude, Codex, Cursor, Gemini, ...) picking
up this project in a new session. Then `docs/progress.md` (status, gaps,
session log) and `docs/architecture.md` (how it works).

## What the project is

Sidekick lets an AI work in the user's own logged-in Chromium browsers
(Chrome, Edge, Brave) through an MV3 extension + a local MCP bridge, fast,
with a side panel where the user watches, pauses and sends notes.

- `bridge/server.js` - MCP server (stdio) + WebSocket on `127.0.0.1:17345–17354`
  (auto-picks next free port, or pin via `--port` / `SIDEKICK_PORT`).
- `extension/background.js` - service worker: multi-port sessions, tools,
  per-agent tab groups, settle, table loop, debugger input.
- `extension/content.js` - page script: page view, refs, fill/click, tables.
- `test/e2e.mjs` + `test/agents.mjs` - `npm test`, headless Chrome, ~32 s,
  must pass before committing. `test/fixture/` - local test pages.

Plain JS, no build step, Node >= 20, Windows.

## The user and how to work with them

- The maintainer runs a digital marketing agency (many client ad
  accounts in Meta Business). Writes short messages; mixes typos - read for
  intent.
- **Speed is everything** ("if it is too slow I will do it myself"). Also
  watch token use: they stopped a long debug session for cost. Prefer few,
  targeted steps; stop and report instead of long trial and error.
- **Commit directly on `main`**, no feature branches. Commit only when he
  asks, and only after `npm test` passes.
- Never write the pairing code into repo files.
- Safety rules are product features (see AGENTS.md / CLAUDE.md): never fill
  passwords, card/bank, government/tax IDs, OTPs; no CAPTCHA workarounds;
  only touch tabs in each agent's own tab group (e.g. orange "Claude", blue
  "Antigravity"); confirm before Submit/Pay/Delete/Publish and before sending
  messages; with several browsers connected never guess which one.
- After changing extension files the user must click reload at
  `chrome://extensions` / `edge://extensions` / `brave://extensions`.
  Bridge changes need a new AI session (the MCP server restarts).

## Setup on the user's machine

- Extension loaded (Developer mode) and paired in Chrome, Edge and Brave.
- MCP registered for Claude Code at user scope:
  `claude mcp add --scope user sidekick -- node <path-to-sidekick>/bridge/server.js`
- Antigravity MCP is configured in its MCP config file
  (`sidekick` stdio server running `node <path-to-sidekick>/bridge/server.js`).
- Other MCP clients use the same command, e.g.
  `{"mcpServers":{"sidekick":{"command":"node","args":["<path-to-sidekick>/bridge/server.js"]}}}`.
  Each bridge port serves one client; by default `bridge/server.js`
  auto-picks the next free port in `17345–17354` (or use `--port` /
  `SIDEKICK_PORT` and `--name` / `SIDEKICK_NAME`) so multiple agents can
  run simultaneously without disturbing each other.
- The Meta Ads login is in **Brave** (Chrome is not logged in to Meta).
  The main ad account has a pending draft ("Review and publish (1)") - never touch it.

## Done so far

1. v0.1.0 built and tested (tools: open, look, act, read, find, table,
   downloads, tabs, browsers, screenshot, ask_user, run_js, status).
2. First real read-only task: Meta Ads Manager, ads, last 7 days. Data was
   obtained (5 ads with delivery; total spend ₹3,599.20) but needed many
   workaround calls and one manual scroll by the user.
3. Commit `7d3b4cb` on main: `table` reads position-based div grids (Meta
   Ads Manager style: only the header has role=row, rows/columns
   virtualized); radio groups can be filled by label text; new fixture
   `test/fixture/metagrid.html`.

## Commit `3696e08` (passes `npm test`, 23/23)

- `extension/background.js` `readGeoGrid`: resets the grid to top-left one
  axis at a time (Meta's grid follows only the main direction of a wheel
  event), sweeps sideways both ways if columns are still missing.
- `extension/content.js` `geoCollect`: an empty duplicate cell no longer
  overwrites text already read.
- `test/fixture/metagrid.html` + `test/e2e.mjs`: fixture follows one wheel
  axis per event, like Meta.
- Docs: this file, AGENTS.md, progress.md notes.

## Multi-agent / multi-port isolation (passes `npm test`, 23/23 + 4/4)

- Multi-agent / multi-port isolation so any AI agent (Claude Code,
  Antigravity, Codex, etc.) can work simultaneously on different sites in
  different or shared browsers without colliding:
  - `bridge/server.js`: auto-binds next free port in `17345–17354` when no
    `--port` / `SIDEKICK_PORT` is given; supports `--port` and `--name` /
    `SIDEKICK_NAME`; auto-detects client name from MCP `initialize`.
  - `extension/background.js`: isolated per-port `sessions` (own
    color-coded tab group, `currentTabId`, pause, notes, `ask_user`, call
    queue, and `tabs list` isolation), adaptive port discovery across
    `17345–17354`, and `withWindowActive` lock for parallel `table` /
    `screenshot`.
  - `extension/panel.*`: `#agents` pill switcher when 2+ agents connect,
    plus **Settings → Ports** (`#portsForm` + Scan).
  - `test/agents.mjs` + `package.json`: added 4-check multi-agent isolation
    test to `npm test`.
- Before testing in a live browser, reload the extension in
  Brave/Chrome/Edge and reload MCP servers in Antigravity (or open a new
  session).

## Open problem (start here)

Fixed in session 5: on the real Ads Manager (Brave) `table` now returns
Delivery and Results. Meta's grid scrolls in an `overflow:hidden` div;
`scrollLeft` works on it, the debugger wheel does not reach the page. The
fallback is in `geoNativeScroll(axis, dir, amount, hiddenToo)` (content.js)
and `scrollGrid` (background.js).

Status of the old open bugs (session 31, 2026-12-15):
1. "Only 11 of 44 campaigns": already fixed in session 9 (all 44 read). Nothing to do.
2. Plain `fill` typed twice into WhatsApp Web: fixed in `setText` (content.js), commit
   `c7bb209`; **still to verify on the real WhatsApp Web** (reload the extension, plain
   `fill` into the message box, check the text appears once; if not, use `trusted: true`).
3. `test/agents.mjs` flaky: not reproduced (4/4 passes). Raised the 800 ms "not paused"
   limit to 4 s as the likely cause. If it fails again, note which check and the error.
4. Project renamed to Sidekick (session 7): MCP id `sidekick`, slash command `/mcp__sidekick__browser`. Folder not renamed yet; user must re-register the MCP and reload the extension.

## Memory (bridge v0.1.6)

`memory` tool: notes per site/task in `~/.sidekick/memory` (per user, not in
git). Read before working on Play Console, Meta Ads, GitHub, WhatsApp Web;
save new learnings. Mass Estate Play setup is half done: see the note
`play-console-new-app`.

## Recorder (built, v0.1.7, uncommitted until the user says commit)

Files: `extension/recorder.js` (page side), `extension/metaads.js` (Meta tags +
summary, plain script), `extension/background.js` (recorder section,
`importScripts('metaads.js')`, messages `recStart/recStop/recSites/recExport/
recSummary/recClear`), panel files, `scripts/rec-summary.mjs`,
`test/metaads.mjs`, `test/fixture/rec.html`, recorder check in `test/e2e.mjs`.
The e2e timeout is fixed (test bugs, see progress 2026-12-11). Privacy design is
in CLAUDE.md "Recorder is a separate, opt-in mode". Next: try it on a real
Ads Manager session, check which labels Meta really uses (the tag rules are
English label regexes in `metaads.js`), then the fleet idea below.

**Fleet idea (user, 2026-12-11):** install on several PCs, leave recording for
days, collect the files, then an agent that is given only a prompt + image and
sets the ad up, stopping for human approval at Publish. Proposed: collect logs
into one shared folder / small collector, `rec-summary` per PC, merge into one
saved workflow, then a "poster" agent that follows it.

## Recorder: what to capture for Meta Ads (user's goal)

The user shared a Meta AI chat (https://www.meta.ai/share/c/NbwGjo1BHh): a
guide to set up, track, run and report Meta ads for an agency. Recorder should
help with this, not every point. Make the captured information Meta-focused:
- Stage and order: Business Portfolio / Page / Instagram / WhatsApp / ad
  account / payment / domain checks; then Create -> objective (Awareness,
  Traffic, Engagement, Leads, App promotion, Sales) -> budget level (campaign
  vs ad set) and daily vs lifetime -> Special Ad Category -> Advantage+
  audience and placements -> schedule/optimization event -> ad creative (primary
  text, headline, destination, CTA) -> UTMs -> preview -> Publish.
- Naming patterns people use (campaign/ad set/ad names are safe values to keep).
- Tracking: Events Manager, pixel events (PageView, ViewContent, AddToCart,
  InitiateCheckout, Purchase, Lead, CompleteRegistration), Conversions API,
  Test Events, UTMs (utm_source=meta, utm_medium=paid, utm_campaign,
  utm_content).
- Lead follow-up: WhatsApp labels (New, Replied, Qualified, Won, Lost; Lead,
  Follow up, New order, Pending payment, Paid, Order complete).
- Reporting columns: Campaign, Ad Set, Ad, Amount spent, Results, Cost per
  result, Purchase ROAS, Reach, Link clicks, Frequency, Impressions.
- Rules from the guide worth keeping in the later checklist: do not edit a
  new ad set during learning; change one thing at a time; fix order = tracking,
  offer, creative, budget; Claude proposes, a human approves and publishes
  (never publish without approval); never invent prices/offers
  ("[PRICE - TO CONFIRM]").
Done in v0.1.7: stage tagging of recorded events and a summary mapped onto this order.

## v0.1.8 (2026-12-15): timing, tokens, history

Bridge-side, so most of it needs only a new AI session (the panel part needs an
extension reload). See README "Memory". v0.1.9 added the `workflow` tool
(saved routines + undo; extension reload needed for undo data). Next: `look` diff mode,
shorter tool descriptions, prefetch page view in `open`.

## Ads Manager editor work (v0.1.17: steps a-e done; playbooks self-correct: aliases, patch, history, run stats, nudges, remembered options)

Plan from the user's Meta WhatsApp-ad run: (a) hidden tab + lazy sweep + names
for unlabeled controls [done]; (b) one full-page `form` view (`look form:true`)
with sections, values, errors [done]; (c) `set` step: fill many fields by label (comboboxes, segmented
time, date pickers) returning saved values and validation errors [done; real Meta
calendar popups not handled, only typed dates]; (d) learned
locators per site + playbooks with optional / ask-first items [done]; (e) accept
`do:"key"` [done], Brave disconnect on `ask_user` [not reproduced; made resilient:
the question survives a reconnect. If it still happens in the user's Brave, ask
for the extension's service worker console (brave://extensions > Inspect) and
the bridge log]. Test target: ad-set
editor (Budget & schedule, Conversion location) and ad editor (Ad creative).

## Real-page test: Meta ad-set editor (next step, v0.1.19)

Everything since v0.1.8 was tested on fixture pages only. Run this once on the
real site and fix what breaks. Read `meta-ads-new-ad-build` and `meta-ads-quirks`
in memory first (Meta rules: browser only, user presses Publish, no spending).

Before you start (the user does this): reload the extension in Edge so the panel
shows v0.1.19, open the WhatsApp ad draft in the ad-set editor, press Resume. Start
a NEW Claude Code session (old bridges lack `set`, form view, `workflow`).

Steps:
1. `status`, `browsers use Edge`, `tabs share_active` (only if the user's tab is not
   in the Claude group yet). Never guess the browser when two are connected.
2. `look form:true`. Check: sections found (Conversion location, Budget & schedule,
   Audience, Placements), unlabeled controls named sensibly, lazy sections
   loaded (hidden tab handling: the reply says if the tab was shown), reply size.
3. Dry run of `set` on harmless fields only: Daily budget (the user's standard is
   Rs 120/day for 3 days, see `meta-ads-funds-budget` memory), start and end date,
   end time. Read back what the reply says was saved, plus any validation errors.
   Note which widgets fail: calendar popups (only typed dates are handled),
   segmented time, combobox search.
4. If a field is not found: look at the "Similar:" list, fix with `workflow patch`
   or a better label; record what Meta really calls it.
5. `workflow save name:"meta-adset-budget" site:"facebook.com" fromLast:N`, run it
   once more on a fresh reload, check that the second run uses learned locators
   (`memory` > `stats`, `(took Ns)` notes) and is clearly faster.
6. Put ask-first items in the playbook (`ask`) for anything that spends money,
   changes the audience, or publishes. Never run Publish, Boost or payment steps.
7. Write results to `docs/progress.md` (log 26) and fix what broke in code, with
   tests on the fixture (`test/fixture/adset.html`). Commit only when the user asks.

Variant chosen by the user (2026-12-15): build a NEW WhatsApp ad draft on the same
Page and WhatsApp number as the existing draft (details, ids and quirks are in the
memory note `meta-ads-new-ad-build`; do not copy ids into this public repo). Use the
standard budget (Daily budget Rs 120, 3 days). Stop at the Review tab. The user adds
funds and presses Publish; never add a payment method, enter codes or publish. Ask the
user for the poster file (they pick it in the file picker), primary text, headline and
description before the Ad step. Do not touch or duplicate the existing draft.
The user said to decide everything: the goal is to fill the memory (playbooks and
locators for Meta's ad sites), not the ad itself. Use the existing text (primary text,
headline and description from the memory note), start tomorrow 10:00 IST for 3 days,
and the poster `D:\dev_abishek\sidekick-test\poster.png` (made locally, 1080x1080;
the user picks it in the file picker). Save a playbook per step (campaign, ad set, ad)
with `ask` on anything that spends or publishes, and a short memory note on what worked.

Human-only moments: whenever the run gets stuck on something only the user can do
(login or 2FA, OTP or verification code, file picker, payment or funds, a confirm
dialog for a risky action, a CAPTCHA, a permission prompt, a window that must be in
front), stop, tell the user exactly what to do (`ask_user`), and record it in the memory
note `meta-ads-human-steps` (create it; `sites:` line at the top). One line each:
step or page, what blocked, what the user did, how to tell it is done, and whether it
can be avoided next time (for example "stay signed in", "keep the tab in front").
Keep the note short and general. Never store passwords, codes, card or ID numbers.
At the end, list these in the report so the user sees where human help is needed.

Pass criteria: budget and schedule set in one `act`, errors read back, second run
needs no `look`, no step takes more than a few seconds, nothing spent or published.

## Roadmap after that

1. Make the daily Ads Manager report a saved one-command workflow.
2. Small fixes: elapsed ms in tool replies; `tabs list` should mark which
   tabs are in the Claude group; misleading `(row: "10")` hints on calendar
   buttons; `act` scroll is vertical only; Brave sometimes connects late
   (service worker asleep?); `open` with Meta's `date=` URL param is ignored
   (Meta restores its saved range - use the date picker; the preset radio
   applies at once).
3. First read-only run on Google Play Console.
4. **Recorder (planned, NOT started - do not start unasked).** A visible
   opt-in "Record my work" mode in the side panel, installed on all company
   PCs (staff are told it is on), recording only on adsmanager.facebook.com
   and business.facebook.com: page, clicked control, field label + value;
   never passwords/card/bank/ID/OTP values or page content like messages or
   lead names. Logs saved per PC, tagged with person/PC name; a "Send log"
   button saves to a shared folder. After a few days the AI turns logs into
   a saved workflow for creating lead ads; publishing always stops for a
   human to approve. This extends the "only Claude-group tabs" rule, so add
   a matching rule to CLAUDE.md/AGENTS.md when it is built.
