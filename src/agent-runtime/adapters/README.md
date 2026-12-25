# Host-private client and Agent bridges

This module supplies mechanisms for a trusted OFM host. It does not install or launch a client, create credentials, or claim that Claude Code, Codex, OpenCode, DSH, standalone, or another upstream product has passed acceptance. Import `index.mjs`; construction performs no network or execution.

## Authority and observability

| Channel | Authority owner | What the bridge can observe |
| --- | --- | --- |
| Candidate Agent RPC | Authenticated F25 host, using its installed package/account/grants | Actual AgentLoop session/turn/tool lineage returned by the host; lifecycle events originate in F05/F12 |
| Trusted native executor | Host supplies F05 tools/events, an immutable scope, and a synchronous authorization callback | Actual session/turn events and before/after events around the tool that this executor really calls |
| MCP client | Authenticated F26 server constructs the scope | MCP requests/results, resources and transport cancellation; this is not proof of native client lifecycle events |
| Model gateway | Existing gateway host | Requests, responses, model tool-call fragments, usage and transport cancellation; native tool/session lifecycle is unavailable |

`gatewayObservability()` returns detached metadata. A model's tool-call text never becomes a synthetic native tool execution. The native bridge gives a function capability directly to trusted executor code; there is no JSON endpoint for emitting or impersonating native events. Host-private factories and checkpoint inputs must not be exposed as untrusted JSON RPC methods.

The runtime, SDK, native tools/hooks/events, AgentLoop, candidate HTTP/RPC and MCP server are existing OFM modules. This task adds adapters and mechanism fixtures. It does not contain copied upstream CLI code, an embedded engine, or a second plugin runtime.

## Candidate Agent bridge

```js
const dispatch = createCandidateHttpPort({
  endpoint: authenticatedHostRpcUrl,
  headers: hostPrivateHeaders,
})
const bridge = createCandidateClientBridge({
  dispatch,
  binding: { packageId, providerId, accountRef, agent: { packageId, id }, revision },
  currentBinding: () => currentHostBinding,
})
const session = await bridge.openSession({ input: { task: 'example' } })
const answer = await bridge.turn({
  ...session,
  message: { role: 'user', content: 'Run this task' },
}, { signal })
await bridge.closeSession(session)
await bridge.close()
```

`binding`, `revision`, endpoint, headers, `dispatch`, and `currentBinding` come from authenticated host state. AccountRef must match the package/provider. `agent` is optional and restricted to that package. `currentBinding` is synchronous; changed or unavailable host state rejects new business work. The frozen binding is retained for terminal cleanup. User JSON cannot supply package, provider, account, scope, permissions, Agent selection, or an arbitrary method through the bridge API.

Methods:

- `status()` returns detached, credential-free local state and actual source of observability.
- `openSession({input?}={}, {signal?,timeoutMs?}?)` returns the actual F25 `{sessionId}`. Concurrent opens reserve the session quota. Successful late replies after local cancellation/close trigger cleanup using the original binding.
- `turn({sessionId,message,parameters?,headers?,system?,timeoutMs?}, {signal?}?)` returns the real host result, including session/turn IDs, assistant message, rounds and tool-call count. Only one turn per session is allowed.
- `transcript({sessionId}, options?)` requests the real remote transcript; it does not fabricate history.
- `await cancel({sessionId}, options?) -> boolean` aborts the local turn immediately, then awaits the F25 `agents.cancel` port, which aborts and awaits actual active work. `CLIENT_REMOTE_CANCEL_REQUIRED` means remote cancellation was not confirmed. A subsequent `closeSession` can still release ownership.
- `closeSession({sessionId}, options?)` aborts local work and calls actual `agents.close`, including after account/package/version revocation. Remote `{closed:true}` is required before forgetting local ownership. Failure retains the session with `cleanupRequired:true`, returns `CLIENT_REMOTE_CLEANUP_REQUIRED`, and supports retry.
- `checkpoint()` returns `{format:'ofm-client-checkpoint/1',binding,sessions}` only while idle. The checkpoint contains account identifiers and must stay in private host storage; no authentication headers, credentials, messages, or executable work are included.
- `detach()` returns that checkpoint and closes only the local adapter. This deliberately leaves the remote sessions for explicit attachment.
- `resume(snapshot, options?)` requires the exact current binding/revision, an empty adapter, and an actual successful transcript query for every remote session before attaching any. It never replays a task. Host restart, revoked scope or changed generation rejects stale sessions. No host/worker persistence or data migration is claimed.
- `close()` is terminal for new work, cancels local requests, and closes owned sessions. Failed cleanup remains retryable.

The trusted dispatch signature is `dispatch({method,packageId,providerId,params},{signal})`. Actual supported Agent methods are `agents.open`, `agents.turn`, `agents.transcript`, `agents.cancel`, and `agents.close`. The HTTP port additionally permits F25 `tools.list` and `tools.call` for host integration; it supplies no user-facing tool scope constructor. It posts bounded JSON to one fixed HTTPS or literal-loopback HTTP URL with redirects refused. Host headers never enter request JSON.

Default bridge deadline is 10s, sessions 64 (maximum 128), JSON 1MiB. A turn's model deadline defaults to the bridge value; its transport gets at most two extra seconds for terminal cleanup, capped at 300s. HTTP port defaults are 15s, 256KiB request, 1MiB response (configurable to 8MiB; Agent JSON still caps at 1MiB). The injected port must honor AbortSignal, be finite, and preserve authenticated endpoint ownership. A port that ignores cancellation can produce a late reply after `close()` resolves; that reply is tracked and cleaned once received, and a failed cleanup remains visible in `status()`.

## Trusted native execution

```js
const native = createNativeClientEvents({ events, tools, scope, authorize })
const session = await native.openSession()
const result = await native.runTurn(session, async ({ tool, signal }) => {
  return tool({ name: 'allowed-package/tool', input: { value: 1 } })
}, { signal })
await native.closeSession(session)
```

`events` and `tools` are actual F05 HostEvents and NativeTools capabilities. `scope` is copied and checked with the existing scope guard; `authorize(scope)` must return literal `true` synchronously from current host state. Neither the executor function nor these capabilities may come from JSON/model output.

`runTurn` supplies a frozen `{tool,signal,sessionId,turnId}` capability. Host-generated IDs link `session-start`, `turn-start`, `tool-before`, the real F05 call, `tool-after`, `turn-end`, and `session-end`. A before hook can amend input or cancel; it cannot replace the tool name. Scope and current authorization are rechecked before real execution. Tools are sequential, with at most 256 attempted calls per turn. An executor that returns before an active tool settles fails with `CLIENT_UNAWAITED_TOOL`; cancellation aborts and drains active tool promises before terminal delivery. A saved tool capability cannot execute after its turn ends.

`cancel({sessionId})` synchronously aborts a turn; await the `runTurn` promise for completion. `closeSession` aborts/awaits active work, attempts terminal delivery using the original scope, and always releases local ownership. Its `{closed:true,terminalDelivered}` result reports hook/event delivery failure honestly. `close()` performs this for all sessions. Terminal events can fail after package revocation or an underlying hook error; no event success is invented. Active tool drain is bounded to two seconds, and terminal hook attempts to one second. Trusted injected tools/events must honor cancellation; the real F05/F02 fixture verifies this contract. Default turn deadline is 10s, session limit 64, payload JSON 1MiB. This adapter has no persistence/replay implementation.

No CLI process is launched. Launching a real client later requires host integration through F24 process ownership, configuration and termination. Adapter shutdown cannot claim to stop a process it never owns or observed.

## MCP HTTP client

```js
const client = createMcpClient({ endpoint: hostMcpUrl, headers: hostPrivateHeaders })
await client.connect()
const tools = await client.listTools()
const result = await client.callTool({ name: tools[0].name, input: {} }, { signal })
const resources = await client.listResources()
const resource = await client.readResource({ uri: resources[0].uri })
await client.close()
```

The client implements the F26 Streamable HTTP JSON response path: initialize, initialized notification, session/version headers, paginated tools/resources, tool calls, opaque OFM resource reads, cancellation notification plus actual HTTP abort, and DELETE session close. Protocol versions are `2025-03-26` and `2024-11-05`. Each JSON response must match JSON-RPC version and request ID; conflicting session headers, unsupported versions, redirects, invalid UTF-8/JSON, ambiguous names, repeated cursors, over-limit bodies and invalid resource payloads fail with fixed client codes. Tool `isError:true` is preserved as an actual tool failure rather than successful execution.

The endpoint and auth headers are host-only. Plain HTTP is permitted only for literal `127.0.0.1` or `[::1]`; URL credentials, query, fragment and redirects are rejected. Browser credentials are omitted. `request` is a trusted Fetch-shaped port; production proxy/TLS integration must be supplied by the host. It must honor AbortSignal and return a finite, streaming Fetch Response.

Per-request defaults: 10s, 8MiB response, 4MiB decoded resource, 32 pages, 4096 total items, 16 concurrent requests. Configured maxima: 128MiB response, 64MiB resource, 256 pages, 65536 items and 64 concurrent requests. Request JSON is capped at 1MiB. Response JSON envelopes, including base64, must fit the response byte quota independently of the decoded resource quota. `readResource` accepts only `ofm-resource://opaque` and returns `{uri,mimeType,bytes:Buffer}`. Pagination is finite and every page has its own request deadline.

`close()` aborts current calls, awaits local request settlement and attempts actual DELETE with at most a two-second deadline. It returns `{closed:true,remoteClosed:boolean}`. Failed deletion retains the private session identity, `status().remoteCleanupRequired === true`, and supports a later `close()` retry. The client remains closed to business work. Reconnection requires a fresh client and explicit negotiation; requests are never automatically replayed.

GET/SSE server notification subscription, SSE POST response parsing, stdio MCP transport, OAuth setup and automatic reconnection are **NOT_IMPLEMENTED**. The advertised Accept header follows the F26 HTTP contract, while unsupported SSE response bodies fail explicitly. `status().notifications` refers to inbound server notifications; cancellation notifications are sent. MCP request/response observation does not supply a native client's session or tool-before/after lifecycle.

## Verification and remaining product acceptance

Run `node --test --test-timeout=60000 --test-reporter=tap src/agent-runtime/adapters/tests/bridges.test.mjs`, or the control-pack fixture selector `node scripts/ofm-check.mjs --scope client-bridges --fixtures --extensions-root ../ofm-extensions`.

The fixture starts the actual F02 worker runtime, F05 tools/hooks/events, F12 AgentLoop, F25 candidate HTTP/RPC, and F26 MCP server on authenticated loopback HTTP. A local model HTTP peer requests a real fixture worker tool and then completes the task from its result. These are real local transport/execution checks using a synthetic package/model/account. Small injected port/protocol peers separately exercise malformed and unavailable-peer contracts. They do not substitute for any upstream product run. Servers, runtime workers and private temporary fixture directories are cleaned after each case.

| Product/integration | Current acceptance |
| --- | --- |
| Local F25 Agent mechanism, native executor capability, F26 MCP HTTP JSON path | Covered by nonempty fixture tests; parent must independently rerun |
| DSH / standalone production adapter wiring and visible real task | NOT_RUN; integration belongs to the candidate host/UI owner |
| Claude Code / Codex / OpenCode launch, config, model selection, tool/session behavior | NOT_RUN; no external CLI installed or executed |
| Other gateway clients' model requests | Gateway metadata only; no upstream product acceptance |
| Native client event plugins and per-product supported versions/migration | NOT_RUN; no claimed product compatibility matrix |
| Packaged Windows/macOS/Linux, proxy/TLS, credentials, real provider and process-tree behavior | NOT_RUN; final candidate acceptance required |

Fixture evidence is stored under `.verify/F13-agent/`; task PASS, production integration, official client attribution and final candidate acceptance belong to the parent reviewer.
