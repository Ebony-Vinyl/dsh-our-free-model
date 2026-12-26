# OFM Usage Leaderboard — service contract

Status: implementation contract for the first production cut. The local host is
the only writer; the service is the only public reader.

## 1. Trust boundary

The EAC gateway is the accounting point: it uses a dedicated Sub2API key for each
consented GitHub user, and the leaderboard service reads Sub2API `usage_logs`.
There is no client usage upload. Only input/output token totals are imported,
after `consent_since`, and no model, channel, request, prompt, response or
identity detail enters the leaderboard database.

The service validates shape, day range, monotonic revisions, plausible ceilings
and idempotency. It cannot cryptographically prove that a modified host reports
truthful counts; that is a documented, bounded trust assumption. It never stores
prompts, responses, model output, GitHub tokens, logins, avatars, emails or raw
GitHub numeric ids.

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
| `contribute` | Allow the server to import this user's EAC Sub2API key token totals into the leaderboard. Enables personal rank + aggregate stats. |
| `public` | Include the user's custom nickname in public leaderboards. Requires `contribute=true` and a valid nickname. |

A user may contribute anonymously (`contribute=true`, `public=false`). Before
consent, the service does not create a `lb_day_total` row for that user, even if
their EAC key is used. Revoking `public` hides the row on the next request; no
cache may serve it longer than 30 seconds. Revoking `contribute` deletes the
user's leaderboard rows and resets `consent_since`. Deleting the account removes
the binding and all rows in the same transaction.

## 4. HTTP API

Base path is deployment-defined, e.g. `https://<host>/leaderboard`.
JSON only. Errors: `{ "error": { "code": "...", "message": "..." } }`.
Codes: `INVALID`, `UNAUTHORIZED`, `FORBIDDEN`, `CONFLICT`, `RATE_LIMITED`,
`NOT_FOUND`, `UNAVAILABLE`.

### 4.1 Health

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

The service respects GitHub's `interval` and `slow_down`. Session TTL is 30
days, sliding on use.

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

A 60-second sync reads Sub2API `usage_logs` for bound keys, restricted to
`contribute=true` users and `created_at >= consent_since`, groups input/output
tokens by UTC+8 day, and upserts `lb_day_total`. It never imports models,
channels, requests, prompts, responses, IPs or GitHub identity.

Revoking `contribute` deletes the user's leaderboard day rows and clears
`consent_since`; re-consenting starts a new window. Deleting the user removes
the binding and all leaderboard rows.

### 4.5 Public leaderboard

`GET /v1/leaderboard?period=today|yesterday|week|month|all&limit=100`

`limit` is clamped to 1–100. `period` defaults to `today`. Only users are
ranked; `kind=models` or `kind=channels` is rejected.

Only `contribute=true AND public=true` users are ranked:
```json
{
  "period": "week",
  "generatedAt": "2026-12-27T08:00:00.000Z",
  "entries": [
    {
      "rank": 1,
      "nickname": "night-owl",
      "tokens": 1234567,
      "trend": 2
    }
  ]
}
```
`trend` is `previousRank - currentRank` (positive = moved up), or `null` for
`all` and for entries absent from the previous period. The previous period is
yesterday / previous week / previous month; for `today` it is yesterday.

Tie-break: tokens desc, nickname/name asc, user id asc. Ranking is deterministic.

### 4.6 Ecosystem overview

`GET /v1/overview` →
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
  "split": { "input": 100, "output": 200 }
}
```
`growth30d.contributors` is cumulative distinct contributors with any usage up
to and including that day. No model/channel/request detail is returned.

### 4.7 Personal rank

`GET /v1/me/rank?period=today|yesterday|week|month|all` (Bearer) →
- `{ "public": false }` when the user is not public, or has no usage in range.
- `{ "public": true, "rank": 137, "tokens": 1234, "participants": 900 }`

Personal usage history is computed by the local host from `stats.json`; the
service does not expose a second personal ledger.

## 5. Time and caching

- All day boundaries are UTC+8, fixed offset, no DST.
- Public reads are cacheable: `cache-control: public, max-age=30,
  stale-while-revalidate=60`.
- Authenticated responses are `no-store`.
- Server cache TTL is 30 seconds and is invalidated on consent changes and
  account deletion.

## 6. Storage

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

The former `lb_day_model` table is removed by migration `002_token_only.sql`;
model/channel dimensions are never stored by this service.

## 7. Deployment contract

- Listener binds `127.0.0.1:4320`.
- Reverse proxy mounts `/leaderboard/` and strips the prefix.
- `GITHUB_CLIENT_ID` is the existing feedback device-flow app.
- `DATABASE_URL`, `READER_URL`, `INTERNAL_TOKEN`, `IDENTITY_PEPPER` (32+
  random bytes), `GITHUB_CLIENT_ID`, `SUB2API_ADMIN_URL`, `SUB2API_DB_URL`,
  `PUBLIC_ORIGIN`, `PORT`, `HOST` come from a 0600 environment file.
- `GET /health` is the only unauthenticated probe.
- Backups: daily `pg_dump` of the leaderboard database, retained 14 days.
- No service secret is written to a repository, log or chat message.
