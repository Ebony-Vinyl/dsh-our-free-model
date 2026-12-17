# Native operations and private resources

This is a trusted host service for typed operations. It uses the frozen SDK
`RequestEnvelope`, `OperationHandle`, `OperationResult`, `ResourceRef`, and
`ExecuteEvent`. It does not convert embedding, rerank, decision, image, video,
audio, action, or tool work into chat. Provider-specific input and output fields
remain JSON; each actual provider/endpoint needs an explicit host adapter and
its own business acceptance.

## Host API

```js
import { openOperations } from './index.mjs'

const operations = await openOperations({
  directory: privateOperationDirectory,
  transport: nativeTransport,
  authorize: ({ action, accountRef, kind, jobId }, scope) =>
    hostPolicyAllows(action, accountRef, kind, jobId, scope),
})

const unregister = operations.register({
  packageId,
  providerId,
  version: '1.0.0',
  kinds: ['video'],
  async: true,
  adapter: {
    async create(requestEnvelope, context) {
      // Explicit provider integration; preserve the original upstream job ID.
      return { state: 'running', upstreamJobId, progress: null }
    },
    async get(handle, context) { return providerStatus(context.upstreamJobId, context) },
    async cancel(handle, context) { return providerCancel(context.upstreamJobId, context) },
    async result(handle, context) { return fetchResult(context.upstreamJobId, context) },
  },
})

const hostOptions = { scope: trustedScope, signal, timeoutMs: 30_000 }
const handle = await operations.create(requestEnvelope, hostOptions)
const current = await operations.get(handle.jobId, hostOptions)
for await (const update of operations.watch(handle.jobId, hostOptions)) show(update)
const result = await operations.result(handle.jobId, hostOptions)
await operations.cancel(handle.jobId, hostOptions)
await operations.close()
```

`scope` is host-owned `{ packageIds: string[], permissions: string[],
accountRef?: AccountRef }`. The host authorizer must return literal `true` to
allow an action; an async authorizer is not silently treated as permission.
Package and optional account scope are checked independently before the policy
callback. Actions include `operation.create/get/cancel/result`,
`resource.create/read/remove`. Watch performs authorized get calls. Neither a
worker nor an MCP request may construct or expand the host scope.

`register()` returns an unregister function. Its required fields are package,
provider, exact adapter version, nonempty supported SDK kinds, and
`adapter.create`. `async: true` additionally requires `get` and `cancel`.
Unknown kinds, missing adapters, and absent methods fail explicitly. There is
no generic fallback to a chat endpoint, alternate provider, or alternate account.

Adapter methods receive `(RequestEnvelope | OperationHandle, context)`.
The immutable context contains `signal`, the bound `accountRef`, the current
public handle, private `upstreamJobId`, and `download(spec)`. It is a host-only
port. An adapter returns a patch with only these fields:

```text
state, upstreamJobId?, progress?, expiresAt?, output?, usage?, resources?,
extensions?, error?
```

Every running/queued asynchronous operation must supply an upstream ID, which
can never change. The adapter version and original ID live in the private job
record and are not copied to the public handle. State transitions cannot move
running back to queued or reopen a terminal state. A succeeded patch needs
output or an explicit `adapter.result` method. A pending cancellation remains
running unless the provider adapter confirms cancelled; the host does not claim
that upstream work or billing was reversed.

`get(jobId, { ...hostOptions, refresh: false })` reads the persisted state
without a provider status call. On expiry, get persists and returns `expired`;
result and resource reads refuse expired jobs. `watch()` yields changed public
handles until a terminal state, with a finite polling lifetime. Both watch and
the optional operation `execute()` event facade provide direct `cancel()` and
iterator return that abort a pending adapter read. Cancelling a local watcher
does not assert upstream cancellation; call `operations.cancel()` for that.
The event facade emits SDK progress/resources/terminal results; actual streaming
chat deltas remain the F04 transport's responsibility.

## Persistence and restart

The private directory uses the shared F03 user/SYSTEM Windows DACL (or POSIX
owner/mode checks), verified child directories, and an exclusive recovery guard
before stale-owner inspection. Two recoverers cannot unlink a new live owner.
It has a single-process owner lock, versioned job/resource
records, atomic record replacement, and byte blobs under generated IDs. It
must be a host-controlled directory; it is not an OS sandbox against an actor
who can mutate host files. Arbitrary client paths are never accepted. Symbolic
links in store roots/blob files are refused. A second live owner is rejected;
after a crashed process, a stale owner record can be recovered.
Closing refuses new work, aborts active adapter calls, and waits for every
admitted job write and resource reader before releasing its owner lock.
Concurrent `close()` calls share that same completion; a queued create cannot
start an adapter after shutdown begins.

The full original request, bound package/provider/account, adapter version,
original upstream ID, cancel intent, state, and result survive restart. Adapter
registration with a different version produces `ADAPTER_VERSION_MISMATCH`.
Migration is deliberately explicit: unknown record versions produce
`OPERATION_VERSION_NOT_READY` or `RESOURCE_VERSION_NOT_READY`.

If a process dies while submitting create, restart records
`SUBMISSION_INTERRUPTED` and never silently submits again. The upstream outcome
is ambiguous; a provider integration must reconcile it explicitly. A get/status
timeout leaves the job available for a later explicit status check. No account
refresh, request replay, signed URL, cookie, or credential is persisted by a
resource descriptor.

## Typed result validation

The adapter maps the provider's actual protocol into a typed output while
retaining additional public fields. Validation includes:

| Kind | Output convention and checks |
|---|---|
| embedding | `{vectors:[{index,values:number[]}]}`; unique indices, finite numbers, consistent dimensions, requested dimensions and known batch count |
| rerank | `{results:[{index,score}]}`; unique/in-range document indices, finite descending scores, requested topN bound |
| decision | `{answers:[{id,type,value?,probability?,probabilities?,refusal?}]}`; choice/score/boolean semantics, probability bounds/distribution sum, every requested question retained |
| image/video/audio | Public JSON plus at least one owned host resource; a URL string alone cannot complete a media job |
| chat/responses/messages/action/tool | Public JSON remains the provider's typed output; no synthetic chat conversion |

A single refused decision answer stays in place alongside the other answers.
The host does not estimate token usage or fill missing usage with zero. An
observed usage snapshot must match the bound account. Public output rejects
credential field names and authenticated/query-bearing URLs; trusted adapters
remain responsible for not putting private data into arbitrary free-form text.
Adapter exception text never becomes a public error. Recognized upstream error
categories map to fixed codes; unknown categories become `UPSTREAM_FAILED`.

## Incremental resources

Adapters download through F04, not a second network implementation:

```js
const resource = await context.download({
  plan: binaryPreparedRequest,
  options: trustedTransportOptions,
  mimeType: 'video/mp4',
  expectedSha256, // optional lowercase SHA256 hex
  byteLength,     // optional exact expected decoded length
  expiresAt,     // optional, cannot outlive the job
})
return { state: 'succeeded', output: providerMetadata, resources: [resource] }
```

The F04 plan and options stay private; options' package/account are overwritten
with the job's pinned identity. Bytes are pulled incrementally into a private
temporary file, counted and hashed, then atomically committed. The response MIME
must equal the declared MIME. Failed digest/size/MIME checks, cancellation,
quota failure, or upstream disconnect remove partial bytes. Only owned refs
may be attached to a result. A ref contains a host resource ID, source job,
account, MIME, exact size, SHA256, and expiry; no internal path or signed URL.

```js
const references = await operations.resources.list({ scope })
const response = await operations.resources.read(resourceId, { scope, signal, timeoutMs })
try {
  for await (const chunk of response.body) await destination.write(chunk)
} finally { await response.cancel() }
await operations.resources.remove(resourceId, { scope })
```

Read returns `{resource,body,cancel}`. Resource authorization, source job,
package/account, adapter version, and expiry are checked initially and between
chunks. File size and the complete stream's digest are verified. A consumer
must treat a stream as valid only after clean EOF; corruption interrupts it.
Chunks are at most 64 KiB. Read cancel, timeout, and host close release paused
file streams. Remove is separately authorized, works for expired resources,
closes reads, and frees quota. Expired resources never regain read permission;
recovery requires an explicit provider operation/download that creates a new
resource reference. Abandoned `.part` files are removed on restart.

Defaults are 30 s per operation/read/watch, 100 ms polling, 24 h job TTL,
1 MiB request/output JSON, 64 MiB per decoded resource, 512 MiB stored bytes,
1000 resources, 10000 persisted jobs, and 16 active adapter calls. Finite host
overrides can tighten these. Resource quota reservations are released after
failure. This module does not reclaim job history automatically.

## Verification and acceptance limits

```text
node --test --test-timeout=60000 src/plugin-platform/operations/tests/operations.test.mjs
node scripts/ofm-check.mjs --scope native-operations --fixtures --report-dir .verify/F26-agent/selector
```

The formal test file includes the separate MCP protocol suite. Fixtures use real
loopback F04 HTTP sockets, real F05 worker tools, actual HTTP JSON-RPC clients,
an independent stdio server process/client, and actual restart/crash processes.
They prove host mechanisms, not real media validity or upstream business
behavior. Third-party endpoint inventories, source-specific MCP baselines, and
the Magnific/MiniMax/ComfyUI/Decisions integrations remain downstream acceptance;
none are invented or marked complete here.
