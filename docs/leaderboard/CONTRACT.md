# OFM Usage Leaderboard — service contract

This document distinguishes the repository's v1/schema 3 server from the
current [host API](LOCAL-API.md). The latter records a v2/schema 4 service
probe and supports additional optional display fields. The schema 3 examples
and deployment details do not verify the newer database or populated fields.

## 1. Trust boundary

The EAC gateway is the accounting point: it uses a dedicated Sub2API key for each
consented GitHub user, and the leaderboard service reads Sub2API `usage_logs`
after `consent_since`. Accounting relies on the gateway's user-to-key binding.
There is no client usage upload. The host never sends local counts, per-call
records, prompts, responses or account details to the leaderboard. Public
projections exclude credentials, GitHub identity, private routes and provider
names. The server may supply aggregate request counts, public model names
and channel statistics alongside token totals.

## 2. Identity

GitHub device flow, reusing the OAuth App already used by the feedback service
(`GITHUB_CLIENT_ID`, device flow enabled, scope `read:user`, no client secret).
The service exchanges the device code, reads `/user` once, derives
`subject = HMAC-SHA256(IDENTITY_PEPPER, github_id)`, discards the GitHub token,
and issues its own opaque session token (32 random bytes, only a SHA-256 hash is
stored).

`subject` is unique. A second login for the same GitHub account resolves to the
same user row. Public output never contains `subject`, `github_id`, login,
avatar or email.

## 3. Consent

Two independent flags, both default `false`:

| Flag | Meaning |
| --- | --- |
| `contribute` | Allow the service to count eligible EAC usage in aggregate statistics. Required for host access to the board, overview and personal rank. |
| `public` | List the user's nickname, rank, tokens, request count, most-used public model, EAC channel and trend when available. Requires `contribute=true` and a valid nickname. |

A user may contribute anonymously (`contribute=true`, `public=false`). Before
consent, the service does not create a `lb_day_total` row for that user, even if
their EAC key is used. Revoking `public` hides the row on the next request; no
cache may serve it longer than 30 seconds. Revoking `contribute` deletes the
user's leaderboard rows and resets `consent_since`. Deleting the account removes
the binding and all rows in the same transaction.

## 4. HTTP API

Base path is deployment-defined, e.g. `https://<host>/leaderboard`.
JSON only. Errors may contain an optional `retryAfter` in seconds.
`{ "error": { "code": "...", "message": "...", "retryAfter": 60 } }`.
Codes: `INVALID`, `UNAUTHORIZED`, `FORBIDDEN`, `CONFLICT`, `RATE_LIMITED`,
`NOT_FOUND`, `UNAVAILABLE`.

### 4.1 Health (repository server)

`GET /health` →
```json
{ "ok": true, "service": "ofm-leaderboard", "version": "1", "schema": 3 }
```

### 4.2 Device login

`POST /v1/auth/device/start` → 200
```json
{
  "deviceCode": "opaque",
  "userCode": "ABCD-1234",
  "verificationUri": "https://github.com/login/device",
  "expiresIn": 900,
  "interval": 5
}
```
`deviceCode` is returned to the host process only; the host must not forward it
to the browser. Limit: 10 starts per IP per hour, 200 live device sessions.

`POST /v1/auth/device/poll` `{ "deviceCode": "..." }` →
- 200 `{ "status": "pending" }`
- 200 `{ "status": "ok", "token": "<opaque session>", "user": { ... } }`
- 200 `{ "status": "expired" }` or `{ "status": "denied" }`

The service respects GitHub's `interval` and `slow_down`. The host enforces
the device's cooldown on HTTP 429 with `retryAfter` or `Retry-After`. Early
local polls return pending with the remaining interval. The session has a
sliding 30-day lifetime. The host persists renewals at most daily after a
successful write. A failed renewal does not change a successful PATCH result.

`POST /v1/auth/logout` (Bearer) → 204, revokes the session.

### 4.3 Profile

`GET /v1/me` (Bearer) → 200
```json
{
  "contribute": false,
  "public": false,
  "nickname": null,
  "createdAt": "2026-12-27T00:00:00.000Z",
  "updatedAt": "2026-12-27T00:00:00.000Z"
}
```

`PATCH /v1/me` (Bearer)
```json
{ "contribute": true, "public": false, "nickname": "night-owl" }
```
All fields optional. `public=true` requires `contribute=true` and a valid
nickname (2–24 Unicode code points, no control characters, `@`, `://`, `www.`,
leading/trailing space or reserved name). Returns the updated profile.

`DELETE /v1/me` (Bearer) → 204. Deletes the user, sessions and every usage row.
The three local deletion routes require the host's random `sessionVersion`
captured when opening the confirmation dialog. Missing or stale versions
return 409 for a signed-in user. A signed-out caller receives 401. This local
guard is never forwarded to the remote API.

### 4.4 Server-side EAC usage

There is no public contribution upload. The EAC gateway creates a dedicated
Sub2API key per consented GitHub user (lazily) and registers the binding over
loopback:

`POST /internal/key-binding` (`X-Internal-Token`, loopback only)
```json
{ "subject": "<HMAC>", "sub2apiKeyId": 42 }
```

`GET /internal/consent?subject=<HMAC>` returns
`{ "contribute": true, "consentSince": "..." }`.

In schema 3, a 60-second sync reads Sub2API `usage_logs` for bound keys, restricted to
`contribute=true` users and `created_at >= consent_since`, groups input/output
tokens by UTC+8 day, and upserts `lb_day_total`. This implementation supplies
token totals only. Optional public fields below describe what the host accepts.

Revoking `contribute` deletes the user's leaderboard day rows and clears
`consent_since`; re-consenting starts a new window. Deleting the user removes
the binding and all leaderboard rows.

### 4.5 Public leaderboard

`GET /v1/leaderboard?period=today|yesterday|week|month|all&kind=users&limit=100` (Bearer)

`limit` is clamped to 1–100. `period` defaults to `today`. Only users are
ranked; `kind=models` or `kind=channels` is rejected.

Only users with both flags enabled are ranked. Example with optional fields
```json
{
  "period": "week",
  "generatedAt": "2026-12-27T08:00:00.000Z",
  "entries": [
    {
      "rank": 1,
      "nickname": "night-owl",
      "tokens": 1234567,
      "requests": 42,
      "topModel": "Model-2",
      "topChannel": "eac",
      "trend": 2
    }
  ]
}
```
The host maps missing or invalid request counts, public models and channels
to `null`. Zero requests remains zero. Only `eac` is a public channel.
An unsafe nickname becomes `null` without changing the user's public flag.
`trend` is `previousRank - currentRank` (positive = moved up), or `null` for
`all` and for entries absent from the previous period. The previous period is
yesterday / previous week / previous month; for `today` it is yesterday.

Tie-break: tokens desc, nickname/name asc, user id asc. Ranking is deterministic.

### 4.6 Ecosystem overview

`GET /v1/overview` (Bearer) →
```json
{
  "generatedAt": "2026-12-27T08:00:00.000Z",
  "today": {
    "tokens": 12345678,
    "publicContributors": 42,
    "anonymousContributors": 31
  },
  "trend7d": [ { "day": "2026-12-21", "tokens": 0 } ],
  "growth30d": [ { "day": "2026-11-28", "contributors": 12, "tokens": 0 } ],
  "modelShare": [ { "name": "Model-2", "tokens": 100, "share": 0.5 } ],
  "channelShare": [ { "name": "eac", "tokens": 200, "share": 1 } ],
  "split": { "input": 100, "output": 200 }
}
```
`growth30d.contributors` is cumulative distinct contributors with any usage up
to and including that day. Optional shares range from 0 to 1 and use only
public names. The host drops unsafe names and returns empty arrays when the
service omits these series. No per-request records are exposed.

### 4.7 Personal rank

`GET /v1/me/rank?period=today|yesterday|week|month|all` (Bearer) →
- `{ "public": false }` when the user is not public, or has no usage in range.
- `{ "public": true, "rank": 137, "tokens": 1234, "requests": 12, "participants": 900 }`

The request count is optional. The host uses only this remote response for
rank and keeps the local usage dashboard separate.

## 5. Time and caching

- All day boundaries are UTC+8, fixed offset, no DST.
- The host sends a Bearer token for the board, overview and personal rank.
  Its local responses are `no-store`. Each restricted read checks contribution.
- The repository's schema 3 server has legacy unauthenticated board and
  overview routes with a 30-second in-process cache. Consent changes and
  account deletion invalidate that cache. The newer service probe returned
  401 on those routes without credentials.

## 6. Storage (repository schema 3)

PostgreSQL 15+. One schema, versioned migrations. Required indexes:

| Table | Key / index |
| --- | --- |
| `lb_user` | unique `subject`; `(contribute, public)` |
| `lb_session` | primary `token_hash`; `user_id`; `expires_at` |
| `lb_device_login` | primary `device_code_hash`; unique `user_code`; `expires_at` |
| `lb_day_total` | primary `(user_id, day)`; index `(day, user_id)`; `revision`; only input/output are used |
| `lb_day_snapshot` | primary `(user_id, day, revision)`; content hash |
| `lb_key_binding` | primary `subject`; unique `sub2api_key_id` |

Leaderboard reads aggregate `lb_day_total`, never rescan raw events. `all`
period reads the same table. A 30-second in-process cache fronts all public
reads; the service runs single-writer or with a shared Postgres and is safe to
run more than one replica because writes are transactional.

Migration `002_token_only.sql` removed the former `lb_day_model` table in this
snapshot. The v2/schema 4 storage implementation is outside this snapshot.

## 7. Deployment contract (schema 3 reference)

- Listener binds `127.0.0.1:4320`.
- Reverse proxy mounts `/leaderboard/` and strips the prefix.
- `GITHUB_CLIENT_ID` is the existing feedback device-flow app.
- `DATABASE_URL`, `READER_URL`, `INTERNAL_TOKEN`, `IDENTITY_PEPPER` (32+
  random bytes), `GITHUB_CLIENT_ID`, `SUB2API_ADMIN_URL`, `SUB2API_DB_URL`,
  `PUBLIC_ORIGIN`, `PORT`, `HOST` come from a 0600 environment file.
- `GET /health` is the unauthenticated health probe.
- Backups: daily `pg_dump` of the leaderboard database, retained 14 days.
- No service secret is written to a repository, log or chat message.
