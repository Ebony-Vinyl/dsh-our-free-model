# QQ official connector (experimental)

**REAL-ACCOUNT = NOT_RUN.** Source and offline synthetic tests exist. QQ text,
image display, playable voice, streaming entitlement and guild scopes remain
experimental. A green gateway connection does not establish pairing, local model
readiness or actual QQ delivery. OneBot/relay/public webhook are not enabled.

The backend entry is `packages/local-hub/connectors/index.mjs`:
`createConnectorsModule(ctx, options = ctx.connectors ?? {})`. B0 imports the
factory explicitly into its one registry. The adapter lives in the standalone
process; there is no additional listener. B7 consumes the management DTOs declared
in `connectors/qq/ui-dto.d.ts`, the common jobs API and the existing session fence.

## Private host ports

| Port | Contract |
| --- | --- |
| `ctx.secrets.set(key, value) / get(key) / delete(key)` | Required encrypted host KV for credential onboarding. Values are strings; get returns string or null. The connector never falls back to a plaintext file. Missing/locked/failing store returns `LH_NOT_READY`. |
| `secrets.withCredential(ref, async ({appId,clientSecret}) => result)` | Scoped host-authority lease. Only public config stores a credentialRef; no AppSecret/token enters status/events/logs. |
| `secrets.withStateKey(instanceId, async (Uint8Array32) => result)` | Optional legacy stable AES-256-GCM key lease. When absent, the adapter stores a random stable journal key inside `ctx.secrets`, wipes leased bytes, and still uses the existing encrypted journal. Locked/missing storage fails closed; no parallel vault/key file or OS-keychain access. |
| `secrets.remove(ref)` | Legacy host references may supply credential removal. Hub-owned credentials always use the required encrypted KV delete port. |
| `modelPort.chat(request) -> AsyncIterable` | Request contains modelId/sessionId/messages with text or host-authorized image input, tools=[], toolChoice=none, allowTools=false, memoryScope=conversation, signal, maxOutputTokens. Yield strings or `{type:'text'|'text-delta',text|delta}`. Tool outputs are rejected; no agent loop/tool executor is reachable. |
| `modelPort.reset(sessionId)` | Required to promise `/reset` deletes common model history. IDs include bot/scene/chat/actor/thread before hashing. |
| `visionInput({bytes,mime,width,height,signal})` | Optional common local vision admission. URLs never pass to a cloud model implicitly. |
| `asrPort.transcribe({bytes,mime,durationSeconds,signal,hint}) -> {text}` | Optional local ASR. Platform asr_refer_text is a hint only; voice_wav_url bytes are the input. |
| `ttsPort.synthesize({text,profileId,signal,maxDurationSeconds:30}) -> {bytes,mime}` | Optional common TTS. WAV/MP3 only; no codec subprocess/SILK dependency. |
| `ctx.network.fetch` | Required host-policy fetch to api.bot.qq.com. No unrestricted global fetch fallback. |
| `requestPinned(url,{method?,body?,signal,maxBytes})` | Optional host restricted media capability. Builtin `pinnedHttps` implements fresh DNS, all-address checks, address-pinned socket and zero redirects; host can explicitly enable it with `ctx.network.allowPinnedMedia=true`. |

`ctx.jobs.run/wait/cancel`, events, dataDir, clock and signal follow B0 contracts.
Missing required ports show `NOT_READY`; optional media shows `MEDIA_UNAVAILABLE`.
Host model/media callbacks must honor AbortSignal. No shell/child process/eval is
used by this connector. Filesystem activity is restricted to encrypted connector
state using OFM's existing safe directory/atomic-write/lock helpers.

Credential key `connectors.qq.official.credentials.v1` contains one JSON string
`{appId,clientSecret,updatedAt}` inside the injected encrypted store. The private
fallback journal key is `connectors.qq.official.journal.v1`; it remains stable
after Logout so the already-cleared encrypted journal can be opened on reconnect.
`secrets` above means the existing `ctx.connectors.secrets` legacy leases; when
absent the same optional leases may be supplied directly by `ctx.secrets`.

## Owner configuration

Start body fields: credentialRef, defaultModelId, approvedModelIds (required);
voiceProfileIds, allowOpenids, allowGroupOpenids, allowGroupMembers,
elevatedGroupOpenids, groupAllMessages, guildDm, streaming, mediaHosts, uploadHosts,
quotas (optional). `id` is fixed by the host, API/token/gateway origins cannot be
configured by a browser/IM actor. Elevated groups must also be explicitly allowed
and independently confirmed as entitled to 50 replies; all others have five.

The wizard can use GET credentials to display only `configured`, a masked AppID
and an ISO timestamp, then POST connect with the same policy/model fields as
Start and no credentialRef. Credential entry submits once to POST credentials;
the request contains the secret, but every response/job/event remains public.
The wizard must discard the entry value after submission and must not cache,
echo, log or prefill it. There is no credential readback endpoint.

Default policy: C2C pairing, explicit group grants, @ required, group all-message
collection off, no proactive fallback, no tools/filesystem, 100 requests/chat/day,
500/channel/day, 10 image inputs/chat/day, 1200 voice seconds/chat/day; timezone UTC.
Each voice input reserves the maximum 120 seconds before download. One running
generation per actor/conversation, two per bot; durable pending bound 20, inbox
dedup bound 512, outbox bound 4096. Limits are OFM policy and can be lowered/raised
within validation bounds. `/reset` does not reset cost/abuse counters.

Per incoming message C2C permits four sends in 60 minutes, group five in 60 minutes;
guild reply deadline is five minutes. Guild local conservative caps of five channel
sends/two DM sends are OFM defaults, not verified Tencent limits. One answer + an
optional voice share this budget. No expired passive response becomes proactive.
HTTP 429/semantic 100001/50002 retry within deadline using bounded Retry-After;
permission/rejection/expired actions do not retry. Ambiguous timeout retains its
original msg_seq; an explicit retry uses that same seq and can remain unknown.

Pairing flow: observe one bounded unpaired event → owner issues an 8-character
single-use code bound to that exact bot/scene/chat/actor → `/pair CODE` in that
conversation → owner approves fingerprint locally. Five attempts per five minutes;
code expiry five minutes. Matching a short code alone never grants access. Groups
and C2C receive independent grants; no QQ numbers are inferred from string OpenIDs.

Commands: `/help`, `/model [owner-approved-id]`, `/voice [off|approved-profile-id]`,
`/reset`, `/stop`, `/whoami`, `/pair CODE`. No arbitrary URL/model installation,
reference audio path, execution or desktop configuration command exists. Each group
actor has a separate session. No passive group content goes into global memory.

## Management API

Prefix `/api/management/local-hub`; existing privileged same-origin cookie required.

| Method/suffix | Body | Result |
| --- | --- | --- |
| GET `/connectors/qq/status` | none | `{channel:QqStatus,observed:QqObservedConversation[]}`; hashed identifiers only |
| POST `/connectors/qq/credentials` | `{appId,clientSecret,confirmOverwrite?:boolean}` | Exactly `{configured:true,appIdMasked}`; existing record requires `confirmOverwrite:true` or HTTP 409 `LH_INVALID_INPUT` |
| GET `/connectors/qq/credentials` | none | `{configured:boolean,appIdMasked?,updatedAt?}`; absent record is `{configured:false}` |
| DELETE `/connectors/qq/credentials` | `{}` | `{configured:false}` after stopping bot, clearing grants/cache/session and deleting encrypted credential |
| POST `/connectors/qq/start` | QqStartRequest | `{job:Job}`; wait for job and READY, then verify real message separately |
| POST `/connectors/qq/connect` | QqConnectRequest (Start without credentialRef) | `{job:Job}`; stored credential resolved internally; never returns a token/credential |
| POST `/connectors/qq/stop` | `{}` | `{job:Job}`; cancellation/socket/timers settled before success |
| POST `/connectors/qq/test-message` | `{inboundRef,text}` (≤1000 chars) | `{job:Job}` with accepted/audit-pending receipt; only approved live passive target |
| POST `/connectors/qq/pairing-code` | `{inboundRef}` | `{code,expiresAt,conversationFingerprint}`; show once, never persist browser-local |
| POST `/connectors/qq/pairing-approve` | `{approvalId}` | `{approved:true,approvalId}` |
| POST `/connectors/qq/pairing-revoke` | `{approvalId}` | `{revoked:true}` and immediate abort/sending block |
| POST `/connectors/qq/logout` | `{}` | `{job:Job}`; clears encrypted inbox/outbox/grants/cache and deletes stored credential, even before first Start |

Credential POST is bounded to 8192 bytes, AppID to 4–64 ASCII letters/digits/_/-,
and clientSecret to 1–4096 visible ASCII characters. Writes/deletes share five
attempts per minute per hub instance; Connect has five per minute; status reads
have 60 per minute. These bounded buckets do not key on submitted AppIDs/IPs.
Limits include failed attempts. Every route uses the existing privileged fence.
DELETE requires the same JSON `{}` body as other management mutations.

Writes and lifecycle jobs are serialized with at most eight waiting/active
operations; delete, logout, stop and confirmed rotation abort queued/in-flight
starts first. Rotation/deletion clear persisted grants even before the first
Start after a process restart, so a new bot cannot inherit an old bot's grants.
The host must implement atomic encrypted writes and honor cancellation in all
network/model ports. The B0/B7 integration remains pending; no credentials are
automatically used on construction.

Unknown body keys rejected. Public errors map to
fixed LH codes; status reason is fixed human-readable text. Raw callbacks, signed
URL queries, model text and credentials never enter logs/SSE. Audit contains only
hashed instance/event, scene, outcome, fixed code and bounded metrics.

## Persistence, media and recovery

Encrypted AES-GCM state resides under `<dataDir>/connector-state/<instance-hash>`.
Inbox acceptance and gateway seq commit are one atomic transaction. Duplicate keys
include bot/scene/conversation/message/msg_idx. Per-original-message sequence and
budget are shared across msg_idx variants. Bounded 24-hour dedup retention; expired
completed payload parts are cleared. A crash after a job is claimed marks that job
interrupted rather than rerunning an ambiguous inference; the user sends a new
message. Pending accepted jobs can resume. Durable sender retries never fabricate
success. Stop cancels owned work and closes socket/timers, preserving grants; Logout
removes them. Secret rotation calls Stop before new token/session work.

Direct uploads use base64 only ≤5MiB and `srv_send_msg=false`. Larger outputs use
QQ's prepare → bounded-concurrency PUT → part_finish → files merge with MD5/SHA1
and MD5 of exactly the first 10002432 bytes. Cache scoped to bot+scene+recipient+
digest and bounded by TTL (24h maximum even for ttl=0). Default caps: image 8MiB,
voice 4MiB, video 20MiB, file 8MiB. PNG/JPEG and WAV/MP3 are conservative formats;
guild image/voice uploads disabled until verified. Stream is C2C only, experimental,
index from zero, stable seq/stream ID and final state 10; 40007 surfaces as failure.

Inbound downloads happen after authorization and quota reservation, require an
exact event URL and explicitly approved host, pin public IPs and reject redirects,
private/loopback/link-local/mapped IPv6, MIME mismatch and byte/pixel/duration excess.
PNG CRC/decompression and PCM/MP3 framing checks are bounded; actual decoding stays
in the selected media engine. No attachment/Ark HTML is rendered, no arbitrary URL
is fetched, no input path is read. Media is memory-only with a 32MiB reservation
budget, no plaintext temp media files. See connector NETWORK_HOSTS.md for host
approval details; actual production CDN set is not yet known.

QQ sees platform content. Local inference stays local; explicitly chosen cloud
ASR/VLM/TTS would send content to that configured service. Platform WAV/ASR fields
already involve Tencent processing. Deleting OFM sessions does not delete QQ's
copies. An accepted upload/file card does not prove a playable voice bar.

## Owner one-time real-account checklist (R7 §8.4)

All below **NOT_RUN**. Run from the integrated packaged OFM entry, never a toy bot.

1. Create/select dedicated bot in current q.qq.com console; note identity/scope,
   choose WS and submit AppID/AppSecret through the privileged credential entry.
2. Confirm token/bot identity/READY and direct home-NAT with empty IP allowlist;
   any restrictive allowlist remains owner-controlled. No VPS is required by default.
3. Pair owner; unpaired second person sends text/image/voice and triggers no model
   or download; explicitly approve and revoke test identities.
4. C2C nonce → real local model → accepted QQ reply → owner confirms display; save
   masked event hash, model/version/timings and revision-bound evidence.
5. Incoming label PNG → real vision; outgoing PNG displays as an image. Verify both
   direct and chunked flows; capture exact QQ CDN/COS hosts for explicit approval.
6. Voice nonce → voice_wav_url → real ASR; synthetic TTS WAV/MP3 → real playable QQ
   voice bar. Record duration/codec/stage latency. SILK remains unsupported.
7. Owner test group: @ works, chatter and wrong-bot mention ignored, forbidden
   group/member denied, opt-out/removal stops; full-message opt-in remains separate.
8. Optional guild/DM: request entitled intent only; verify actual scene route;
   C2C success does not enable a guild badge.
9. Sleep/network/restart queued work, reconnect/resume/dedup; rotate/disable/logout
   and inspect for orphan requests, sockets, timers or state.
10. One bounded passive-count/expiry check in dedicated chat. Use simulator for 429;
    no live flood/load test against public groups.
11. If stream enabled, confirm actual C2C display/finalization and budget accounting;
    verify text+image+voice chosen defaults and visible audit rejection.
12. Optional future relay requires separately authorized trusted TLS host/egress and
    isolation. No relay is implemented/enabled by this module.
13. Optional future public webhook requires valid TLS/domain/subscriptions and real
    Tencent challenge/event. Only unmounted offline verifier exists now.
14. Delete local test history/media, revoke grants, restart to prove access remains
    revoked; inspect redacted diagnostics and save per-capability verdict+SHA256.

NEED_FROM_OWNER: dedicated bot/private credential import, administrator QQ access,
approved test person/group, intended service scope and real display/playback
confirmation. No owner credential was read or account contacted by B6.
