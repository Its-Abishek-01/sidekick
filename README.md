# Sidekick for Claude

Lets Claude Code work in **your own Chrome** (with your normal logins), fast,
while you watch and steer from a side panel.

```
Your Chrome ── extension (page script + side panel) ⇄ 127.0.0.1 WebSocket ⇄ bridge (MCP) ⇄ Claude Code
```

- **Fast:** actions run inside the page (no remote-control hop). One `act` call
  can fill a whole form and click Next. Replies show only what changed.
- **Side panel:** live status and action log, a **Tell Claude** box (your note
  reaches Claude at its next step), **Pause**, and **Needs you** requests for
  sign-ins, passwords, payments and other steps only you should do.
- **Safe by default:** Claude only works in tabs inside the orange **Claude**
  tab group. Password, card/bank, ID/tax-number and verification-code fields
  are never filled by Claude; they are marked `[user fills]`.

## Setup (once, about 2 minutes)

1. **Install dependencies** (already done if you built it here):
   ```powershell
   cd <path-to-sidekick>; npm install
   ```
2. **Load the extension:** open `chrome://extensions`, turn on **Developer
   mode**, click **Load unpacked**, choose the `extension` folder. Pin the
   blue compass icon.
3. **Register the bridge with Claude Code** (all projects):
   ```powershell
   claude mcp add --scope user sidekick -- node <path-to-sidekick>/bridge/server.js
   ```
4. **Pair:** click the **W** icon to open the side panel and enter the pairing
   code. Get it with:
   ```powershell
   npm run pair
   ```
   (or ask Claude: it can read it with the `status` tool). Pairing is saved.

The dot in the panel turns green when a Claude Code session is running.

## Using it

Just ask Claude in Claude Code, for example:

> Open Play Console and create a new app: name "Valam Properties", default
> language English (United States), App, Free. Stop before Create app.

Tips for speed:
- Give all the values up front, so Claude can fill whole pages in one step.
- To let Claude work in a tab you already have open, click **Let Claude use
  this tab** in the panel.
- Keep the Claude tab visible: Chrome slows down timers in background tabs.

## Start browser work from any session

Working in another Claude Code session and suddenly need the browser? Type:

    /mcp__sidekick__browser read yesterday's Ads Manager spend

(the text after it is optional). Claude checks `status`, uses your only
connected browser automatically, and asks only if several are connected or
something needs your hand. A new session waits up to 35 s for the extension
to find it (the extension looks for new agents every 4 s), so you do not
need to scan ports or reload anything. If the browser still is not found:
open it, reload the extension once, enter the pairing code in the side panel.
To keep the same port for one agent, pin it (`--port 17346`) in that agent's
MCP config.

## Several browsers at once (Chrome, Edge, Brave…)

Install the extension in each browser (or profile) and pair each once with
the same code. Then:

- Each one names itself (Chrome, Edge, Brave, Opera, Vivaldi). Give one a
  name of its own under **Settings** in its panel, e.g. "Chrome - work".
- Claude works in **one browser at a time**. When more than one is connected,
  every result starts with the browser name, e.g. `[Edge] Tab 12: …`.
- Choose the browser by telling Claude ("do it in Brave"), or click **Use this
  browser** in that browser's panel. If it is unclear, Claude asks rather
  than guessing.
- Every panel shows where Claude is working. **Pause** and **Tell Claude**
  work from any browser's panel.
- If the browser Claude was using closes, Claude is told; it does not
  silently move to another browser.

## Tools Claude gets

| Tool | What it does |
|---|---|
| `open` | Open a URL in a Claude tab; returns the page view |
| `look` | Compact page view: headings, errors, dialogs, every field/button as `e12 kind "name" = value` |
| `act` | Batch of steps: `click`, `fill`, `check`, `uncheck`, `press`, `hover`, `focus`, `scroll`, `upload`, `wait`, `goto`, `back`, `reload`, and `set` (many fields by label in one step) |
| `act` step `set` | `{do:"set", fields:{"Budget type":"Lifetime budget","Daily budget":"400","End date":"2026-12-30","End time":"6:30 PM","Messenger":true}}` fills many fields by label in one step: text, select, custom dropdown/combobox, radio group, checkbox, time (native or segmented hour/minute/AM-PM inputs) and date (converted to the field's own format, e.g. mm/dd/yyyy). Prefix a section to disambiguate (`"Budget & schedule > Daily budget"`); an ambiguous label is reported with its sections. The reply lists each field's **saved value** and any **validation error** (`⚠ Daily budget = "100" - Budget must be at least INR 279.66`); one failed field does not stop the others; sensitive fields are skipped (`🔒`). `workflow undo` restores the previous values |
| `look` with `form:true` | The whole page in ONE call: a summary line (fields, buttons, how many have errors, how many required fields are empty), the errors, open dialogs, then every field and button grouped by section with its type, current value and error state. Scrolls through the page first (sweep) and also finds section titles that are bold text instead of real headings (Meta's "Budget & schedule"). A repeat with nothing changed returns one line |
| `look` / `read` / `find` `sweep` | Pages like Meta Ads Manager draw sections only while the tab is visible and scrolled into view. Before reading, Sidekick checks the tab: if it is in the background it makes it render (focus emulation first, otherwise brings the tab to the front) and says so. `sweep:true` also scrolls through the page once so lazy sections are drawn (automatic on facebook.com). Controls with no accessible name are named from the text right after them or from their row (`checkbox "Messenger"`, `button "Edit" (row: "Summer Villas")`, `button "(no label) Summer Villas"`). Screenshots of background tabs go through the debugger, so they are no longer stale |
| `workflow` | Per-site playbooks and undo. `save` steps that worked (use `{{name}}` for values that change; group them with `section`; mark optional or risky items with `ask: "why"`), `show`, `list` (optionally for a `site`), `delete`, and `run` (all as one `act` per section, `args` fill the `{{name}}`s, `sections` runs only some). Steps marked `ask` are **skipped and listed** until the user says yes, then `include:["reason"]` or `"all"` runs them. Clicks that look like submit/pay/delete/publish need `approve:true`. Opening a site that has routines mentions them. `undo` reverses the last `act` batch (typed values, checkboxes, back after `goto`; clicks and key presses are listed as not undone). Stored as `playbooks/<name>.json` next to your notes (`~/.sidekick/memory`, so a private memory repo versions them); values are saved as given, so use `{{name}}` for anything personal |
| `table` | Rows of a table or grid, scrolling through long lists that only draw visible rows (Ads Manager, dashboards). Pick `columns`, `filter` rows, or `saveTo` a CSV file |
| `downloads` | `list` recent downloads, `wait` for one to finish (gives the file path), `read` a downloaded CSV/TXT/JSON |
| `read` | Visible text of the page or a part of it |
| `find` | Search the page for elements and text |
| `tabs` | List / switch / close Claude tabs, or take over the user's active tab |
| `screenshot` | JPEG of the visible tab |
| `browsers` | List the connected browsers (Chrome, Edge, Brave, profiles) and which one Claude uses; `use` switches |
| `ask_user` | "Needs you" card in the panel + notification; waits for Done/reply |
| `run_js` | Run JavaScript in the page (uses the Chrome debugger briefly) |
| `status` | Connection status and pairing code |
| `memory` | Sidekick's notes about sites and tasks (list, read, save) |

`fill` understands text fields, textareas, native selects, custom dropdowns
(Material/ARIA comboboxes), autocomplete inputs, radio groups (value = option
text) and checkboxes (true/false). Steps can target `ref`, `text` or
`selector`. Add `trusted: true` to a click/fill/press for sites that ignore
script events (Chrome shows a "being debugged" bar while it runs).

**Uploads:** an `upload` step takes a local file path (up to 25 MB per file)
and works with Upload buttons, hidden file inputs and drop zones. Identity and
bank documents are left to you.

**Exports:** click Export and wait for the file in one call:
`[{do:"click", text:"Export"}, {do:"wait", download:true}]`, then
`downloads read` returns the CSV text. If Chrome is set to "Ask where to save
each file", a Save dialog appears that only you can answer.

**Long tables:** `table` briefly brings the Claude tab to the front while it
scrolls (Chrome does not draw new rows in hidden tabs), then returns you to
the tab you were on. Grids that only draw the rows and columns on screen
(Meta Ads Manager) are scrolled down and sideways with a real mouse wheel, so
the browser's "debugging this browser" bar may flash; asking for only the
`columns` you need keeps this short.

## Forgiving steps and dropped connections

- Step names are forgiving: `key` works as `press`, `type`/`input`/`select` as
  `fill`, `tap` as `click`, `open`/`navigate` as `goto`.
- If the browser connection drops while `ask_user` is waiting (for example a
  sleeping extension worker), the question is kept for 45 s and the answer is
  delivered when the browser reconnects.

## Typing with real keystrokes

Some fields read back correctly but are not saved, because the page ignores scripted
input (Meta's budget amount is one). Add `typed:["Daily budget"]` to the `set` step, or
`trusted:true` for every text field: Sidekick focuses and selects the field, types the
value with real keyboard input through the debugger, then presses Tab. A debugging bar
shows while it types. Other fields of the same step are still set in one batch.

**Many identical buttons.** When a page repeats one label (Meta's Review tab has one "Edit" per row), add `within:"Budget"` to a `click` step with `text:"Edit"`. It picks the button in the row headed by that text (a row that starts with it wins; learned locators are not used for these steps).

## Remembered dropdown options

Options of dropdowns are saved per page in the same `locators/<host>.json` file:
native selects and radio groups from every `look form:true`, custom dropdowns
(`combobox`) the first time one is opened by a `set` or `fill`. The next
`look form:true` shows them next to the dropdown (`combobox "Call to action" ...
[known options: Learn more | Sign up | Send message]`), so the AI can choose a valid
value without opening it.

## Self-correcting playbooks

A playbook is meant to keep working when a site changes a little:

- **Selectors** heal themselves (see Learned locators).
- **Renamed fields** in a `set` step are followed automatically when exactly one
  field is a close match (same words, a unit or "(INR)" added, a shorter or
  longer label). The reply says `✓ Daily budget (matched "Daily budget (INR)")`,
  and the bridge saves the change as an alias in the playbook, so the next run
  is exact. If several fields look alike it never guesses: it lists them.
  Buttons and risky clicks are never matched loosely.
- **Bigger changes** stop the run with a short report: `FAILED at playbook step 4
  (Budget): set ...`, the steps after it did not run, plus the page's own
  "similar" suggestions. Read the page with `look form:true`, fix the step with
  `workflow patch name step rename:{"old":"new"}` (or `change`, `dropFields`,
  `remove`, `add`), and run again.
- **Every write is versioned.** `workflow history` lists versions and the change
  log; `workflow restore name version` brings one back (as a new version); the
  last 5 versions are kept in `playbooks/.history/`. `save` with `append:true`
  adds steps to an existing routine.
- **Run statistics** are kept on this PC (`~/.sidekick/playbook-stats.json`, not in
  the memory repo). `workflow list` and `show` print how often a routine ran, when it
  last worked and a flag: `NEEDS REVIEW: last run failed at step 4`, or `unstable`
  when 2 of the last 5 runs failed.
- **Two one-line nudges**, each at most once: after about 6 working steps on a site
  where no routine was saved or run, "save it: workflow save ... fromLast:N"; and
  after a routine failed and you then did the step by hand on that site, "record the
  fix: workflow patch ...".
- **Guards:** a patch cannot change an `ask` item or turn a step into a risky
  click without `approve:true`, and the secret check still applies.

## Learned locators

When a step finds a control by its text or label (`click`, `check`, `set` ...),
the extension reports a stable selector for it (id, `data-testid`, `name` or
`aria-label`). The bridge keeps these per site in `locators/<host>.json` next to
your notes (labels and selectors only, never typed values; 300 per site), and
sends them back with later `act` calls as hints. A step with a known label tries
the hint first and checks that the name still matches, so repeat steps skip the
page-wide search; if the page changed, it falls back to the normal search and the
new selector replaces the old one. Because the bridge owns the file, what one
browser learns helps Chrome, Edge and Brave alike, and you can read or edit it.

## Memory

The `memory` tool keeps Sidekick's own notes about sites and tasks (how to do
them, answers used, quirks) in `~/.sidekick/memory/*.md`: `list`, `read`,
`save`, `trail`, `history`, `report`, `stats`. Notes stay on your PC, not in this repo (point that folder at
a private repo of your own if you want history and backup).

- **Trail:** Sidekick keeps a local trail of what it did (`~/.sidekick/trails`,
  14 days): host, page path with ids masked, step labels, errors. Never typed
  values, page text, titles or code. `memory trail` summarizes it so the AI can
  write a short, general checklist (where to go, what to prepare, order,
  blockers, quirks) and save it for the next site or task.
- **Timing and tokens (v0.1.8):** every trail entry also stores how long the
  call took and an estimate of its reply size in tokens. `memory history` lists
  this session's steps with result, time and tokens; `memory report` is a
  summary (pages, actions, failures, slowest); `memory stats` ranks tools by
  token use and time over 14 days. Calls slower than 6 s say so in their reply.
  The side panel shows each step's time and result, and totals under Activity.
- **Fewer tokens:** a `look` or `read` that is identical to the previous one
  (same arguments, within 10 min) returns one line; pass `full: true` for the text.
- **Hints:** a note starting with `sites: host1, host2` is mentioned the first
  time that site is used in a session.
- **Safety:** `save` refuses text that looks like a password, one-time code,
  token or card number.

## Record my work (opt-in, v0.1.7)

A separate mode for watching how a person does a task (for example setting up
a Meta ad) so Claude can learn the steps later. Not Claude acting.

- Off by default and after every browser restart. Switch it on in the side
  panel ("Record my work" -> confirm). A red `REC` badge shows while it runs.
- Only on the allowed sites (default `adsmanager.facebook.com`,
  `business.facebook.com`; change under Settings -> Recorder sites).
- Records your clicks (control label) and field entries. Never passwords, card
  or bank numbers, ID/tax numbers, codes, personal fields (email, phone, names,
  messages, notes), values over 60 characters, or text inside lists/tables.
  URLs are cut to host + path (ids masked) + `utm_*` values.
- **Meta Ads tags:** each event gets a fixed-vocabulary tag (step, level
  campaign / ad set / ad, topic, pick): objective, budget type and level,
  special ad category, placements, CTA, destination, UTMs, naming pattern
  (`{text} - {date}`), pixel events, report columns.
- **Meta Ads summary** (panel button, and inside the saved file) maps the
  recording onto the Meta order: accounts -> create -> objective -> budget ->
  special category -> audience/placements -> schedule/optimization -> creative
  -> UTMs -> preview -> publish, marking skipped and out-of-order steps.
  Publishing is always a human decision.
- The log stays on this PC. "Save log" downloads JSON tagged with the browser
  name; `npm run rec-summary -- file.json` prints the summary of a saved log.

## Several agents at once (different ports, isolated sites)

You can run multiple AI agents at the same time (e.g. Claude Code on one site
and Antigravity or another session on another site) without them disturbing
each other:

- **Automatic ports:** if no port is specified, each bridge tries `17345` first
  and automatically takes the next free port in `17345–17354`. Or pin a port
  and label with `--port 17346 --name Meta` (`SIDEKICK_PORT` / `SIDEKICK_NAME`).
- **Isolated tab groups:** each connected agent gets its own color-coded tab
  group (`Claude` in orange, `Antigravity` in blue, etc.), its own current tab,
  pause state, and notes. Agents cannot see or touch each other's tabs.
- **Side panel switcher:** when more than one agent is connected, pills at the
  top of the panel switch which agent you are viewing, pausing, or messaging.
  Add custom ports (outside `17345–17354`) under **Settings** in the panel.

## Limits

- Chrome blocks extensions on `chrome://` pages and the Chrome Web Store.
- CAPTCHAs, passwords, payments, ID/tax numbers and verification codes are
  always left to you.
- A JavaScript `alert`/`confirm` popup blocks the page until you close it.

## Development

```powershell
npm test                 # headless end-to-end test against test/fixture
node test/multi.mjs      # Chrome + Edge + Brave at once (whichever are installed)
$env:HEADFUL=1; npm test # watch it run
node scripts/make-icons.mjs
```

Optional, read-only Meta Ads mapping (needs your own Meta app and a read-only
user token in the environment variable `META_ADS_TOKEN`; it only makes GET
calls and saves private files under `~/.sidekick/meta-map/`):
`node scripts/meta-map.mjs --check`, `node scripts/meta-map.mjs`,
`node scripts/meta-report.mjs`.

After editing extension files, click the reload icon on the extension in
`chrome://extensions`. Settings: `SIDEKICK_PORT` (default 17345) and
`SIDEKICK_HOME` (default `~/.sidekick`, holds the pairing code).
