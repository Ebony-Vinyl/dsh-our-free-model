# Local Hub hardware, catalog and transfers

B1 is the sole authority for hardware inventory, immutable model/engine metadata
and artifact transfer. These modules add no npm dependencies. They import the
existing filesystem protection, atomic-write, file-hash and manager-lock helpers,
plus native-source bounded JSON and Ed25519 trust-key parsing. No remote script,
installer, downloaded executable or model is run by this package.

## Composition and host ports

Import `createHardwareCatalogDownloadsServices` and
`createHardwareCatalogDownloadsModule` from
`packages/local-hub/catalog/module.mjs`. B0 calls the services factory with the
hub-private `dataDir`, `network`, `events`, `signal`, `clock` before freezing `ctx`.
Pass its `hardware`, `catalog`, `downloads` into `ctx`, its `verifyExecutable` into
the host process port, and statically register the module factory. Both expose an
idempotent `close`. The module closes downloads then catalog; the host may call
the services close again safely.

Options are `{modelRoot,hardware:{...},catalog:{trustKeys,refreshSource,
builtinTrusted},downloads:{quotaBytes,maxConnections,bytesPerSecond,...}}`.
An external model root must have been explicitly chosen by the end user.
Constructors create only app-private state/locks and perform no network requests.
Imports validate bundled JSON but perform no explicit filesystem/process/network
I/O. `network.fetch` is a required injected host capability for remote requests;
missing transport fails closed. B0's default loopback-only transport cannot fetch
artifacts. No unrestricted global-fetch fallback exists.

| Export | Host contract |
| --- | --- |
| `hardware/index.mjs:createHardwareService(options)` | `{async snapshot({refresh?}),async refresh()}`; static inventory is cached for 15 seconds |
| `catalog/index.mjs:createCatalogService(options)` | Async construction, bounded signed refresh and catalog read/resolution methods below |
| `downloads/index.mjs:createDownloadService(options)` | Async construction; `ensure({entryId,fileNames?},job) -> {files:[{path,sha256,size}]}`; paths stay private |
| `catalog/executable-trust.mjs:createExecutableTrustVerifier({dataDir,catalog})` | Async callback `verifyExecutable({path,sha256,size}) -> boolean` for B0 spawn; default false |
| `catalog/module.mjs:createHardwareCatalogDownloadsModule(ctx)` | Async factory returning `{id,routes,engines:[],capabilities,snapshot,close}` |

Catalog `listModels({kind?})` and `getModel(id)` are asynchronous. Kind is
`llm|vlm|embedding|rerank|image|video|tts|asr`.
`resolveEngine({engineId,version,os,arch,backend})` returns
`{trusted,entryId,version,backend,file:{name,size,sha256,url[]}|null,
executables:[{path,sha256,size,reviewed}],capabilities}`.
The canonical engine reference is `llamacpp`; aliases `llama.cpp` and `llama-cpp`
normalize to it in engine lookup, model bindings and installed-model projection.
Archive entry IDs such as `llama-cpp-win-cpu-x64` remain immutable. Aliases resolve a pinned matching platform,
architecture, backend and version/build. The returned `version` is the immutable
installation build pin (`b12977` for this catalog), while the row's semantic
version remains `1.1.1`. Unknown `latest` never resolves. Incomplete or unreviewed
executable records force `trusted:false` even for a signed archive.

`resolveModel({modelId,engineId})` returns
`{trusted,entryId,files:[{name,size,sha256,url[]}],bindings:{engineId,component,
params}|null}`. Bindings are explicit declarative metadata, never command text.
An absent binding or trust chain returns `trusted:false`. Sibling modules may
`register(entry)` after strict validation; such runtime registrations remain
untrusted until admitted by a signed catalog/reviewed OFM release. They do not
override existing IDs. `get(id)`, `list({kind})` and `isTrusted(id)` are convenience
host read ports; they may be awaited.

The services factory calls `catalog.bindInstalledDownloads(downloads)` exactly
once. `resolveInstalledModel(id)` returns
`{trusted,modelId,path,sha256,files,engineId,capabilities}` after rehashing every
required installed shard/projector; unknown/missing/changed artifacts return
`trusted:false`. `installedModels()` returns host-private
`[{modelId,engineId,quant,path,sha256,capabilities}]`. These methods never download.
The UI `/models` DTO contains no paths and describes verified download bytes,
which does not establish inference readiness.

## Hardware observations and limits

Snapshot uses the R3 schema: `{schemaVersion,timestamp,os,arch,cpu,ram,devices,
volumes,modelVolume,warnings,errors,tiers}`. Byte fields use binary bytes; names
ending `GB` in catalog profiles are GiB planning values. CPU includes physical and
logical cores, `features` and `osEnabledFeatures` for AVX2/AVX512/AMX/NEON. Unknown
is `null`; probe failures carry fixed reasons and never include raw stderr.
Every subprocess is a fixed executable with argv, a six-second timeout, bounded
UTF-8 output and a small environment that excludes credentials/proxies.

Windows uses one literal read-only PowerShell CIM script and the OS
`IsProcessorFeaturePresent` API. WMI `AdapterRAM` is never used, because it is
uint32 and misleading for iGPUs. Intel Iris/UHD share the host RAM budget; their
VRAM stays unknown. NVIDIA uses the exact fixed `nvidia-smi` inventory query.
AMD/Intel Windows adapters use CIM names/drivers with unknown dedicated memory;
there is no guessed VRAM. Virtual/unknown display adapters have no proposed
backend. Linux uses `/proc` and DRM/sysfs, applies a cgroup v2 memory limit when
present and leaves AMX OS permission unknown. Apple uses fixed sysctl and
`system_profiler SPDisplaysDataType -json`, with one shared RAM budget and an
unknown Metal working-set recommendation. No serials/UUIDs are returned.

Windows fixed volumes report total/free/filesystem; the selected model volume is
re-read with `statfs` on every admission. Linux/macOS inspect the chosen model
volume rather than enumerating remote mounts. A model-root volume below 20 GiB
emits `MODEL_ROOT_BELOW_20_GIB`. Capabilities `tier0`, `tier1`, `tier2`,
`moe-offload`, `apple`, `multi-gpu` are hardware planning classes, not engine
verification. Linux DRM can report VRAM while unified-memory status remains
unknown, so its VRAM is conservatively excluded from admission estimates.

The actual Windows owner-machine probe is saved outside the repo at
`.ofm-task-data/local-hub/evidence/hardware/b1-snapshot.json`, with command/time/
digest in `b1-proof.json`. It detects 4 physical/8 logical CPU cores, Intel shared
graphics, two virtual adapters, no available NVIDIA probe and low model-volume
space. This verifies inventory only; backend load/inference is NOT_RUN.

## Catalog and licenses

`catalog/builtin.json` contains 22 model variants, 23 llama.cpp engine entries
and one sherpa-onnx Windows x64 engine entry
from R3's saved primary metadata. Model tiers include small/mid/high dense,
Qwen3.5/Qwen4 MoE, VLM with all paired projectors, embedding and rerank. Exact
revision, filename, size and published LFS SHA-256 are retained; no weight bytes
were downloaded. Qwen4 Q4_K_M includes all three shards (32,897,838,496 bytes),
35B nominal plus separately recorded auxiliary tables; its first tiny shard
alone is never an installed model. llama.cpp is pinned to v1.1.1/build b12977,
source `1579b02545274244eb159d204218d8dfab37baf0`, with official OS/backend
archives and matched CUDA runtime packs. Unsupported s390x/OpenCL assets are
excluded. Engine extraction/lifecycle is owned by B0/B2/B3/B4.

Every entry requires separate code and weights license, a notices URL,
`commercialOk:boolean|null`, version/revision/platform/backend, capabilities,
tiers and experimental state. A claimed commercial license cannot be unknown,
missing or non-commercial. 16 variants have source LICENSE bytes verified as
Apache-2.0 in R3; license URL and file SHA are included. Six retain unknown weight
license/commercial status where only card labels or missing LICENSE responses
were available. GPU backend/runtime redistribution terms remain unreviewed and
do not inherit the engine MIT grant. All entries are experimental/SOURCE;
published hashes do not claim local recomputation or inference success.

`calculateFit` returns `{fits,tier,estimated:{vram,ram,disk},reasons[]}`. It counts
all shards/projectors, reserves 20% disk and 2 GiB foreground RAM, separates
discrete and unified budgets, and keeps full MoE weights in host/disk estimates.
Its 4K/one-slot working-memory factor is explicitly uncalibrated; KV/recurrent
state/pixel dimensions require the pinned engine estimator before loading.
Unknown free RAM/disk fails admission. A fit result is no performance promise.

Signed refresh is explicit only. `refreshSource:{url,signatureUrl}` and
`trustKeys:[{id,spki}]` are provided by the release integrator, never a browser.
Ed25519 covers exact UTF-8 payload bytes, **not** canonicalized JSON. The native
source key parser/bounded JSON authority is reused; `verifyIndex` has a different
canonical-signature contract and is deliberately not misused. Size is 2 MiB,
future skew is five minutes, `generatedAt` never decreases, and equal-time
different bytes are rejected. Accepted exact payload/signature persist atomically
and are reverified at boot. No release key is bundled by B1. Built-in execution
trust defaults false: `builtinTrusted:true` is reserved for B0 after OFM release
verification. A refresh never happens on import, construction, snapshot or timer.

The fix1 review admits exactly three bundled rows without promoting the whole
catalog: `llama-cpp-win-cpu-x64`, `voice/sherpa-onnx-1.12.17-win-x64`, and
`smollm2-135m-instruct-q4-k-m`. Their source `reviewed:true` records are matched
against the complete validated bundled row digest. Altered rows and runtime
registrations cannot acquire trust by copying that flag; all other builtin rows
still require a signed catalog or host-verified release. `trust.verified:false`
continues to describe the unsigned document; each DTO's `trusted` describes its
individual admission. Module capabilities remain experimental.

Executable member hashes come only from `evidence/llm/smoke-executable-pin.json`
and `evidence/voice/cpu-executable-pin.json`, matched to their pinned archive
hashes. The exact SmolLM2 Q4_K_M file is 105,454,432 bytes, SHA-256
`2e8040ceae7815abe0dcb3540b9995eaa1fa0d2ca9e797d0a635ae4433c68c2d`,
revision `09816acd5d99df7be770d85ea30822623dab342c`, context 8192, tier0 and
minimum RAM 1 GiB. Its digest and size match both the quantizer LFS metadata and
B2's successful historical CPU smoke. Both model cards declare Apache-2.0, but
the pinned base repository has no LICENSE file, so weights remain `unknown` and
`commercialOk:null` under the source-license policy. Sherpa's packaged dependency
grants also remain pending, and Kokoro has no admitted model row. This review
does not enable production speech, other engines, or a fresh inference claim.

Executable trust additionally requires catalog `executables:[{path,sha256,size,
reviewed,evidence?}]` with `reviewed:true`, a trusted engine entry and a new file hash at
the exact fixed `engines/<entryId>/versions/<resolved.version>/<executables.path>`
location, with a separate active receipt owned by the engine manager. Empty lists,
unreviewed hashes and archive hashes alone return false, making B0 spawn
fail `LH_NOT_READY`. Only the two exact smoke executables above carry reviewed
member pins; every other archive retains an empty executable list.

## Transfer and recovery

One injected transport owns all bytes: Range/206 with exact Content-Range,
strong ETag/If-Range, default maximum four concurrent response bodies across
jobs, 8 MiB segments and 30-second request deadlines. Large-file threshold is
32 MiB. Responses ignoring Range restart with one full transfer; they never
append a full body at a resumed offset. Changed/missing ETag or changed mirror
discards prior ranges. A fixed host preference starts with hf-mirror.com on this
PC; HF is fallback because the owner PC blocks it. ModelScope is supported only
for entries with an explicitly pinned byte-identical URL; no fake ModelScope
mapping is synthesized. Redirects validate every hop against that entry's finite
CDN allowlist. Signed redirect query strings stay transient; no credentials,
cookies, proxy secrets, referrers or raw upstream errors enter requests/journals.

Completed ranges are synced then journaled with per-range SHA. Recovery rehashes
them, distrusts incomplete ranges, and always streams the final full-file hash
before same-volume atomic rename into `models/sha256/<digest>`. Byte and size
mismatch quarantine under `.<digest>.<time>.bad`; no installed pointer is written.
Journal and manifest writes use existing atomic helpers. Both downloads and model
roots have a manager lock; path ancestors, symlinks, hardlinks, ADS, device names
and traversal are checked. No archive is extracted or opened/executed here.

Admission checks all selected shards/projectors, current actual volume free
space, file-system limits, quota and in-process reservations before transfer.
Each artifact requires full bytes plus 20% headroom even on resume; this is
conservative for sparse partials. Default quota is 100 GiB, overridable by host.
ENOSPC aborts without promotion. 429/5xx use bounded Retry-After/exponential
backoff; optional global bytes-per-second throttling is cancellable. Public
progress is throttled to 10 Hz plus synced segment boundaries.

`pause`/`cancel` abort in-flight requests and preserve validated ranges. A Job's
AbortSignal detaches that consumer; a shared transfer continues while another
consumer needs it. Same SHA transfers deduplicate. `cleanup({olderThanMs})`
removes inactive partials/quarantine older than seven days when explicitly
invoked; no background cleanup runs. `remove` rejects active transfers/leases;
installed removal requires B0's `canRemoveInstalled` confirmation callback and
otherwise fails closed. Consumers hold `retain(digest)` leases while using bytes.
Orphaned verified content after an interrupted manifest commit can be rehashed
and adopted on the next `ensure`; it is never inferred from filenames alone.

## Management routes and UI DTOs

All relative paths mount below `/api/management/local-hub` after B0 privileged
session/same-origin checks. No browser supplies URLs, paths, tokens or commands.
All POSTs return `{jobId}` from B0 jobs; failed operations use fixed `LH_*` errors.

| Method/path | Body keys / response |
| --- | --- |
| GET `/hardware` | `{hardware:HardwareSnapshot}` for B7 Overview |
| POST `/hardware/refresh` | `{}`; queued inventory refresh |
| GET `/catalog` | `{schemaVersion,generatedAt,trust,models,engines}` for B7 Models |
| POST `/catalog/refresh` | `{}`; queued explicitly configured signed refresh |
| GET `/downloads` | `{downloads:[{id,entryId,name,sha256,size,state,progress,errorCode,updatedAt}]}` |
| POST `/downloads/start` | `{entryId,fileNames?}` |
| POST `/downloads/pause` | `{id}` where id is SHA-256 |
| POST `/downloads/resume` | `{id}` |
| POST `/downloads/cancel` | `{id}` |
| POST `/downloads/remove` | `{id,installed?:boolean}` |
| GET `/models` | `{models:[{id,modelId,displayName,engineId,quant,sha256,files,capabilities,license,fit,trusted,experimental,state:'downloaded-verified',inferenceState:'not-verified'}],artifacts:[{sha256,size,entryIds,verifiedAt,state:'downloaded-verified'}]}` |
| GET `/model-location` | `{location:{id:'model-root',label,userSelected,availableBytes,totalBytes,warningCodes,changeSupported}}` |
| POST `/model-location` | `{}`; invokes injected native chooser through a Job, fails `LH_NOT_READY` when unavailable |

Catalog rows contain display/family/version, license, public file metadata,
experimental evidence, trusted flag, backends/platforms. Model rows add kind,
params/activeParams/auxiliaryParams, quant, context, memory profiles, tiers and
fit result. Engine rows add arch/release/executableTrustReady. No paths or private
engine connections appear. All three module capabilities are `experimental`,
evidence `TESTED`; no synthetic test promotes inference to VERIFIED-REAL.

Typed B7 imports are in `packages/local-hub/catalog/ui-dtos.d.ts`. The 13 routes
are literal registry entries. A root picker requires host
`modelLocations:{snapshot(),choose({signal})}`; snapshot supplies only a safe label,
userSelected and changeSupported. The native choose capability owns applying the
new model root/restarting storage or migration. B1 never accepts an arbitrary
browser path or returns a user's absolute directory. B7 hides the picker when
`changeSupported:false`; default installation has no native picker adapter.

## Focused verification

Run serially on Windows with TEMP/TMP in the assigned D: cache:

```text
node --test --test-concurrency=1 packages/local-hub/hardware/hardware.test.mjs packages/local-hub/catalog/catalog.test.mjs packages/local-hub/catalog/module.test.mjs packages/local-hub/downloads/downloads.test.mjs
```

Tests exercise optional probe degradation/cache/unified memory; exact catalog
goldens and commercial-license rejects; byte-signature/rollback; reviewed
executable hash admission; B0 registry/jobs/path-free DTOs; local HTTP drop/resume,
changed ETag, quarantine, truncated body, mirror fallback, disk/ENOSPC, cancellation,
same-file dedupe, four connections, traversal/redirect rejection and quota/leases.
No external network, model weights or downloaded executable runs are involved.
