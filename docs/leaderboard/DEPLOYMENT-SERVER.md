# OFM Usage Leaderboard — server deployment

Base URL: `https://64.178.100.105/leaderboard`
Health: `GET https://64.178.100.105/leaderboard/health`
Contract: `docs/leaderboard/CONTRACT.md` (schema 3)

## Server layout

- Service source: `/opt/ofm-leaderboard/` (copied from `server/leaderboard/`)
- Environment: `/opt/ofm-leaderboard/.env` (0600, contains `DATABASE_URL`,
  `TEST_DATABASE_URL`, `READER_URL`, `INTERNAL_TOKEN`, `IDENTITY_PEPPER`,
  `GITHUB_CLIENT_ID`, `SUB2API_ADMIN_URL`, `SUB2API_DB_URL`, `PUBLIC_ORIGIN`,
  `HOST`, `PORT`)
- systemd unit: `ofm-leaderboard.service` (enabled, `Restart=always`, `RestartSec=2`)
- Logs: `journalctl -u ofm-leaderboard -f`
- Listener: `127.0.0.1:4320`
- Caddy snippet: `/root/ofm-edge-data/Caddyfile` inside `(ofm_apps)`:

```caddyfile
handle_path /leaderboard/* {
    reverse_proxy 127.0.0.1:4320
}
```

Backup of the previous Caddyfile: `/root/ofm-edge-data/Caddyfile.bak-leaderboard-20261227`.

## Database

- Database: `ofm_leaderboard`
- Role: `ofm_leaderboard` (password only in `/opt/ofm-leaderboard/.env`)
- Host: `127.0.0.1:5433` (loopback port added to the existing `ofm-rebuild-postgres-1` container; no existing database or volume changed)
- Test database: `ofm_leaderboard_test`
- Migrations: `/opt/ofm-leaderboard/migrations/001_init.sql`,
  `002_token_only.sql`, `003_sub2api_sync.sql`; run with
  `ENV_FILE=/opt/ofm-leaderboard/.env node /opt/ofm-leaderboard/src/migrate.js`
  (idempotent)
- Read-only role: `ofm_lb_reader` (SELECT on Sub2API `usage_logs`/`api_keys`);
  credentials only in `.env`.

## Backups

- Script: `/opt/ofm-leaderboard/backup.sh` (0700), uses `pg_dump` inside `ofm-rebuild-postgres-1`, gzip only, 0600 output
- Directory: `/opt/ofm-leaderboard-backups/ofm_leaderboard-<UTC timestamp>.sql.gz`
- cron: `/etc/cron.d/ofm-leaderboard-backup`, daily `15 3 * * *`, retention 14 days
- Manual: `/opt/ofm-leaderboard/backup.sh`

## Tests

```bash
cd /opt/ofm-leaderboard
ENV_FILE=/opt/ofm-leaderboard/.env npm test
```

Tests run in an isolated `lb_test` schema inside `ofm_leaderboard_test`, dropped
after each case. Production tables stay empty until a real consented EAC user
has usage under a dedicated Sub2API key.

## Operational notes

- Public reads use a 30s in-process cache and `cache-control: public, max-age=30, stale-while-revalidate=60`.
- Consent updates and account deletion invalidate the cache immediately.
- GitHub device flow reuses the feedback OAuth App (`GITHUB_CLIENT_ID`), scope `read:user`; GitHub tokens are discarded after reading `/user`.
- `lb-bridge.mjs` runs in the EAC gateway, lazily creates one Sub2API key per
  consented GitHub user, encrypts key material at `/opt/ofm-eac-rebuild/data/lb-keys.enc`
  (0600), and registers `subject → key id` over loopback.
- The service syncs Sub2API `usage_logs` every 60 seconds, only for
  `contribute=true` bindings and only at/after `consent_since`; it stores
  input/output token totals only.
- The public API has no contribution upload. Internal endpoints require
  `X-Internal-Token` and listen only on loopback.
- No secret is stored in git, logs or chat messages.
