# Sidekick - architecture

## The pieces

```
Claude Code ──stdio (MCP)──> bridge/server.js ──WebSocket 127.0.0.1:17345──> extension (one per browser)
                                                                              ├─ background.js (service worker)
                                                                              ├─ content.js   (injected into pages)
                                                                              └─ panel.*      (side panel)
```

1. **Bridge** (`bridge/server.js`, Node). Any MCP client (Claude Code,
   Antigravity, Codex, Cursor…) starts it over stdio. It defines every tool,
   and runs a WebSocket server on `127.0.0.1:17345` by default — automatically
   picking the next free port in `17345–17354` when another agent is already
   running (or pinning a port with `--port` / `SIDEKICK_PORT`, and a label
   with `--name` / `SIDEKICK_NAME`). It forwards each tool call to one
   connected browser and formats the reply. Exits when stdin closes.
2. **Extension service worker** (`extension/background.js`). Connects to the
   bridge, runs tool methods (`METHODS` table), manages the orange "Claude"
   tab group, tracks navigation (`webNavigation`), drives all timing (settle,
   waits, table scrolling), downloads, and `chrome.debugger` for trusted input
   and `run_js`.
3. **Page script** (`extension/content.js`). Injected on demand with
   `chrome.scripting.executeScript` into the isolated world, all frames. Reads
   the page into compact lines, keeps refs, performs fill/click/etc., reads
   tables, and computes the change diff after an `act`.
4. **Side panel** (`extension/panel.html/.css/.js`). Talks to the service
   worker over a `runtime.connect` port named `panel`. Shows connection,
   which browser Claude works in, activity, log; Pause, notes to Claude,
   "Needs you" answers (`ask_user`), "Let Claude use this tab", settings
   (name this browser, re-pair).

## Security model

- WebSocket accepts only `Origin: chrome-extension://...` (normal web pages
  cannot connect) and the first message must carry the pairing code.
- Pairing code: random, stored in `~/.sidekick/pairing-code`
  (`SIDEKICK_HOME` to change). `npm run pair` prints it. Never commit it.
- Claude only touches tabs inside the orange tab group titled "Claude".
  Tabs opened from a Claude tab join the group. The user can add a tab with
  "Let Claude use this tab".
- Sensitive fields (password, card/bank numbers, government/tax IDs, OTP)
  are shown as `[user fills]` and refused by `fill`.
- No CAPTCHA or bot-detection workarounds.

## Message protocol (bridge <-> extension)

Extension -> bridge:
- `hello {code, version, instanceId, name, label, focused, notes[]}` - first message.
  `instanceId` is a random UUID kept in `storage.local`, so a service-worker
  restart replaces its own old connection and nobody else's.
- `result {id, result|error}` - reply to a call.
- `note {text}`, `pause {paused}`, `use`, `label {label}`, `focus` - from the panel / window focus.
- `ping` - keep-alive (ignored).

Bridge -> extension:
- `welcome`, `unpaired`.
- `call {id, method, params}` - run a tool method.
- `state {paused, active, current, browsers[], self}` - broadcast to every
  browser whenever selection, pause or the browser list changes.
- `notesDelivered` - notes were handed to Claude.

A result is `{text, image?, mime?, isError?}`. The bridge adds the user's
notes on top ("NOTE FROM THE USER ...") and, when more than one browser is
connected, prefixes the text with `[Browser name]`.

## Several browsers

- Each connected agent bridge has its own session in `extension/background.js`,
  its own color-coded tab group (e.g. `Claude` in orange, `Antigravity` in
  blue, or `<Agent> :port` if two sessions share a name), its own
  `currentTabId`, pause state, notes queue, and `ask_user` prompt. Agents
  cannot see or touch each other's tabs; per-window active-tab locks prevent
  parallel `table` / `screenshot` calls from stealing focus.
- Inside each bridge, `conns: Map<instanceId, conn>`; `currentId` = the browser that agent uses.
- Choosing: `open {browser}`, `browsers {action:'use'}`, or the panel's "Use
  this browser". Auto-pick only when exactly one browser is connected and
  none was chosen. Otherwise an error lists the browsers (and which one the
  user was last active in) and tells Claude to ask. If the chosen browser
  disconnects, calls fail with "no longer connected"; no silent switch.
- Pause and notes are kept in the bridge, so they are shared by all panels.
  Notes typed while disconnected stay in the extension and go out with the
  next `hello`.
- Browser detection: `navigator.brave`, then `userAgentData` brands / UA
  (Edge, Opera, Vivaldi, Chrome, else Chromium). Duplicates get `#2`. The user
  can name one in panel Settings.

## Page view (look)

`content.js` walks the DOM (including open and closed shadow roots) inside
the main landmark plus any open overlays/modals, and prints one line per
element:

```
e12 textbox "App name" * = "Valam" [max 50] ⚠ Required — Shown on Google Play
e13 radio "App or game" = (App | Game)
f3e2 button "Save"           <- element 2 in frame 3
```

Flags: `*` required, `(disabled)`, `(open)`, `[max N]`, `⚠ error`, `— hint`,
`[user fills]`, `(row: "...")` for buttons inside table rows. Radio groups
are one line. Data tables show as one summary line; read them with `table`.
Refs are stored with `WeakRef`, so they stay valid while the element lives.

## act (batched steps)

One `act` call runs many steps in order (fill, click, check, press, upload,
wait, goto, ...). Before it, a baseline is taken; after it, only the diff is
returned (new / changed / gone elements, messages, dialog opened/closed), or a
full view if the page navigated. Ref steps after a navigation are skipped.

Fill uses `execCommand('insertText')` with a native value-setter fallback;
custom comboboxes open the popup and pick the option (MutationObserver wait).
Click sends the full pointer/mouse event sequence after a hit test.
`trusted:true` uses `chrome.debugger` Input events (main frame only).

## Timing (why the service worker drives it)

Chrome throttles timers and stops scroll events and animation frames in
hidden tabs. So the page script never relies on timers; it keeps a mutation
counter (`mutN`) and last-mutation time, and the service worker polls
`settleInfo`:

- `settle(tabId, quiet, max, {since, react})`: first wait up to `react` ms
  for the page to start changing (after a click), then wait for `quiet` ms of
  no mutations, capped at `max`.
- After fills: quiet 50 / max 500. After click/press: react 250 / max 1500.
- After navigation: wait for the load via `webNavigation`, then settle 250 / 3000.

## Tables

`table` finds the grid (native `<table>` or ARIA `grid`/`table`), reads the
header and rows, and for virtualized grids scrolls the grid's scroll
container 0.9 of a page at a time, dispatching a scroll event, collecting
rows by `aria-rowindex` until the end. A hidden tab is activated while
scrolling and the previous tab restored afterwards.

Position-based grids (Meta Ads Manager's fixed-data-table): only the header
has `role=row`/`columnheader`; data rows are plain divs, and rows AND columns
are virtualized. `isGeoGrid` detects this (no data rows, has column
headers). `geoCollect` walks the grid and takes the outermost element whose
box lines up with a header cell (left within 2 px, width within 4 px, not
taller than a row) as that column's cell, grouping cells into rows by top
edge. The background (`readGeoGrid`) first scrolls the grid to top-left,
then per screen of rows sweeps sideways until every wanted column was seen
(only the `columns` asked for, else all), saves the screen (`geoFinish`,
rows keyed by all their values), scrolls one screen down and sweeps back the
other way. Scrolling uses the grid's own scrollbar if it has one, else a
real mouse wheel through `chrome.debugger` (`Input.dispatchMouseEvent`
`mouseWheel`), since Meta ignores synthetic wheel events. Movement is
detected by a signature of header positions and visible cell texts. Output is TSV capped at
20k chars; `saveTo` writes a CSV (UTF-8 BOM) on disk instead.

## Downloads and uploads

- `act` step `{do:'wait', download:true}` waits for a download started by
  the previous step. `downloads` lists, waits, and reads text files (CSV,
  JSON, TXT...) from disk in the bridge.
- `upload` step: the bridge reads the local file (max 25 MB), sends it base64;
  the page script sets it on the file input with `DataTransfer` (or drops it
  on a drop zone).

## Design decisions

- **Extension, not CDP/Puppeteer**: works in the user's real, logged-in
  browsers without restarting them with a debug port, and gives the side
  panel. The debugger is attached only briefly for trusted input / run_js.
- **Compact text, not screenshots**: much smaller and faster for Claude.
  Screenshots are available when layout matters.
- **One call does many steps** (`act`), and replies contain only what
  changed: fewer round trips is the main speed win.
- **No build step**: plain ES modules, reload the extension to apply changes.
