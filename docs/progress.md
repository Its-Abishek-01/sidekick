# Sidekick - goals, progress, roadmap

## What we are trying to achieve

The maintainer wants Claude Code to do real web work in his own browsers, quickly,
while he watches: for example filling the long Google Play Console "create
app" forms, reading Meta Ads Manager performance reports, exporting data,
uploading files. His words: speed matters most - "if taking too slow then I
can do it myself".

Requirements, in his order:
1. **Fast.** Few round trips, small replies, no fixed sleeps.
2. **Works in his real, logged-in browsers** (Chrome, Edge, Brave), started
   by Claude Code, not a separate automation browser.
3. **A small panel nearby** to see what Claude does, pause it, and send it
   notes or warnings.
4. **Many kinds of tasks**, not only forms: navigation, reports, tables,
   downloads, uploads, multi-tab work.
5. **Several browsers at once**, and Claude must always know which one it is
   working in.

Agreed limits (keep them):
- Never fill passwords, card/bank numbers, government/tax IDs, OTP codes.
- No CAPTCHA solving or bot-detection workarounds; no payments.
- Claude confirms in chat before Submit / Pay / Delete / Publish and before
  sending any message (show exact text and recipient first).
- Identity/bank document uploads stay manual.
- No bulk messaging leads via WhatsApp Web (ban risk; suggest the WhatsApp
  Business API instead).

## Status (2026-12-11)

**Recorder (extension v0.1.7):** opt-in "Record my work" with Meta Ads
tagging and summary is built and passes the tests (see session log 2026-12-11).

## Status (2026-12-10)

**Working, tested, committed.** v0.1.0.

- Bridge + extension + side panel built; tools: `open, look, act, read,
  find, table, downloads, tabs, browsers, screenshot, ask_user, run_js,
  status`.
- Multi-browser: Chrome, Edge and Brave connected together, each
  identified, shared pause/notes per agent, "Use this browser" button, rename.
- Multi-agent / multi-port: bridges auto-bind `17345–17354` (or `--port <N>` /
  `--name <label>`), auto-detect client name from MCP `initialize`, and the
  extension isolates each agent in its own color-coded tab group, current
  tab, pause, notes, and `ask_user` (`test/agents.mjs`, 4/4 pass).
- `npm test`: 23/23 (`test/e2e.mjs`) + 4/4 (`test/agents.mjs`) pass in
  headless Chrome (~32 s), incl. a Meta-Ads-Manager-like div grid, radio
  group fill by label text, and simultaneous two-agent isolation.
  `node test/multi.mjs`: 10/10 pass with real Chrome + Edge + Brave.
- Installed on the user's machine: extension loaded and paired in Chrome,
  Edge and Brave; MCP registered for Claude Code (`claude mcp add --scope user`)
  and Antigravity (`Antigravity's MCP config file`).

Measured speed (fixtures, MCP round trip incl. browser work):

| Action | Time |
|---|---|
| open + page view | ~370 ms |
| look | ~4 ms |
| act, 7-step form (fill, custom dropdown, radios, checkboxes) | ~390 ms |
| act, 9 steps incl. upload + save + wait for toast | ~640 ms |
| table, 300-row virtualized grid | ~3.7 s |
| table, Meta-like div grid, 60 rows x 11 columns, both directions | ~2.9 s |
| export button + wait for download + read CSV | ~0.6 s |
| Real Wikipedia page look | ~50 ms |

## Not yet tried on real sites

- Google Play Console, WhatsApp Web (the target tasks). Meta Ads Manager:
  first read-only run done 2026-12-10, see session log - works, with gaps.
- `trusted: true` input on real sites.
- The side panel docked in a real window over a long task.

Expect small fixes on first contact with heavy real apps (very large DOMs,
unusual custom widgets, iframes).

## Known gaps

- A JavaScript `alert`/`confirm`/`prompt` freezes the page script until the
  user closes it (calls time out with a hint).
- If the browser asks "where to save" for each download, the user must
  answer the Save window.
- `trusted` input works in the main frame only, not inside iframes.
- Page view is capped (default 150 elements); very long pages need
  `look {scope}` or `find`.
- Meta Ads Manager grid in Brave: the debugger mouse wheel never reaches the
  page (not understood yet), so sideways scrolling falls back to setting
  `scrollLeft` on Meta's overflow:hidden column box (see session log 5).
  (The old "11 of 44 campaigns" problem was fixed in session 9.)
- Plain `fill` typed twice into WhatsApp Web's message box: fixed in code
  (session 31), not yet checked on the real site.
- `act` `scroll` is still vertical only and synthetic (the debugger wheel
  is used only inside `table`).
- Tool replies carry no timing, so per-step speed on real sites is not
  measured.
- `look` adds misleading `(row: "10")` hints to calendar day buttons.
- `tabs list` does not say which tab is in the Claude group and which is
  only the user's active tab.

## Roadmap / ideas

1. First real read-only runs (Ads Manager report, Play Console dashboard);
   fix whatever breaks.
2. Saved workflows: turn a task that works (e.g. daily ads report) into a
   reusable command / skill with fixed steps, faster next time.
3. Handle native `alert/confirm` dialogs via `chrome.debugger`
   (`Page.javascriptDialogOpening`) and report them to Claude.
4. Trusted input inside iframes (debugger sessions per frame target).
5. Optional: publish the extension privately (Chrome Web Store unlisted) so
   it does not need Developer mode.

## Session log

- **2026-12-10** - Built Sidekick from scratch after reviewing
  `chrome-devtools-mcp` (scored 8.5/10, too slow for this use). Route A
  chosen: extension + side panel + local MCP bridge. Added page view, batched
  act with change diff, uploads, tables (incl. virtualized grids), downloads,
  ask_user, pause/notes, then multi-browser support. Wrote e2e + multi
  tests. Git repo initialised. User loaded and paired the extension in
  Chrome, Edge, Brave; registered the MCP server. Wrote CLAUDE.md and docs.
  Next: first real task in a new session.
- **2026-12-10 (2)** - First real read-only task: Meta Ads Manager, ads,
  last 7 days. `status` showed only Chrome + Edge at first; Brave connected
  a minute later. Chrome was not logged in to Meta (`ask_user` worked, user
  answered in the panel); task moved to Brave, where the user opened the
  ad account tab themselves. `open` ignored `date=last_7d`
  (Meta restores its saved range), changed via the date picker (preset
  radio applies at once, no Update click needed). "Had delivery" quick view
  also opens Meta's view editor, which narrows the grid; closed without
  saving. Got 5 ads with Results / Cost per result via `run_js` (since
  `table` saw 0 rows) and Amount spent only after the user scrolled the grid
  sideways. Nothing changed or submitted (an existing draft, "Review and
  publish (1)", was left alone). Roughly 25 tool calls; most of that was
  working around the grid. Fixes to do next: teach `table` Meta's
  fixed-data-table (div rows, x-matched cells, horizontal + vertical
  virtualization), add trusted horizontal scroll, fix the radio-by-text fill
  bug, and report elapsed ms in replies.
- **2026-12-10 (3)** - Fixed what the Ads Manager run found. `table` now
  reads position-based div grids (cells matched to header boxes, rows by
  top edge), scrolls them to top-left first, then down and sideways with a
  real debugger mouse wheel when the grid has no scrollbar of its own, and
  only sweeps as far as the requested `columns`. `look` shows such grids as
  `table "..." (grid; columns: ...)`. Radio groups can be filled by their
  label text (findByText now matches the group name), and `fill` on a
  non-field gives a clear error instead of "Illegal invocation". New fixture
  `test/fixture/metagrid.html` (ignores synthetic wheel, like Meta); 23/23
  pass. Next: re-run the real Ads Manager report with
  `table {columns: [Ad, Results, Cost per result, Amount spent]}` (reload the
  extension in each browser first).
- **2026-12-10 (4)** - Added multi-agent / multi-port isolation. Bridges
  auto-bind the next free port in `17345–17354` (or `--port` / `--name`,
  auto-detecting client name from MCP `initialize`). Extension runs isolated
  per-port sessions with separate color-coded tab groups, `currentTabId`,
  pause, notes, `ask_user`, and per-window active-tab locks, plus agent
  pills and **Settings → Ports** in the side panel. Added `test/agents.mjs`
  (4/4 pass); `npm test` passes (23/23 + 4/4).
- **2026-12-10 (5)** - Fixed the Ads Manager Delivery/Results bug. Meta's
  grid scrolls inside an `overflow:hidden` div (no scrollbar, wheel ignored in
  Brave) but `scrollLeft` works both ways. `readGeoGrid` now tries the wheel
  first and, if the grid did not change, calls `geoNativeScroll(..., true)`,
  which tries each overflow ancestor and keeps the one that moves the header
  cell on screen. Doing this first broke the fixture (hidden boxes there only
  clip), hence fallback only. Real check in Brave: one `table` call returned
  Campaign, Delivery, Results, Cost per result, Amount spent. Only 11 of 44
  campaigns came back (vertical loop). Also found: the plain `fill` types
  twice in WhatsApp Web's message box; `trusted: true` fill types once. The
  multi-agent test failed once and passed on reruns (looks flaky).
- **2026-12-10 (6)** - Easier start from any session. Bridge waits 35 s for
  the extension (was 4 s); extension probes the base port and the next free
  one every 4 s (full scan still every 30 s); `browsers` auto-selects the
  only connected browser; new MCP prompt `/mcp__sidekick__browser [task]`.
  Port pinning stays manual (`--port`). `test/agents.mjs` is flaky on its
  own (it also failed 1 of 3 runs on the old code).
- **2026-12-10 (7)** - Renamed the project from Web Pilot to Sidekick: MCP
  server id `sidekick`, `SIDEKICK_*` env vars (`WEB_PILOT_*` still read),
  `~/.sidekick` (copied once from `~/.web-pilot` so pairing survives),
  extension name, panel, docs, package name. The folder is still
  `web-pilot-mcp`: renaming it changes the unpacked extension id (reload
  and re-pair in each browser). Re-register the MCP as `sidekick`.
- **2026-12-10 (8)** - Missing campaigns: asking for few columns returned all
  44 campaigns, but Delivery/Results (sideways sweep) stopped at the first 12
  rows, and later calls failed with "Detached while handling command". Likely
  cause: a sideways debugger wheel at the grid's left edge triggers the
  browser's swipe-back, so the page leaves and the debugger detaches. Now
  `scrollGrid` sets `scrollLeft` on Meta's overflow:hidden box before ever
  using a sideways wheel (fixture boxes changed to `overflow: clip` so they
  still need the wheel). Tests pass; real-grid check pending extension reload.
- **2026-12-10 (9)** - Real Ads Manager read now returns all 44 campaigns with
  Delivery/Results (v0.1.4, checked in Brave: 45 rows incl. a footer line,
  filtered out in v0.1.5). Causes found one by one: (a) the 15 s idle detach
  timer ran while a wheel command was pending ("Detached while handling
  command") - the timer now runs only when idle, a wheel gets 6 s max;
  (b) Meta ignored the wheel unless the pointer was hovering the grid - a
  `mouseMoved` now precedes each wheel; (c) sideways wheel replaced by
  `scrollLeft` on the overflow:hidden box, and none is sent at its edge.
  Version now shown in the side panel title and in `browsers` output.
  Note: Ads Manager showed "1 selected" campaign afterwards (checkbox on one
  row); not caused by a click we sent as far as known - check if it recurs.
- **2026-12-10 (10)** - Sidekick memory (bridge v0.1.6): new `memory` tool
  (list / read / save) over per-user notes in `~/.sidekick/memory/*.md`
  (not in the repo: they hold account ids). The MCP server instructions tell
  the AI to read the notes before working on a known site and to save what it
  learns. Seeded: play-console-new-app, meta-ads-manager, github-actions,
  whatsapp-web, sidekick-tips. Needs a new AI session (bridge restart).
- **2026-12-10 (11)** - Automatic checklist memory (bridge v0.1.7). `call()`
  records a local trail per tool call (host, masked path, act step labels,
  errors; no values/text/titles). `memory trail [site]` summarizes it for the
  AI to distill into general checklists; notes with a `sites:` line are
  hinted once per site; `save` refuses secret-like text (Luhn-checked cards,
  passwords, codes, tokens). e2e: +2 checks (29 pass). Cloud sync (Supabase)
  not built; the notes folder can be a private git repo.
- **2026-12-10 (12)** - Side panel redesign (extension v0.1.6). Header with
  compass mark, name, version pill and connection line; agents as cards (activity
  and state badge: working here / needs you / paused / off); one strong "needs
  you" banner; quieter activity log; note box and Settings at the bottom; blue
  accent instead of orange; new blue compass icon (`scripts/make-icons.mjs`).
  Element ids unchanged so tests still pass. Reload the extension and check
  the pill reads v0.1.6.
- **2026-12-11 (13)** - Recorder finished (extension + package v0.1.7). Fixed
  the failing e2e check: it was a test bug (the Recorder sites field is
  prefilled, so typing appended to it and 127.0.0.1 was never allowed; and a
  click on the panel while the fixture tab was in front hangs puppeteer, so
  `panel.bringToFront()` first). Added `extension/metaads.js`: tags events with
  a fixed vocabulary (step, level, topic, pick, name pattern), reduces URLs to
  host/path/`utm_*`, and `summarize()` maps a recording onto the Meta Ads order
  (seen / skipped / out of order, plus objective, budget, placements, CTA, UTMs,
  tracking events, report columns). Panel button "Meta Ads summary", summary
  inside "Save log", `npm run rec-summary -- file.json`. Tests: new
  `test/metaads.mjs` (unit) and the recorder e2e check now covers tagging and
  URL cutting. Rules added to CLAUDE.md / AGENTS.md. Not committed yet.
- **2026-12-11 (14)** - Meta Ads mapping, read-only (no code in the extension).
  Three scripts: `scripts/meta-map.mjs` (token from env `META_ADS_TOKEN`, only
  GET calls; portfolios -> ad accounts -> campaigns, ad sets, ads, 30-day
  insights; saves private JSON in `~/.sidekick/meta-map/<date>/`, throttled,
  resumable with `--resume`), `scripts/meta-report.mjs` (offline report.md +
  campaigns.csv) and `scripts/meta-extend-token.ps1` (turns a short user token
  into a ~60 day one; the app secret is typed into a hidden prompt, never
  printed). Result for the user's account: 115 portfolios, 16 with ads, 58 ad
  accounts, 3,114 campaigns, 249 that spent in 30 days. Findings and recipes
  live in the private memory repo (`sidekick-memory`), not here. Decision by
  the user: the API stays read-only (no `ads_management` token); ad work is
  browser-only and suggest-only. Rate limits: a new dev-mode app has a low quota
  (error 4), so one run per hour with pauses.
- **2026-12-15 (14)** - Speed/token/history pass (v0.1.8). Bridge `call()`
  times every call and estimates reply tokens; both go into the trail and an
  in-memory run log. New `memory` actions `history`, `report`, `stats`.
  Identical `look`/`read` repeats return one line (`full:true` forces text).
  Replies slower than 6 s end with "(took Ns)". Side panel: per-step time and
  ok/fail mark, totals line. Fixed tab-group colour race (orange is kept for
  "Claude" so another agent connecting first no longer takes it). Added e2e
  checks for history/report/stats and the unchanged-repeat note (32/32).
  Not done yet: look diff mode, trimmed tool descriptions.
- **2026-12-15 (15)** - Saved workflows and undo (v0.1.9). New `workflow` tool
  (save / run / list / delete / undo). Extension `act` now returns each fill's
  and check's previous value and the list of steps that cannot be reversed;
  the bridge keeps these in memory only (not on disk) for `undo`. Routines
  live in `~/.sidekick/workflows`, take `{{param}}` values, run as one `act`
  call, and refuse submit/pay/delete/publish-type clicks without `approve:true`.
- **2026-12-15 (16)** - Ads Manager editor, step (a) (v0.1.10). `look`, `read`
  and `find` first check `visibilityState`: a hidden tab is made to render with
  debugger focus emulation (probe showed it flips the page to visible), else
  brought to the front, and the reply says so. `sweep` scrolls the page's main
  scroll container step by step (driven from the background script, waiting
  for the page to react after each scroll) so lazy sections draw; automatic on
  facebook.com. Unnamed checkboxes/switches/radios take the text after them;
  unnamed buttons get "(no label) <row text>"; repeated names ("Edit" x18) get
  "(row: ...)" from their card. Screenshots of background tabs use
  `Page.captureScreenshot`. New fixture `test/fixture/adset.html` (lazy
  sections gated on visibility + scroll). 35/35. Next: (b) `form` view,
  (c) `set` fields by label, (d) locator memory + playbooks, (e) small fixes.
- **2026-12-15 (17)** - Step (b), whole-page form view (v0.1.11). `look` with
  `form:true` returns, in one call: summary, errors, required-and-empty
  fields, open dialogs, then all fields/buttons by section (real headings,
  `legend`, dialog titles, and bold short text lines as section titles).
  Sweeps first. Fixture `adset.html` got a div-style section and a field
  with an error; 36/36.
- **2026-12-15 (18)** - Step (c), `set` (v0.1.12). `act` step `set` fills many
  fields by label (section prefix `A > B`), using the existing `fill` for
  text/select/combobox/radio/checkbox plus new handlers for time (native, or
  hour/minute/AM-PM segments typed digit by digit) and date (native, or text
  converted to the field's pattern from placeholder/value). After the page
  settles (150 ms quiet, up to 1.5 s) the reply gives each field's saved value
  and validation error. Labeled segment groups (`role=group`) count as fields.
  Undo covers `set`. Fixture `adset.html`: select, masked date, segmented time,
  budget minimum check; 37/37. Not verified on real Meta (its segmented time
  and calendar widgets may need the trusted-input path).
- **2026-12-15 (19)** - Step (d), learned locators and playbooks (v0.1.13).
  Locators: after a text/label step finds its control, the page script returns
  a stable selector (data-testid, stable id, name, aria-label; unique in the
  page); the background keeps `loc:<host>` in chrome.storage.local keyed by page
  pattern + label (+ role), 300 per site, no values. Next time the selector is
  tried first and verified by name, else normal search. `set` also searches the
  page once for all its labels (it used to collect the page per field).
  Playbooks: `workflow` steps got `section` and `ask`; `run` runs sections as
  separate acts, skips and lists `ask` steps unless `include`, `sections` picks
  groups, `show` prints a playbook, `list site=`; opening a site mentions its
  routines. Fixture button `#saveDraft`; tests 39/39.
- **2026-12-15 (20)** - Step (e), small fixes (v0.1.14). Step names: `do` aliases
  (`key`/`keypress` -> press, `type`/`input`/`select` -> fill, `tap` -> click,
  `open`/`navigate` -> goto, `tick`/`untick` -> check/uncheck; `press` takes its
  key from `value` too) so one wrong word no longer fails a batch. `ask_user`
  and dropped connections: could NOT reproduce the Brave disconnect (a headless
  Brave probe stayed connected for 65 s of waiting), so the fix is defensive:
  the bridge keeps a pending `ask_user` for 45 s when the socket drops and
  re-binds it when the same browser reconnects (re-sending the question if the
  extension no longer has it; the hello message lists running call ids), and
  the extension keeps a finished answer until it can send it. e2e: dropped
  socket during `ask_user`, aliases; 41/41.
- **2026-12-15 (21)** - Playbooks and locators move to the memory repo (v0.1.15).
  Playbooks: `~/.sidekick/memory/playbooks/<name>.json` (old
  `~/.sidekick/workflows` files are moved there at startup). Locators: owned by
  the bridge, `memory/locators/<host>.json`; the bridge adds `loc` (host + hints
  for the current page pattern) to `act`, the extension returns `learned`
  entries instead of using chrome.storage, so all browsers share them. Notes
  hint fix: a site is only marked as "hinted" once something exists for it.
- **2026-12-15 (22)** - Self-correcting playbooks, steps 1-2 of the plan (v0.1.16).
  Playbook files carry `version`, `log` (last 20 changes), `aliases`; every write
  goes through `writePlaybook` (atomic rename, previous version kept in
  `playbooks/.history`, last 5). New `workflow` actions: `patch` (step, rename,
  change, dropFields, remove, add; ask-first and risky changes need `approve`),
  `history`, `restore`; `save append:true`. `set` follows renamed fields (word
  similarity, unique match only, no loose matching of buttons) and reports them;
  `workflow run` saves them as aliases and applies aliases next time. A failing
  run returns the playbook step number, section and how to patch. Found and fixed
  a bug from (d): sections were never split into separate acts. Fixture
  `adset.html?v=2` renames labels; 42/42. Still to do: per-playbook run stats and
  "needs review" flags, the save/repair nudges, dropdown options in locators.
- **2026-12-15 (23)** - Finished the self-correcting plan (v0.1.17). Run stats
  (`~/.sidekick/playbook-stats.json`, local): runs, last ok, `NEEDS REVIEW` /
  `unstable` flags in `workflow list`/`show`. Nudges (once each): save a flow
  after ~6 working steps on a site with no routine used; record a hand fix after
  a routine failure. Remembered dropdown options: `locators/<host>.json` entries
  `<path>|<label>|~options` filled from `look form:true` (select, radio-group)
  and from opened custom dropdowns; shown as `[known options: ...]` in the form
  view. Fixture got a custom CTA combobox; tests 43/43. Next: a real run on the
  Meta ad-set editor to see what breaks.
- **2026-12-15 (24)** - New logo and calmer side panel (v0.1.18). Logo: white
  pointer with an orange buddy square on a dark tile (`scripts/make-icons.mjs`
  draws the PNGs; inline SVG in the panel header). Panel: one status line and one
  Pause/Resume; only connected agents are listed (chips, shown when 2+); idle ports
  hidden; "No agent is running" hint; unpaired browsers see only a 2-step pairing
  card (ports stay under More); activity shows the last 6 steps with "Show earlier
  steps"; the note box is one line; everything else (use this tab, recording,
  names, pairing, ports, clear) is under More. Orange accent. Tests 43/43 + agents.
- **2026-12-15 (25)** - Pixel bot and theme choice (v0.1.19). The orange pixel bot
  (logo option 1) sits at the top of the panel with a speech bubble; moods idle,
  work (eyes look around, antenna pulses), ask (hops, wide eyes), paused (eyes shut),
  error (frown), happy; lines come from agent state ("Filling ...", "I need you for
  this one.", "Done. 12 steps, 5.4s.", "Got it. I'll pass that to Claude."). It
  replaces the old activity line. More > Theme: Auto / Light / Dark, remembered in
  `chrome.storage.local.panelTheme`; dark colours lifted for contrast. Fixed a CSS
  clash where `.ask` styled the "needs you" badge as a card.
- **2026-12-15 (26)** - First real Meta run (second draft, 12:15-12:24 IST) and what it
  showed (v0.1.21). The run still used the old style: 62 act, 45 screenshots, 13
  run_js, 1 look, no `set`, no playbook, no human-steps note (about 83k tokens, 217 s
  of tool time, 5 failed calls); the draft itself worked and the quirks were saved to
  memory. Causes: the AI did not know the new tools. Fixes: server instructions now
  say "look form:true once, then set steps; avoid screenshots/run_js; save with
  workflow; use ask_user for human steps"; Meta hub note got a "fast path" section.
  Bug found: a learned locator `#js_yb` (a generated id) was saved; ids made up by
  frameworks (js_, :r, radix, mui, ember, react-) are now never used. Panel: fold
  unused agents, Resume all (v0.1.20). Next: rerun the ad-set step with the new
  instructions and check it uses form:true + set + workflow.

- **2026-12-15 (27)** - Real-page test, Meta ad-set editor (draft "MassClick Digital - 15/12/26", Edge, bridge/ext v0.1.21). Nothing published or spent. Counts: act ~14, look 3 (+find 6), set 7 (all but one failed), screenshot 2, run_js 7 (over the limit; `set` could not find the fields). Result: budget 120 was already saved; start now 16 Dec 10:00, end 19 Dec 10:00 IST (verified in Review text). Bugs in Sidekick: (1) `look form:true`/`find sweep` list "Budget & schedule" with no fields: Meta draws the section only after the form scroller is scrolled (~1250px) even with the tab visible; Sidekick's sweep scrolls the wrong element (`act scroll ref` also scrolled nothing). Fix: sweep/scroll should find the nearest scrollable ancestor (overflow auto, scrollHeight>clientHeight). (2) Labels: budget textbox is named "Lifetime budget daily"; `set "Daily budget"` matched the mode combobox and failed with `No option "120" in combobox "Lifetime budget Budget mode Daily budget"`; both date boxes are "Select a date and a time Date picker" so Start/End date cannot be told apart (the `set` for "End date" wrongly matched the "Set an end date" checkbox and ticked it). (3) `fill` on a date box CLEARS it (reply said success). (4) Segmented time: pressing digits does nothing; trusted click on "hours" + ArrowUp xN works, but only when refs are fresh (first batch lost 9 presses). Time fields read back "" in look; only the Messages line ("10 : 00") shows the value. Works: calendar day clicks (trusted). Playbook `meta-adset-budget` saved but thin (dates/hours, all ask-first); not re-run. Human-only: bring Edge to the front (noted in memory `meta-ads-human-steps`). Memory: `meta-ads-adset-set-findings`. Conversion location / Audience not touched.

- **2026-12-15 (27b)** - Clean from-scratch draft "MassClick Digital - test 15/12/26" (campaign, ad set, ad) in Edge, stopped before Publish (nothing published). Works with plain act/set: campaign name, ad set name, Page dropdown, destination radio, WhatsApp number dropdown, ad name, Headline / Description / Primary text (one set, 283 chars). Not with set: budget amount (read-back 120.00, saved value stayed 200; needs trusted click + Control+a + digits + Tab), dates (calendar clicks), time (trusted digits + Tab; typing digits DOES work, ArrowUp also). Bugs: `look form:true`/`find sweep` leave Meta's virtualised Edit tab showing headings only and scroll to the bottom; Review->Edit toggle draws it, but any look/find in between undoes it. Tab messages: "The tab was in the background; Sidekick made it render without taking focus." appeared on the first look, yet document.visibilityState was visible/hasFocus true and form:true still returned Budget & schedule empty: the cause is virtualisation, not tab visibility. `set` on a checkbox with no label fails ("Could not turn off checkbox \"\""), unlabeled Messenger/Instagram checkboxes need ref. `act check "Set an end date"` reports failure but toggles it. Ad enhancements "3 settings on by default": Edit link on Review defaults did nothing. Playbooks saved: meta-campaign, meta-adset, meta-ad (not re-run, to avoid creating another draft). Recipe: memory `meta-ads-new-ad-recipe`.
- **2026-12-15 (28)** - Fix from the lean Meta rerun (v0.1.22). `check`, `uncheck` and
  `set` on checkboxes now wait up to 0.4 s for the page to update before deciding it
  failed (Meta updates state a moment after the click), and no longer click the
  label too, which toggled it back. Fixes `act check "Set an end date"` reporting a
  failure while it toggled, and `Could not turn off checkbox ''`. Still open (need a
  real-page repro): `set` on the budget amount reads back 120.00 but Meta keeps
  the old value until a trusted click + Control+a + digits + Tab; Meta's Edit tab
  is virtualised, so sections draw only after a Review -> Edit toggle and a later
  `look`/`find` sweep scrolls and undoes it (visibilityState was fine); Review
  defaults "Edit" link did nothing even with trusted click.
- **2026-12-15 (29)** - Typed `set` (v0.1.23), for fields that read back right but are
  not saved because the page ignores scripted input (Meta's budget amount). Step
  option `typed:["Daily budget"]` (or `trusted:true` for every text field): the page
  script focuses and selects the field, the background types the value with real
  keystrokes through the debugger, then Tab; other fields in the same step still go
  in one batch, order kept, read-back and errors as usual. Aliases rename `typed`
  labels too. Fixture field "Bid cap" accepts only real keystrokes; test added; 44/44.
  Token figures from the trail (tool output only, estimate): first Meta run 82,956
  tokens / 136 calls / 45 screenshots; rerun 41,998 / 126 calls / 2 screenshots.

- **2026-12-15 (30)** - Real-page check of typed `set` (v0.1.23) on Meta's budget field in
  Edge: it saves. 120 -> 130 -> 120, Review showed each amount. Problem found: after a visit
  to Review, the Edit tab does not redraw Budget & schedule, so `set` cannot find the field.
  What worked: Review > the Edit button of the Budget row (18 identical "Edit" buttons).
  Fix (v0.1.24): new step field `within` (click `text:"Edit"` `within:"Budget"`): the match
  inside the row headed by that text; a row starting with it wins; no learned locator for
  such steps. Fixture `review.html` + test; all e2e checks pass. Playbook
  `meta-adset-budget` v3 = Review tab, Edit within Budget, typed set; dates stay ask-first.
  Not yet run on the real page (needs extension reload and a new session).

- **2026-12-15 (31)** - Open-bug pass (commit `c7bb209`). (1) "Only 11 of 44 campaigns":
  already fixed in session 9 (all 44 read in Brave); the handoff was stale, no code change.
  (2) `fill` typed twice in WhatsApp Web: probable cause is that the editor (Lexical) updates
  its DOM after the event, so `setText` read the old text right after a successful
  `execCommand('insertText')`, judged it failed, and ran the `textContent` fallback too.
  `setText` now skips the fallback for contenteditable when `insertText` succeeded. NOT yet
  verified on the real WhatsApp Web (needs extension reload). (3) `test/agents.mjs` flaky:
  could not reproduce (4/4 passes, plus full `npm test`). Most likely cause is the 800 ms limit
  on "Claude is not paused by Antigravity's pause" under load; raised to 4 s (a truly paused
  agent blocks indefinitely, so the check still works). Cause unconfirmed; watch for repeats.

- **2026-12-15 (32)** - Screenshot nudge (bridge only, needs a new AI session). A `screenshot`
  reply now ends with a one-line hint to try `look` (`form:true`), `find` or `read` first and
  `act scroll` + `look` for sections that look empty; shown on the first screenshot after any
  other tool and then on every 3rd in a row (counter `shotCount` in `call()`). e2e check
  `screenshot` covers it (hint on 1st and 4th of four; the test waits 700 ms between shots
  because Chrome allows about 2 captures a second). `npm test` passed 3 of 4 full runs; the
  one failure was the `recorder` check (30 s wait timeout), not seen again: a possible new flake.
