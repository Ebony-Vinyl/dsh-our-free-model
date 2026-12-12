import { fail } from './errors.mjs'
import { parseVersion } from '../../semver.js'
export const HASH = /^[a-f0-9]{64}$/
export function packageId(value) { if (typeof value !== 'string' || !/^[a-z][a-z0-9-]{1,47}$/.test(value)) fail('INSTALL_INVALID_INPUT'); return value }
export function exactVersion(value) { if (typeof value !== 'string' || value.length > 128 || value.trim() !== value || !parseVersion(value)) fail('INSTALL_INVALID_VERSION'); return value }
export function relativeFile(value) {
  if (typeof value !== 'string' || value.length > 240 || !/^[A-Za-z0-9_@+-][A-Za-z0-9._@+/-]*$/.test(value) || value.split('/').some(part => !part || ['.', '..'].includes(part) || /[. ]$/.test(part) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) fail('INSTALL_FILE_BOUNDARY')
  return value
}
