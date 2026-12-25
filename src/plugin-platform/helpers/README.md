# Trusted helper manager

This is a host-owned mechanism for installing locked bytes and running an explicitly
authorized native helper. Registration and `plan()` do not prepare or execute the
helper. The implementation has no Magpie dependency, PATH discovery, package
manager, archive installer, or built-in download fallback. A missing artifact
source, runtime, auth port, or platform mechanism remains `NOT_READY`.

The tested executable is a verified copy of the local Node binary and an OFM-owned
fixture script. This is evidence for the manager, filesystem, RPC, and Windows
process ownership mechanisms. It is not a browser login, provider CLI integration,
WASM engine, Bun installation, or final packaged-product acceptance result.

## Host interface

```js
import { openHelperManager } from './index.mjs'

const manager = await openHelperManager({
  directory: absolutePrivateDirectory,
  lock: hostReviewedLock,
  policy: (scope, action) => { assertIdentityAllowed(scope, action); return true },
  authorize: (scope, disclosure) => hasApprovedHelperGrant(scope, disclosure),
  artifactSource: async ({ dependency, artifact, signal }) => lockedBytes,
  authPort: async boundContext => sanitizedAuthResult,
})

manager.plan({ id, version, sha256 })
await manager.prepare({ id, version, sha256 }, { signal, timeoutMs, onProgress })
const handle = await manager.start({
  dependency: { id, version, sha256 },
  packageId,
  providerId, // needed for authentication before an account exists
  accountRef, // optional; must match packageId and any explicit providerId
  sessionId,
  permissions: { helpers: [id], storage: true, network: approvedOrigins },
}, { signal, readyTimeoutMs, lifetimeMs })
await handle.call('lockedMethod', input, { signal, timeoutMs })
await handle.stop()
await manager.uninstall({ id, version, sha256 })
await manager.close()
```

Both policy and authorization decisions must synchronously return exactly `true`.
Absent, throwing, false, or asynchronous decisions deny. Rejected promises are
consumed without exposing their text. The host injects its authoritative identity
policy; this module contains no duplicate provider exclusion list.

Authorization receives the exact requested dependency, the permissions of every
transitive dependency, their purposes, their aggregate permissions, and the locked
reverse-RPC operation list. The caller must grant the requested helper, private
storage, and every network origin in the closure. This discloses intended network
access; it is not an operating-system network firewall. Authorization is checked
at startup. Identity policy is also checked before RPC/file access, readiness,
host-auth calls, and result delivery. The host revokes an existing helper grant by
stopping its handle or closing the manager.

`plan()`, `describe()`, `snapshot()`, and `handle.status()` return detached data.
`describe().state === 'ready'` means all locked bytes were checked;
`processRunnable` means a launch configuration is present and bytes are ready;
`processConnected` requires a currently ready managed session. Byte preparation
alone never claims an active helper connection.

The manager and returned handles are private capabilities. Never expose them to a
worker, public RPC bridge, diagnostics panel, or extension. In particular,
`handle.call()`, `readFile()`, `writeFile()`, the loopback port, and raw helper
results must pass through the host's own caller/operation/schema checks. A helper
can return sensitive material under arbitrary JSON keys; this module does not
infer a safe public DTO from those keys. Public errors contain only fixed codes;
stderr and source/adapter errors are not forwarded or placed in snapshots.

## Lock contract

`ofm-helper-lock/1` is a local host contract. It does not alter the SDK
`RuntimeDependency` schema. Each selected platform is exact (`win32-x64` in this
verification), and each transitive reference is `{id, version, sha256}`. A
same-id/version/platform content conflict, unresolved dependency, or digest
change is rejected. No semver resolution or runtime search occurs.

```js
{
  format: 'ofm-helper-lock/1',
  dependencies: [{
    descriptor: { id, version, sha256, platforms: ['win32-x64'], runtime: 'cli', optional: false, size },
    platform: 'win32-x64',
    files: [{
      path: 'helper.mjs', sha256: fileDigest, size: fileSize,
      source: { kind: 'local', path: absoluteReviewedSource },
      // Or source: { kind: 'host', id: 'reviewed-source-id' }
    }],
    requires: [{ id: 'locked-node', version: exactVersion, sha256: runtimeDigest }],
    launch: {
      runtime: { id: 'locked-node', version: exactVersion, sha256: runtimeDigest },
      executable: 'node.exe',
      args: [{ file: 'helper.mjs' }, 'a-static-reviewed-argument'],
      maxProcesses: 8,
      maxMemoryBytes: 512 * 1024 * 1024,
    },
    permissions: { process: true, files: 'session', ports: 'none', network: [] },
    rpc: { methods: ['lockedMethod'], hostOperations: [], maxFrameBytes: 65536, maxPending: 3 },
    purpose: 'Host-reviewed explanation.',
  }],
}
```

`computeDependencyDigest(entry)` computes the host bundle identity: remove
`descriptor.sha256`, `descriptor.source`, and each `files[].source`; recursively
sort object keys while preserving array order; serialize as compact JSON; hash the
UTF-8 bytes with SHA-256. All remaining descriptor metadata, file path/digest/size,
launch arguments, permissions, purposes, RPC limits, and transitive references
are included. Source locations may change without changing the identity, but
source bytes are always checked against locked per-file size and SHA-256. This
projection is explicit because the SDK itself does not define a bundle digest.

Every file is declared individually. Absolute/traversing/Windows-device/alternate
stream paths, case-insensitive file conflicts, symlinks, junctions, and hardlinks
are rejected at the managed file boundary. Files are streamed into a fresh private
staging directory, bounded by their locked size, synced, and atomically renamed
only after all checks. An install marker and every payload digest are checked on
restore, describe, and launch; an extra unlocked file also invalidates readiness.
Executable validation/start and uninstall share ordered dependency locks.

The trusted `artifactSource` may return bytes, an iterable, or an async iterable.
It must honor its `AbortSignal`; the manager stops waiting at its own deadline even
if a faulty host source does not cooperate. It cannot force foreign JavaScript or
a host-owned network operation to stop. The source is never used as a shell
command. No downloaded or unlocked third-party software is executed by the tests.

## Sessions and process ownership

Each start allocates a new random private session directory. Package/account
metadata never selects an on-disk path. Regular helpers always get an empty
`PATH`, even when a caller supplies one. HOME and USERPROFILE point to a private
home or the session directory, and TMP points to the session. Helpers do not
inherit user tokens, NODE_OPTIONS or other user environment values. The
installed executable is absolute and all launch arguments are locked.

Local Hub uses a separate host-only entry point for the system archive reader.
It resolves the OS tar executable directly and validates it against the original
reader before launch. Only this entry point on POSIX sets PATH to the fixed
`/usr/bin:/bin` so tar can run gzip, bzip2 or xz. It accepts no caller environment.
Windows keeps PATH empty.

On Windows, the OFM-owned PowerShell/C# supervisor adapts the existing OFM
`contracts/ofm-native/job-runner.cs` mechanism. It opens a SYNCHRONIZE handle to the
host (bound to process identity despite PID reuse), creates a Job Object with
KILL_ON_JOB_CLOSE, active-process and per-process-memory limits, creates the helper
suspended, assigns it before resume, and waits for either host or helper exit.
Closing the supervisor/job kills detached descendants too. `taskkill /T /F` is a
bounded fallback; it is not the ownership mechanism.

Readiness requires matching protocol, random nonce, session id, and direct helper
PID. A cwd PID handoff is not trusted alone: Windows `Win32_Process` must report
the live supervisor as parent and the locked executable as its image. An optional
127.0.0.1 listener must be declared, be owned by that exact helper PID according to
`Get-NetTCPConnection`, and answer a bounded nonce/session challenge. Foreign
listeners and forged root identity are refused.

JSON-lines RPC over stdio has a locked method list, frame bound, pending-call
bound, reply correlation, ready deadline, session lifetime, and individual call
deadline. Timeout, caller abort, malformed output, excess output, or wrong reply
identity fails and stops the entire owned session. It does not leave an ignored
request executing in the background. Default limits are 8 sessions globally,
4 per package, 20 seconds to become ready, 5 minutes lifetime, and 30 seconds per
call. Host-configurable maxima remain finite.

Native helpers run as the same OS user as the host. Private directories/DACLs and
session-specific cwd/profile paths separate legitimate helper state; they are not
a sandbox against hostile native code reading arbitrary files, opening sockets,
or attacking the host. Only reviewed, trusted helper binaries belong here.
Per-process memory limits are not a total job-memory quota. The POSIX process
group path exists but has not been verified in this Windows run. Non-Windows
listener ownership deliberately returns `NOT_READY` until an actual oracle is
implemented and tested.

## Restricted authentication port

Reverse RPC permits only locked operations from this fixed whitelist:
`auth.begin`, `auth.step`, `auth.cancel`, `credential.commit`, and
`credential.refresh`. It provides no arbitrary secret reader or whole authority.
It does not provide `credential.use` or return stored raw credentials. An absent
port or unbound auth scope is `HELPER_AUTH_NOT_READY`.

The host port receives `{operation, input, packageId, providerId, sessionId,
accountRef?, expectedRevision?, signal}`. These scope fields come from the host's
start request, independently of untrusted `input`. Before an account exists, only
auth operations are permitted and the start request must name a provider. Every
account-bound operation requires an integer `expectedRevision`; credential
commit/refresh additionally require the full bound AccountRef.

The host must map the helper session to its own F03 auth transaction, nonce, method,
and expected account revision; it must never forward helper-chosen account scope
or transaction correlation unchecked. F03 remains responsible for credential
validation, persistence, CAS, refresh and revocation. The injected adapter must
honor cancellation and return an operation-specific sanitized result. A helper
cannot be allowed to select an unrestricted callback. The integration test uses
an actual F03 encrypted vault and a host-owned transaction map for account-free
login, stale reauthentication denial, credential replacement, refresh, and reopen.

## Recovery and verification

Only one live manager owns a directory. A guard serializes lock acquisition;
another live PID is rejected. A dead manager lock may be recovered, but an
abandoned guard or unknown state format is preserved and requests explicit host
recovery. Recovery removes only checked staging/session descendants and never
replays a process or promotes uncommitted data. Retry starts a fresh preparation.
Uninstall stops users of the removed helper and refuses removal of a runtime still
needed by an installed helper. A second package's process remains independent.

Run the finite, nonempty mechanism suite with:

```text
node src/plugin-platform/helpers/scripts/verify.mjs
```

The wrapper bounds the test process to 420 seconds and records the exact command,
rc, timestamps, and complete output under `.verify/F24-agent/`. The test suite has
its own 400-second deadline and individual deadlines. `EVIDENCE.md` maps the
covered claims. Production registration, shared SDK/manifest integration, browser
or real provider programs, all target platforms, packaging, and final candidate
acceptance require separate host integration and independent verification.
