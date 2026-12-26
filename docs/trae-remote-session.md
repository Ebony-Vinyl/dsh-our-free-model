# TRAE remote chat-session transport (opt-in)

## Status

`vendor/channel-pack/src/trae-remote-session.ts` implements the remote SOLO
session flow captured from the TRAE CN desktop client (appVersion 3.4.38) for
GitHub issue #1460 evidence C. It is **opt-in and off by default**. The module
is wired into `TraeAdapter.send()` before the existing agent-v3 branch; the
integration point and its fallback contract are documented below.

Use it to exercise the captured transport:

```text
POST {base}/chat_sessions
  → {code:0,data:{chat_session_id,message_id,...}}
GET  {base}/chat_sessions/{chat_session_id}/events?reply_to_message_id={message_id}
  → text/event-stream
```

The default base is the CN capture
`https://api5-normal.mchost.guru/api/remote/v1`. The desktop client also opens
an `explorer` WebSocket for sandbox/file work; that is deliberately out of
scope.

## Enable

| Variable | Values | Effect |
|---|---|---|
| `DSH_TRAE_REMOTE_SESSION` | `1`, `true`, `yes` (case-insensitive) | Enables the transport. Unset or any other value keeps the existing route. |
| `DSH_TRAE_REMOTE_BASE_URL` | absolute URL | Overrides the CN base. A request-level `baseUrl` also exists for tests/diagnostics. |

`isTraeRemoteSessionEnabled()` is the only environment gate. A disabled
request returns `undefined` without opening a socket.

## Applicability

`isTraeRemoteSessionApplicable()` accepts only:

- at least one message with non-empty text;
- roles `system` / `developer` / `user` / `assistant`;
- message content as a string or `{type:'text',text}` blocks;
- no `tools`, no `toolChoice` other than `none`, no `tool_calls`, no
  `role:'tool'`, no image/tool/reasoning blocks.

Anything else returns `undefined` before the first request. This transport has
no tool loop and no image upload.

## Create-session body

`buildTraeRemoteSessionBody()` emits the captured shape:

```json
{
  "mode": "code",
  "environment_id": "default",
  "initial_message": {
    "chat_session_id": "",
    "content": [],
    "query": "[{\"type\":\"text\",\"data\":{\"content\":\"hi\"}}]",
    "model_name": "<model>",
    "agent_type": "solo_agent_remote",
    "agent_id": "solo_agent_remote",
    "model_selection_strategy": "manual",
    "custom_model": { "config_name": "<config>", "is_custom_model": false },
    "common_params": "{...}"
  },
  "env": "remote",
  "auto_create_project": false,
  "origin": "web"
}
```

The transcript is flattened in message order. System/developer messages are
prefixed `[System]\n`, assistant messages `[Assistant]\n`, and the parts are
joined with a blank line. This mirrors the existing SOLO payload convention for
stateless turns.

### Identity fields

`common_params` is a JSON string. Fields are derived from the stored credential;
unknown values are omitted rather than fabricated:

| Field | Source |
|---|---|
| `user_unique_id` | `credential.uid` |
| `biz_user_id` | `credential.uid` (same stable user id) |
| `region` | `CN` (captured CN transport) |
| `scope` | `marscode-cn` |
| `tenant` | `marscode` |
| `web_id` | omitted; the plugin credential has no web-client id |

`quality`, `app_version`, `is_privacy_mode`, `privacy_mode` and
`solo_chat_mode` are fixed operational values. Callers can override any
identity field with `request.identity` if a future credential exposes more.

The header identity versions are pinned to the captured `3.4.38` / `20261124`
values. They are intentionally not inherited from `trae-product.ts`, whose
values also serve other endpoints and may change independently.

### Headers

Both requests send the same captured CN set:

```text
Authorization: Cloud-IDE-JWT <access_token>
x-ide-token: <access_token>
Content-Type: application/json
Accept: text/event-stream
x-user-region: CN
x-device-id: <15-digit, traeChatDeviceId>
x-machine-id: <64-hex, traeChatMachineId>
x-app-version: 3.4.38
x-ide-version: 3.4.38
x-ide-version-code: 20261124
package-type: stable_cn
x-request-id: req_<uuid>
User-Agent: TraeClient/TTNet
```

`traeChatDeviceId` / `traeChatMachineId` are reused from `trae.ts`; identity
derivation is not duplicated here.

## SSE translation

`translateTraeRemoteSessionStream()` converts the remote event stream back to
the exact SOLO frames `trae-adapter.ts` `consumeSse` already parses:

| Remote event | Emitted SOLO frame |
|---|---|
| `plan_item` with `data.id` + cumulative `data.thought` | `event: output` + `data:{"response":"<new suffix>"}` |
| `token_usage` | `event: token_usage` + the upstream object |
| `done` | `event: done` + the upstream object |
| `error` | `event: error` + `{"code":<upstream>,"message":<upstream>}` |

Plan-item ids are tracked in first-seen order. Each id's `thought` is
cumulative: a longer value replaces the previous one, a shorter value is
ignored. The concatenation of all item thoughts is the full answer; only the
suffix that has not been sent is emitted. This yields each text segment exactly
once even when an item's thought grows across frames.

Unknown events are ignored. An upstream end-of-stream without `done` is not
rewritten into a fake `done`; the adapter's existing truncation handling
applies.

## Fallback and errors

- Disabled, inapplicable, missing token/model → `undefined`, no request.
- Create-session failure or invalid envelope → warning + `undefined`; the
  caller can use its existing route. The warning contains the HTTP status or
  business code, never the token, headers or response body.
- Event-stream connection failure before any frame → warning + `undefined`.
- Once the translated `Response` is returned, transport/upstream failures are
  surfaced as `event: error` frames. The adapter classifies them with the same
  `traeErrorFields` / `consumeSse` path as SOLO streams.

## Bounds and cancellation

| Bound | Default |
|---|---|
| Create-session request | 30 s |
| Event-stream connection | 30 s |
| Total stream lifetime | 300 s |
| Gap between upstream chunks | 60 s |

`request.signal` is honoured during creation, connection and streaming. A
consumer `reader.cancel()` or an external abort aborts the upstream request and
releases the reader. Timeouts are reported as `event: error` frames (`timed
out` / `idle timeout`) so the caller sees a classified stream failure.

## Adapter integration

`TraeAdapter.send()` calls it once `wireMessages`, `options` and the route are
available, before the existing `sendAgentV3` branch:

```ts
const remote = await sendTraeRemoteSession(credential, {
  model: route.meta?.id ?? options.model,
  configName: route.meta?.id,
  messages: wireMessages,
  system: options.system,
  tools: options.tools,
  signal: options.signal,
  fetchImpl: this.fetchImpl,
  logger: this.options.logger,
})
if (remote !== undefined) return { response: remote, maxTokens: 0 }
```

The adapter wraps the passed `fetchImpl` so the create request goes through
`dispatchAttempt` / `reportLedgerAccount` once; the event-stream request reuses
the same wrapped fetch without opening a second health attempt.

Integration notes:

- `undefined` means "fall back"; do not treat it as an error response.
- Pass the adapter's `fetchImpl` so account-ledger / dispatch wrappers still
  see the requests. If the adapter wraps fetches for `reportLedgerAccount` or
  `dispatchAttempt`, wrap this `fetchImpl` the same way `sendAgentV3` does.
- Tool-bearing turns are rejected by the applicability gate, so they continue
  to the existing SOLO/agent-v3 routes.
- `maxTokens: 0` matches the agent-v3 branch: the remote agent owns its own
  budget.
- Position it before `sendAgentV3` so enabling both flags prefers the captured
  remote flow; disabling `DSH_TRAE_REMOTE_SESSION` restores the previous
  behavior exactly.

## Verification

Local HTTP fixture only; no real network:

```powershell
node scripts/trae-remote-session-test.mjs
```

The fixture asserts the POST body and every required header, returns synthetic
`plan_item` / `token_usage` / `done` frames with two cumulative item ids, and
checks the translated deltas contain no duplicates. It also covers error
mapping, abort, consumer cancel, total/idle timeouts, disabled/inapplicable
zero-request behavior, create/stream fallback, and that tokens never reach
logs or request bodies.

## Residual risks

- **No live upstream verification in this change.** Tests use a synthetic
  stream; the real CN gateway may pare down or rename events, or require
  additional fields inside `custom_model` / `common_params`.
- **Identity mapping is approximate.** `biz_user_id` reuses `uid`; `web_id` is
  omitted because the plugin credential has no source for it. If the gateway
  validates either field strictly, session creation will fail closed
  (`undefined` → existing route).
- **Plan-item concatenation is a heuristic.** It matches the reference
  implementation and the captured cumulative shape, but out-of-order or
  non-monotonic item updates could produce odd text. Shorter regressions are
  ignored by design.
- **No `explorer` WebSocket and no tool/image support.** The transport is a
  pure-text chat lane; sandbox/file operations remain on the existing routes.
- **New session per turn.** The whole transcript is sent in `query`; a
  `chat_session_id` is not reused across turns. This is stateless but differs
  from the desktop client's multi-turn session lifecycle.
- **Fixed 3.4.38 constants.** Version/header values are a capture snapshot and
  will need updating when the official client changes.
