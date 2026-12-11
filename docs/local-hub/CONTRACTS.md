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
