import {
  SDK_CONTRACT, MANIFEST_SCHEMA_VERSION, PROVIDER_API_VERSION, CONTRIBUTION_KINDS,
  OPERATION_KINDS, PLUGIN_ENTRYPOINT, CONTRACT_SCHEMAS, PROVIDER_METHODS, schemaDocument,
} from './spec.mjs'
import { assertContract, validateContract, validateSchema, ContractValidationError } from './validate.mjs'
export { allManifestSchemaDocument, LEGACY_MANIFEST_SCHEMAS } from './legacy-schema.mjs'
export { excludedIdentity, assertIdentityAllowed, filterContributions, assessPackageContributions, assessManifestAdmission } from './policy.mjs'
export {
  parseLegacyManifest, safePluginPath, satisfiesApiVersion, PLUGIN_API_VERSION, PLUGIN_KINDS, PAGE_ICONS, PLUGIN_CAPABILITIES,
} from './legacy.mjs'
export {
  SDK_CONTRACT, MANIFEST_SCHEMA_VERSION, PROVIDER_API_VERSION, CONTRIBUTION_KINDS,
  OPERATION_KINDS, PLUGIN_ENTRYPOINT, CONTRACT_SCHEMAS, PROVIDER_METHODS, schemaDocument,
  assertContract, validateContract, validateSchema, ContractValidationError,
}
export const schemaByName = name => {
  if (!Object.hasOwn(CONTRACT_SCHEMAS, name)) throw new TypeError(`unknown contract ${name}`)
  return structuredClone(CONTRACT_SCHEMAS[name])
}
const copy = value => structuredClone(value)
function fail(code, message) { const error = new Error(message); error.code = code; throw error }

/** An explicit discriminator. Future formats never fall back to v1. */
export function classifyManifest(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return { kind: 'invalid', schemaVersion: null }
  const version = raw.schemaVersion === undefined ? 1 : raw.schemaVersion
  return version === 1 || version === 2 ? { kind: 'legacy', schemaVersion: version }
    : version === 3 ? { kind: 'native', schemaVersion: 3 }
      : { kind: 'unsupported', schemaVersion: version }
}

export function normalizeManifestV3(raw) {
  assertContract('ManifestV3', raw)
  const manifest = copy(raw)
  const contributionCount = Object.values(manifest.contributes).reduce((count, entries) => count + entries.length, 0)
  if (contributionCount === 0) fail('EMPTY_CONTRIBUTIONS', 'manifest must declare at least one contribution')
  const codeKinds = ['providers', 'channels', 'enhancements', 'hooks', 'tools', 'agents']
  if (codeKinds.some(kind => manifest.contributes[kind]?.length) && (!manifest.main || !manifest.main.endsWith('.mjs'))) {
    fail('MISSING_CODE_ENTRY', 'code contributions require an explicit .mjs main and files list')
  }
  const files = new Set(manifest.files ?? [])
  if (manifest.main && !files.has(manifest.main)) fail('UNDECLARED_FILE', 'main must appear in files')
  for (const group of ['pages', 'panels']) for (const page of manifest.contributes[group] ?? []) {
    if (!page.entry.endsWith('.html')) fail('INVALID_PAGE_ENTRY', `${group}.${page.id} must have an .html entry`)
    if (!files.has(page.entry)) fail('UNDECLARED_FILE', `page ${page.id} entry must appear in files`)
  }
  for (const [kind, entries] of Object.entries(manifest.contributes)) {
    const seen = new Set()
    for (const entry of entries) {
      if (entry.id !== undefined && seen.has(entry.id)) fail('DUPLICATE_CONTRIBUTION', `${kind} repeats ${entry.id}`)
      if (entry.id !== undefined) seen.add(entry.id)
    }
  }
  const providerIds = new Set()
  for (const provider of [...(manifest.contributes.providers ?? []), ...(manifest.contributes.channels ?? [])]) {
    if (providerIds.has(provider.id)) fail('DUPLICATE_PROVIDER', `providers/channels repeat provider ${provider.id}`)
    providerIds.add(provider.id)
    for (const model of provider.models ?? []) if (model.providerId !== provider.id) fail('PROVIDER_MISMATCH', 'model belongs to another provider')
  }
  return { ...manifest, requires: manifest.requires ?? [], optionalCapabilities: manifest.optionalCapabilities ?? [], config: manifest.config ?? [] }
}

function compareVersion(left, right) {
  const parse = value => /^(\d+)\.(\d+)\.(\d+)(?:-([\w.]+))?$/.exec(String(value))
  const a = parse(left), b = parse(right)
  if (!a || !b) return null
  for (let index = 1; index <= 3; index++) if (+a[index] !== +b[index]) return Math.sign(+a[index] - +b[index])
  if (a[4] === b[4]) return 0
  if (!a[4]) return 1
  if (!b[4]) return -1
  const aParts = a[4].split('.'), bParts = b[4].split('.')
  for (let index = 0; index < Math.max(aParts.length, bParts.length); index++) {
    const x = aParts[index], y = bParts[index]
    if (x === y) continue
    if (x === undefined) return -1
    if (y === undefined) return 1
    const numericX = /^\d+$/.test(x), numericY = /^\d+$/.test(y)
    if (numericX && numericY) return Math.sign(+x - +y)
    if (numericX !== numericY) return numericX ? -1 : 1
    return x < y ? -1 : 1
  }
  return 0
}

/** Compact API ranges only; unsupported grammar returns false, never permissive. */
export function satisfiesProviderApiRange(range, version) {
  if (typeof range !== 'string' || compareVersion(version, version) === null) return false
  if (range === '*') return true
  const full = value => value.split('.').concat(['0', '0']).slice(0, 3).join('.')
  const bounded = /^>=\s*(\d+(?:\.\d+){0,2})(?:\s+<\s*(\d+(?:\.\d+){0,2}))?$/.exec(range)
  if (bounded) return compareVersion(version, full(bounded[1])) >= 0 && (!bounded[2] || compareVersion(version, full(bounded[2])) < 0)
  const simple = /^(\^|~)?(\d+)(?:\.(\d+|x))?(?:\.(\d+|x))?$/.exec(range)
  if (!simple) return false
  const [, operator, major, minor, patch] = simple
  const [vMajor, vMinor] = version.split('.').map(Number)
  if (vMajor !== +major) return false
  if (!minor || minor === 'x') return true
  if (!operator) return vMinor === +minor && (!patch || patch === 'x' || compareVersion(version, `${major}.${minor}.${patch}`) === 0)
  const floor = `${major}.${minor}.${patch && patch !== 'x' ? patch : 0}`
  if (compareVersion(version, floor) < 0) return false
  return operator === '^' || vMinor === +minor
}

/** No capability is inferred from the SDK's presence. Host advertises actuality. */
export function negotiateManifest(raw, host = {}) {
  const format = classifyManifest(raw)
  const reasons = []
  if (format.kind === 'invalid') fail('CONTRACT_INVALID', 'manifest must be an object')
  if (format.kind === 'legacy') return {
    state: 'legacy', compatible: false, apiCompatible: false, schemaVersion: format.schemaVersion,
    reasons: [{ code: 'LEGACY_ADAPTER_REQUIRED', message: 'use the existing v1/v2 parser and worker adapter' }],
    missingOptional: [],
  }
  if (format.kind === 'unsupported') return {
    state: 'pending', compatible: false, apiCompatible: false, schemaVersion: format.schemaVersion,
    reasons: [{ code: 'HOST_UPGRADE_REQUIRED', message: `unsupported manifest format ${String(format.schemaVersion)}` }],
    missingOptional: [],
  }
  const manifest = normalizeManifestV3(raw)
  const add = (code, message) => reasons.push({ code, message })
  if (!(host.manifestVersions ?? []).includes(3)) add('MANIFEST_UPGRADE_REQUIRED', 'host does not declare manifest 3 support')
  if (!(host.providerApis ?? []).includes(3)) add('PROVIDER_API_UPGRADE_REQUIRED', 'host does not declare provider API 3 execution support')
  const contributionKinds = new Set(host.contributionKinds ?? [])
  for (const kind of Object.keys(manifest.contributes)) {
    if (manifest.contributes[kind].length > 0 && !contributionKinds.has(kind)) add('CONTRIBUTION_UPGRADE_REQUIRED', `host does not implement contribution ${kind}`)
  }
  const capabilities = new Set(host.capabilities ?? [])
  const providers = [...(manifest.contributes.providers ?? []), ...(manifest.contributes.channels ?? [])]
  if (manifest.minHost && (compareVersion(host.hostVersion, manifest.minHost) ?? -1) < 0) add('HOST_VERSION_UPGRADE_REQUIRED', `minimum host ${manifest.minHost} is not satisfied`)
  if (manifest.apiVersion && !satisfiesProviderApiRange(manifest.apiVersion, host.providerApiVersion)) add('PROVIDER_API_RANGE_UPGRADE_REQUIRED', `provider API range ${manifest.apiVersion} is not satisfied`)
  const operations = new Set(host.operationKinds ?? [])
  for (const kind of new Set(providers.flatMap(provider => provider.operationKinds))) if (!operations.has(kind)) add('OPERATION_UPGRADE_REQUIRED', `host does not execute operation ${kind}`)
  for (const dependency of manifest.runtimeDependencies ?? []) {
    if (dependency.optional) continue
    const ready = (host.runtimeDependencies ?? []).some(actual => actual.id === dependency.id && actual.version === dependency.version && actual.sha256 === dependency.sha256 && actual.state === 'ready')
    if (!ready) add('RUNTIME_DEPENDENCY_REQUIRED', `runtime dependency ${dependency.id} ${dependency.version} is not ready with the declared digest`)
  }
  const platformAllowed = manifest.platforms?.some(platform => platform === host.platform
    || ['darwin', 'win32', 'linux'].includes(platform) && host.platform?.startsWith(platform + '-'))
  if (manifest.platforms?.length && !platformAllowed) add('PLATFORM_UNSUPPORTED', 'current host platform is not declared by this package')
  const required = [...manifest.requires, ...providers.flatMap(provider => provider.requiredCapabilities ?? [])]
  for (const capability of new Set(required)) if (!capabilities.has(capability)) add('CAPABILITY_UPGRADE_REQUIRED', `host does not implement required capability ${capability}`)
  const optional = [...manifest.optionalCapabilities, ...providers.flatMap(provider => provider.optionalCapabilities ?? [])]
  return {
    state: reasons.length === 0 ? 'compatible' : 'pending', compatible: reasons.length === 0,
    apiCompatible: reasons.length === 0, schemaVersion: 3, providerApi: 3, reasons,
    missingOptional: [...new Set(optional)].filter(capability => !capabilities.has(capability)),
  }
}

/** Compatibility DTO for the old plugin center; this never authorizes a worker. */
export function toLegacyViewV3(raw, { source = 'registry', host = {} } = {}) {
  const manifest = normalizeManifestV3(raw)
  const negotiation = negotiateManifest(manifest, host)
  const contributes = manifest.contributes
  const channels = [...(contributes.providers ?? []), ...(contributes.channels ?? [])]
  const pages = [...(contributes.pages ?? []), ...(contributes.panels ?? [])]
  const kinds = []
  if (channels.length) kinds.push('channel')
  if ((contributes.enhancements?.length ?? 0) + (contributes.hooks?.length ?? 0)) kinds.push('enhancement')
  if (pages.length) kinds.push('page')
  for (const [key, kind] of [['tools', 'tool'], ['agents', 'agent']]) if (contributes[key]?.length) kinds.push(kind)
  const kind = kinds.length === 1 ? kinds[0] : 'bundle'
  return {
    ...manifest, minHost: manifest.minHost ?? '0.0.0', apiVersion: manifest.apiVersion ?? '3',
    kind, kinds, type: channels.length ? 'channel' : kinds.includes('enhancement') ? 'enhancement' : pages.length ? 'page' : kind,
    pages, files: manifest.files ?? [], main: manifest.main ?? '', models: channels.flatMap(provider => provider.models ?? []),
    hooks: [], // API 3 events are not legacy onRequest/onModels/onUsage methods.
    apiCompatible: negotiation.apiCompatible, negotiation,
    essential: source === 'builtin' && raw.essential === true,
    ...(source === 'builtin' ? { builtin: true } : {}),
  }
}

export function accountKey(accountRef) {
  assertContract('AccountRef', accountRef)
  return JSON.stringify([accountRef.packageId, accountRef.providerId, accountRef.accountId])
}

/** Pure revision check. Actual credential persistence/locking belongs to F03. */
export function applyCredentialRevision(account, update) {
  assertContract('AccountSummary', account)
  assertContract('CredentialUpdate', update)
  if (accountKey(account.accountRef) !== accountKey(update.accountRef)) fail('ACCOUNT_MISMATCH', 'credential update belongs to another account')
  if (account.revision !== update.expectedRevision) fail('REVISION_CONFLICT', 'credential revision changed; stale update rejected')
  if (update.credential.revision !== account.revision + 1) fail('REVISION_CONFLICT', 'next credential revision must advance exactly once')
  return { ...copy(account), revision: update.credential.revision, credential: copy(update.credential) }
}

/** Promise coalescing only: no token cache or implicit authentication. */
export function createSingleFlight() {
  const pending = new Map()
  return (accountRef, operation) => {
    const key = accountKey(accountRef)
    if (pending.has(key)) return pending.get(key)
    const promise = Promise.resolve().then(operation).finally(() => { if (pending.get(key) === promise) pending.delete(key) })
    pending.set(key, promise)
    return promise
  }
}

const authTransitions = {
  pending: ['waiting', 'completed', 'cancelled', 'expired', 'failed'],
  waiting: ['waiting', 'completed', 'cancelled', 'expired', 'failed'],
  completed: [], cancelled: [], expired: [], failed: [],
}
export function transitionAuth(session, event, { now = Date.now() } = {}) {
  assertContract('AuthSession', session)
  if (event.transactionId !== session.transactionId || event.nonce !== session.nonce) fail('AUTH_CORRELATION_FAILED', 'auth transaction/nonce mismatch')
  if (session.callbackUri !== undefined && event.callbackUri !== session.callbackUri) fail('AUTH_CORRELATION_FAILED', 'auth callback URI mismatch')
  if (now >= session.expiresAt && event.state !== 'expired') fail('AUTH_EXPIRED', 'auth transaction expired')
  if (!authTransitions[session.state].includes(event.state)) fail('INVALID_TRANSITION', `auth cannot transition ${session.state} to ${event.state}`)
  const next = { ...copy(session), state: event.state, ...(event.error ? { error: event.error } : {}) }
  assertContract('AuthSession', next)
  return next
}

const operationTransitions = {
  queued: ['running', 'failed', 'cancelled', 'expired'], running: ['running', 'succeeded', 'failed', 'cancelled', 'expired'],
  succeeded: [], failed: [], cancelled: [], expired: [],
}
/** Serializable handles can be restored, then checked without switching account. */
export function transitionOperation(handle, nextState, { accountRef, error, progress } = {}) {
  assertContract('OperationHandle', handle)
  if (accountKey(handle.accountRef) !== accountKey(accountRef)) fail('ACCOUNT_MISMATCH', 'job is bound to its original account')
  if (handle.providerId !== handle.accountRef.providerId) fail('PROVIDER_MISMATCH', 'job provider/account mismatch')
  if (!operationTransitions[handle.state].includes(nextState)) fail('INVALID_TRANSITION', `job cannot transition ${handle.state} to ${nextState}`)
  const next = { ...copy(handle), state: nextState, ...(error ? { error } : {}), ...(progress === undefined ? {} : { progress }) }
  assertContract('OperationHandle', next)
  return next
}

/** Finite fixture verifier; the host still owns live backpressure and abort. */
export function validateExecuteSequence(events) {
  if (!Array.isArray(events) || events.length === 0) fail('EMPTY_STREAM', 'execute sequence is empty')
  const requestId = events[0].requestId
  let terminal = false
  for (let index = 0; index < events.length; index++) {
    const event = assertContract('ExecuteEvent', events[index])
    if (terminal) fail('EVENT_AFTER_TERMINAL', 'execute event followed a terminal event')
    if (event.requestId !== requestId || event.sequence !== index) fail('EVENT_CORRELATION_FAILED', 'execute request/sequence mismatch')
    if (index === 0 && event.type !== 'start') fail('MISSING_START', 'execute sequence must begin with start')
    terminal = ['finish', 'error', 'cancelled'].includes(event.type)
  }
  if (!terminal) fail('MISSING_TERMINAL', 'execute sequence has no finish/error/cancelled event')
  return { requestId, eventCount: events.length, terminal: events.at(-1).type }
}

/** Higher priority runs first; equal-priority registration order is stable. */
export function sortHooks(hooks) {
  hooks.forEach(hook => assertContract('HookDescriptor', hook))
  return hooks.map((hook, index) => ({ hook, index })).sort((a, b) => b.hook.priority - a.hook.priority || a.index - b.index).map(value => value.hook)
}
