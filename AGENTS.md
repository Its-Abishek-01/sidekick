# Sidekick - instructions for AI coding agents

(Codex, Cursor, Gemini, Copilot and others read this file; Claude Code reads
CLAUDE.md, which has the same rules.)

Sidekick lets an AI work in the user's own Chromium browsers (Chrome, Edge,
Brave) through a browser extension + a local MCP bridge, fast, with a side
panel where the user watches, pauses and sends notes.

**Start here:** `docs/handoff.md` (current state, open problem, next steps,
the user's preferences). Then `docs/progress.md` and `docs/architecture.md`.

## Layout

| Path | What |
|---|---|
| `bridge/server.js` | MCP server (stdio) + WebSocket server on `127.0.0.1:17345–17354` (auto-port, or `--port` / `--name`). All tool definitions. |
| `extension/background.js` | MV3 service worker: multi-port sessions, tool methods, per-agent tab groups, navigation, settle, table loop, downloads, debugger input. |
| `extension/content.js` | Page script (isolated world): page view, refs, fill/click, tables, change diff. |
| `extension/panel.*` | Side panel UI (agent switcher, port settings, status, log, notes, pause, Needs you). |
| `extension/recorder.js`, `extension/metaads.js` | Opt-in recorder (page side) and Meta Ads tagging/summary vocabulary (plain script, also used by `scripts/rec-summary.mjs`). |
| `test/metaads.mjs`, `test/e2e.mjs`, `test/agents.mjs`, `test/multi.mjs` | End-to-end tests (real browsers, headless). `test/fixture/` = local test pages. |

Plain JavaScript (ES modules), no build step. Node >= 20. Windows.

## Commands

- `npm test` - full end-to-end test in headless Chrome (~45 s). Must pass before committing.
- `node test/multi.mjs` - Chrome + Edge + Brave together.
- `VERBOSE=1 npm test` - print every tool reply.
- `npm run pair` - print the pairing code. Never write the code into repo files.

After changing extension files the user must reload the extension in each
browser; bridge changes need a new AI session.

## Rules

- **Speed is the main requirement**: fewer round trips (batching), small
  replies, no fixed sleeps. Also keep your own token use low: targeted steps,
  stop and report rather than long trial and error.
- Content script must not rely on timers for correctness (hidden tabs are
  throttled); timing is driven from the background script.
- **Safety rules are product features, keep them:** sensitive fields
  (passwords, card/bank numbers, government/tax IDs, OTP codes) are never
  filled; each agent only touches tabs in its own tab group (e.g. orange
  "Claude", blue "Antigravity"); the bridge accepts only
  `chrome-extension://` origins plus the pairing code; no bot-detection or
  CAPTCHA workarounds; confirm with the user before Submit / Pay / Delete /
  Publish or sending any message.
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
- Commit directly on `main` (no feature branches), only when the user asks.
- Update `docs/progress.md` (status + session log) and `docs/handoff.md`
  when a piece of work is finished; keep `README.md` in sync with tool
  changes.
- Using this project's own MCP tools (sidekick) to test on real sites is
  wanted.
