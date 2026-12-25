/** Local Hub's shared wire contracts. Private engine connections are never DTOs. */
export const SCHEMA_VERSION = 1
export const ENGINE_KINDS = Object.freeze(['llm', 'vlm', 'image', 'video', 'tts', 'asr'])
export const ENGINE_STATES = Object.freeze(['not-installed', 'installing', 'ready', 'starting', 'running', 'stopping', 'error'])
export const JOB_STATES = Object.freeze(['queued', 'running', 'succeeded', 'failed', 'cancelled'])
export const TERMINAL_JOB_STATES = Object.freeze(['succeeded', 'failed', 'cancelled'])
export const CAPABILITY_STATES = Object.freeze(['hidden', 'experimental', 'available'])
export const EVIDENCE_LEVELS = Object.freeze(['SOURCE', 'BUILT', 'TESTED', 'INTEGRATED', 'VERIFIED-REAL'])
export const ERROR_CODES = Object.freeze([
  'eac_service_unavailable',
  'LH_INVALID_INPUT', 'LH_UNAUTHORIZED', 'LH_FORBIDDEN', 'LH_NOT_FOUND', 'LH_METHOD_NOT_ALLOWED',
  'LH_BODY_TOO_LARGE', 'LH_UNSUPPORTED_MEDIA_TYPE', 'LH_DUPLICATE_ID', 'LH_INVALID_MODULE',
  'LH_INVALID_TRANSITION', 'LH_BUSY', 'LH_CLOSED', 'LH_CANCELLED', 'LH_INTERRUPTED',
  'LH_STARTING', 'LH_NOT_READY', 'LH_NOT_SUPPORTED', 'LH_MEMORY_BUDGET', 'LH_OPERATION_FAILED', 'LH_STORAGE_FAILED',
  'LH_STORAGE_UNSAFE', 'LH_PUBLIC_DATA_UNSAFE', 'LH_REPLAY_EXPIRED', 'LH_RATE_LIMITED', 'LH_UNSUPPORTED_7Z',
])

/** @typedef {'SOURCE'|'BUILT'|'TESTED'|'INTEGRATED'|'VERIFIED-REAL'} EvidenceLevel */
/** @typedef {{level: EvidenceLevel, ref?: string, at?: string}} Evidence */
/** @typedef {{id:string, kinds:('llm'|'vlm'|'image'|'video'|'tts'|'asr')[], displayName:string, codeLicense:string, platforms:{os:string,arch:string,backend:string}[], distribution:'download'|'external'}} EngineDescriptor */
/**
 * @typedef {object} Engine
 * @property {() => EngineDescriptor} describe
 * @property {() => object|Promise<object>} status Public state/version/backend/errorCode only.
 * @property {(plan:object, job:JobContext) => Promise<unknown>} install
 * @property {(job:JobContext) => Promise<unknown>} verify
 * @property {(request:object, job:JobContext) => Promise<unknown>} start
 * @property {(job:JobContext) => Promise<unknown>} stop
 * @property {() => Promise<object>} health
 * @property {() => object[]|Promise<object[]>} models
 * @property {(fn:Function) => Promise<unknown>} withConnection Host-only baseUrl + headers callback. Never serialize.
 * @property {(modelId:string,fn:Function,options:{signal?:AbortSignal}) => Promise<unknown>} [withModel] Optional on-demand load/swap using the same private connection callback.
 * @property {(cursor?:string) => object|Promise<object>} logTail
 * @property {() => Promise<void>} close Idempotent; module close must close its engines.
 */
/** @typedef {{id:string,kind:string,state:'queued'|'running'|'succeeded'|'failed'|'cancelled',phase:string,progress:{done:number,total:number|null,unit:string}|null,errorCode?:string,diagnostics?:{requiredBytes:number,availableBytes:number,suggestedContext:number|null},createdAt:string,updatedAt:string,evidence?:Evidence,logs?:{at:string,code:string}[],result?:object}} Job */
/** @typedef {{id:string, signal:AbortSignal, update:(patch:object)=>void, log:(code:string)=>void, evidence:(evidence:Evidence)=>void}} JobContext */
/** @typedef {{id:string,state:'hidden'|'experimental'|'available',evidence:Evidence,engineId?:string,modelId?:string}} Capability */
/** @typedef {{id:string,family:string,params:number,activeParams?:number,files:{name:string,size:number,sha256:string,url:string[]}[],quant:string,minVramGB:number|null,minRamGB:number|null,ctxMax:number|null,mmproj?:string,license:{code:string,weights:string,commercialOk:boolean|null},capabilities:string[],tiers:string[],auxiliaryParams?:{name:string,params:number}[],evidence?:Evidence}} ModelEntry */
/** @typedef {{method:'GET'|'POST'|'PUT'|'PATCH'|'DELETE'|'HEAD',path:string,bodyKeys?:string[],maxBodyBytes?:number,privateResponse?:boolean,handle:Function}} ModuleRoute */
/** @typedef {{id:string,routes:ModuleRoute[],engines:Engine[],capabilities:Capability[],snapshot:()=>object|Promise<object>,close:()=>void|Promise<void>}} HubModule */
/**
 * @typedef {object} HubContext
 * @property {string} dataDir Hub-private directory (not OFM's credential store).
 * @property {object} jobs run({kind}, async job => publicResult) -> Job; get/list/cancel/wait.
 * @property {object} events publish(type, publicData), subscribe(fn), replay(afterId).
 * @property {object} store Hub-only read/write; uses existing safe filesystem authority.
 * @property {object|null} downloads B1's downloader, injected once available.
 * @property {object|null} catalog B1's catalog, injected once available.
 * @property {object|null} hardware B1's hardware read model, injected once available.
 * @property {object} logger Fixed-code logging only, never raw upstream errors.
 * @property {AbortSignal} signal Aborted during hub shutdown.
 * @property {object|null} network Explicitly injected policy transport; no unrestricted fallback.
 * @property {object|null} process Async reservePort({host?}) and spawn([absoluteExecutable,...args],{cwd,env,signal,onStdout,onStderr,onExit}).
 * @property {object|null} archive extract(archivePath,absentDestDir,{maxFiles,maxBytes,maxRatio,signal?}) with owned cancellable system-reader quarantine.
 * @property {object|null} providers Host-only adapters, including eacAudio; credentials never exposed.
 * @property {object|null} voice Host-composed speak/stop port supplied after voice integration.
 * @property {object|null} vision Host-composed vision port supplied after agent/vision integration.
 * @property {object|null} agents Host-composed detect/resolveTarget/workbench/library; library methods must be scoped to the selected agent.
 * @property {object} modelLocations Native chooser snapshot/choose; absent chooser advertises changeSupported:false.
 * @property {object} secrets PRIVATE fixed-scope set/get/delete using existing encrypted native authority.
 * @property {(lease:Function) => Promise<unknown>} withStateKey PRIVATE stable 32-byte journal-key lease; zeroed after callback.
 * @property {object|null} mcp Existing MCP host mount, supplied after agent integration.
 * @property {(voice:object) => void} exposeVoice Host-private one-time B4 adapter handoff; never serialized.
 * @property {() => number} clock Milliseconds since epoch.
 */

/** Fixed numeric projection: never attach a private plan, argv or raw error. */
export function memoryBudgetDiagnostics(value) {
  if (!value || ![value.requiredBytes, value.availableBytes].every(n => typeof n === 'number' && Number.isFinite(n) && n >= 0)
    || !(value.suggestedContext === null || Number.isSafeInteger(value.suggestedContext) && value.suggestedContext >= 128 && value.suggestedContext <= 2 ** 24)) return null
  return { requiredBytes: value.requiredBytes, availableBytes: value.availableBytes, suggestedContext: value.suggestedContext }
}
export class LocalHubError extends Error {
  constructor(code = 'LH_OPERATION_FAILED', status = 400, diagnostics, details) {
    super(ERROR_CODES.includes(code) ? code : 'LH_OPERATION_FAILED')
    this.name = 'LocalHubError'
    this.code = this.message
    this.status = status
    if (this.code === 'LH_MEMORY_BUDGET') {
      const value = memoryBudgetDiagnostics(diagnostics)
      if (value) this.diagnostics = value
    }
    const safe = safeErrorDetails(details)
    if (safe) this.details = safe
  }
}
export function fail(code, status, details) { throw new LocalHubError(code, status, undefined, details) }

/** Error details are a fixed vocabulary: a code plus optional booleans/numbers
 * that the UI already knows how to render. Free-form text never leaves the host. */
export function safeErrorDetails(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const result = {}
  if (typeof value.reason === 'string' && /^[A-Za-z][A-Za-z0-9_:.-]{0,120}$/.test(value.reason)) result.reason = value.reason
  for (const key of ['verified', 'retryable', 'partial']) if (typeof value[key] === 'boolean') result[key] = value[key]
  for (const key of ['model', 'stage', 'policyId']) if (typeof value[key] === 'string' && /^[A-Za-z0-9._:/-]{1,120}$/.test(value[key])) result[key] = value[key]
  return Object.keys(result).length ? result : null
}
export const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value))
export const isId = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,159}$/.test(value) && !value.includes('..') && !value.endsWith('/')
export function assertId(value) { if (!isId(value)) fail('LH_INVALID_INPUT'); return value }
export function assertKeys(value, keys) {
  if (!isRecord(value) || Object.keys(value).some(key => !keys.includes(key))) fail('LH_INVALID_INPUT')
  return value
}
const text = (value, max = 200) => typeof value === 'string' && value.length > 0 && value.length <= max && !/[\u0000-\u001f]/.test(value)
export function validateEvidence(value) {
  assertKeys(value, ['level', 'ref', 'at'])
  if (!EVIDENCE_LEVELS.includes(value.level) || (value.ref !== undefined && (!text(value.ref, 300) || /^(?:[a-z]:[\\/]|\/|https?:)/i.test(value.ref) || value.ref.split(/[\\/]/).includes('..')))) fail('LH_INVALID_INPUT')
  if (value.at !== undefined && (!text(value.at) || !Number.isFinite(Date.parse(value.at)))) fail('LH_INVALID_INPUT')
  if (value.level === 'VERIFIED-REAL' && (!value.ref || !value.at)) fail('LH_INVALID_INPUT')
  return structuredClone(value)
}
export function validateCapability(value) {
  assertKeys(value, ['id', 'state', 'evidence', 'engineId', 'modelId'])
  assertId(value.id)
  if (!CAPABILITY_STATES.includes(value.state)) fail('LH_INVALID_INPUT')
  validateEvidence(value.evidence)
  if (value.state === 'available' && value.evidence.level !== 'VERIFIED-REAL') fail('LH_INVALID_INPUT')
  for (const key of ['engineId', 'modelId']) if (value[key] !== undefined) assertId(value[key])
  return structuredClone(value)
}
export function validateEngineDescriptor(value) {
  assertKeys(value, ['id', 'kinds', 'displayName', 'codeLicense', 'platforms', 'distribution'])
  assertId(value.id)
  if (!text(value.displayName) || !text(value.codeLicense) || !['download', 'external'].includes(value.distribution)
    || !Array.isArray(value.kinds) || !value.kinds.length || value.kinds.some(kind => !ENGINE_KINDS.includes(kind)) || new Set(value.kinds).size !== value.kinds.length
    || !Array.isArray(value.platforms) || value.platforms.length > 50) fail('LH_INVALID_INPUT')
  for (const platform of value.platforms) {
    assertKeys(platform, ['os', 'arch', 'backend'])
    if (!['os', 'arch', 'backend'].every(key => text(platform[key], 80))) fail('LH_INVALID_INPUT')
  }
  return structuredClone(value)
}
export function validateEngine(engine) {
  if (!engine || ['describe', 'status', 'install', 'verify', 'start', 'stop', 'health', 'models', 'withConnection', 'logTail', 'close'].some(key => typeof engine[key] !== 'function')) fail('LH_INVALID_MODULE')
  validateEngineDescriptor(engine.describe())
  return engine
}
export function validateProgress(value) {
  if (value === null) return null
  assertKeys(value, ['done', 'total', 'unit'])
  if (!Number.isFinite(value.done) || value.done < 0 || (value.total !== null && (!Number.isFinite(value.total) || value.total < value.done)) || !text(value.unit, 30)) fail('LH_INVALID_INPUT')
  return { ...value }
}
export function validateJob(value) {
  assertKeys(value, ['id', 'kind', 'state', 'phase', 'progress', 'errorCode', 'diagnostics', 'createdAt', 'updatedAt', 'evidence', 'logs', 'result'])
  assertId(value.id); assertId(value.kind); assertId(value.phase)
  if (!JOB_STATES.includes(value.state) || ![value.createdAt, value.updatedAt].every(at => typeof at === 'string' && Number.isFinite(Date.parse(at))) || value.errorCode !== undefined && !ERROR_CODES.includes(value.errorCode)) fail('LH_INVALID_INPUT')
  validateProgress(value.progress)
  if (value.diagnostics !== undefined) {
    assertKeys(value.diagnostics, ['requiredBytes', 'availableBytes', 'suggestedContext'])
    if (value.errorCode !== 'LH_MEMORY_BUDGET' || !memoryBudgetDiagnostics(value.diagnostics)) fail('LH_INVALID_INPUT')
  }
  if (value.evidence) validateEvidence(value.evidence)
  if (value.logs !== undefined) {
    if (!Array.isArray(value.logs) || value.logs.length > 100) fail('LH_INVALID_INPUT')
    for (const log of value.logs) {
      assertKeys(log, ['at', 'code'])
      if (typeof log.at !== 'string' || !Number.isFinite(Date.parse(log.at)) || typeof log.code !== 'string' || !/^[A-Z][A-Z0-9_]{0,79}$/.test(log.code)) fail('LH_INVALID_INPUT')
    }
  }
  return publicJson(value)
}
export function validateModelEntry(value) {
  assertKeys(value, ['id', 'family', 'params', 'activeParams', 'auxiliaryParams', 'files', 'quant', 'minVramGB', 'minRamGB', 'ctxMax', 'mmproj', 'license', 'capabilities', 'tiers', 'evidence'])
  assertId(value.id)
  if (!text(value.family) || !text(value.quant) || !Number.isFinite(value.params) || value.params < 0) fail('LH_INVALID_INPUT')
  if (value.activeParams !== undefined && (!Number.isFinite(value.activeParams) || value.activeParams < 0)) fail('LH_INVALID_INPUT')
  for (const key of ['minVramGB', 'minRamGB', 'ctxMax']) if (value[key] !== null && (!Number.isFinite(value[key]) || value[key] < 0)) fail('LH_INVALID_INPUT')
  assertKeys(value.license, ['code', 'weights', 'commercialOk'])
  if (!text(value.license.code) || !text(value.license.weights) || ![true, false, null].includes(value.license.commercialOk)) fail('LH_INVALID_INPUT')
  for (const key of ['capabilities', 'tiers']) if (!Array.isArray(value[key]) || value[key].some(item => !isId(item))) fail('LH_INVALID_INPUT')
  if (!Array.isArray(value.files) || !value.files.length || value.files.length > 256) fail('LH_INVALID_INPUT')
  for (const file of value.files) {
    assertKeys(file, ['name', 'size', 'sha256', 'url'])
    if (!text(file.name) || file.name.includes('..') || /[\\/:]/.test(file.name) || !Number.isSafeInteger(file.size) || file.size <= 0 || !/^[a-f0-9]{64}$/.test(file.sha256) || !Array.isArray(file.url) || !file.url.length) fail('LH_INVALID_INPUT')
    for (const address of file.url) {
      let url
      try { url = new URL(address) } catch { fail('LH_INVALID_INPUT') }
      if (url.protocol !== 'https:' || url.username || url.password || url.hash || url.search) fail('LH_INVALID_INPUT')
    }
  }
  if (value.mmproj !== undefined && !text(value.mmproj)) fail('LH_INVALID_INPUT')
  if (value.evidence) validateEvidence(value.evidence)
  if (value.auxiliaryParams !== undefined) {
    if (!Array.isArray(value.auxiliaryParams)) fail('LH_INVALID_INPUT')
    for (const item of value.auxiliaryParams) {
      assertKeys(item, ['name', 'params'])
      if (!text(item.name) || !Number.isFinite(item.params) || item.params < 0) fail('LH_INVALID_INPUT')
    }
  }
  return structuredClone(value)
}

// Defence in depth for module DTOs. This is not a credential sanitiser: producers must
// construct explicit public read models rather than returning engine/upstream objects.
const privateKey = /^(?:baseUrl|endpoint|headers|authorization|cookie|token|apiKey|credential|secret|password|port|pid|dataDir|executable|env)$/i
export function publicJson(value, { maxBytes = 256 * 1024 } = {}) {
  let nodes = 0
  function inspect(item, depth = 0) {
    if (++nodes > 12000 || depth > 24) fail('LH_PUBLIC_DATA_UNSAFE', 500)
    if (item === null || typeof item === 'boolean' || (typeof item === 'number' && Number.isFinite(item))) return
    if (typeof item === 'string') {
      if (item.length > 16000 || /(?:https?:\/\/(?:localhost|127\.\d+\.\d+\.\d+|\[::1\])(?::\d+)?|[a-z]:\\)/i.test(item)) fail('LH_PUBLIC_DATA_UNSAFE', 500)
      return
    }
    if (Array.isArray(item)) { for (const child of item) inspect(child, depth + 1); return }
    if (!isRecord(item)) fail('LH_PUBLIC_DATA_UNSAFE', 500)
    for (const [key, child] of Object.entries(item)) {
      if (privateKey.test(key) || ['__proto__', 'prototype', 'constructor'].includes(key)) fail('LH_PUBLIC_DATA_UNSAFE', 500)
      inspect(child, depth + 1)
    }
  }
  inspect(value)
  const encoded = JSON.stringify(value)
  if (Buffer.byteLength(encoded) > maxBytes) fail('LH_PUBLIC_DATA_UNSAFE', 500)
  return JSON.parse(encoded)
}

/**
 * Bounded JSON copy for privileged module routes that intentionally carry
 * private user content (workflows, memory, reviews). Unlike publicJson it does
 * not reject legitimate local paths, URLs, headers-shaped user data or long
 * documents, but still blocks non-JSON values, prototype keys, excessive depth
 * and unbounded responses.
 */
export function privateJson(value, { maxBytes = 16 * 1024 * 1024, maxNodes = 200000, maxDepth = 48 } = {}) {
  let nodes = 0
  function inspect(item, depth = 0) {
    if (++nodes > maxNodes || depth > maxDepth) fail('LH_PUBLIC_DATA_UNSAFE', 500)
    if (item === null || typeof item === 'boolean' || (typeof item === 'number' && Number.isFinite(item))) return
    if (typeof item === 'string') {
      if (item.length > 4 * 1024 * 1024) fail('LH_PUBLIC_DATA_UNSAFE', 500)
      return
    }
    if (Array.isArray(item)) { for (const child of item) inspect(child, depth + 1); return }
    if (!isRecord(item)) fail('LH_PUBLIC_DATA_UNSAFE', 500)
    for (const [key, child] of Object.entries(item)) {
      if (['__proto__', 'prototype', 'constructor'].includes(key) || key.length > 200) fail('LH_PUBLIC_DATA_UNSAFE', 500)
      inspect(child, depth + 1)
    }
  }
  inspect(value)
  const encoded = JSON.stringify(value)
  if (Buffer.byteLength(encoded) > maxBytes) fail('LH_PUBLIC_DATA_UNSAFE', 500)
  return JSON.parse(encoded)
}
