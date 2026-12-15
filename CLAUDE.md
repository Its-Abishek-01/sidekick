# Sidekick - instructions for Claude

Sidekick lets Claude Code work in the user's own Chromium browsers (Chrome,
Edge, Brave) through a browser extension, fast, with a side panel where the
user watches, pauses and sends notes. Developed on Windows.

Read first:
- `docs/handoff.md` - current state, open problem, next steps, user preferences
  (kept up to date for any AI session; AGENTS.md has these rules for other AIs).
- `docs/progress.md` - goals, current status, known gaps, roadmap, session log.
- `docs/architecture.md` - how the pieces fit, message protocol, design decisions.
- `README.md` - user-facing setup and tool list.

## Layout

| Path | What |
|---|---|
| `bridge/server.js` | MCP server (stdio) + WebSocket server on `127.0.0.1:17345–17354` (auto-port, or `--port` / `--name`). All tool definitions live here. |
| `extension/background.js` | MV3 service worker: multi-port sessions, tool methods, per-agent tab groups, navigation, settle, tables loop, downloads, debugger input. |
| `extension/content.js` | Page script (injected on demand, isolated world): page view, refs, fill/click/etc., tables, change diff. |
| `extension/panel.*` | Side panel UI (agent switcher, port settings, status, log, notes, pause, Needs you). |
| `extension/recorder.js`, `extension/metaads.js` | Opt-in recorder (page side) and Meta Ads tagging/summary vocabulary (plain script, also used by `scripts/rec-summary.mjs`). |
| `test/metaads.mjs`, `test/e2e.mjs`, `test/agents.mjs`, `test/multi.mjs` | End-to-end tests (real browsers, headless). `test/fixture/` = local test pages. |

Plain JavaScript (ES modules), no build step. Node >= 20.

## Commands

- `npm test` - full end-to-end test in headless Chrome (about 45 s). Must pass before committing.
- `node test/multi.mjs` - Chrome + Edge + Brave together (whichever are installed).
- `VERBOSE=1 npm test` prints every tool reply (what Claude would see).
- `npm run pair` - print the pairing code. Never write the code into repo files.

After changing extension files, the user must click reload on the extension in
each browser (`chrome://extensions`, `edge://extensions`, `brave://extensions`)
and start a new Claude Code session for bridge changes.

## Rules

- **Speed is the main requirement.** The user's words: if it is too slow they
  will do it themselves. Prefer fewer round trips (batching), small replies
  (only what changed), and no fixed sleeps.
- **Content script must not rely on timers for correctness**: Chrome throttles
  timers and stops scroll events / animation frames in hidden tabs. Timing
  (settle, waits, table scrolling) is driven from the background script.
- **Safety rules are product features, keep them:** sensitive fields
  (passwords, card/bank numbers, government/tax IDs, OTP codes) are never
  filled (`[user fills]`); each agent only touches tabs in its own tab group
  (e.g. orange "Claude", blue "Antigravity"); the bridge accepts only
  `chrome-extension://` origins plus the pairing code; no bot-detection or
  CAPTCHA workarounds.
- When more than one browser is connected, never guess which one to use.
- **Save what you learn on websites, without being asked:** on a known site
  read `memory` and `workflow` first. After finishing any task on a site, save
  a short general memory note (first line `sites: host`) and a workflow for the
  flow that worked, with `ask` on spend / publish / send steps. Never store
  passwords, codes, card or ID numbers.
- **Recorder is a separate, opt-in mode (not Claude acting):** "Record my work"
  is off by default and after every browser restart; only on allowlisted sites
  (default adsmanager.facebook.com, business.facebook.com); only real user input
  (`isTrusted`, so Claude's own actions are not recorded); the background
  re-checks the site. Never records passwords, card/bank/ID numbers, codes,
  personal fields (email, phone, names, messages, notes), values over 60
  characters, or text inside lists/tables/chats (`[in list]`). URLs are cut to
  host + masked path + `utm_*` only. The log stays on this PC (`recLog`, max
  5000); "Save log" is a manual download. `extension/metaads.js` only tags with
  a fixed vocabulary and never adds page text. Keep these rules when changing it.
- Update `docs/progress.md` (status + session log) and `docs/handoff.md`
  when a piece of work is finished, and keep `README.md` in sync with tool
  changes. Keep AGENTS.md in step with the rules here.
- Commit directly on `main` (no feature branches), only when the user asks.
- Using this project's own tools (`mcp__sidekick__*`) is wanted. The user's
  separate "no built-in Browser pane / preview tools" rule still applies to
  the app's built-in browser tools.
