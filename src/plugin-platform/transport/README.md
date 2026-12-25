# Native host transport

This module is a trusted host service. It accepts the frozen SDK
`PreparedRequest` contract and translates upstream responses into SDK
`ExecuteEvent` values. Workers must never receive this service, its private
request methods, a signing adapter, or a credential authority port.

The host must derive package permissions and account scope from its installed
runtime. A worker must not choose `permissions`, `credentialBindings`,
`credentialOrigins`, `network`, `requirements`, or retry safety. Shared host
policy and the credential authority enforce package/channel policy; this module
does not keep a second channel denylist.

## Construction and public events

```js
import { createTransport } from './index.mjs'

const transport = createTransport({
  allowedOrigins: hostNetworkOrigins,
  withCredential: authority.withCredential.bind(authority),
  resolveNetwork: accountRef => networkSettingsFor(accountRef),
  signers: trustedHostSigners,
  timeoutMs: 30_000,
})

const events = transport.execute(preparedRequest, {
  packageId: installedManifest.id,
  permissions: installedManifest.permissions,
  accountRef,
  wire: 'openai-chat',
  signal,
  credentialBindings: [
    { target: 'header', name: 'authorization', secret: 'access', prefix: 'Bearer ' },
  ],
})

for await (const event of events) {
  sendValidatedEventToWorker(event)
}
```

`PreparedRequest` remains `{ requestId, transport, url, method, headers?, body?,
credentialRef?, responseProtocol? }`. It contains no raw credential. The
transport supports `http`, `sse`, and `ndjson` through the event facade, with
`openai-chat`, `openai-responses`, `anthropic-messages`, `gemini`, and `json`
decoders. Complete JSON responses and incremental frames share the same wire
decoders. Each emitted event is validated against the SDK, carries the original
request ID, and has a monotonically increasing sequence starting at zero.

Text, reasoning, tool IDs, tool name/argument fragments, observed usage, and
upstream completion reasons are preserved. Missing usage fields stay unknown
(`null`); no token totals or zeroes are inferred. EOF without an upstream
completion marker fails with `TRUNCATED_STREAM`. The generic `json` wire emits
`progress` and never manufactures a model completion. Multiple model candidates
fail explicitly with `MULTIPLE_CHOICES_NOT_READY`.

`events.cancel()`, caller abort, iterator return, account revocation, timeout,
and `transport.shutdown()` abort active socket work. Return also interrupts an
already pending iterator read. `stats()` exposes active operation count and the
closed state for host lifecycle checks.

## Credentials, signing, and host private requests

The credential authority is called with the explicit `credentialRef` and
optional host `expectedRevision`. The lease stays active until all bytes are
consumed and the authority has completed its revision/state check. A changed,
disabled, removed, or otherwise revoked account interrupts the same request.
The host owns refresh: call `authority.refresh()`, take the returned account
summary's new `credential`, then prepare a new request. An old reference never
silently follows a refresh, and this module does not replay a request on 401.

Bindings select an opaque secret field and inject it into a header, query key,
or JSON body path. Literal authorization/cookie/API-key headers and sensitive
query keys in worker plans are refused. Each redirect builds bindings again;
credential destinations default to the initial origin. Cross-origin use needs
an explicit host `credentialOrigins` grant in addition to both network grants.
Public payloads and `requestJson()` results redact observed secret values;
upstream error text is replaced with fixed error codes.

A host signer is selected by `requirements: { signer: 'adapter-id' }`. It
receives the exact serialized body bytes and a private lease context, and
returns `{ url, method, headers, body }`. Its final URL is authorized again,
its headers are validated, and an HTTPS downgrade is refused. Missing signing
support is `SIGNER_NOT_READY`; adapters are never loaded from a worker plan.

Authentication, model discovery, quota, and resource-sink code can use the same
private layer:

```js
const value = await transport.requestJson(preparedRequest, hostOptions)

const response = await transport.request(binaryPreparedRequest, {
  ...hostOptions,
  maxResponseBytes: 16 * 1024 * 1024,
})
try {
  for await (const bytes of response.body) await hostResourceSink.write(bytes)
  await response.completion
} finally {
  await response.cancel()
}
```

`request()` returns `{ status, headers, route, body, completion, cancel }`.
The body is an async iterator with `cancel()` and `completion`. These headers
and bytes are private upstream data; the host resource service must produce the
SDK resource handle and enforce resource policy before exposing a result. A
raw binary public execution fails with `BINARY_REQUIRES_RESOURCE_SINK`.
`requestJson()` returns bounded, decoded, redacted JSON rather than a response
handle. Host `bodyBytes: Uint8Array` supports exact binary request bodies and
cannot be combined with a JSON body binding.

## Network and lifetime behavior

Every initial URL, redirect, and signer-final URL must be in both
`allowedOrigins` and the installed package's `permissions.network`. URL
userinfo, fragments, caller-controlled host/hop-by-hop headers, unauthorized
origins, TLS downgrade, and invalid network configuration fail before the
forbidden destination is dialed.

Network settings merge host defaults, `resolveNetwork(accountRef)`, and trusted
per-request `network` options, in that order. An explicit proxy (including
`proxy: null`) takes precedence. Otherwise `NO_PROXY`/`no_proxy` applies to
environment/system inheritance; HTTPS uses `HTTPS_PROXY` then HTTP/ALL proxy
settings, while HTTP uses HTTP/ALL proxy settings. An injected `systemProxy`
is the final inherited fallback. No OS/PAC discovery runs inside this module.
`requireProxy` refuses direct routing. A selected but failed proxy never falls
back to a direct connection.

HTTP/HTTPS CONNECT and SOCKS5/SOCKS5h reuse OFM's native tunnel implementation.
Host `resolve: { 'example.test': '127.0.0.1' }` overrides the dial address while
retaining the original Host header, TLS identity, and SNI. TLS always verifies
the peer. `tls.ca` uses Node's explicit CA behavior (a supplied CA list replaces
the default list); optional `tls.pinSha256` verifies the leaf certificate SHA256
hex digest and `tls.spkiSha256` verifies its SHA256 base64 SPKI digest, in
addition to chain and hostname validation. Insecure TLS is refused. Custom
proxy TLS settings fail with `PROXY_TLS_OPTIONS_NOT_READY`.

The deadline includes policy/signing ports, connecting, redirects, retries, and
consumer pauses. Default timeout is 30 seconds. GET has at most two attempts by
default; another method retries only with trusted `retry.idempotent: true`.
Host retry limits are 1–5. Public execution never retries after the first
visible event. Redirects are bounded (default 5, host limit 1–20); 301/302 POST
and 303 method rewriting removes the request body, body bindings, and body
headers before GET. Relative locations resolve against the URL actually sent,
including a signer's URL change.

Socket consumption applies backpressure. Private body chunks are at most
64 KiB; default decoded response, JSON, and frame limits are 64 MiB, 4 MiB,
and 1 MiB respectively. Limits can be tightened by host options. Gzip, deflate,
and Brotli responses count decoded bytes. UTF-8 decoding is fatal and retains
characters split across socket writes; SSE supports CR/LF/CRLF, multiline data,
named events, and comments. No stream is collected in full except bounded JSON.

`capabilities()` reports `websocket: false`; requests fail explicitly with
`WEBSOCKET_NOT_READY`. This is a readiness limitation, not a fallback transport.

## Reproducible mechanism checks

```text
node --test --test-timeout=60000 src/plugin-platform/transport/tests/transport.test.mjs
node scripts/ofm-check.mjs --scope transport --fixtures --report-dir .verify/f04-agent/selector
```

The suite uses real loopback HTTP, TLS, CONNECT, and SOCKS sockets and the real
F03 filesystem credential authority, with synthetic values and a public fixture
certificate. It exercises protocol fragmentation, private bytes, cancellation,
backpressure, finite retry, origin checks, signing, refresh/revocation, routing,
and TLS. It does not assert any real provider/channel behavior or completion of
the parent host's production wiring. The formal selector records these as
fixture evidence.
