# F07 source catalog and artifact byte port

This module is an internal mechanism for F08 injection. It authenticates catalog
metadata and immutable file bytes. Installation, code compatibility, dependency
execution, activation and provider behavior remain separate responsibilities.
No package module, git command, npm command, archive hook or downloaded script
is evaluated here. No production private key is read.

## Trusted host construction

```js
import { openSources } from './src/plugin-platform/sources/index.mjs'

const catalog = await openSources({
  directory: absolutePrivateCacheDirectory,
  // sources/trust omitted => existing official signed legacy shelf and key.
  sources: [{
    id: 'company', authority: 'company-author', priority: 20,
    kind: 'url', format: 'native',
    mirrors: [{
      id: 'primary',
      indexUrl: 'https://packages.example/catalog/native.json',
      signatureUrl: 'https://packages.example/catalog/native.sig',
      artifactBaseUrl: 'https://packages.example/artifacts/',
      allowedUrls: [
        'https://packages.example/catalog/',
        'https://packages.example/artifacts/'
      ]
    }]
  }],
  trust: { authorities: [{
    id: 'company-author',
    keys: [{ id: 'registry-key', spki: ed25519SpkiBase64 }]
  }] },
  grants: [{ sourceId: 'company', enabled: true }],
  network: {}, // existing F04 network options, including proxy/TLS policy
  environment: process.env,
  limits: {}, // optional reductions of DEFAULT_LIMITS
  clock: () => Date.now(),
  identityPolicy: {} // shared SDK admission policy options
})
```

Configuration, trust, grants, network settings and mutation methods are privileged
host inputs. HTTP/UI payloads cannot grant approval or add a trust root. The
transport owner must apply the existing host authentication fence before exposing
source management. The host may persist approved configuration separately; this
module does not persist trust or grants in the catalog cache.

All explicit sources require a matching `enabled: true` host grant, including an
explicit source named `official`. Only the omitted-source built-in configuration
receives its built-in grant. No environment variable enables unsigned downloads
or replaces a public key. Unknown keys/authorities are untrusted. Trust rows are
Ed25519 SPKI public keys only; no private-key loading path exists.

The default source is the existing official legacy registry and four configured
mirrors under `Ebony-Vinyl/ofm-extensions`. Its key is the same pinned public key
as the legacy host. A native production registry has not been published by this
task, so no native URL is invented. Parent owns production source adaptation.

## Source identity, mirrors and provenance kinds

A source has one authority, one explicit format (`native` or `legacy`), one
namespace ID and ordered mirrors. Mirrors are transports for that authority and
use its configured keys; they are not independent authors or additional trust
roots. Multiple configured sources under the same authority deduplicate identical
package listings. Conflicting bytes for one authority/package/version quarantine
all conflicting source candidates. Independent authorities retain separate
qualified IDs (`source-id:package-id`) even when their package IDs match.

Higher priority controls list order and selection among equivalent sources of
one authority. An unqualified `resolve` across independent authorities throws
`SOURCE_AMBIGUOUS`; a high priority cannot silently take another author's package.
The caller selects `sourceId` explicitly. Package version ordering is semantic,
including numeric components and prereleases. Exact version/digest selection is
available; version ranges and update channels belong to F08.

Supported `kind` values are `url`, `local`, `github`, `git`, `npm`, `archive`.
All use an authenticated native or legacy catalog transport. The latter four
also require immutable provenance declarations:

```js
{ kind: 'github', locator: { repository: 'https://github.com/owner/repo', commit: '<40 hex>' } }
{ kind: 'git', locator: { repository: 'https://host/repo.git', commit: '<40 hex>' } }
{ kind: 'npm', locator: { name: '@scope/name', version: '1.2.3', integrity: 'sha512-<base64>' } }
{ kind: 'archive', locator: { url: 'https://host/source.tgz', sha256: '<64 hex>' } }
```

These fields remain attributed declarations. F07 does not download an original
git repository, npm tarball or archive, prove its acquisition provenance, unpack
it or adapt its API. Raw-source acquisition/adapters and original-package
behavior remain NOT_RUN. A signed catalog publisher is accountable for the
declaration; a source name or successful download is not API compatibility.

## List, versions and resolve

```js
await catalog.refresh({ force: false, offline: false, signal })
await catalog.list({ query: '', sourceId, limit: 50, cursor, force, offline, signal })
await catalog.versions({ id: 'package-id', sourceId, force, offline, signal })
const resolution = await catalog.resolve({
  id: 'package-id', version: '1.2.3', sourceId,
  artifactDigest, force, offline, signal
})
```

List returns `{ items, total, nextCursor, generation, sources }`; versions returns
`{ items, generation, sources }`. Limits default to 50 and may be 1..500. All
catalog entries are considered, with no legacy 256-entry truncation. Cursors
bind the search, selected source and signed catalog content; changed content
rejects an old cursor. The default listing selects the latest version for each
authority/package. `versions` retains all entries.

Each public item, and a resolution with its additional `lockId`, contains:

```js
{
  qualifiedId, id, version,
  format: 'native',
  nativeSupported: true,
  compatibility: 'NATIVE_ARTIFACT_REQUIRES_F06_VERIFICATION',
  manifest: normalizedSdkManifest,
  artifactDigest,
  provenance: {
    sourceId, authority, sourceKind, locator, priority, mirrorId,
    indexDigest, generatedAt, fetchedAt,
    trust: 'SIGNED_AUTHORITY', keyId
  },
  lockId // resolve only; opaque, process-local
}
```

Native normalized manifest fields, including `extensions`, pass through. F08
can use a signed `manifest.extensions['ofm.install']` declaration without a second
manifest parser. That field is metadata; this module grants it no behavior.

`sources` reports each source's current state, authority/priority, signed snapshot
identity when available, safe attempt codes and shared-SDK exclusion decisions.
States are `not-loaded`, `fresh`, `cached`, `stale`, `unavailable` or `denied`.
An unavailable source does not remove another authority's healthy results.
Responses and errors carry no request headers or private credentials.

The owning catalog retains an immutable resolution object. `fetchArtifact`
requires an exact copy of the complete returned object plus its live `lockId`;
forged fields, locks from another host, released locks or restarted-process locks
are rejected. Do not reconstruct locks from persisted JSON. Resolve again after
restart. `release(lockId)` releases one lock; `close()` invalidates all locks.

## F08 artifact stream and verification responsibility

```js
for await (const file of catalog.fetchArtifact({ resolution, offline: false, signal })) {
  // F08 writes only into its private isolated staging directory.
  // Each path is either artifact.json or files/<portable-relative-path>.
  const { path, bytes, sha256, expectedBytes, provenance } = file
}
// F08 must now run its explicitly injected real F06 verifyArtifact(staging,
// { expectedDigest: resolution.artifactDigest }) before installation/activation.
```

Each yielded value contains a Buffer for one fully downloaded, size-checked and
SHA-256-checked file, with `expectedBytes` equal to its signed byte length.
`provenance.attempts` records artifact cache/mirror outcomes and redirects. The
whole package is an AsyncIterable, so backpressure retains at most one bounded
file rather than buffering the complete package. A later failure can occur after
earlier files were yielded; F08 must discard incomplete staging. No final yield
or individual digest implies installed/working behavior.

For native indexes, the parser validates the full `ofm-native-registry/1` format:
identities/versions, normalized SDK manifest, distinct runtime hash, file closure,
SDK binding, descriptor-byte hash and full artifact digest. It reconstructs the
same `ofm-artifact/1` descriptor as F06. `artifactDigest` is SHA-256 over the F06
canonical descriptor excluding its `digest`; it is not the hash of a tarball or
the runtime content hash. `artifact.json` bytes must match both their signed
byte hash/length and the reconstructed descriptor of that exact lock.

The full F06 verifier remains mandatory: it independently checks payloads,
manifest bytes, build spec, SDK lock, dependencies, license/notice completeness
and runtime content binding. F07 does not choose a compatible host SDK or claim
package behavior. Its tests pass actual yielded files into the real verifier in
fresh staging; production code does not import the sibling extension checkout.

## Signatures, URL authorization and limits

Index signatures use the existing Ed25519 protocol over exactly
`stableStringify(parsedDocument)`; format and all metadata participate. Unverified
or malformed indexes never become catalog rows. Native metadata is strict, and
conflicting/dropped fields do not receive a partial native identity.

Every initial index/signature/artifact URL and every redirect destination is
checked against that mirror's exact origin plus path-prefix grants before any
request. An allowlist entry ending in `/` covers its subtree; other entries
permit only that exact path. Credentials, queries, fragments and encoded path
traversal are rejected. Remote transport is HTTPS; loopback HTTP is explicitly
supported for local services/tests. Redirects cannot cross into `file:` or
downgrade HTTPS. Redirect chains cap at four. Resources do not inherit arbitrary
network permission from a signed manifest, worker URL or source repository name.

Network reads reuse the existing F04 transport for host proxy/NO_PROXY/TLS
settings. Local reads require a `local` source and authorized file URL roots.
All filesystem ancestors are checked for symlinks/junctions. Cache and local
source directories must be private and protected against untrusted concurrent
writes; this is not an OS sandbox or a defense against a writer owning the host
cache directory.

Default maxima, only reducible by `limits`, are exported as `DEFAULT_LIMITS`:

| Limit | Default |
| --- | --- |
| One index | 16 MiB |
| Authenticated index cache including history | 64 MiB / 64 history records |
| Sources / mirrors / authorities | 64 / 8 per source / 64 |
| Package IDs / versions | 10000 per index / 256 per package |
| Payload files | 128 plus one artifact descriptor |
| One file / full artifact including descriptor | 4 MiB / 64 MiB |
| Per HTTP/local read | 10000 ms |
| Cache TTL / maximum stale age | 6 hours / 30 days |
| Live resolution locks | 1024 |

Actual streamed bytes are capped even without Content-Length. Cancellation stops
network/local reads with `CANCELLED`; deadlines use `SOURCE_TIMEOUT`. Each read
has its own finite deadline; callers needing a total operation deadline supply
an AbortSignal. Concurrent source refreshes share no caller signal; a second
refresh on the same catalog is rejected with `SOURCE_REFRESH_BUSY`. Up to four
independent sources refresh concurrently. Cancellation waits for those workers
to settle before the refresh returns.

## Cache, offline use and revocation

Successful indexes are cached atomically with original document/signature,
source configuration fingerprint, mirror identity and fetch time. Reopening the
catalog verifies signatures under the current host trust/grants and reparses the
document. Cache data does not restore old trust, approval, authority, source kind
or network permission. Namespace/configuration changes reject old cache binding.

An online mirror failure can return the last authenticated cache with `stale`
state and exact failure attempts. `offline: true` never starts a remote request
and also reports stale/offline use. Past the configured maximum age the cache
is rejected. A bad signature is recorded as a signature failure even if a prior
trusted snapshot is used; it is never described as a fresh successful fetch.

Older signed timestamps, same timestamp with changed contents and changes to
known authority/package/version bytes are refused. When a version disappears,
the cache retains signed index witnesses for that identity. Witnesses are
reauthenticated after restart and prevent withdrawn versions returning with new
bytes. Exceeding history limits refuses the new snapshot and preserves the old
trusted snapshot; it does not silently prune identity evidence. Clearing the
trusted host cache clears this local anti-rollback history; there is no external
transparency log or signed monotonic counter in the existing index format.

Artifact byte cache paths include source namespace and immutable artifact digest.
Cached bytes are rehashed before yield and remain subject to current trust and
grants. They never make an unavailable unsigned source trusted. Offline artifact
fetch fails explicitly if any required file is absent/corrupt.

```js
catalog.setGrant({ sourceId, enabled: false })
catalog.revokeTrust(authority)          // or revokeTrust(authority, keyId)
```

These trusted-host mutations apply to previously generated locks and are checked
before each file and after asynchronous download, immediately before yielding.
In-flight revocation cannot release newly downloaded bytes. Previously yielded
bytes cannot be recalled; F08 owns staging cancellation/transaction rollback.

## Explicit local development and legacy compatibility

Unsigned operation is restricted to a source with `kind: 'local'`, file-only
mirrors and a host grant containing `unsignedLocal: true`. Results are labelled
`UNSIGNED_LOCAL_DEVELOPMENT`, with no key ID. The grant is never inferred from a
source UI field or from a loopback URL. A present but invalid signature still
fails; an unsigned-development grant cannot bypass signature failure. Removing
the grant invalidates old locks. Signed local catalogs work through normal trust.

The explicit `legacy` adapter uses the shared v1/v2 parser and original file
size/hash metadata, with no 256-entry truncation. It preserves exclusion policy,
namespace and signature provenance. Its public result has `format: 'legacy'`,
`nativeSupported: false`, `artifactDigest: null`, a distinct `legacyDigest` and
`UNSUPPORTED_NATIVE_LEGACY_ADAPTER_REQUIRED`. Native-format artifacts carrying
legacy manifests are likewise not declared native-supported.

`fetchArtifact` refuses these legacy results with
`UNSUPPORTED_NATIVE_LEGACY_ADAPTER_REQUIRED`. A legacy code-unit size convention,
old signature or source URL cannot become a fabricated native descriptor, API
permission or artifact digest. Actual legacy install adaptation remains owned
by the existing host/parent integration.

## Verification and acceptance boundary

```powershell
node --test --test-timeout=90000 src/plugin-platform/sources/tests/sources.test.mjs
```

Tests use new in-memory fixture Ed25519 keys, real loopback HTTP/local files,
actual F06 builds/verifier, and safe temporary roots. Evidence/logs/hashes are in
`.verify/F07-agent/`. No public registry or production signature is changed.
Parent independently reviews and reruns this mechanism. Production management
API/UI, default native distribution, real-source acquisition, original package
compatibility, real providers and final candidate/platform acceptance remain
NOT_RUN. This module does not mark F07 business/task PASS.
