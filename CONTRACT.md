# Data contract 1.4

1.4 (current) opens model ids: `providers[].id`, routing provider ids and history ids are
any short lowercase id (`^[a-z0-9][a-z0-9-]{1,31}$`), so models you add from the
dashboard flow through unchanged. Each provider now carries `color` (`dark` and `light`
hex) from the model registry. Everything else is unchanged from 1.3.

1.3 replaces the factor field `costScore` (plan price) with `expectedDraw`,
`capacityScore`, `opportunityScore` and `extraCharges`, because monthly fees are fixed
costs and no longer affect routing. Everything else is unchanged from 1.2. Earlier:
1.2 added `size`, `allowance`; 1.1 added `confidence`, the alternative fields and `factors`.
Older snapshots are not accepted.

`contracts/snapshot.schema.json` is the single source of truth for the payload that
the companion serves at `GET /api/snapshot` and the dashboard renders.

## Rules that must stay in place

1. **One contract, three consumers.** The companion (`companion/server.js`), the
   dashboard (`dashboard/index.html`, including its simulated mode) and the tests
   all follow the schema. Change all of them together and bump `schemaVersion`.
2. **The companion refuses to serve an invalid snapshot.** `buildSnapshot()` runs
   `validateSnapshot()` on every response and returns HTTP 500 if it fails.
3. **No credentials or personal data.** Keys that look like tokens, cookies,
   secrets, passwords, API keys or emails fail validation. Provider emails and
   account IDs are dropped before anything is stored.
4. **Every value carries its provenance:** `live`, `stale`, `manual`,
   `simulated` or `unavailable`. A value is never shown without one.
5. **Subscription usage only.** API billing or API rate-limit figures are never
   used as subscription usage.
6. **Routing has one source:** `shared/routing.js`. The companion `require`s it and
   the dashboard loads it as `routing.js` (the companion serves it at `/routing.js`,
   and the artifact ships it beside the page). Workload definitions, examples,
   capabilities and effort live there too, keyed by the `workload` id, so they are
   not repeated in every snapshot.

## Shape (summary)

| Field | Meaning |
|---|---|
| `source` | `companion` (real) or `simulated` (sample data) |
| `providers[]` | `chatgpt`, `claude`, `grok`: plan, price, connection state, windows, credits, availability, unavailable metrics |
| `providers[].windows[]` | `session` (5-hour) and/or `weekly`: `usedPercent`, `resetsAt`, `windowMinutes`, `provenance`, `asOf` |
| `routing.recommendations[]` | workload id, chosen provider (or null), reason, basis provenance, confidence, alternative provider and reason, and `factors[]` per provider (fit, session left, weekly left, freshness, tool status, eligible, score, note) |
| `history.points[]` | highest reading per provider, window and hour over `windowDays` |

## Where each number comes from

| Provider | Interface | Notes |
|---|---|---|
| ChatGPT Plus | `codex app-server` → `initialize`, `account/read`, `account/rateLimits/read` | Codex keeps its own login. These are Codex limits, not ChatGPT web message caps. The app-server schema is marked unstable by OpenAI; the parser accepts camelCase, snake_case and per-limit-id layouts. |
| Claude Max | Claude Code status line JSON (`rate_limits.five_hour`, `rate_limits.seven_day`) | Only while a Claude Code session is open and after its first reply. The hook stores only these numbers, the model name and the version. |
| Grok | Manual entry from grok.com Settings > Usage | No supported API or CLI output exists for the subscription pool. |
| Availability | Public Statuspage JSON (`status.openai.com`, `status.claude.com`, `status.x.ai`) | Unauthenticated GETs. The xAI feed is unconfirmed and shows "unknown" if unreachable. |

## Routing rules (shared/routing.js)

All numbers are **initial heuristics**, listed in `DEFAULTS` in `shared/routing.js` and
overridable in `config.json` under `"routing"`. The companion applies overrides, serves
them at `GET /api/routing-config`, and the dashboard shows them in "Initial heuristics".

- **Tasks and sizes:** eight tasks; quick, normal and big jobs.
- **Task fit** (editorial 0-100 per provider and task) carries the largest weight. Below the
  fit floor (55) a provider is never chosen. Coding tasks subtract 25 if the agent is not
  detected and 10 if it cannot be verified (Grok Build). Review code subtracts 30 from the
  provider picked for writing code.
- **Tier-aware capacity:** percentages are not comparable across plans, so each provider
  has its own expected draw per window and size (e.g. a normal coding job ~12% of a Plus
  session but ~6% of a Max session), scaled by task type. A provider is ruled out when
  less is left than the job is expected to use; "tight" under 2x; full capacity score at 3x.
- **Opportunity cost:** for each window, share of what is left the job would use x share
  of the window still to wait before it refills; the worst window counts. Allowance that
  is about to reset is cheap; scarce allowance with a distant reset is expensive.
- **Extra usage charges:** if a job would overrun the allowance and the provider can bill
  extra (Codex credits, Grok prepaid credit, Claude extra usage when enabled), it is ruled
  out unless `allowExtraUsage` is true, in which case it is scored with a penalty and
  flagged. Claude's extra-usage setting is not reported, so it is "unknown" unless set.
- **Fixed fees:** monthly subscription prices are shown but never scored.
- **Freshness:** live/simulated 1.0, manual 0.9 to 0.5 as it ages, stale 0.6, none uncertain.
- **Weights** (fit / capacity / opportunity): quick 55/15/30, normal 60/20/20, big 70/20/10.
- **Alternative:** the next eligible provider, else the best-suited provider that is only
  waiting for a window reset (soonest first).
- The companion's snapshot carries recommendations for `normal` jobs; the dashboard
  recomputes for the size you pick with the same file and the same configuration.

## Model registry and alerts (not part of the snapshot)

- `GET /api/providers` lists models; `POST /api/providers` adds or edits one;
  `POST /api/providers/<id>/delete` removes one you added. ChatGPT, Claude and Grok are
  built in: you can change their name, plan, price, on/off and alerts, not remove them.
  Added models are read by manual entry (`POST /api/manual/<id>`); there is no supported
  automatic interface for an arbitrary provider. Stored in `data/providers.json`.
- Alerts, per model (defaults; each model has its own):
  usage warning at 80% and critical at 95% of any window; reset coming up 15 minutes
  before a window resets; use it before it resets when a weekly window still has 40%+
  left within 12 hours of its reset. Every alert names the model and whether it is the
  5-hour session or the weekly limit, fires once per window cycle, and re-arms after the
  reset. Simulated data never raises alerts.
- Delivery: Windows toast notifications from the companion (PowerShell, no network).
  `"alerts": { "notify": "toast" | "log" | "off" }` in `config.json`. Every alert is
  logged to `data/alerts.jsonl`; `GET /api/alerts` returns the latest 50 and
  `POST /api/alerts/test` sends a test notification.

## Future routing dimension: task risk (documented, not implemented)

Some work is riskier than its size suggests: changes to production systems, data
migrations, security or authentication code, anything irreversible, or messages sent on
your behalf. A future `risk` dimension (low / medium / high, chosen with the task) could:

- raise the fit floor and favour the strongest model even for small jobs;
- require an independent review by a second provider before the work is accepted;
- refuse to route high-risk work to stale, manual or simulated data;
- never allow paid extra usage to be the reason a high-risk job proceeds.

It would add a `risk` field to recommendations (a contract change, 1.4). Deliberately not
built yet: live usage integration comes first.
