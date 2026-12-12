# QQ offline coverage (B6)

Status: **TESTED (synthetic)**. No real QQ account, media playback, entitlement,
rate limit or callback reachability was exercised. **REAL-ACCOUNT = NOT_RUN**.
Final focused result: **45 passed, 0 failed** across seven test files. See external
B6 handoff/evidence for revision, command, timestamp and log digest.

Run from the repository worktree (Node 24):

```powershell
node --import ./scripts/lib/offline-preload.mjs --test --test-concurrency=1 packages/local-hub/connectors/tests/*.test.mjs
```

The seven focused files use Node builtins only. Native HTTP/WS simulator binds
`127.0.0.1:0`, never imports a third-party server and closes every socket. API and
WS URLs can be overridden only by a host-supplied test port, never an HTTP DTO.
Tests inject only fake credentials/key leases; none opens the real vault/keychain.

| R7 §8.3 scenario | Offline evidence | Limits |
| --- | --- | --- |
| 1. Socket recovery | protocol: variable Hello/Identify/shard/intents, missed ACK, durable seq, duplicate replay, Resume/Invalid Session/op7; security: exhausted session starts, multi-shard rejection, bounded storm backoff; simulator: native WS heartbeat, token expiry, generation interruption, restart and clean stop | Multi-shard execution is refused honestly; upstream replay retention remains unknown. |
| 2. Webhook integrity | security: fixed Ed25519 oracle, challenge-only, changed raw whitespace, timestamp/key/app/method/path, unsigned/invalid JSON/oversize, stale/replay, durable-accept failure ACK d=1; protocol journal: restart between commit and processing dedups | Unmounted verifier only; no public listener/TLS. Ordinary replay accepted with d=0 without inference. No legacy SDK is included; accept is explicitly awaited, so its fire-and-forget behavior is not copied. |
| 3. Reply accounting | outbound: C2C fifth, group sixth/elevated 50, explicit group author→friend-C2C grant, shared budget/seq over msg_idx, 60min/5min boundaries, ambiguous timeout preserves seq; simulator duplicate rejection, expiry and 429 Retry-After | Elevated grant is per owner-confirmed group. Guild local conservative send caps are product policy, not verified platform counts. |
| 4. Auth/storage | credentials: fake encrypted KV store→status→connect→logout→delete, explicit overwrite, concurrent writes, in-flight cancellation and cold-start grant erasure, absent/failing/malformed store, request bounds/escaping, global rate limits, legacy ref compatibility, journal-key persistence/zeroed leases, no secrets in DTOs/jobs/errors/events/logs; protocol: 200/100016,100007,100001, single-flight expiry+one auth retry, encrypted restart/locked key; simulator: rotation/stop/logout/no late sends | Existing OS-key-provider fallback is host-owned; adapter never implements OS keychain access. Privileged HTTP/session/body parsing fence remains B0-owned. |
| 5. Pairing/access | policy: wrong/expired/replayed code, actor/group swap, approval/revoke, atomic quotas and C2C/group isolation; simulator: unpaired image no download/model, opt-out cancels, reset only own session | 8-character code has bounded attempts and local owner approval; not an independently sufficient credential. |
| 6. Media | outbound/security: PNG CRC/bounded inflation/pixels/MIME/truncation, PCM WAV duration, oversized voice, traversal filename, exact event URL, private IPv4/IPv6 and mixed DNS answers, pinned lookup, redirect/403 rejection, abort/full temporary memory; direct base64 TTL/scope and MD5/SHA1/prefix hash chunk limits; simulator direct and full multipart merge | No SILK codec. JPEG/MP3 structural checks are admission checks; actual decoding is the media engine's responsibility. Inbound file cards/nested cards are not followed or rendered; only one reference identifier is normalized. No disk temp files are created. |
| 7. Policy/cost | policy: concurrent last quota unit, day/person/global reservation, reset retains counters, approved selectors, requireMention, only own mention stripped; contracts: tool_call rejection with no executor; simulator per-chat FIFO, session isolation and no fake reset when the history port is absent | Model ports must retain cancellation and no-tools semantics; no automatic cloud fallback. |
| 8. Media delivery/degraded state | outbound: audit-pending vs accepted, permission no retry, stream final/index/id/seq and 40007; simulator: accepted text survives failed TTS with degraded status | Accepted means QQ HTTP accepted, never playable/delivered. Image/voice badges remain experimental pending owner observation. |
| 9. OneBot | **NOT_IMPLEMENTED / NOT_RUN**; no v11/v12 route/server registered | Explicit follow-up scope. No compatibility claim is made from the QQ tests. |

Additional coverage: B0 explicit factory/routes/snapshot/close, unknown config keys
at host boundary, no constructor network, JSON DTO privacy, journal failure leaves
cursor unchanged, media soft caps image 8MiB/voice 4MiB/video 20MiB, and blocked
proactive fallback. Tests use synthetic fixture constructors independent of the
normalizer, rather than encoding DTOs and decoding them with the same helper.

Protocol references (captured in R7 research evidence, 2026-12-12):

- https://bot.q.qq.com/wiki/develop/api-v2/dev-prepare/event-emit/websocket.html
- https://bot.q.qq.com/wiki/develop/api-v2/dev-prepare/access-token.html
- https://bot.q.qq.com/wiki/develop/api-v2/server-inter/message/overview.html
- https://bot.q.qq.com/wiki/develop/api-v2/autogen/api/v2_users_user_id_upload_prepare.post.html
- https://bot.q.qq.com/wiki/develop/api-v2/autogen/api/v2_users_user_openid_stream_messages.post.html
- https://bot.q.qq.com/wiki/develop/api-v2/dev-prepare/interface-framework/sign.html

No copied implementation code or new dependencies. Protocol field names/constants
come from those public specifications. Signed-URL/media host capture is deliberately
absent until owner authorization; source samples contain no owner data.
