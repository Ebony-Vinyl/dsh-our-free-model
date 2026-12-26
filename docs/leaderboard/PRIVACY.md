# OFM Usage Leaderboard — privacy

## What is collected

Only after the user enables `contribute`, the leaderboard service imports from
the EAC gateway's dedicated Sub2API key:

- UTC+8 day.
- Input token and output token totals for EAC calls.

No client upload exists. The host does not send model, channel, request,
prompt, response or account data.

Only after the user enables `public`:

- The user's chosen nickname.

The service also stores a one-way GitHub subject
(`HMAC-SHA256(pepper, github_id)`), a hashed session token and a hashed device
login record. It does not store the raw GitHub numeric id.

## What is never collected

- Prompt text, model responses, tool arguments or attachments.
- GitHub access/refresh tokens, login, avatar or email.
- API keys, account credentials or local file paths.
- Raw IP addresses in the leaderboard database. Device-start rate limiting uses
  a short-lived in-process counter; it is not persisted as a user record.
- Model/channel/request/failure detail. Those stay in the local usage dashboard
  and are never sent to the leaderboard.
- A browser- or host-submitted token count. The server reads Sub2API usage for
  the user's dedicated EAC key.

## Defaults and revocation

- `contribute` defaults to false.
- `public` defaults to false.
- Public requires contribution and a nickname.
- Setting `public=false` removes the user from the public board immediately;
  the service cache is invalidated in the same request.
- Setting `contribute=false` deletes the user's leaderboard day rows and clears
  `consent_since`; no future Sub2API usage is imported. Re-consenting starts a
  new window and never backfills old usage.
- `DELETE /v1/me` (UI: “删除我的排行榜数据”) removes the service identity,
  sessions and every usage row. Local `stats.json` is not touched.

## Public output

The public board returns rank, nickname, token total and trend. No public
response contains a subject, GitHub id, login, avatar, email, session, request
detail, model, channel or usage row keyed to an anonymous contributor.

## Personal data

The personal panel is computed from the local ledger on the user's machine. It
is available whether or not the user contributes, and viewing it never uploads
anything. The hosted service only returns the user's own public rank.

## Retention and backups

Daily rollups remain until the user deletes the account or revokes
contribution. The deployment keeps 14 daily `pg_dump` backups; backup files are
0600 and are not exposed by the service. A deleted account disappears from the
live database immediately; backups age out on the 14-day schedule and are not
used to restore that account.

## Known boundary

The leaderboard relies on Sub2API's usage ledger and the EAC gateway's
subject→key binding. A compromised server process could mis-attribute a call;
that is a server trust boundary, not a client submission. Clients cannot submit
or inflate token counts.
