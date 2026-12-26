# OFM Usage Leaderboard — test report

Date: 2026-12-27 (Asia/Hong_Kong)

## Hosted service (Hong Kong, 64.178.100.105)

Command: `cd /opt/ofm-leaderboard && ENV_FILE=/opt/ofm-leaderboard/.env npm test`

- 11/11 tests pass, 0 fail (7.0s), isolated Postgres schema per case.
- Covers migration idempotency, device poll timing/pending/slow_down/ok,
  consent_since gating, contribution revocation/deletion, key binding, internal
  auth, token-only public output, `myRank` beyond rank 1000, distinct
  participants, zero-filled 7-day trend, XFF rightmost IP.
- `GET https://64.178.100.105/leaderboard/health` →
  `{"ok":true,"service":"ofm-leaderboard","version":"1","schema":3}`.
- Sub2API capability was verified with a real probe key named `ofm-lb-probe`
  returned 200 `[DONE]`, and `usage_logs` recorded `input_tokens=14,
  output_tokens=206` for that key. Probe key and rows were removed.
- An unconsented subject resolved to `null`; no key/binding was created.
- `/internal/sync` returned `{synced:0,skipped:false}` on the empty production
  library. Production tables are all zero.
- Positive bridge test as the EAC runtime user (`uid 1000`):
  consent subject → `ofm-lb-<subject>` Sub2API key → real `chat/completions`
  200 `[DONE]` → `usage_logs` 14/3 tokens → `/internal/sync` imported only that
  14/3 row → cleanup removed user/binding/usage/key.
- The bridge key store is AES-256-GCM, 0600, owner 1000; the leaderboard env is
  `root:1000 0640` so the gateway user can read only the required config.
- Failure injection as uid 1000 with `LEADERBOARD_URL=http://127.0.0.1:19999`:
  `resolve()` returned `null` with a short `eac-lb` fault log; EAC auth/models
  stayed 200/401 (no 502), then the compose override was removed and normal
  health restored.
- Existing `/feedback/api/health`, `/eac/auth/status`, `/healthz`,
  `/admin/login`, `/opencode2api/healthz` remained 200 after the Caddy change.
- Production tables contain no seeded users or usage. Only expired device-login
  rows from start probes remain.

## Host and UI

| Check | Result |
| --- | --- |
| `node scripts/leaderboard-test.mjs` | 4/4 pass |
| `node scripts/speed-stat-test.mjs` | pass |
| `node scripts/test-all.mjs --only native-product-models` | 47/47 + failover 3/3 |
| `node scripts/test-all.mjs --only native-usage-read-model` | 1/1 |
| `node scripts/test-all.mjs --only account-channel-model` | 9/9 |
| `node scripts/test-all.mjs --only account-channel-routing` | 23/23 |
| `node scripts/standalone-management-test.mjs` | 28/28 |
| `node scripts/standalone-frontend-test.mjs` | pass |
| `npm --prefix packages/standalone run typecheck` | pass |
| `node scripts/build-client.mjs --check` | 42 fragments, current |
| `node scripts/client-lint.mjs` | OK |
| `npm run build:standalone-ui` + `--check` | 67 assets, current |
| `node scripts/architecture-governance-test.mjs` | 20/20 |

## Live smoke

- Local host reached the private-CA service with the same pinned root as the
  feedback collector.
- `GET /v1/overview` returned seven zero-filled days; Top 100 returned an empty
  token-only list while the production DB was empty.
- `POST /v1/auth/device/start` returned a real GitHub user code. Polling before
  the interval returned `pending` without calling GitHub.
- Standalone page rendered in Edge at 1440×1100 with light theme and an empty
  board; a plugin harness rendered the same page with host tokens.

## Real GitHub authorization

- A human completed the device-flow authorization on 2026-12-26 at
  `17:55:30Z`. The host poll returned `status: ok` and the profile
  `{ contribute:false, public:false, nickname:null }`; the GitHub access token
  was discarded after `/user`.
- The test user, session, device-login rows and all usage/binding tables were
  then deleted. Production counts are all zero, and `/v1/overview` returns
  today tokens/contributors = 0 with an empty users board.
- The GitHub OAuth App authorization itself lives on the GitHub account; the
  service stores no token. It can be revoked from GitHub Settings →
  Applications if desired.

## Remaining real-world verification

- The production library is intentionally empty; the first real opted-in user
  will create the first key and usage row. The same chain was exercised with a
  temporary subject and a real Sub2API call, then removed.
