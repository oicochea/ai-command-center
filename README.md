# AI Command Center

A local dashboard for your ChatGPT Plus (via Codex), Claude Max and Grok
subscriptions: remaining 5-hour and weekly allowances, reset countdowns, credits,
service status, 7-day history and which assistant to use for each kind of work.

Requires **Node.js 18 or newer**. There are no npm packages to install.

## Start

1. Double-click `start.cmd` (or run `npm start`). It opens http://127.0.0.1:4777.
2. Connect Claude Code (one time):
   ```
   npm run install-claude-hook
   ```
   Your `~/.claude/settings.json` is backed up first. Undo with
   `npm run uninstall-claude-hook`. Then send one message in Claude Code.
3. Make sure Codex is signed in: run `codex` once in a terminal if you haven't.
4. Enter Grok usage by hand on the dashboard (copy it from grok.com Settings > Usage).

## What you will see

| Status | Meaning |
|---|---|
| Live | Read automatically in the last few minutes |
| Stale | The last good reading, now old (e.g. Claude Code is closed) |
| Manual | Typed in by you or set in config |
| Simulated | Sample data (the online prototype) |
| Unavailable | No supported way to get it |

## Security

- Listens on 127.0.0.1 only, refuses foreign Host headers and cross-origin writes.
- Never reads `~/.codex/auth.json`, `~/.claude/.credentials.json` or browser cookies.
- Codex handles its own login inside `codex app-server`; the companion only receives numbers.
- The only outbound requests are unauthenticated GETs to public status pages.
- All data stays in `data/` in this folder.

## Settings

Copy values from `config.default.json` into a new `config.json` to change them
(port, refresh intervals, plan names, status page URLs). Routing thresholds are **initial heuristics** you can override the same way, for example:

```json
{
  "routing": {
    "allowExtraUsage": false,
    "claudeExtraUsageEnabled": false,
    "expectedDraw": { "claude": { "session": { "big": 25 } } },
    "weights": { "quick": { "fit": 0.6, "capacity": 0.1, "opportunity": 0.3 } }
  }
}
```

The dashboard's "Initial heuristics" panel shows the values in effect. Fit scores and
task descriptions live in `shared/routing.js`.

## Next step: prove the live integration

Before adding features, confirm real data flows on your PC:

1. `npm test` should report all checks passing.
2. Start the companion. The ChatGPT card should turn **Live** within a minute. If it shows
   an error, set `"debugRawResponses": true` in `config.json`, refresh, and share
   `data/debug-codex.json` (emails and IDs are stripped).
3. Run `npm run install-claude-hook`, send one message in Claude Code, and the Claude card
   should turn **Live**.
4. Enter Grok usage once on the dashboard.
5. Compare the dashboard with each provider's own usage screen; differences tell us which
   heuristics in `expectedDraw` to tune. Set
`"debugRawResponses": true` to save a sanitized copy of the Codex response to
`data/debug-codex.json` if the numbers ever look wrong after a Codex update.

## Check it works

```
npm test
```
Runs 30 end-to-end checks against a mock Codex and a sample Claude Code payload.

See `CONTRACT.md` for the data contract and the rules that keep it in place.
