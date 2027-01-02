# OFM Usage Leaderboard — architecture

## Product path

```
EAC free call
  → EAC gateway (per-user Sub2API key)
  → Sub2API usage_logs (input/output tokens)
  → leaderboard sync (only consented users, after consent_since)
  → Postgres daily token totals
  → service API (rankings, overview)
  → host proxy (management API)
  → standalone/desktop page + DSH plugin page
```

The diagram describes accounting in the repository's schema 3 server.
The host reads rankings and overview data from the service. Local
`recordUsage` rows stay in the separate usage dashboard. The
[host API](LOCAL-API.md) documents the newer authenticated read contract,
including optional request counts, public models and EAC channel summaries.

## Modules

| Module | Path | Responsibility |
| --- | --- | --- |
| Time | `src/leaderboard/time.mjs` | Fixed UTC+8 day keys, period ranges |
| Dimensions | `src/leaderboard/dimensions.mjs` | Public projections and nickname checks |
| Legacy local summary | `src/leaderboard/collect.mjs` | Retained for local-ledger compatibility tests and listed in standalone packaging. No production caller. |
| Local state | `src/leaderboard/local-store.mjs` | Dedicated encrypted session vault, no stored profile |
| Wire client | `src/leaderboard/client.mjs` | Pinned-CA HTTPS calls, DTO validation |
| Host service | `src/leaderboard/service.mjs` | Device flow, cooldown, consent, session generation checks and authenticated reads |
| Host API | `src/leaderboard/api.mjs` | One route table for plugin and standalone |
| EAC bridge | `server/leaderboard/lb-bridge.mjs` | Per-user Sub2API key creation/binding in the EAC gateway |
| Standalone UI | `packages/standalone/frontend/leaderboard.*` | Desktop + standalone page |
| Plugin UI | `client/src/60-pages/43-leaderboard.js` | DSH settings page |
| Hosted service | `server/leaderboard/**` | Device auth, Postgres, ranking, public reads |

The plugin and standalone renderers are separate because their shells are
different; they share the host DTOs and host business logic. No ranking math
lives in either renderer.

## Server-side accounting (repository schema 3)

The EAC gateway creates a dedicated Sub2API key for a GitHub user lazily. It
uses that key for the user's EAC calls and registers the key binding with the
leaderboard service over loopback. The leaderboard sync reads Sub2API
`usage_logs` for only those bindings whose user has `contribute=true`, and only
for timestamps at or after `consent_since`. It stores input/output token totals
per UTC+8 day. There is no client upload, no local leaderboard bucket, and no
request/model/channel detail in the leaderboard database.
Pre-consent usage is never backfilled. Revoking contribution deletes the user's
leaderboard day rows and resets `consent_since`; re-consenting starts a new
window.

## Identity and consent

The hosted service uses GitHub device flow (the feedback service's existing
OAuth App, `read:user`, no client secret). It reads `/user` once, discards the
GitHub token, and stores `HMAC-SHA256(IDENTITY_PEPPER, github_id)`. A random
session token is returned to the host once; only its SHA-256 is stored.

`contribute` and `public` are independent. A user can contribute anonymously.
`public=true` requires `contribute=true` and a nickname. Public reads include
only users with both flags. Overview aggregates include all current
contributors, but only token totals.

## Storage and performance

- Postgres, versioned migration, one row per `(user, day)` in `lb_day_total`
  containing only input/output totals. `002_token_only.sql` removes the unused
  `lb_day_model` table.
- Leaderboard queries aggregate these day tables; they never scan raw calls.
- `(day, user_id)` covers the board and overview queries.
- Writes replace one day atomically under a per-user/day advisory lock.
- Revisions are monotonic per `(user, day)`; equal revision + identical hash is
  idempotent, any different payload is a conflict.
- Public reads use a 30-second in-process cache; consent changes and deletion
  invalidate it.

## Anti-abuse and trust boundary

The client has no usage upload endpoint. The leaderboard trusts Sub2API's
server-side `usage_logs` for calls made with the user's dedicated EAC key.
Internal endpoints require a shared secret and bind to loopback; the reader
role can only SELECT `usage_logs`/`api_keys`. The sync imports only bound,
consented users and only rows at or after `consent_since`. Key material is
encrypted at rest and never leaves the server.

The remaining trust assumption is bounded: a compromised EAC gateway could
attribute one user's call to another subject, so the gateway mapping and
internal token are part of the trusted server boundary. A client cannot submit
or inflate tokens.

## Extending

The repository server's token-only storage is specific to schema 3. Any new
accounting dimension needs an explicit product decision, a sync field,
a migration and a `SCHEMA_VERSION` bump. The host API dispatcher maps routes
for both clients. Optional fields from newer services are projected there
without deriving values from the local ledger.
