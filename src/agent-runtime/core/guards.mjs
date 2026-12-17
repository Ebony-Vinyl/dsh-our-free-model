import { assertContract, validateSchema } from '../../../packages/plugin-sdk/src/index.mjs'

export const MAX_JSON_BYTES = 1024 * 1024
export const localId = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value)
export function fault(code) { const error = new Error(code); error.code = code; return error }
export function requireThat(condition, code) { if (!condition) throw fault(code) }
export function exactObject(value, keys, code = 'INVALID_INPUT') {
  requireThat(value && Object.getPrototypeOf(value) === Object.prototype && Object.keys(value).every(key => keys.includes(key)), code)
  return value
}
export function validateJson(value) {
  try { assertContract('JsonValue', value) } catch { throw fault('INVALID_JSON') }
  requireThat(Buffer.byteLength(JSON.stringify(value)) <= MAX_JSON_BYTES, 'JSON_LIMIT')
  return value
}
/** F05 runtime methods are JSON-only. Close F02 streams before rejecting them. */
export async function jsonResult(value, code = 'INVALID_JSON') {
  if (value && typeof value[Symbol.asyncIterator] === 'function') {
    try { await value.return?.() } catch { /* preserve the JSON contract error */ }
    throw fault(code)
  }
  return validateJson(value)
}
export function checkSchema(schema, value, code) {
  validateJson(value)
  requireThat(validateSchema(schema, value).length === 0, code)
}
export function scopeView(scope) {
  exactObject(scope, ['packageIds', 'permissions', 'accountRef'], 'SCOPE_REQUIRED')
  for (const [key, pattern] of [['packageIds', /^[a-z][a-z0-9-]{1,47}$/], ['permissions', /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/]]) {
    requireThat(Array.isArray(scope[key]) && scope[key].length <= 256 && new Set(scope[key]).size === scope[key].length && scope[key].every(item => typeof item === 'string' && pattern.test(item)), 'INVALID_SCOPE')
  }
  requireThat(scope.packageIds.length > 0, 'INVALID_SCOPE')
  if (scope.accountRef !== undefined) {
    try { assertContract('AccountRef', scope.accountRef) } catch { throw fault('INVALID_SCOPE') }
    requireThat(scope.packageIds.includes(scope.accountRef.packageId), 'INVALID_SCOPE')
  }
  return structuredClone(scope)
}
export function permit(scope, packageId, permissions = [], accountRequired = false) {
  const checked = scopeView(scope)
  requireThat(checked.packageIds.includes(packageId) && permissions.every(permission => checked.permissions.includes(permission)), 'PERMISSION_DENIED')
  requireThat(!accountRequired || checked.accountRef?.packageId === packageId, 'ACCOUNT_REQUIRED')
  if (checked.accountRef) requireThat(checked.accountRef.packageId === packageId, 'ACCOUNT_SCOPE_MISMATCH')
  return checked.accountRef
}
export function currentContribution(runtime, packageId, kind, id) {
  const installed = runtime.describe(packageId)
  requireThat(installed.enabled && runtime.registry.has(packageId, kind, id), 'CONTRIBUTION_UNAVAILABLE')
  const row = runtime.registry.list({ packageId, kind }).find(item => item.id === id)
  requireThat(row && row.version === installed.manifest.version, 'CONTRIBUTION_CHANGED')
  return { installed, row }
}
export function timeLimit(value = 5000) { requireThat(Number.isSafeInteger(value) && value >= 1 && value <= 300000, 'INVALID_TIMEOUT'); return value }
export async function bounded(operation, { signal, timeoutMs = 5000 } = {}) {
  timeLimit(timeoutMs)
  if (signal?.aborted) throw fault('CANCELLED')
  const controller = new AbortController()
  let timer, listener
  const stopped = new Promise((resolve, reject) => {
    listener = () => { controller.abort(); reject(fault('CANCELLED')) }
    signal?.addEventListener('abort', listener, { once: true })
    timer = setTimeout(() => { controller.abort(); reject(fault('TIMEOUT')) }, timeoutMs)
  })
  try { return await Promise.race([Promise.resolve().then(() => operation(controller.signal)), stopped]) }
  finally { clearTimeout(timer); signal?.removeEventListener('abort', listener) }
}
const publicCodes = new Set(['CANCELLED', 'TIMEOUT', 'RPC_TIMEOUT', 'PERMISSION_DENIED', 'ACCOUNT_REQUIRED', 'ACCOUNT_SCOPE_MISMATCH', 'SCOPE_REQUIRED', 'INVALID_SCOPE', 'TOOL_NOT_FOUND', 'INVALID_TOOL_INPUT', 'INVALID_TOOL_OUTPUT', 'INVALID_JSON', 'JSON_LIMIT', 'CONTRIBUTION_UNAVAILABLE', 'CONTRIBUTION_CHANGED', 'PACKAGE_DISABLED', 'PACKAGE_CHANGED'])
export function toolFailure(error) {
  const code = publicCodes.has(error?.code) ? error.code : 'TOOL_EXECUTION_FAILED'
  return { isError: true, error: { code, message: code === 'TOOL_EXECUTION_FAILED' ? 'Tool execution failed' : code } }
}
export const canonical = value => Array.isArray(value) ? `[${value.map(canonical).join(',')}]` : value && typeof value === 'object' ? `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}` : JSON.stringify(value)
