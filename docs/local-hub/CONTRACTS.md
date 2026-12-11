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

Frozen host ports (all asynchronous):

- `ctx.hardware.snapshot({refresh?}) -> HardwareSnapshot`.
- `ctx.downloads.ensure({entryId,fileNames?}, job) -> {files:[{path,sha256,size}]}`;
  returned paths are host-private, never UI DTOs. B1 supplies these ports.
- `ctx.archive.extract(archivePath,destDir,{maxFiles,maxBytes,maxRatio}) -> {files:[]}`;
  ZIP/TAR (including gzip TAR) stream through bounded Node builtins. bz2/7z use
  an OS-supplied archive reader when available, with list/type/size preflight and
  per-member stdout byte limits. Every output path is host-opened, staged, checked
  and atomically promoted; links, traversal, Windows ADS, devices and bombs are
  rejected. No downloaded unpacker. Unsupported 7z fails `LH_UNSUPPORTED_7Z`.
- `ctx.process.reservePort({host:'127.0.0.1'}) -> {port,release()}`; reservation is
  held until `await release()` immediately before engine bind. Ports stay private.
- `ctx.process.spawn(argv,{cwd,env,signal,onStdout,onStderr,onExit}) -> {pid,stop(graceMs)}`;
  ONE argv array, `argv[0]` is an absolute verified executable. Await this call.
  cwd is a dedicated hub-owned session directory; environment is a strict explicit
  allowlist, never inherited credentials/proxy settings. Stop owns the process tree.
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
