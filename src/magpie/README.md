# Optional official Magpie workbench

This host-private module manages an optional official CLI. Import and open only
inspect private local storage. An explicit `action: 'download'` is required for
both metadata checking and downloading. It has no PATH lookup, embedded payload,
installer script, package-manager execution, auto-update, or auto-start path.

The module does not implement provider business logic or Magpie's UI. Removing,
disabling, declining, or failing this optional component never calls the OFM
native provider, account, market, or routing APIs. Production UI, model-source
removal, authenticated loopback proxying and packaging are integration work.

```js
import { openWorkbenchDownload } from './index.mjs'

const workbench = await openWorkbenchDownload({
  directory: absolutePrivateDirectory,
  // Default keys are empty. Only the host may inject reviewed trust anchors.
  trustedKeys: [{ id, publicKey: reviewedEd25519PublicKeyPem, source: provenance }],
  // Optional manual-redirect transport port for the host's proxy/TLS settings.
  request: async (officialUrl, { signal, headers, method, redirect }) => ({
    status, headers: responseHeaders, body: asyncIterableOfBytes,
    cancel: () => cancelBody(),
  }),
  launcher: trustedLauncher,
})

const plan = await workbench.check({ action: 'download', signal })
await workbench.download({ action: 'download', planId: plan.planId, signal, onProgress })
await workbench.enable({ version: plan.tag, signal })
await workbench.disable()
await workbench.remove({ version: plan.tag, purgeData: false })
await workbench.close()
```

`check()` resolves `yetone/magpie-releases/releases/latest` once into an immutable
plan. It rejects draft/prerelease/noncanonical tags, missing official API SHA-256,
ambiguous assets, unavailable platforms and nonofficial URLs. `download()`,
`retry()` and `update()` all take that exact `planId`; they do not resolve latest
again. `update()` prepares a new version but never enables it automatically.
Public plans and status are detached. Plans are memory-scoped to a host lifetime;
after restart the user explicitly checks again. Partial downloads are discarded,
and no range/resume claim is made.

Supported selections are the official direct CLI executables for
win32/linux/darwin and x64/arm64. Android is outside the OFM desktop platform set.
The Windows name is `magpie-cli-windows-amd64.exe` or its arm64 counterpart;
Linux/macOS use `magpie-cli-linux-amd64` / `magpie-cli-darwin-amd64` and arm64.
GUI archives are never substituted. Unsupported or missing assets are explicit.

Initial downloads must exactly match the selected official URL. Every redirect
is rechecked: HTTPS, no credentials/fragment/nonstandard port, at most four hops,
exact `release-assets.githubusercontent.com` or `objects.githubusercontent.com`,
and `/github-production-release-asset/` path. CDN signed queries are only used
in memory and never persisted in status, records, plans or errors. Metadata does
not redirect. The default transport is Fetch with manual redirects; configured
proxy, certificate, TLS, DNS and policy behavior must be provided through the
trusted `request` port. A transport adapter must not follow redirects internally.

Downloads are streamed in writes of at most 64 KiB, checked against both declared
size and SHA-256, synced into staging and atomically installed into a content
slot. Metadata and checksums are bounded to 1 MiB, signatures to 4 KiB, binaries
to a maximum of 256 MiB (the host can set a smaller limit), versions to 8 and retained bytes to 1 GiB. Default download
deadline is 120 seconds, readiness 20 seconds, and stop 10 seconds. Host overrides
remain bounded. Retry is explicit. Timeout/cancellation aborts the transport,
rejects the action, and removes partial staging; a faulty host port that ignores
its signal cannot force the module to keep waiting.

The store reuses F24's host filesystem primitives for private Windows DACL/POSIX
permissions, plain-file checks, checked recursive removal, atomic JSON and
single-owner locking. Root `.manager.lock` prevents two host owners. Ambiguous
crashed lock guards remain a recovery error; they are not guessed away. This is
same-user storage protection, not an OS sandbox against hostile native programs.

`openEngineStore({directory,maxVersions?,maxStoreBytes?})` is exported only for
trusted host integration and recovery tests. It has `snapshot`, `resolve`,
`record`, `inspect`, `beginInstall`, `writeBytes`, `writeExecutable`,
`commitInstall`, `abortInstall`, `dataDirectory`, `beginActivation`,
`finishActivation`, `restoreSelection`, `remove` and `close`. These methods are
private capabilities and must not be directly forwarded to workers or public
RPC. The workbench serializes mutations; raw store callers must serialize them.

Journal recovery never replays network requests, promotes staging, or executes a
process. An interrupted install discards its stage/uncommitted version and keeps
the old selection. Activation changes `active` only after the trusted process
is ready; failure keeps the prior selection and reports no running process.
`rollback({version?})` starts and selects the actual prior verified executable;
the default is the previous successful active slot. Disabled and restored stores
contain selected bytes but no running process. Readiness rechecks the complete
slot, every payload digest, and current trusted-key signature before reporting.

Each slot has its own private data directory. This isolates incompatible versions
and permits rollback to that version's retained data. No automatic migration or
import of existing Magpie/OFM credentials or user profiles occurs. Removal keeps
that private directory by default as inert data and returns `dataRetained:true`;
`purgeData:true` explicitly removes it. Reinstalling the same slot can reuse its
retained data. Cross-version data import/export/migration remains host UI work.

## Official signature contract

The studied source is `yetone/magpie`, pinned local revision
`3bf298e70a5949c146d18a8f595ed89f5601b68f`, paths
`internal/update/signed.go` and `docs/reference.md`. The independent verifier
implements the official published wire format: raw Ed25519 signature, base64 in
`SHA256SUMS.sig`, over the exact bytes
`UTF8('magpie release ' + tagWithoutV + '\n') || rawSHA256SUMS`.
The checksum filename must exactly match the selected CLI; duplicate names,
paths, contradictory hashes and cross-version signatures are rejected.

Existence of a `.sig`, a matching GitHub digest, and successful byte download are
separate from trusted identity. There is no default production key or trust on
first use. The host supplies audited Ed25519 public keys with IDs and provenance;
the module records the matching key fingerprint. Missing signature or trust
anchor gives checked bytes with `READY_BYTES_ONLY` and an explicit `NOT_READY`
signature reason, and blocks execution. An invalid signature with configured
keys fails the install. Official checksum mismatch always fails.

The source-study evidence records the upstream key candidate and source/blob
hashes. The host must independently review them before injecting a production
constant. No real signature asset or third-party executable was downloaded or
executed during fixture validation. GitHub/Sigstore build attestation is not
implemented or claimed by this module.

## Trusted launcher contract

```js
const trustedLauncher = {
  async start({ executable, dataDir, version, platform, sha256, args, signal }) {
    // Host verifies platform/process ownership and configures real `magpie web`.
    // executable is absolute verified slot bytes; args is ['web'] as intent.
    // Host supplies private HOME/XDG dirs, fixed loopback binds/authentication,
    // disables self-update/download, starts fresh profiles with subscription
    // account discovery off while preserving the user's explicit choice, and
    // owns the process tree.
    return {
      async ready({ signal }) { return { ready: true, owned: true } },
      status() { return { state: 'ready', owned: true } },
      async stop() { return { stopped: true } },
    }
  },
}
```

The launcher is a trusted host port, not an extension-provided callback. It must
use F24 or another verified ownership mechanism, never shell/PATH execution.
`ready` must reflect the owned live process's authenticated workbench endpoint;
a loaded card or a listening foreign port is insufficient. Startup signals are
for that operation; after success the returned handle owns lifecycle until
disable/remove/close. `stop` must confirm actual process-tree termination. A late
start result after cancellation is stopped too. Fixed public errors never carry
launcher stderr, URLs with tokens, config contents or source exceptions.

An unavailable or mismatched reviewed runtime leaves the optional workbench not
ready; the launcher does not download Node or fall back to PATH.

Fresh profiles keep subscription-account discovery disabled via settings, not a
process environment override; users can enable it through the official
`/api/settings/account-discovery` route, and the launcher preserves that choice
across restarts. Self-update and automatic download remain prohibited.

The shared `createOptionalWorkbench()` host factory supplies the POSIX supervisor
on POSIX and a host-owned lazy adapter on Windows. The Windows adapter resolves
`DSH_PRIMARY_RUNTIME/runtime.json`, then inventories only that runtime's
`dependencies/node/bin/node.exe` and adjacent Node MIT `LICENSE`; it verifies the
runtime manifest, executable and license before helper preparation. A standalone
Node host may use its own `process.execPath` only when it is `node.exe` and an
adjacent or parent MIT license is present. Electron executables and PATH search
are never used. Runtime hashing and helper preparation happen only after the user
explicitly enables a verified Magpie version; status reads and downloads stay
process-free. The product closes launchers it creates, while an explicitly
injected launcher remains caller-owned.

`readiness()` returns `READY` only for a currently enabled owned ready handle.
Verified bytes alone return `READY_BYTES_ONLY`; unavailable/corrupt bytes return
`NOT_READY`. `processRunnable` additionally requires signature trust and a
launcher. A previously ready process that exits reports `process-exited` and
`MAGPIE_PROCESS_EXITED`; its installed bytes remain available for an explicit
restart. Disable invalidates public readiness before waiting for termination.
Failed stop retains its private handle so a later close/disable can retry.
An unconfirmed close also retains the store ownership lease; another `close()`
can retry, and another host cannot take over until termination is confirmed.

Tests use real local HTTP, temp files, ephemeral Ed25519 keys and an OFM-owned
local Node process with an authenticated readiness challenge. The downloaded test
bytes are inert text and are never executed. These tests prove the mechanisms;
official CLI web behavior, production proxy/model integration, native-channel
independence in packaged hosts and OS-specific final-product acceptance remain
the frontend's integration/acceptance tasks.

Run `node --test --test-timeout=120000 --test-reporter=tap src/magpie/tests/download.test.mjs`.

Magpie branding and upstream ownership are retained. The pinned upstream MIT
license is reproduced in `LICENSE.magpie`; this does not assert a complete
dependency notice audit of future downloaded official binaries.
