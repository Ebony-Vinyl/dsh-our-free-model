# Local Hub contracts v1

`packages/local-hub/contracts.mjs` is the executable authority. This package uses
Node builtins and existing OFM modules only. Architecture ADR-0004 fixes ownership.

Module entrypoints export a named factory, e.g. `createLlmModule(ctx)`. B0 imports
it explicitly in `registry.mjs`. Every factory returns
`{id,routes:[],engines:[],capabilities:[],snapshot,close}`. Empty arrays are required;
`snapshot()` returns an explicit public JSON read model, `close()` is idempotent
and closes the module's engines, requests and children. Constructors do not download,
start engines, read real agent configs or silently check upstream versions.

`ctx` has `{dataDir,jobs,events,store,downloads,catalog,hardware,logger,signal,network,process,clock}`.
`dataDir` is `<OFM_HOME>/local-hub`; missing feature ports are `null`, not unrestricted
fallbacks. B1's hardware/catalog/download authority is injected during composition.
Additional stable ports can be requested from B0; never reach into application
settings or another module's private storage.

`createLocalHub({createServices})` calls the host-supplied factory with the frozen
hub foundation `{dataDir,jobs,events,store,logger,signal,clock}`, before registry
boot. It consumes `{hardware,catalog,downloads,verifyExecutable,close}` and joins
`close` on shutdown/failed boot. B1's `createHardwareCatalogDownloadsServices(ctx,
options)` is connected here after its reviewed merge; builtin trust stays false.
`ports.voice` and `ports.vision` accept either a host-only port or a zero-argument
callback returning the currently composed port (null before ready). These getters
allow voice/vision factories to expose their narrow adapters without importing
each other's private implementation. They are never invoked through HTTP.
The same deferred host callback convention applies to `ports.agents` and
`ports.mcp`. B5 expects `ctx.agents.{detect,resolveTarget,workbench,library}`;
the library adapter must scope operations to the selected agent and cannot
reuse a global materialization call. MCP mount/stdio proxy access stays narrow.
Missing agents/vision/MCP adapters remain null and operations fail LH_NOT_READY.
`ctx.modelLocations.{snapshot(),choose({signal})}` is a host native chooser;
the default snapshot has `changeSupported:false,userSelected:false` and choose
fails LH_NOT_READY. No browser-supplied absolute model path is accepted.

`ctx.secrets.{set(key,stringValue),get(key),delete(key)}` is PRIVATE host access;
only `connectors.qq.official.credentials.v1` is accepted. `get` returns string or
null and must never enter JSON/SSE/logs. It reuses the existing native auth
authority's encrypted package-secret store, scoped to Local Hub in a private
owned directory; legacy plaintext channel credentials are not used. It opens
only on an explicit secret operation, with an exclusive lifetime writer lock.
`ctx.withStateKey(async keyBytes => result)` leases a stable 32-byte journal key,
persisted through that same encrypted authority before first use. The temporary
buffer is cleared after the callback; do not retain it. Host close joins leases
before closing the authority. No OS-keychain protection claim is made: existing
Windows user/SYSTEM DACL or POSIX owner-only key-file protections apply.

Frozen host ports (all asynchronous):

- `ctx.hardware.snapshot({refresh?}) -> HardwareSnapshot`.
- `ctx.downloads.ensure({entryId,fileNames?}, job) -> {files:[{path,sha256,size}]}`;
  returned paths are host-private, never UI DTOs. B1 supplies these ports.
- `ctx.archive.extract(archivePath,destDir,{maxFiles,maxBytes,maxRatio,signal?}) -> {files:[]}`;
  destDir must NOT exist; its parent must already exist within the hub dataDir.
  The host creates and atomically promotes it. Signal cancels listing/extraction
  through the existing owned process-tree helper and is checked before promote.
  Uses only the OS-supplied tar/bsdtar reader (ZIP/TAR/gzip/bz2/7z where supported).
  Names/types/declared sizes are preflighted, then ONE extraction writes a fresh
  quarantine directory with owner/permissions/xattrs disabled where supported.
  The entire tree is checked for exact declared file sizes, links/junctions,
  traversal, ADS/device names, case collisions and count/byte/ratio bounds before
  atomic promote. This relies on the same system parser for listing/extraction,
  avoiding repeated decompression per member; malformed/unsupported metadata
  fails closed. maxBytes is configurable up to 16 GiB, maxFiles to 100000, with
  free-space preflight. Callers pass catalog-derived declared bounds, never an
  unbounded UI value. No downloaded unpacker. Unsupported 7z: `LH_UNSUPPORTED_7Z`.
  Ordinary safe punctuation (including `!` in espeak voice paths) is allowed.
  This is a dedicated archive-name policy, not the plugin-lock `relativeFile`
  whitelist: parentheses, brackets and Unicode are permitted; leading `-`
  segments, controls, ADS/drive/absolute paths, traversal, links and devices fail.
  Both listing and extraction set LANG=C and LC_ALL=C with a private HOME/TEMP.
- `ctx.process.reservePort({host:'127.0.0.1'}) -> {port,release()}`; reservation is
  held until `await release()` immediately before engine bind. Ports stay private.
- `ctx.process.spawn(argv,{cwd,env,signal,onStdout,onStderr,onExit}) -> {pid,stop(graceMs)}`;
  ONE argv array, `argv[0]` is an absolute verified executable. Await this call.
  cwd is a dedicated hub-owned session directory; environment is a strict explicit
  allowlist, never inherited credentials/proxy settings. Stop owns the process tree.
  Callbacks are `onStdout(Buffer)`, `onStderr(Buffer)`, `onExit({code,signal})`.
  Private HF/Torch/XDG cache locations are rebased under the owned process session;
  offline/no-telemetry engine flags may only be explicitly set to `1`.
  Verification tries B1's catalog record and then each registered engine's optional
  `verifyExecutable({path,sha256,size})` callback, which must rehash/check its
  admitted installation manifest. A missing/false verifier fails closed.
- `ctx.network.loopbackFetch(url,opts)` uses numeric loopback, authenticated
  engine connections and direct transport with redirects rejected.
- `ctx.providers.nvidiaAudio` wraps the existing NVIDIA adapter; no feature reads
  aggregate credentials. `synthesize({text,voice,format,speed?,emotion?,signal})`
  returns `{bytes,mediaType:'audio/wav'}`; `transcribe({audio,format,signal})` returns
  `{text}`; `listVoices({signal?})` returns `{configured,clone:false,voices:[{id,
  language}],tts:true,asr:true,formats:['wav'],speeds:[1]}`. Missing configured access
  fails `LH_NOT_READY`; signals are honored. Emotion beyond neutral is unsupported
  by the existing provider. `ctx.voice` / `ctx.mcp` are host-composed only after the
  voice/agents builders provide their final narrow signatures.

Missing ports fail `LH_NOT_READY`; modules never supply unrestricted download,
spawn, extract or fetch fallbacks. Hardware discovery is not backend verification.

An Engine implements `describe,status,install,verify,start,stop,health,models,
withConnection,logTail,close` (see the JSDoc types). Its descriptor has
`{id,kinds,displayName,codeLicense,platforms:[{os,arch,backend}],distribution}`.
`distribution` is `download|external`; kinds are `llm|vlm|image|video|tts|asr`.
Status states are `not-installed|installing|ready|starting|running|stopping|error`.
Engine connections are available only via a host callback; never serialize a
base URL, port, headers, token, executable or environment. Execution requires
verified files, argv arrays, loopback and per-session authentication.
An engine may add `withModel(modelId, fn, {signal})` to load/swap on demand. The
gateway uses this instead of the running-state precheck and `withConnection` when
provided; its callback receives the same private connection record.

`ctx.jobs.run({kind,phase?}, async job => publicResult)` returns a queued Job DTO.
The runner receives `{id,signal,update({phase?,progress?}),log(fixedCode),evidence(value)}`.
Use its AbortSignal for all transports, waits and children; check it before atomic
commit. A handler returning after abort cannot mark success. `get(id)`, `list()`,
`cancel(id)` and `wait(id)` use the same authority. States are
`queued -> running -> succeeded|failed|cancelled`; queued cancellation is allowed.
Cancellation becomes terminal when the handler has settled, so it cannot falsely
claim an engine stopped. Logs are bounded fixed-code records, never raw stderr.
Terminal summaries persist; interrupted historical jobs become failed/LH_INTERRUPTED.

`ctx.events.publish(type, publicData)` emits an ordered replayable SSE record.
Use fixed event types (`job.updated`, `capability.updated`, or a module-prefixed
type), explicit DTOs and bounded updates. No audio/media bytes or raw prompts in
SSE. Public JSON rejects private connection fields and absolute Windows paths.

Capability DTO: `{id,state:hidden|experimental|available,evidence:{level,ref?,at?},
engineId?,modelId?}`. Levels are `SOURCE|BUILT|TESTED|INTEGRATED|VERIFIED-REAL`.
`available` requires `VERIFIED-REAL`, a relative evidence ref and timestamp; the
registry cannot establish evidence truth merely by validating those fields.
Unverified operations remain experimental/hidden. Downloads, digest verification,
process readiness and actual inference are separate facts.

ModelEntry: `{id,family,params,activeParams?,auxiliaryParams?,files:[{name,size,
sha256,url:[httpsMirror]}],quant,minVramGB,minRamGB,ctxMax,mmproj?,license:{code,
weights,commercialOk},capabilities:[],tiers:[],evidence?}`. `params` is the nominal
total; auxiliary embedding/MTP tables belong in `auxiliaryParams` and the actual
artifact byte budget. Unknown memory/context is `null`. Code and weight licenses
are separate; `commercialOk` is true/false/null, never guessed from the engine
license. All files of a sharded model/projector are included in disk admission.
Voice consent/profile and media workflow schemas remain module-owned contracts.

Routes: `{method,path,bodyKeys?,maxBodyBytes?,handle}`. Paths are relative to
`/api/management/local-hub`, e.g. `/engines/llm/:id/start`. Supported methods are
GET/POST/PUT/PATCH/DELETE/HEAD; parameters occupy a full segment. `handle` receives
`{ctx,params,query,body,req,res,signal,lang}` and returns public JSON, or writes a
bounded authenticated media response directly. Mutations require `bodyKeys`; the
host rejects unknown JSON keys and limits bytes (default 64 KiB, max 1 MiB).
GET/HEAD have no body. Core `/status`, `/capabilities`, `/jobs`, `/events` are reserved.
Duplicate module, engine, capability and method/path identities abort boot.

All shared errors are fixed `LH_*` strings in `ERROR_CODES`. Modules may keep
their own fixed internal error vocabulary but map errors to a shared code at the
HTTP boundary. Never send raw Error messages, upstream response bodies or keys.
## Integrated host adapters

The existing standalone listener mounts the agent MCP handler before forwarding;
it requires its own service-scoped capability, exact loopback Host and no Origin.
Management cookies and forwardKey do not grant MCP authority. Bindings restore
only after the listener origin is known. Constructors neither probe native home
directories nor activate an agent. Native targets require host-selected home and
overrides; the default uses existing managed workbench descriptors.

`ctx.agents.library` delegates plan/apply/rollback to the existing workbench
library. Its resource `clientId` is persisted in the same library state; the
existing transaction and manifest materialize only the selected client. A stale
plan, running client, changed owned file or cross-client receipt fails closed.
The public global resource editor cannot broaden scoped resources.

`ports.agentVoiceSelection` and `ports.playback:{scoped:true,play,stop}` enable the
B4-to-B5 adapter. `play({scope,bytes,mediaType,signal})` must consume the selected
device/output and `stop({scope})` must stop that scope only. With no selected
profile or scoped playback consumer, mouth remains NOT_READY. No discarded audio
is acknowledged as spoken. All capabilities remain experimental.

`ports.agentVisionModelId` explicitly selects local vision. B1 installed trust
and vision capability are checked per request; B2 receives bounded image bytes,
no tools and the request signal. Its cache revision includes the signed catalog
digest. No cloud, URL fetch, screen capture or clipboard fallback is supplied.

B1 `getAdmitted(id)` is a host-only projection for B4's legacy `get().reviewed`:
only a trusted document member is reviewed, and engine entries additionally need
nonempty reviewed executable pins. Raw catalog `get` stays unchanged and ordinary
registrations gain no trust. B1 installed byte fields are separately projected to
B2's `id/modelPath` contract; they never enter public model DTOs.
