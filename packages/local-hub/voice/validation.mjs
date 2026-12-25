import { createHash } from 'node:crypto'
import { assertKeys, fail, isRecord } from '../contracts.mjs'

export { assertKeys, fail, isRecord }
export const digest = bytes => createHash('sha256').update(bytes).digest('hex')
export const isDigest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
export function id(value) {
  if (typeof value !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(value)) fail('LH_INVALID_INPUT')
  return value
}
export function text(value, max = 4000, empty = false) {
  if (typeof value !== 'string' || (!empty && !value.trim()) || value.length > max || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)) fail('LH_INVALID_INPUT')
  return value.normalize('NFC').trim()
}
export function number(value, min, max) {
  if (!Number.isFinite(value) || value < min || value > max) fail('LH_INVALID_INPUT')
  return value
}
export function language(value) {
  if (typeof value !== 'string' || !/^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,2}$/.test(value)) fail('LH_INVALID_INPUT')
  return value
}
export function date(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT/.test(value) || !Number.isFinite(Date.parse(value))) fail('LH_INVALID_INPUT')
  return value
}
export function aborted(signal) { signal?.throwIfAborted() }
