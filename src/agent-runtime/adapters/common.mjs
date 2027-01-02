import { randomUUID } from 'node:crypto'
import { exactObject, localId, canonical, scopeView } from '../core/guards.mjs'
import { assertContract } from '../../../packages/plugin-sdk/src/index.mjs'

export { randomUUID, localId, canonical, scopeView }
export class ClientBridgeError extends Error {
  constructor(code) { code = /^CLIENT_[A-Z_]{1,80}$/.test(code ?? '') ? code : 'CLIENT_FAILED'; super(code); this.name = 'ClientBridgeError'; this.code = code }
}
export function fail(code) { throw new ClientBridgeError(code) }
export function exact(value, keys, maximum = 1024 * 1024) { try { exactObject(value, keys); json(value, maximum) } catch { fail('CLIENT_INVALID_INPUT') }; return value }
export function json(value, maximum = 1024 * 1024) {
  try { assertContract('JsonValue', value) } catch { fail('CLIENT_INVALID_JSON') }
  if (Buffer.byteLength(JSON.stringify(value)) > maximum) fail('CLIENT_JSON_LIMIT')
  return value
}
export function limit(value, fallback, maximum = 300000) { value ??= fallback; if (!Number.isSafeInteger(value) || value < 1 || value > maximum) fail('CLIENT_INVALID_LIMIT'); return value }
export function checkId(value) { if (!localId(value)) fail('CLIENT_INVALID_INPUT'); return value }
export function safe(error, fallback = 'CLIENT_FAILED') { return error instanceof ClientBridgeError ? error : new ClientBridgeError(fallback) }
export function abortCheck(signal) { if (signal?.aborted) fail('CLIENT_CANCELLED') }
export function deadline(signal, timeoutMs = 10000) {
  abortCheck(signal)
  const controller = new AbortController(), abort = () => controller.abort(), timer = setTimeout(abort, timeoutMs)
  signal?.addEventListener('abort', abort, { once: true }); timer.unref()
  return { controller, signal: controller.signal, close() { clearTimeout(timer); signal?.removeEventListener('abort', abort) } }
}
export function wait(value, signal) {
  abortCheck(signal)
  return new Promise((resolve, reject) => {
    const abort = () => reject(new ClientBridgeError('CLIENT_CANCELLED'))
    signal?.addEventListener('abort', abort, { once: true })
    Promise.resolve(value).then(resolve, reject).finally(() => signal?.removeEventListener('abort', abort))
  })
}
export async function bodyBytes(response, { signal, maxBytes = 1024 * 1024 } = {}) {
  const declared = response.headers.get('content-length')
  const encoding = (response.headers.get('content-encoding') ?? 'identity').trim().toLowerCase()
  const compressed = encoding !== '' && encoding !== 'identity'
  if (declared !== null && (!/^\d+$/.test(declared) || (!compressed && Number(declared) > maxBytes))) { Promise.resolve(response.body?.cancel()).catch(() => {}); fail('CLIENT_RESPONSE_LIMIT') }
  if (!response.body) fail('CLIENT_RESPONSE_INVALID')
  const iterator = response.body[Symbol.asyncIterator](), parts = []; let size = 0, done = false
  try {
    for (;;) {
      const next = await wait(iterator.next(), signal)
      if (next.done) { done = true; break }
      if (!(next.value instanceof Uint8Array)) fail('CLIENT_RESPONSE_INVALID')
      size += next.value.byteLength; if (size > maxBytes) fail('CLIENT_RESPONSE_LIMIT')
      parts.push(Buffer.from(next.value))
    }
    if (!compressed && declared !== null && Number(declared) !== size) fail('CLIENT_RESPONSE_INVALID')
    return Buffer.concat(parts, size)
  } finally { if (!done) Promise.resolve().then(() => iterator.return?.()).catch(() => {}) }
}
export async function responseJson(response, options) {
  if (!/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '')) { Promise.resolve(response.body?.cancel()).catch(() => {}); fail('CLIENT_RESPONSE_INVALID') }
  const bytes = await bodyBytes(response, options)
  try { return json(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)), options.maxBytes) } catch (error) { throw safe(error, 'CLIENT_RESPONSE_INVALID') }
}
