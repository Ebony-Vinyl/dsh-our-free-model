# F05 internal tools, events, pages and Agent loop contract

Status: mechanism implementation for integration review. This is an internal
contract, frozen for F25/F26 consumers; it is not a new public SDK contract.
The mechanism suite uses explicit fixtures with real F02 workers and a real
loopback HTTP model exchange. No external CLI, browser isolation, real upstream,
published artifact or production entrypoint acceptance is claimed here.

## Trust boundary and shared values

The trusted host constructs `scope` from authenticated host state. A request
body, query string, model response or plugin cannot choose its own scope.
Every API that accepts a scope rejects its absence. Its exact shape is:

```js
{
  packageIds: ['installed-package-id'], // unique ManifestV3 IDs, 1..256
  permissions: ['tools.read', 'hooks'], // unique local-ID strings, 0..256
  accountRef: { packageId, providerId, accountId } // optional SDK AccountRef
}
```

Unknown fields, wildcard strings, invalid IDs and duplicate entries are rejected.
An account must belong to an allowed package. An invocation with an account is
restricted to that same package; F02 additionally validates the provider/account
tuple. There is no implicit administrator scope. Tool permissions are descriptor
permissions. Hooks and enhancements require `hooks`; pages, panels and menus
require their respective kind. A page RPC also requires `rpc:<method>`.

Inputs and successful outputs use SDK `JsonValue`: plain JSON, at most 1 MiB
per validated value when serialized as UTF-8. Map, Date, BigInt, undefined,
functions and non-finite numbers are rejected. F05 methods do not expose streams.
An unexpected F02 stream is actively closed before rejecting the result, so it
cannot retain a pending RPC/worker lease. IDs use SDK local-ID syntax.

No code in this directory constructs credentials, performs arbitrary URL fetches
or grants filesystem/network access to a worker. F02 admission, worker/VM boundary,
package hashes, scheduling and account checks still apply.
The F02 VM/worker is a mechanism boundary, not an OS security sandbox.

## NativeTools port

Import `NativeTools` from `src/plugin-platform/tools.mjs` and construct it with
`new NativeTools({ runtime })`, where `runtime` is the F02 `NativeRuntime`.

`list(scope)` is synchronous and returns:

```js
[
  {
    name: 'package-id/tool-id',
    packageId: 'package-id',
    id: 'tool-id',
    version: '1.0.0',
    descriptor: /* SDK ToolDescriptor; inputSchema/outputSchema live here */ {}
  }
]
```

Enumeration does not activate workers. Each list/call reads the live registry
and enabled manifest version. Disable/uninstall removes contributions immediately;
version replacement changes their version. This port has no subscription API;
F26 owns protocol-level list-change detection and notification delivery.

```js
await tools.call({
  name: 'package-id/tool-id',
  input: {},
  scope,
  context: { sessionId, turnId, toolId }, // optional; only these three fields
  signal,                              // optional AbortSignal
  timeoutMs: 5000                       // integer 1..300000
})
// Exactly one of:
// { isError: false, result: <JSON> }
// { isError: true, error: { code, message } }
```

The input schema is checked before execution. JSON and any declared output
schema are checked afterward. Fixed safe errors do not contain plugin exception
text. Cancellation/deadline errors are structured tool failures. The worker call
is `tools[id].call({ input, context }, callContext)`, where F02 supplies
`callContext.accountRef` and its signal. Callers cannot pass credentials through
the context. F26 can directly adapt this port for MCP tool list/call.

## Hooks and host events

`new HookHost({ runtime }).dispatch(event, { scope, signal, timeoutMs, hookNames })`
accepts SDK `HostEvent` and returns `{ event, cancelled, outcomes }`. Optional
`hookNames` contains namespaced `package/id` selections; an empty list selects
none. Both `hooks` and `enhancements` are supported. Higher priority runs first;
ties retain registry contribution order. Each invocation uses
`hooks[id].handle(event, callContext)` or its `enhancements` equivalent.

The internal hook return DTO is exactly `{ payload?: <JSON>, cancel?: boolean }`.
A payload changes only the payload of the next event, retaining lineage. A cancel
request is honored only for a descriptor with `cancellable: true`. `fail-open`
records a fixed safe failure and proceeds; `fail-closed` stops with
`HOOK_FAILED_CLOSED`. External cancellation propagates. `timeoutMs` bounds each
worker invocation. Hook outcomes contain package ID, hook ID and status/code,
without exception text.

`new HostEvents({ hooks, maxRecords: 4096, clock: Date.now })` provides:

```js
await events.emit({
  type, sessionId, turnId, toolId, accountRef, payload
}, { scope, signal, timeoutMs, hookNames })
events.records() // clone of the bounded metadata journal
```

The host creates event UUIDs and integer millisecond timestamps. Optional lineage
fields are included only when present. The journal retains at most `maxRecords`
(1..65536) and contains IDs, type, time and HookHost dispatch status
(`dispatching`, `delivered`, `cancelled`, `failed`), plus a safe failure code.
Payloads, capability tokens and credentials do not enter this journal. Agent
`onEvent` delivery happens after HookHost; journal status alone does not assert
that Agent notification succeeded.

## AgentLoop port and model DTO

Import `AgentLoop` from this directory's `loop.mjs`:

```js
const loop = new AgentLoop({
  tools, events, model, runtime: tools.runtime,
  timeoutMs: 10000, maxRounds: 8, maxToolCalls: 32, maxSessions: 128
})
const { sessionId } = await loop.openSession({
  scope, agent: { packageId, id }, input: null
})
const result = await loop.turn({
  sessionId, message: { role: 'user', content: 'Hello' },
  parameters: {}, headers: {}, system: null, signal, timeoutMs: 10000
})
await loop.closeSession(sessionId)
```

`agent` is optional. If supplied, its SDK `AgentDescriptor` input schema (when declared) and
permissions are checked, tools/hooks are restricted to that package's declared
IDs, and `sessionEvents: true` calls `agents[id].onEvent(event, callContext)` for
the actual events. Handler results must be JSON. The session binds to the
installed Agent content hash and process-local generation; a changed binding
requires explicit migration or a new session.

The trusted `model` adapter owns model protocol, transport, cancellation and
credentials. It receives:

```js
{
  messages, parameters, headers, system,
  tools: /* NativeTools list rows filtered by Agent allowlist */ [],
  context: { sessionId, turnId, round },
  signal
}
```

It returns this exact internal JSON DTO:

```js
{
  message: { role: 'assistant', content: /* required JSON */ '' },
  toolCalls: [{ id: 'call-1', name: 'package/tool', input: {} }],
  usage: {} // optional JSON
}
```

Empty `toolCalls` terminates the turn. Tool batches are fully checked for unknown
tools, duplicate IDs, input JSON and remaining call budget before any tool in
that batch executes. Tools run in model order. Their next-model transcript DTO is:

```js
{
  role: 'tool', toolCallId: 'call-1', name: 'package/tool',
  result: { isError: false, result: /* JSON */ {} }
}
// Structured tool errors use the same NativeTools error result above.
```

The real loop emits `session-start`, then `turn-start`, `messages`, `parameters`,
`headers`, `system`, actual `tool-before`/worker call/`tool-after` pairs, final
`response`, `turn-end`, and eventually `session-end`. All tools in a turn share
its real session/turn IDs; before/after share the tool-call ID. HTTP middleware
cannot produce these events for an unrelated external CLI.

Message/parameter/header/system hooks change the actual model input. Final
response hooks change the returned and stored assistant response; their output
is validated and cannot introduce unexecuted tool calls. Tool-before can change
input or cancel; it cannot change the chosen tool name. Tool-after is a
notification and cannot rewrite the structured execution result. Credential
headers (`Authorization`, `Cookie`, `Proxy-Authorization`, `X-API-Key`) are
rejected before and after header hooks; credentials belong to the trusted adapter.

Concurrent turns, closing or snapshotting a busy session are rejected. A turn
deadline aborts the model/hook/tool waits and waits for the execution to unwind.
On cancellation during a running tool, tool-after is attempted with a fresh
cleanup timeout (up to 1000 ms per invocation), followed by turn-end. Terminal
delivery is best effort if a package is revoked or a terminal hook fails. The
primary outcome is retained. Rounds and total calls also have explicit budgets.

Failure rolls the transcript back to the pre-turn checkpoint. Already used tool
IDs remain reserved, including after restart. Tool side effects are not reversed;
there is no automatic retry or exactly-once claim. The caller must present any
uncertain external side effect and use the tool's business idempotency contract.

`transcript(sessionId)` returns a clone. `snapshot()` produces JSON format
`ofm-agent-session/1`, containing scopes, transcript, Agent content binding and
reserved tool IDs. `restore(snapshot)` requires an empty host and preflights all
sessions before assigning any. Identical Agent bytes restored in a new F02
runtime rebind to its current generation; changed bytes are rejected. Snapshot
storage/authentication, sensitive transcript handling and explicit migrations
belong to the trusted host. This module provides no persistence adapter.

## PageHost and trusted bridge obligations

`new PageHost({ runtime, clock: Date.now, maxViews: 128 })` supports:

- `list(scope)`: live pages/panels/menus contribution rows with namespaced name.
- `open({ packageId, kind: 'pages', id, scope, ttlMs: 60000, assetPaths: [] })`.
- `openMenu({ packageId, id, scope, ...openOptions })`: resolves a menu's page.
- `readResource({ viewId, token, scope, resourcePath })`.
- `rpc({ viewId, token, scope, method, input, signal, timeoutMs: 5000 })`.
- `revoke(viewId)`, `revokePackage(packageId)`, `close()`.

`open` returns `{ viewId, token, expiresAt, packageId, kind, id, entry, headers }`.
Only a token digest is retained. Tokens belong exclusively to the trusted host
bridge: never place one in an HTML asset, page URL, iframe query, log or plugin
message. Browser pages must receive an isolated bridge tied to their own view;
the trusted transport validates the message sender/channel, derives the scope
from host identity and attaches its retained token. A page cannot name arbitrary
package/account/view capabilities. Browser origin, iframe and channel isolation
must be verified by F25 in the actual transport.

Every resource read and RPC checks token, expiry, exact scope/account, current
registry/enabled state, version, manifest bytes, runtime content digest and
generation. Every request re-verifies installed package file hashes and rejects
symbolic links/junctions in package/resource ancestors. Independent revocation is
immediate. RPC revalidates the capability after awaiting execution as well.

Default assets are the declared page entry and declared files beneath its
directory. A root-level page gets only its own entry. `assetPaths` is an explicit
trusted host allowlist of additional declared files, never client input. Reads
return bytes, MIME type and security headers; nothing executes in the host.
Package directories must remain protected against untrusted concurrent writes.

RPC methods must be declared in the page/panel's `rpcMethods` and permitted by
scope; the worker method receives `(input, callContext)`. Input/output are JSON
only. A worker-returned URL stays data and grants no host-fetch authorization.

The fixed CSP is exported as `PAGE_CSP`: default/connect/object/base/form/frame
sources denied; scripts/styles/images/fonts from self only; `sandbox allow-scripts`
without same-origin. Responses also carry no-store, nosniff and no-referrer.
The trusted transport must actually set these headers, map only the allowed
resources and preserve the CSP in the isolated page. This module alone is not
browser security acceptance.

## Reproduce the mechanism check

```powershell
node --test --test-timeout=90000 src/plugin-platform/tests/agent-hooks.test.mjs
```

The outer evidence runner also caps the process at 120 seconds. Fixtures create
temporary hashed packages, real F02 workers and a local ephemeral model HTTP
server. Temporary roots are checked before recursive cleanup. Tests do not use
user credentials, upstream providers or production services. Current command,
rc, count, complete log, source digest and dependency baseline live under
`.verify/F05-agent/`. Parent/F00 owns selector wiring; parent/F25 owns production
integration and independent review. F05 task/business PASS is not asserted here.
