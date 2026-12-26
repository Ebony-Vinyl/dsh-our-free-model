# OFM Usage Leaderboard — host API

The plugin serves these under `/api/our-free-model/leaderboard/*`; the
standalone service and desktop app serve them under
`/api/management/leaderboard/*`. The two mounts return the same DTOs. Both
renderers call the host, never the central service directly, so the session
token never reaches a browser and CORS is irrelevant.

All responses are JSON. Errors use `{ "error": { "code", "message" } }`.

## Status

`GET /status`
```json
{
  "configured": true,
  "endpoint": "https://64.178.100.105/leaderboard",
  "signedIn": false,
  "user": null,
  "device": null,
  "lastError": null,
  "localOnly": false,
  "source": "eac"
}
```

`user` when signed in:
```json
{ "contribute": false, "public": false, "nickname": null, "createdAt": "...", "updatedAt": "..." }
```

`device` while a device login is pending:
```json
{ "userCode": "ABCD-1234", "verificationUri": "https://github.com/login/device", "expiresAt": 1760000000000, "interval": 5 }
```

`source` is always `eac`: the leaderboard counts server-side EAC/Sub2API token
usage. The host never uploads usage. `lastError` is
`{ "code": "...", "message": "..." }` or null.

## Login

`POST /auth/start` → same `device` object as above. The device code stays in the
host process.

`GET /auth/poll` →
- `{ "status": "pending", "interval": 5 }`
- `{ "status": "ok", "user": { ... } }`
- `{ "status": "expired" }` / `{ "status": "denied" }`

`POST /auth/cancel` → `{ "ok": true }`

`POST /logout` → `{ "ok": true }`; clears the local session but keeps local
usage.

## Consent and data

`POST /consent`
```json
{ "contribute": true, "public": false, "nickname": "night-owl" }
```
Any field may be omitted. Returns `{ "user": { ... } }`. The host forwards this
to the service; a failed remote write is an error and the local cache is not
changed.

`DELETE /data` (or `POST /delete` for the console's POST-only request helper) →
`{ "ok": true }`; deletes the service-side user and all leaderboard rows,
clears the local session. Local `stats.json` is never deleted by this action.

## Public reads

`GET /overview` → the service `GET /v1/overview` DTO, with
`{ "stale": boolean, "fetchedAt": number }` added.

`GET /top?period=today|yesterday|week|month|all` →
the service `GET /v1/leaderboard` DTO, with the same `stale`/`fetchedAt`
additions.

If the service is unreachable, return `503` `LEADERBOARD_UNAVAILABLE` unless a
last-good response exists; then return it with `stale: true`. Never fabricate a
leaderboard.

`GET /me` → merges the **local** personal dashboard with the service EAC rank.
The personal section is never uploaded and may include non-EAC channels; the
public leaderboard counts EAC only:
```json
{
  "public": false,
  "rank": null,
  "participants": null,
  "personal": {
    "asOf": 1760000000000,
    "timeZone": "Asia/Shanghai",
    "trustedDays": true,
    "totals": {
      "today": { "tokens": 0, "requests": 0 },
      "week": { "tokens": 0, "requests": 0 },
      "month": { "tokens": 0, "requests": 0 },
      "all": { "tokens": 0, "requests": 0 }
    },
    "success": { "calls": 0, "failed": 0, "rate": null },
    "topModel": { "name": "...", "tokens": 0, "calls": 0 },
    "topChannel": { "name": "...", "tokens": 0, "calls": 0 },
    "days": [ { "day": "2026-12-27", "tokens": 0, "input": 0, "output": 0, "calls": 0 } ],
    "models": [ { "name": "...", "tokens": 0, "input": 0, "output": 0, "calls": 0, "failed": 0, "share": 0 } ],
    "channels": [ { "name": "...", "tokens": 0, "calls": 0, "share": 0 } ],
    "unknownCalls": 0
  }
}
```

`personal` is computed only from the local ledger, never from the service, and
is available whether or not the user contributes. `days` always has 30 entries,
oldest first, including zero days. `trustedDays` is false when the host had to
fall back to a non-UTC+8 historical bucket; the UI must say the historical
channel/time split is approximate.
