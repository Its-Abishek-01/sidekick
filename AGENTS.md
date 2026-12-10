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
| `test/e2e.mjs`, `test/agents.mjs`, `test/multi.mjs` | End-to-end tests (real browsers, headless). `test/fixture/` = local test pages. |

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
- Commit directly on `main` (no feature branches), only when the user asks.
- Update `docs/progress.md` (status + session log) and `docs/handoff.md`
  when a piece of work is finished; keep `README.md` in sync with tool
  changes.
- Using this project's own MCP tools (sidekick) to test on real sites is
  wanted.
