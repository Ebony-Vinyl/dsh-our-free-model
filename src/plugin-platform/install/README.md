# F08 private installation transactions

`openInstallStore` is a host-private native-artifact installation coordinator. It consumes the actual F07 source catalog and F02 `NativeRuntime`, and requires a trusted F06 verifier adapter. The production module imports no sibling repository. Tests dynamically import the actual F06 builder, SDK-bound verifier and native-index signer, serve those synthetic artifacts over loopback HTTP, and invoke the installed F02 worker.

This module is an integration port. The application installation lifecycle, host authorization UI, runtime invocation gate, final package inventory and release candidate belong to their owning tasks. No production upstream, account, credential, publication or release is exercised here.

```js
import { openInstallStore } from './src/plugin-platform/install/index.mjs'

const store = await openInstallStore({
  directory: absolutePrivateStoreDirectory,
  sources: sourceCatalog, // explicit F07 host-owned catalog
  runtime: nativeRuntime, // dedicated, initially empty F02 runtime
  verifyArtifact: trustedSdkBoundVerifier,
  authorize: async ({ resolution, permissions, signal }) => true,
  // Optional host-owned adapters:
  migrations: {},
  preflight: undefined,
})

const plan = await store.plan([{ id: 'example-package', version: '1.0.0' }])
await store.apply(plan)
await store.writeData('example-package', 'state/value.json', '{"value":1}')
await store.rollback('example-package')
await store.close()
```

The verifier must implement the actual F06 return shape `{descriptor,runtime}` and validate the current host SDK lock, all descriptor resources, vendored runtime dependency closure, licenses, exact artifact digest, normalized manifest and runtime content digest. The coordinator separately binds `descriptor.id/version/digest`, manifest identity and runtime content digest to the retained source resolution, and re-inspects runtime bytes through F02. Passing a function named `verifyArtifact` does not establish trust; its provenance is the host's responsibility. The optional host authorization adapter must explicitly return `true`; the SDK's `assertIdentityAllowed()` returns `undefined` on success, so adapt it with a block that returns `true` after the assertion.

`NativeRuntime.install` performs byte/compatibility admission only. It does not evaluate the package. Without an explicit `preflight` adapter this module claims byte and compatibility prechecks only. A preflight must explicitly return `true`; the host defines what it actually executes. Package factories and business side effects are never replayed on store reopen.

## Methods

| Method | Contract |
|---|---|
| `plan(requests, {signal,channel,timeoutMs})` | Resolve up to 64 unique package roots and transitive package dependencies. Return a retained plan with a UUID, state revision, exact source resolutions and topological items. |
| `apply(plan, {signal,timeoutMs})` | Require a byte-identical retained plan from this store and current revision; consume it on completion or failure. |
| `install(request, options)` | Plan and apply one root. A host-only `builtin:true` registers a baseline without replacing an active overlay. |
| `update(ids?, options)` | Resolve and atomically commit selected installed IDs, or all installed IDs. Installed source identity is retained unless an explicit request selects another source. |
| `pin(id, versionOrNull)` | Persist an exact selection pin or remove it. A conflicting explicit selection is denied. |
| `setChannel(id, 'stable'\|'preview')` | Persist channel. Stable excludes prereleases, including explicitly named prereleases; preview includes them. |
| `history(id)` | Return up to 32 retained historical artifact/data records. |
| `rollback(id, {artifactDigest,signal,timeoutMs})` | Reverify actual historical bytes and replace runtime code. Keep current data if the schema version matches; otherwise copy the historical compatible data generation. Explicit rollback is separate from automatic selection pins. |
| `disable(id)` / `enable(id)` | Use native F02 lifecycle ports; revoke all contributions and current workers on disable. Enable applies current identity policy. Enabled consumers prevent disabling their dependencies. |
| `uninstall(id, {data:'retain'\|'delete'})` | Revoke native runtime ownership. An overlay restores the exact locked builtin baseline. Retain permits a later reinstall to recover its data; delete removes the package's historical/retained data, including old builtin data, and creates an empty builtin baseline when needed. |
| `readData(id, relative)` / `writeData(id, relative, bytes)` | Host-private package data only. Reads can inspect retained data; writes require an installed package. These are not credential-vault APIs. |
| `snapshot()` | Clone of persisted metadata plus closed/recovery flags. Includes source-lock provenance for audit; no usable credential or page token. |
| `close()` | Abort precommit work, wait for serialized transaction completion, release retained source plans, uninstall this store's runtime packages and release the disk manager lock. Installation state remains committed for reopen. |

One runtime has one live store owner. A second live manager for the same directory is refused. Reopen requires a fresh/empty dedicated runtime; a runtime containing unrelated packages is refused before any mutation. The host must not mutate the dedicated runtime or the private files behind the coordinator.

## Package dependency metadata

The following is a **F08 host-private manifest extension**. It is not a frozen F01 public package dependency schema, and it is separate from F06's vendored npm/runtime dependency closure.

```json
{
  "extensions": {
    "ofm.install": {
      "packageDependencies": [
        {"id":"example-support","range":"^1.0.0","sourceId":"approved-source"}
      ],
      "dataVersion": 2,
      "migrationId": "example-one-to-two"
    }
  }
}
```

The extension has only `packageDependencies`, positive integer `dataVersion` (default 1) and optional `migrationId`. Each unique dependency has `id`, `range`, and optional exact `sourceId`/`artifactDigest`. Package dependencies are never inferred from provider names, npm names or descriptions. Range matching reuses the current SDK compact range implementation and existing version comparator; unsupported grammar fails. Dependency cycles, digest conflicts, incompatible/admission-denied candidates and inconsistent source constraints fail. The bounded resolver backtracks compatible versions and honors constraints imposed by unchanged installed consumers.

Source identity is explicit. An initial unqualified choice delegates authority/priority selection to F07. Subsequent selections retain that source. Dependencies default to their installed source or their parent's source. Conflicting source requirements never trigger silent switching. F07 source locks are opaque owner-bound capabilities and are required during downloads. Persisted lock DTOs are audit evidence only and are never reused after restart. Host grant/key revocations are checked by F07 while fetching and through fresh exact-source resolution after preflight and again before a batch commit, including when artifact bytes are cached.

## Transaction and recovery semantics

The coordinator globally serializes mutations. Each apply performs resolution, bounded artifact fetch, full F06 verification, immutable cache staging, isolated data copy, any required migration, optional preflight/authorization and graph checks. A verified `id@version` is permanently bound to one full artifact digest by the durable identity ledger, even after uninstall or a failed later activation.

Migration adapters are host-owned and exact:

```js
migrations: {
  'example-one-to-two': {
    packageId: 'example-package', // optional additional restriction
    from: 1, to: 2,
    async run({ packageId, from, to, data, signal }) {
      const old = JSON.parse((await data.read('state/value.json')).toString())
      await data.write('state/value.json', JSON.stringify({ ...old, schema: to }))
    },
  },
}
```

Migration data operations expose portable relative files within a new isolated generation, never an absolute path. Failure leaves the previous active generation intact. The data capability is revoked when the adapter finishes, fails or times out, including late queued writes. A new installation with data version greater than 1 starts with empty data; schema conversion is required only when prior data exists with a different version. F03 credentials and account tokens remain in their owning host vault and are not migrated, snapshotted or rolled back here.

The journal records `resolving`, `fetching`, `verified`, `prepared`, `committed`, `runtimeApplied`, `done` (or `failed`/`rolledBack`). Before/after state hashes bind the commit decision. An fsynced temporary `state.json` atomically renamed over the old state is the durable decision; all active/builtin/history records bind source provenance, full artifact digest, runtime content digest, normalized manifest, data generation and schema version. Reopen accepts that complete decision, verifies every retained artifact and identity binding, removes uncommitted staging/data generations, and mounts metadata. It does not rerun migrations, preflight, package factories or business actions. Unknown formats, invalid state/journal, unsafe links and abandoned lock guards are preserved and refused. A dead owner PID lock is recoverable after an actual process exit.

Caller cancellation is honored before the durable decision. After it, apply/rollback retain serialized ownership until native runtime reconciliation finishes; a late abort cannot report a half decision. Native runtime failure compensates committed disk metadata and all affected runtime packages to the prior state. Failed compensation marks the store as recovery-required and rejects further mutations. A crash during compensation can recover either complete state decision, as determined by the last atomic state replacement.

Disk state commits for a batch are atomic. F02 exposes per-package runtime installation, so cross-package runtime registry updates happen in sequence. The integrating host must gate new business calls while apply/rollback is pending to prevent observing intermediate mixed registry generations. This module does not claim an atomic F02 batch registry primitive. F05 page capability revocation depends on monotonic runtime generations across disable, replacement, rollback and uninstall/reinstall; a real PageHost integration test covers that dependency.

Plans/apply/rollback default to 60 seconds (maximum 300 seconds) before commitment. Trusted asynchronous verifier, migration, preflight, authorization and test phase ports have 30-second leases. The actual F02 runtime lifecycle is the trusted reconciliation implementation; arbitrary hanging replacements for those methods are outside this contract. `onPhase` is an optional host/test fault-injection port, not a package business hook.

The private store uses current-user/SYSTEM-only Windows DACLs and POSIX owner-only checks. Paths reject traversal, ADS, device names, junctions/symlinks and hardlinks; recursive removal checks resolved containment and descendants first. Artifact limits are 129 transferred files, 4 MiB per file and 68 MiB total (F06 separately enforces its exact resource closure and 64 MiB). Package data is at most 256 files, 4 MiB per file, 64 MiB total and 1024 directories. Resolver limits include 64 selected packages, 256 candidates per package and 1024 search states. State retains at most 256 active packages, 1024 aggregate active/builtin/history/retained records, 512 settings and 4096 immutable version identities.

An initialized root requires both committed state and its immutable identity ledger; missing metadata never silently resets the store or deletes retained data. A crash during first-time root initialization leaves an uninitialized marker that is preserved and requires explicit recovery.

Local evidence proves process crash behavior on Windows. Physical power-loss durability, hostile same-user processes racing filesystem checks, Linux/macOS DACL-equivalent execution and real production upstream behavior are not claimed by these fixtures.

## Verification

```powershell
node src/plugin-platform/install/scripts/verify.mjs
```

The finite runner forces TAP output, rejects zero tests/failures/cancellations/skips, and stores the complete transcript plus structured report under `.verify/F08-agent/`. `OFM_EXTENSIONS_ROOT` may select an explicit F06 checkout for fixtures; production code never reads this variable. See [EVIDENCE.md](EVIDENCE.md) for capability mapping and the recorded final run. Formal selector wiring, independent rerun, candidate association and task status remain with the integrating parent.
