# OFM Market Statistics Service

This is an independent, small HTTP service for public marketplace counts and
anonymous installation-level likes. Its handler is exported so deployment can
mount it behind a TLS reverse proxy. The standalone management API and market
cards consume the client adapter; the external service itself is not deployed
by this change. Until a candidate endpoint is configured, clients return
explicit unknown values.

## Data contract

`knownItems` is the service's catalog allowlist, supplied from the reviewed
market catalog at deployment. An ID outside that list returns `known: false`
and null counts. A configured item with no events has known zero counts. The
service does not invent recommendation or update dates and does not import
Magpie user metrics; those fields remain `null` until there is an authoritative,
timestamped source.

Public read routes are `GET /health`, `GET /v1/items/:id`, and
`GET /v1/stats?ids=id1,id2`. Authenticated writes use a server-signed anonymous
installation credential created at `POST /v1/actors`, and `POST
/v1/items/:id/like`, `/unlike`, or `/signals`. `signals` currently accepts the
`download` and `use` event kinds. Every write carries an `idempotency-key`;
the body may carry a separate `eventId`. Events are unique per actor, and a
different operation that reuses an event or idempotency key is rejected.

The host stores a random install actor ID and signed credential in its private
data directory. Windows share this file, and first-time identity creation is
serialized with an exclusive lock. Clearing the OFM data directory creates a
new anonymous actor. The server stores only a SHA-256 pseudonym, never the raw
installation ID. Credentials expire after 90 days and are renewed for the
same actor. The HMAC signing secret must remain stable across service restarts.

## Local run

Use Node `^22.19.0 || >=24.0.0`. Generate a strong secret outside the repository
and supply it through the environment. Do not put it in a checked-in file.

```powershell
$env:OFM_MARKET_STATS_SECRET = node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
$env:OFM_MARKET_STATS_ITEMS = 'zcode,raccoon,autoclaw'
$env:OFM_MARKET_STATS_DATA = 'D:\ofm-market-stats-data'
$env:OFM_MARKET_STATS_HOST = '127.0.0.1'
npm --prefix packages/market-service start
```

For a deployed endpoint, terminate TLS at a trusted proxy, keep the node
listener private, set exact browser origins in `OFM_MARKET_STATS_ORIGINS`,
and pass only trusted catalog IDs in `OFM_MARKET_STATS_ITEMS`. The service
uses the socket peer address for actor issuance throttling; a proxy must not
forward client-controlled address headers as trusted metadata. Configure
backups and monitoring on the private data directory before enabling writes.

The standalone host reads the optional public endpoint from
`OFM_MARKET_STATS_ENDPOINT` and stores its anonymous actor under its private
data directory. `GET /api/management/plugins` includes timestamped statistics;
management-session writes go through `POST
/api/management/plugins/market-stats/like` and `/unlike`. Successful market
installs submit a download signal after activation. Local plugin/provider
runtime remains available when no endpoint is configured or the service is
offline, and counts remain explicitly unknown in that state.

## Persistence, migration and recovery

The current local backend writes `state.json` via an exclusive writer lock,
fsynced staging file and atomic rename; after each committed rename it copies
the current valid state to `state.json.bak`. A startup can restore the last
complete backup when the primary JSON is corrupt. The schema is versioned in
the file (`ofm-market-stats/1`); the v0-to-v1 migration preserves a
`state.json.v0.bak` before rewriting. The writer lock enforces a single active
service process for a data directory. Do not place this file backend on a
network filesystem or run multiple service replicas against it.

For backup, stop the service cleanly and copy `state.json`, `state.json.bak`,
and `state.json.v0.bak` if present. To restore, stop the service, restore the
latest complete files together, verify filesystem ownership and start the
service. Keep the HMAC secret in the deployment secret store; restoring data
without the matching secret requires clients to obtain new credentials for
their existing local actor IDs, which the `/v1/actors` route supports.

This file backend is an initial single-writer deployment option. Horizontal
replicas and larger event retention require a transactional shared database;
the HTTP contract and service API are separated from storage so that adapter
can be replaced without changing the client contract. The event ledger has a
bounded size and fails closed at its limit rather than deleting idempotency
records and allowing an old retry to count twice.
