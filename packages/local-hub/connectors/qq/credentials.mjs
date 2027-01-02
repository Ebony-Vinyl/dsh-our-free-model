import { randomBytes } from 'node:crypto'
import { LocalHubError, assertKeys, isRecord } from '../../contracts.mjs'
import { reject } from '../contracts.mjs'

// Private host-owned keys, never chosen by the browser or included in a DTO.
export const QQ_CREDENTIAL_KEY = 'connectors.qq.official.credentials.v1'
const journalKeyName = 'connectors.qq.official.journal.v1'
export const QQ_CREDENTIAL_BODY_LIMIT = 8192
export const QQ_CREDENTIAL_KEYS = Object.freeze(['appId', 'clientSecret', 'confirmOverwrite'])
const validPair = value => isRecord(value) && typeof value.appId === 'string' && /^[a-zA-Z0-9_-]{4,64}$/.test(value.appId)
  && typeof value.clientSecret === 'string' && /^[\x21-\x7e]{1,4096}$/.test(value.clientSecret)
const masked = appId => appId.length < 6 ? '****' : `${appId.slice(0, 2)}****${appId.slice(-2)}`
const unavailable = () => { throw new LocalHubError('LH_NOT_READY', 503) }

/** Adapt the existing encrypted host KV; no credential file/cache or new vault. */
export function createQqCredentials(ctx, legacy = ctx.secrets) {
  const store = ctx.secrets, clock = ctx.clock ?? Date.now
  const available = () => ['set', 'get', 'delete'].every(key => typeof store?.[key] === 'function')
  const ready = () => { if (!available()) unavailable() }
  async function access(method, ...args) {
    ready()
    // A host exception may contain the submitted secret, including in its code.
    try { return await store[method](...args) } catch { unavailable() }
  }
  async function read() {
    const text = await access('get', QQ_CREDENTIAL_KEY)
    if (text === null || text === undefined) return null
    let value
    try { if (typeof text !== 'string' || text.length > QQ_CREDENTIAL_BODY_LIMIT + 128) unavailable(); value = JSON.parse(text) } catch { unavailable() }
    if (!validPair(value) || typeof value.updatedAt !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value.updatedAt) || !Number.isFinite(Date.parse(value.updatedAt))) unavailable()
    return value
  }
  async function requireConfigured() { if (!await read()) unavailable() }
  async function validateSave(body) {
    ready()
    assertKeys(body, QQ_CREDENTIAL_KEYS)
    if (Buffer.byteLength(JSON.stringify(body)) > QQ_CREDENTIAL_BODY_LIMIT) throw new LocalHubError('LH_BODY_TOO_LARGE', 413)
    if (!validPair(body) || (body.confirmOverwrite !== undefined && typeof body.confirmOverwrite !== 'boolean')) throw new LocalHubError('LH_INVALID_INPUT', 400)
    if (await read() && body.confirmOverwrite !== true) throw new LocalHubError('LH_INVALID_INPUT', 409)
  }
  const port = {
    async withCredential(ref, fn) {
      if (ref !== QQ_CREDENTIAL_KEY) {
        if (typeof legacy?.withCredential !== 'function') reject('NOT_READY')
        return legacy.withCredential(ref, fn)
      }
      let value
      try { value = await read() } catch { reject('NOT_READY') }
      if (!value) reject('NOT_READY')
      return fn({ appId: value.appId, clientSecret: value.clientSecret })
    },
    async withStateKey(instanceId, fn) {
      if (typeof ctx.withStateKey === 'function') {
        try { return await ctx.withStateKey(key => fn(key)) } catch (error) { if (error?.code === 'STORAGE_LOCKED') throw error; unavailable() }
      }
      if (typeof legacy?.withStateKey === 'function') return legacy.withStateKey(instanceId, fn)
      if (instanceId !== 'qq-official') reject('NOT_READY')
      // The journal already owns its filesystem manager lock. Keep its stable
      // AES key inside the same encrypted authority across logout/restart.
      let encoded = await access('get', journalKeyName)
      if (encoded === null || encoded === undefined) {
        const fresh = randomBytes(32)
        try { encoded = fresh.toString('base64'); await access('set', journalKeyName, encoded) } finally { fresh.fill(0) }
      }
      if (typeof encoded !== 'string' || !/^[a-zA-Z0-9+/]{43}=$/.test(encoded)) unavailable()
      const key = Buffer.from(encoded, 'base64')
      try { return await fn(key) } finally { key.fill(0) }
    },
    async remove(ref) {
      if (ref === QQ_CREDENTIAL_KEY) await access('delete', QQ_CREDENTIAL_KEY)
      else if (typeof legacy?.remove === 'function') await legacy.remove(ref)
    },
  }
  // Preserve immediate NOT_READY at the existing Start admission boundary when
  // neither credential authority exists; never enter a gateway retry loop.
  if (!available() && typeof legacy?.withCredential !== 'function') delete port.withCredential
  return {
    port, available, ready, requireConfigured, validateSave,
    async status() {
      const value = await read()
      return value ? { configured: true, appIdMasked: masked(value.appId), updatedAt: value.updatedAt } : { configured: false }
    },
    async save(body, beforeWrite) {
      await validateSave(body)
      await beforeWrite()
      await access('set', QQ_CREDENTIAL_KEY, JSON.stringify({ appId: body.appId, clientSecret: body.clientSecret, updatedAt: new Date(clock()).toISOString() }))
      return { configured: true, appIdMasked: masked(body.appId) }
    },
    async delete() { await access('delete', QQ_CREDENTIAL_KEY); return { configured: false } },
  }
}
