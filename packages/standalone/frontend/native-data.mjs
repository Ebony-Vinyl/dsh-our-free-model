import { compareVersions } from '../../../src/semver.js'

/** Native account UI consumes application DTOs, never provider factories or vaults. */
export const channelKey = row => JSON.stringify([row.packageId, row.providerId])
export const accountKey = ref => JSON.stringify([ref.packageId, ref.providerId, ref.accountId])
export const authPending = session => !!session && ['pending', 'waiting'].includes(session.state)
export const sessionParams = session => ({ transactionId: session.transactionId, nonce: session.nonce, ...(session.callbackUri ? { callbackUri: session.callbackUri } : {}) })
export const publicModelId = (scope, model) => 'subscription:native:' + [scope.packageId, scope.providerId, model.id].map(encodeURIComponent).join(':')
export const importKindFor = method => (method?.inputSchema?.properties?.selection?.['x-ofm-importKind'] ?? method?.extensions?.importKind) === 'cli' ? 'cli' : 'desktop'

export function parseImportSnapshot(source, byteLength) {
  if (!Number.isSafeInteger(byteLength) || byteLength < 1 || byteLength > 192 * 1024) throw new Error('IMPORT_FILE_SIZE_INVALID')
  let value
  try { value = JSON.parse(source.replace(/^\uFEFF/, '')) } catch { throw new Error('IMPORT_JSON_INVALID') }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('IMPORT_JSON_OBJECT_REQUIRED')
  return value
}

export function inputFields(schema = {}) {
  const required = new Set(schema.required ?? [])
  return Object.entries(schema.properties ?? {}).map(([id, value]) => ({
    ...value, id, label: value.title ?? id, required: required.has(id),
    sensitive: value.format === 'password' || /key|token|password|secret|code|selection/i.test(id),
    supported: ['string', 'number', 'integer', 'boolean'].includes(value.type),
  }))
}

export function formInput(schema = {}, values = {}) {
  const result = {}
  for (const field of inputFields(schema)) {
    const raw = values[field.id] ?? field.default
    if (raw === undefined || raw === '') {
      if (field.required) throw new Error(`INPUT_REQUIRED: ${field.label}`)
      continue
    }
    if (!field.supported) throw new Error(`INPUT_UNSUPPORTED: ${field.label}`)
    const value = field.type === 'boolean' ? raw === true || raw === 'true' : field.type === 'string' ? String(raw) : Number(raw)
    if (typeof value === 'number' && (!Number.isFinite(value) || field.type === 'integer' && !Number.isInteger(value))) throw new Error(`INPUT_INVALID: ${field.label}`)
    if (field.enum && !field.enum.includes(value)) throw new Error(`INPUT_INVALID: ${field.label}`)
    result[field.id] = value
  }
  return result
}

export function presentationUrl(value) {
  try {
    const url = new URL(value)
    if (url.username || url.password || !(url.protocol === 'https:' || url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))) return null
    return url.href
  } catch { return null }
}

/** An aborted browser flow cancels its HTTP request; waiting sessions need auth.cancel. */
export async function nativeRpc(request, scope, method, params = {}, signal) {
  try {
    return await request('/native/rpc', { ...(scope ? { packageId: scope.packageId, providerId: scope.providerId } : {}), method, params }, signal, { timeoutMs: method === 'auth.begin' || method === 'auth.step' ? 660000 : 60000 })
  } catch (error) {
    let message = error instanceof Error ? error.message : 'NATIVE_REQUEST_FAILED'
    const redact = value => {
      if (typeof value === 'string' && value) message = message.split(value).join('[redacted]')
      else if (value && typeof value === 'object') Object.values(value).forEach(redact)
    }
    redact(params.input)
    redact(params.value)
    if (error?.name === 'AbortError') throw error
    throw Object.assign(new Error(message), { status: error?.status })
  }
}

export function mergeNativeRegistryEntry(entry, owned) {
  if (!owned) return entry
  const pinned = Boolean(entry.pinnedVersion)
  return {
    ...entry,
    installed: true,
    installedVersion: owned.version,
    enabled: owned.enabled === true,
    updateAvailable: !pinned && compareVersions(owned.version, entry.version) < 0,
  }
}
