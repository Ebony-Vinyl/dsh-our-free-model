# OFM MCP protocol host

This adapter exposes actual F05 `NativeTools` and authorized F26 resources over
JSON-RPC. It offers an HTTP handler and a stdio host port. It accepts negotiated
protocol versions `2025-03-26` and `2024-11-05`; the specific third-party source
baseline is **NOT_FROZEN** until F00 records it. The HTTP mechanism is the
streamable HTTP POST/GET/DELETE model. Legacy separate HTTP+SSE endpoint
transport is not implemented or advertised as source compatibility.

```js
import { createMcpHost } from './index.mjs'
import { NativeTools } from '../tools.mjs'

const mcp = createMcpHost({
  tools: new NativeTools({ runtime }),
  resources: operations.resources, // optional
  allowedOrigins: ['https://trusted-client.example'],
  authenticate: async request => {
    const identity = await hostAuthenticate(request)
    if (!identity) return null
    return { principal: identity.stableId, scope: hostScopeFor(identity) }
  },
})

httpServer.on('request', (request, response) => mcp.handle(request, response))
await mcp.refresh() // host calls after install/update/disable/uninstall
await mcp.close()
```

`authenticate` runs for every HTTP request, with a deadline, and returns
`{principal:string,scope:{packageIds,permissions,accountRef?}}` or null.
Scopes are built by the trusted host and validated by `NativeTools`. Request
JSON never supplies a scope or account. Client identity or scope changes cannot
reuse an earlier session. Origin is checked against exact host-approved
origins when present; an absent Origin supports CLI clients. An exposed HTTP
listener still belongs to the host's binding/routing/authentication policy.

Stdio is a separate host port with static host authorization:

```js
await mcp.serveStdio({
  input: process.stdin,
  output: process.stdout,
  scope: trustedHostScope,
  principal: 'host-session',
})
```

No module auto-starts or opens a public listener on import. The parent owns
entrypoint/config wiring. Stdout contains newline-delimited protocol frames;
diagnostics belong on stderr. Concurrent calls allow cancellation notifications
to interrupt actual workers. A host should close both MCP and its tool runtime
when the stdio connection ends.

## Protocol behavior

Initialize requires version, client info, and capabilities. The client then
sends `notifications/initialized`; tools/resources cannot execute before this
handshake completes. Unsupported requested versions negotiate to the first
configured supported version. A client must decide whether to continue. No
client capabilities grant OFM permissions.

| Entry | Behavior |
|---|---|
| `initialize`, `notifications/initialized`, `ping` | Explicit session state and protocol negotiation |
| `tools/list` | Fresh F05 registry view, namespaced names, original input schemas, version metadata, signed pagination cursors |
| `tools/call` | Actual `NativeTools.call`, preserving trusted account/context, input/output schema validation, fixed structured tool errors |
| `notifications/cancelled` | Cancels a matching request only in the same session, including streaming resource reads |
| `resources/list` | Authorized SDK ResourceRefs exposed as `ofm-resource://<opaque-id>` |
| `resources/read` | Incremental authorized byte stream encoded into the protocol's blob field |
| change notifications | `notifications/tools/list_changed` and optional resource list change, after host `refresh()`; list also checks the registry |

Tools use `packageId/toolId` names. F05 dynamically removes disabled/uninstalled
tools and rejects subsequent execution. Pagination cursors are HMAC-bound to
the session, list content, and category; a version/list change or cross-session
cursor fails explicitly. Call input cannot include host context/scope keys.
Missing input, schema failure, tool failure, cancellation, and timeout produce
structured protocol/tool errors without plugin exception text.

Only notifications may omit a JSON-RPC ID; a notification shaped like
`tools/call` never runs a tool. Notifications with request IDs are invalid.
Batches, duplicate active IDs, malformed JSON/UTF-8, invalid method/params,
oversized frames, unknown methods, and excess concurrency are rejected.

HTTP POST requires JSON content type and Accept containing both
`application/json` and `text/event-stream`. It checks actual Content-Length and
decoded body size. Initialization returns a random `Mcp-Session-Id`; later
requests require that ID and exact `MCP-Protocol-Version`. GET with SSE Accept
holds the notification channel. DELETE revokes the session and active work.
Authentication/scope/session expiry remain isolated across requests.
Resource or client disconnect closes active work. Backpressure and deadlines
cover resource output, including a consumer that stops reading.

Resources use the actual F26 capability interface, never arbitrary URLs or file
paths. A resources/read response retains authorization/expiry/digest checks and
encodes chunks with a carry of at most two bytes. No whole-resource base64
buffer is built. If integrity, cancellation, expiry, or output lifetime fails
after a JSON response begins, the connection is interrupted rather than
finishing a successful JSON result. A client must wait for complete JSON/EOF.

Defaults: 5 s request/output/auth deadline, 15 min idle session TTL, 50 items per
page, 128 sessions, 16 active calls per session, two notification streams per
session, 1 MiB incoming JSON/frame cap, 64 MiB decoded resource cap, and at most
32 queued change notifications. Configuration can tighten these limits.

## Evidence boundary

The operations selector imports `mcp/tests/mcp.test.mjs`. It uses real HTTP and
stdio JSON-RPC clients, real F05 worker calls across a two-call tool round trip,
real cancel notifications, real pagination/change SSE, and actual F04 resource
bytes over both transports. No direct JS tool call is reported as an MCP
protocol acceptance. Synthetic image/audio bytes validate streaming mechanisms
only; no valid media, real external Agent product, source-specific protocol
baseline, real endpoint count, or real upstream business completion is claimed.
