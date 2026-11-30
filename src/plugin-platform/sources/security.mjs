import fs from 'node:fs'
import path from 'node:path'
import { createHash, createPublicKey, verify } from 'node:crypto'

export const ID = /^[a-z][a-z0-9-]{1,47}$/
export const VERSION = /^\d+\.\d+\.\d+(?:-[\w.]+)?$/
export const HASH = /^[a-f0-9]{64}$/
export const fail = code => { const error = new Error(code); error.code = code; throw error }
export const need = (value, code) => { if (!value) fail(code) }
export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
// Identical to the existing extensions/sign-registry.mjs signing protocol.
export function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(row => stableStringify(row ?? null)).join(',')}]`
  if (value !== null && typeof value === 'object') return `{${Object.keys(value).filter(key => value[key] !== undefined).sort().map(key => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`
  return JSON.stringify(value ?? null)
}
export const objectHash = value => sha256(stableStringify(value))
export const exact = (value, keys, code = 'INVALID_SOURCE_CONFIG') => { need(value && Object.getPrototypeOf(value) === Object.prototype && Object.keys(value).every(key => keys.includes(key)), code); return value }
export function json(bytes, maximum = 16 * 1024 * 1024) {
  need(bytes.length <= maximum, 'INDEX_SIZE_LIMIT')
  let value
  try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) } catch { fail('INVALID_JSON') }
  let nodes = 0
  const visit = (item, depth) => {
    need(++nodes <= 1000000 && depth <= 64, 'JSON_COMPLEXITY_LIMIT')
    if (item && typeof item === 'object') for (const child of Object.values(item)) visit(child, depth + 1)
  }
  visit(value, 0); return value
}
export function resourcePath(value) {
  need(typeof value === 'string' && value.length <= 200 && /^[A-Za-z0-9_@+-][A-Za-z0-9._@+-]*(?:\/[A-Za-z0-9_@+-][A-Za-z0-9._@+-]*)*$/.test(value), 'UNSAFE_RESOURCE_PATH')
  need(value.split('/').every(part => !part.endsWith('.') && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part)), 'UNSAFE_RESOURCE_PATH')
  return value
}
export function uniquePaths(values) {
  need(Array.isArray(values), 'INVALID_FILE_SET')
  values.forEach(resourcePath); need(new Set(values.map(value => value.toLowerCase())).size === values.length, 'DUPLICATE_RESOURCE_PATH')
  return values
}
export function safeAbsolute(value) {
  need(typeof value === 'string' && path.isAbsolute(value), 'ABSOLUTE_DIRECTORY_REQUIRED')
  const target = path.resolve(value), anchor = path.parse(target).root
  let cursor = anchor
  for (const part of path.relative(anchor, target).split(path.sep).filter(Boolean)) {
    cursor = path.join(cursor, part)
    try { need(!fs.lstatSync(cursor).isSymbolicLink(), 'SYMLINK_DENIED') } catch (error) { if (error.code !== 'ENOENT') throw error }
  }
  return target
}
export function publicKey(spki) {
  need(typeof spki === 'string' && spki.length <= 256 && /^[A-Za-z0-9+/]+={0,2}$/.test(spki), 'INVALID_TRUST_KEY')
  let key
  try { key = createPublicKey({ key: Buffer.from(spki, 'base64'), format: 'der', type: 'spki' }) } catch { fail('INVALID_TRUST_KEY') }
  need(key.asymmetricKeyType === 'ed25519', 'INVALID_TRUST_KEY'); return key
}
export function verifyIndex(document, signature, keys) {
  need(typeof signature === 'string' && /^[A-Za-z0-9+/]{86}==$/.test(signature), 'SIGNATURE_REQUIRED')
  const bytes = Buffer.from(stableStringify(document)), signed = Buffer.from(signature, 'base64')
  const key = keys.find(row => verify(null, bytes, row.key, signed))
  need(key, 'SIGNATURE_INVALID'); return key.id
}
export function compareVersions(left, right) {
  const parse = value => { const [main, pre] = value.split('-', 2); return { core: main.split('.').map(BigInt), pre: pre?.split('.') } }
  const a = parse(left), b = parse(right)
  for (let index = 0; index < 3; index++) if (a.core[index] !== b.core[index]) return a.core[index] > b.core[index] ? 1 : -1
  if (!a.pre || !b.pre) return a.pre ? -1 : b.pre ? 1 : 0
  for (let index = 0; index < Math.max(a.pre.length, b.pre.length); index++) {
    const x = a.pre[index], y = b.pre[index]
    if (x === y) continue
    if (x === undefined || y === undefined) return x === undefined ? -1 : 1
    const xn = /^\d+$/.test(x), yn = /^\d+$/.test(y)
    if (xn && yn) return BigInt(x) > BigInt(y) ? 1 : -1
    if (xn !== yn) return xn ? -1 : 1
    return x > y ? 1 : -1
  }
  return 0
}
