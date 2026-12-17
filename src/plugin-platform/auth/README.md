# OFM host authentication authority (F03 mechanism)

This module implements host credential storage and authentication transaction mechanics. It does not implement provider business protocols or connect a production entry point. The test adapters are explicitly fixtures. Production integration belongs to F25 and the host capability bridge.

Only this authority owns native credentials. It neither imports nor reads the existing account provider modules, channel-pack, companion, Magpie, or user data. The design of `src/accounts/core/index-store.js` was audited for queued whole-document writes and re-reading after awaits. No implementation was copied: that index's memory-first mutation semantics do not provide the persistence-before-use guarantee required here.

## Opening and registration

```js
import { openAuthAuthority } from './src/plugin-platform/auth/index.mjs'
import { assertIdentityAllowed } from './packages/plugin-sdk/src/index.mjs'

const hostAccountPolicy = (scope, action) => {
  assertIdentityAllowed(scope, action)
  return true
}

const authority = await openAuthAuthority({
  directory: absolutePrivateDirectory,
  policy: hostAccountPolicy, // Synchronous (refOrScope, action) => true to permit.
  host: {
    network: { request: hostNetworkRequest },
    browser: { open: hostBrowserOpen },
    presentation: { present: hostPresentation },
  },
  // Optional: { now, setTimeout, clearTimeout }. Defaults use the real host clock.
  clock,
})

authority.registerProvider({
  packageId,
  providerId,
  methods,                         // SDK AuthMethod[]
  adapter: { begin, step, refresh }, // Explicit host-owned functions; refresh optional.
  callbackUris: [actualCallbackUri], // Exact allowlist; register after binding listener.
  requirements: { methodId: ['network'] },
})
```

There is no default adapter and no implicit login/network/browser implementation. `authority.auth.methods({packageId,providerId})` returns `{method,available,missingCapabilities,reason?}[]`. The production `auth.methods` SDK bridge can return only the available `method` entries and surface unavailable reasons separately. Empty capability objects do not count as connected ports: the functions `network.request`, `browser.open`, and `presentation.present` must exist.

The policy port is mandatory for authentication, account creation/import, enable, credential use, and refresh. Only the synchronous boolean `true` permits an action. Missing policy fails with `AUTH_POLICY_UNAVAILABLE`; false, undefined, thrown errors, and Promise results fail with `AUTH_POLICY_DENIED`. There is no fallback list of family aliases in this module: the host injects the shared exclusion authority. Before an account exists, policy receives the identity scope `{packageId,providerId}` for `authenticate` and `import`; before registration commits it receives the actual generated `AccountRef` for `create` and `import`. Other actions are `reauthenticate`, `enable`, `use`, and `refresh`. Policy is checked again inside the serialized commit or at the end of a private credential lease, preventing a prior allow from authorizing a later denied update. Production policy must be a pure, fast local decision. It must not do network I/O or recursively mutate this authority.

Old account list/get/public export, disabling, renaming, logout, cancellation, expiry, and removal remain usable without policy permission. A stored enabled account whose `use` decision is denied is reported with `state:'error'` and a fixed policy error; its private credential is inaccessible. These cleanup endpoints cannot re-enable, import, reauthenticate, or refresh an excluded family. Policy changes are checked at operation boundaries; the host must also cancel an existing request when its own policy changes, since bytes already handed to a trusted callback cannot be recalled.

API-key, manual/import, and dynamic-form methods need an explicit `begin` and `step` adapter. Device-code requires network; QR requires network and a private presentation port; browser and OAuth PKCE require network and browser ports. Additional method requirements are additive. Function presence establishes a connected mechanism port; it is not evidence that a real upstream login succeeds. Capability policy, allowed origins, browser/helper authorization, and scope enforcement remain the bridge's responsibility.

## Authentication transactions

```js
const session = await authority.auth.begin({
  packageId, providerId, methodId, input,
  callbackUri,                    // Required for OAuth PKCE.
  accountRef, expectedRevision,    // Both only for explicit reauthentication.
  timeoutMs,                      // Optional, 1 ms .. 24 hours.
}, {signal})

await authority.auth.step({
  transactionId: session.transactionId,
  nonce: session.nonce,
  callbackUri: session.callbackUri,
  input,
}, {signal})
await authority.auth.cancel({transactionId, nonce, callbackUri})
await authority.auth.get(transactionId)
await authority.auth.expire()
```

`begin` creates a cryptographically random transaction ID and a 256-bit nonce. It does not create an account until successful authentication commits. OAuth additionally generates a 64-character random PKCE verifier and its S256 challenge; the adapter receives both privately. The callback URI must exactly match a registered URI and may not contain userinfo, query, or fragment. Cleartext HTTP callbacks are limited to loopback. OAuth `step.input` must contain nonempty `code` and `state` matching the session nonce. Transaction ID, nonce, callback URI, deadline, and terminal state are checked before calling the adapter. This module correlates callbacks; the host must actually bind and authorize its callback listener.

Adapters receive a private context:

```js
{
  transactionId, nonce, method, callbackUri, accountRef,
  pkce: {verifier, challenge, method: 'S256'} | null,
  input, privateState, signal, host,
}
```

The adapter returns either:

```js
{state: 'waiting', privateState: json, presentation: json}
{state: 'completed', credential: {secrets: {arbitraryField: privateString}, expiresAt?}}
```

Only these result fields are consumed. Arbitrary adapter prompt text, URLs, account objects, token fields, and exception messages are never forwarded into public DTOs. `AuthSession.prompt` is built by the host as `{kind,phase,fields:[{id,type,required,sensitive}],presentationAvailable}`. Input values, schema defaults, PKCE verifier, callback code, raw QR payload, cookies, device tokens, and credential values are absent. Private presentation data (including login URL, QR payload, or device code) is obtained by the trusted host through `withPresentation({transactionId,nonce,callbackUri}, handler)`; it is not an RPC method. Its handler is responsible for rendering or opening it through an authorized host capability. The host must not return the private presentation object as a public session.

Pending/waiting sessions can complete, fail, cancel, or expire. Terminal sessions cannot transition back. Cancellation persists its terminal state before acknowledging and aborts an active adapter call. Expiry aborts active work even when persisting the expired state fails. Late or uncooperative adapter results cannot commit. A refresh waiter's cancellation cancels that waiter; it does not cancel another waiter's shared refresh.

The second, host-only `{signal}` argument to `begin`/`step` propagates disconnect or cancellation into the actual adapter and checks it before credential commit. It never comes from JSON. A pre-cancelled begin creates no transaction; cancellation during active begin/step persists a cancelled terminal session and rejects late credentials.

`reconcilePackagePurges(packageEpochs)` is a private host port. F08 commits a new opaque epoch with each explicit delete-data uninstall. Before admitting any business, and after each install mutation while holding the candidate write gate, the host atomically removes every matching account/session and records applied epochs in this encrypted vault. A crash between stores is reconciled on reopen; a subsequent explicit login is retained when that same epoch is seen again. Retain-data uninstalls do not change the epoch. Failed reconciliation leaves all package business gated until recovery. This mechanism clears local credentials; it does not claim upstream token revocation.

Waiting sessions with `resumable:true` retain private state encrypted on disk and can be stepped after reopening and re-registering an unchanged method. A crash during `begin`, a nonresumable waiting session, or a changed method requires a new transaction; no network work replays automatically. Session secrets are scrubbed on terminal transitions. Terminal session retention is bounded to 512 records, removing the oldest terminal records when needed. There is no access token import from arbitrary files: manual/import adapters accept explicit input and validate their provider format before producing a credential.

## Accounts, references and private credential use

```js
authority.accounts.list({packageId?, providerId?})
authority.accounts.get(accountRef)
await authority.accounts.update(accountRef, {
  expectedRevision, label?, enabled?, order?, modelAllowlist?,
})
await authority.accounts.logout(accountRef, {expectedRevision})
await authority.accounts.remove(accountRef, {expectedRevision})
await authority.accounts.refresh(accountRef, {expectedRevision?, signal?, timeoutMs?})

authority.snapshot(scope?)
authority.exportPublic(scope?)
authority.health()
await authority.close()
```

Account identity is the SDK tuple `{packageId,providerId,accountId}`. New account IDs and credential reference IDs are generated by the authority, never inferred from a token. Public DTOs are detached SDK `AccountSummary` values. Hints are truncated SHA-256 fingerprints of private values, not token substrings. Public snapshots/exports include only summaries and public sessions. They do not export a credential backup or the encryption key. The module has no logger; errors use fixed, bounded messages without upstream causes, request input, filesystem paths, or tokens. All private string values are treated as secrets irrespective of key names; redaction of user labels compares values rather than a list of secret field names.

Only the trusted host holder may call:

```js
await authority.withCredential(accountRef, async ({
  accountRef, credentialRef, credential: {secrets, expiresAt}, signal,
}) => {
  // Host transport injects secrets into an authorized request using this signal.
  return publicOrInternalHostResult
}, {signal?, expectedRevision?, credentialRef?})
```

Never expose the authority object, registration functions, credential context, or either `with*` private port to a worker, plugin, UI RPC, or untrusted caller. The parent capability bridge must first bind the actual package/provider/account scope and permissions. `withCredential` checks existence, enabled state, expiration, optional revision/reference, and rechecks after the handler finishes. Account mutations abort its signal. A JavaScript callback that already received a string can retain it; storage cannot revoke those bytes or undo a request already sent. The host transport must honor the supplied inner signal and keep request headers/query, response errors, and retries private. This module does not claim process isolation from the owning user or zeroization of immutable JavaScript strings.

`refresh` calls the explicitly registered `adapter.refresh({accountRef,credential,expectedRevision,signal,host})`, which returns a credential of the same shape. Same-account calls share one in-flight operation. Expired credentials can refresh; disabled or logged-out accounts cannot. A real deadline aborts uncooperative adapters. The result commits through revision CAS, then becomes available. Metadata changes increment the account and credential-reference revision, preventing use of stale references. Disable, logout, remove, and successful reauthentication abort outstanding work; CAS independently rejects any late response. Re-enabling an account cannot validate an old refresh response. Logout erases private credentials; removal erases the row. No automatic upstream logout/revocation is implied: provider remote revocation is a separate adapter business operation.

## Storage, locking and platform boundary

The whole private document is encrypted using AES-256-GCM, a fresh random 96-bit IV per write, and authenticated format AAD. A random 256-bit `master.key` is stored separately in the private directory. Windows uses actual user/SYSTEM-only DACLs through bounded `icacls.exe` and PowerShell ACL inspection; POSIX verifies owner UID, directory mode 0700, and file mode 0600. Symlink files and hard-linked private files are rejected. An unsafe existing file ACL/mode is rejected. No OS credential vault/keychain integration is claimed. The key and encrypted data share the user's filesystem trust boundary; copying both exposes the data to that user.

Transactions clone the current state only when their serialized turn begins. The staging file is created exclusively, encrypted bytes are written and fsynced, then renamed atomically. POSIX also fsyncs the directory. Windows provides the explicitly reported `file-fsync-atomic-rename` boundary; power-loss durability beyond the operating system/filesystem's guarantees has not been established. In-memory state and returned revisions change only after persistence succeeds. An error after rename but during directory synchronization faults the authority until reopen, preventing use of an ambiguous commit. A crash's uncommitted staging file is never promoted. Corrupt, unauthenticated, unknown-version, unsafe-permission, or missing-key stores fail closed without falling back to empty credentials.

A lifetime lock rejects a second authority, including another instance in the same process. Acquisition/recovery is serialized with a separate exclusive guard. A confirmed-dead PID's lock can be recovered; a live PID, a reused PID, an unknown owner, or inability to check liveness blocks acquisition. Owner nonce is checked on release. PID reuse can cause conservative refusal, never lock stealing. A crash while the short acquisition guard exists requires operator inspection; the module never guesses that the guard is stale. Filesystem locking is cooperative, assumes a local filesystem with correct exclusive-create/rename semantics, and does not protect against the directory's owning user manually replacing files. Network filesystem/distributed ownership and automatic recovery of an abandoned acquisition guard are not implemented.

## Verification

Run the finite verifier from the repository root:

```text
node src/plugin-platform/auth/scripts/verify.mjs
```

It runs the required entry `node --test src/plugin-platform/auth/tests/auth.test.mjs` with a 420-second outer deadline, a 400-second suite deadline, 45/60-second test deadlines, and 20/25-second fixture-process deadlines, saving the complete output and command/rc/timestamps in `.verify/F03-agent/`. Platform helper commands have 10-second deadlines.

The suite uses real temporary files, actual platform permissions, real encryption, host restarts and separate Node processes. It checks all method kinds with fixture adapters, nonce/PKCE/callback matching, cancellation/expiry during active work, resumable and nonresumable recovery, corruption/version/missing-key/unsafe-permission rejection, exclusive/live/stale/replaced locks, singleflight and stale revisions, actual IO failure created by an obstructed staging path, persistence-before-use, cross-process old-credential recovery, metadata failures, parallel refresh versus disable/logout/remove/rename/reauthentication, missing/denied/changing policy, and cleanup of policy-denied accounts. It does not log raw private fixture values.

These tests prove the host mechanism in this Windows environment. They do not establish real provider login, production RPC scope enforcement, browser callback listener behavior, packaged entry-point closure, POSIX execution, every target filesystem's durability, platform credential-manager integration, or final F03 acceptance. Those production integration and platform checks remain for the parent and later task gates.
