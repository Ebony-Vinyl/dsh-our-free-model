# OFM Usage Leaderboard — privacy

## What participants can see

Both `contribute` and `public` default to false. The host checks sign-in and
contribution before requesting the board, personal rank or overview. “Public”
means visible to other participants. The host does not offer anonymous access
to these views.

- **Contribution only** lets the service count eligible EAC usage from the
  consent window in aggregate statistics. The overview can show token totals,
  input/output split, contributor counts, trends and shares by public model
  and EAC channel. An anonymous contributor has no individual board entry.
- **Public listing** also requires a valid nickname. Other participants may
  see rank, nickname, total tokens, request count, most-used public model,
  channel (`eac`) and rank trend. A nickname you reuse elsewhere may identify you.
- **Personal rank** may include your rank, token total, request count and
  participant count. The leaderboard does not merge local usage history into
  this response. The separate local usage dashboard remains independent.

Some fields may be unavailable. The host drops private model routes, provider
identifiers, credentials and unsafe nicknames from display. Filtering a
nickname leaves the remote public setting unchanged. A hidden nickname does
not imply that you have opted out.

## Data flow

The EAC gateway associates eligible usage with a dedicated server-side key.
The service derives statistics from its usage records. The client has no
usage upload endpoint. It sends device login requests, authenticated reads,
settings you submit (including a nickname even when listing is off), logout
and deletion requests. It sends no local ledger, prompts, responses, tool
arguments, attachments, local account credentials or per-call details to
the leaderboard.

The repository's schema 3 service uses a one-way GitHub subject, hashed
session and device login records, and UTC+8 daily input/output token totals.
The GitHub access token is discarded after the identity lookup. The host
exposes no GitHub ID, email, avatar, private device code, provider route or
session token to the page. A device's user-facing verification code is
shown only for sign-in.

The host stores an encrypted, endpoint-bound session in a private OS user
directory. The device flow and random `sessionVersion` stay in process memory.
The version helps detect a change of account during deletion. It contains no
account identifier and cannot authenticate a request.

## Revocation and retention

- Turn off public listing to hide your row while continuing to contribute.
- Turn off contribution to stop collection and remove your leaderboard
  rollups under the service contract. Renewing consent starts a new window.
- Signing out clears the local session and requests remote revocation.
  If the service is unreachable or the encrypted session cannot be read,
  remote revocation cannot be confirmed.
- Deleting your leaderboard account requests removal of the service identity,
  sessions, binding and usage rows. A stale confirmation is rejected locally.
  Neither logout nor deletion removes the separate local `stats.json`.

The [deployment record](DEPLOYMENT-SERVER.md) documents 14 days of restricted
daily backups for schema 3. Deletion from live tables does not immediately
erase backup copies. The [host contract](LOCAL-API.md) documents the newer
v2/schema 4 service and its optional display fields. The repository snapshot
does not establish that deployment's exact storage, deletion timing, field
availability or backup retention.
