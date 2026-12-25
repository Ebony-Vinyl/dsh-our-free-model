import path from 'node:path'
import { createHash } from 'node:crypto'
import { assertContract } from '../../../packages/plugin-sdk/src/index.mjs'
import { fail } from './errors.mjs'

export const PLATFORM = `${process.platform}-${process.arch}`
const localId = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const sha = /^[a-f0-9]{64}$/
const copy = value => structuredClone(value)
export function relativeFile(value) {
  if (typeof value !== 'string' || value.length > 240 || !/^[A-Za-z0-9._@+-][A-Za-z0-9._@+/-]*$/.test(value) || value.split('/').some(part => !part || ['.', '..'].includes(part)) || value.split('/').some(part => /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part) || /[. ]$/.test(part))) fail('HELPER_FILE_BOUNDARY')
  return value
}
export function dependencyKey(ref) {
  if (!ref || !localId.test(ref.id) || typeof ref.version !== 'string' || !ref.version || ref.version.length > 128 || !sha.test(ref.sha256)) fail('HELPER_INVALID_LOCK')
  return JSON.stringify([ref.id, ref.version, ref.sha256])
}
export const refOf = entry => ({ id: entry.descriptor.id, version: entry.descriptor.version, sha256: entry.descriptor.sha256 })
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical)
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]))
  return value
}
/** Host lock digest includes payload identities, launch, permissions and transitive refs. */
export function computeDependencyDigest(entry) {
  const { sha256, source, ...descriptor } = entry.descriptor
  const projection = { ...entry, descriptor, files: entry.files.map(({ source, ...file }) => file) }
  return createHash('sha256').update(JSON.stringify(canonical(projection))).digest('hex')
}
export function compileLock(raw, platform = PLATFORM) {
  if (raw?.format !== 'ofm-helper-lock/1' || !Array.isArray(raw.dependencies) || raw.dependencies.length > 512 || typeof platform !== 'string') fail('HELPER_INVALID_LOCK')
  const entries = new Map(), byIdentity = new Map()
  for (const input of raw.dependencies) {
    let entry
    try { assertContract('JsonValue', input); entry = copy(input); assertContract('RuntimeDependency', entry.descriptor) } catch { fail('HELPER_INVALID_LOCK') }
    if (Object.keys(entry).some(key => !['descriptor', 'platform', 'files', 'requires', 'launch', 'permissions', 'rpc', 'purpose'].includes(key))) fail('HELPER_INVALID_LOCK')
    const descriptor = entry.descriptor, key = dependencyKey(descriptor)
    if (!localId.test(descriptor.id) || !descriptor.platforms.includes(entry.platform) || !Array.isArray(entry.files) || !entry.files.length || entry.files.length > 256 || !Array.isArray(entry.requires) || entry.requires.length > 128) fail('HELPER_INVALID_LOCK')
    const fileNames = new Set()
    let total = 0
    for (const file of entry.files) {
      if (Object.keys(file).some(key => !['path', 'sha256', 'size', 'executable', 'source'].includes(key))) fail('HELPER_INVALID_LOCK')
      relativeFile(file.path)
      const folded = file.path.toLowerCase()
      if (fileNames.has(folded) || !sha.test(file.sha256) || !Number.isSafeInteger(file.size) || file.size < 0 || file.size > 512 * 1024 * 1024 || (file.executable !== undefined && typeof file.executable !== 'boolean')) fail('HELPER_INVALID_LOCK')
      fileNames.add(folded); total += file.size
      if (file.source?.kind === 'local') {
        if (!path.isAbsolute(file.source.path) || Object.keys(file.source).some(key => !['kind', 'path'].includes(key))) fail('HELPER_INVALID_LOCK')
      } else if (file.source?.kind === 'host') {
        if (!localId.test(file.source.id) || Object.keys(file.source).some(key => !['kind', 'id'].includes(key))) fail('HELPER_INVALID_LOCK')
      } else fail('HELPER_INVALID_LOCK')
    }
    if (descriptor.size !== undefined && descriptor.size !== total) fail('HELPER_SIZE_MISMATCH')
    for (const ref of entry.requires) dependencyKey(ref)
    const permissions = entry.permissions
    if (!permissions || permissions.process !== true || permissions.files !== 'session' || !['none', 'loopback'].includes(permissions.ports) || !Array.isArray(permissions.network) || permissions.network.length > 64 || Object.keys(permissions).some(key => !['process', 'files', 'ports', 'network'].includes(key))) fail('HELPER_INVALID_LOCK')
    for (const origin of permissions.network) {
      try { const uri = new URL(origin); if (!['https:', 'http:'].includes(uri.protocol) || uri.origin !== origin || uri.username || uri.password) fail('HELPER_INVALID_LOCK') } catch { fail('HELPER_INVALID_LOCK') }
    }
    if (entry.launch) {
      if (Object.keys(entry.launch).some(key => !['runtime', 'executable', 'args', 'maxProcesses', 'maxMemoryBytes'].includes(key))) fail('HELPER_INVALID_LOCK')
      relativeFile(entry.launch.executable)
      if (entry.launch.runtime && !entry.requires.some(ref => dependencyKey(ref) === dependencyKey(entry.launch.runtime))) fail('HELPER_INVALID_LOCK')
      if (!Array.isArray(entry.launch.args) || entry.launch.args.length > 64) fail('HELPER_INVALID_LOCK')
      for (const arg of entry.launch.args) {
        if (typeof arg === 'string') { if (arg.length > 4096 || arg.includes('\0')) fail('HELPER_INVALID_LOCK') }
        else { if (!arg || Object.keys(arg).join() !== 'file') fail('HELPER_INVALID_LOCK'); relativeFile(arg.file); if (!entry.files.some(file => file.path === arg.file)) fail('HELPER_INVALID_LOCK') }
      }
      if (!Number.isInteger(entry.launch.maxProcesses) || entry.launch.maxProcesses < 1 || entry.launch.maxProcesses > 32 || !Number.isSafeInteger(entry.launch.maxMemoryBytes) || entry.launch.maxMemoryBytes < 32 * 1024 * 1024 || entry.launch.maxMemoryBytes > 4 * 1024 ** 3) fail('HELPER_INVALID_LOCK')
      const rpc = entry.rpc
      if (!rpc || !Array.isArray(rpc.methods) || !Array.isArray(rpc.hostOperations) || rpc.methods.length > 128 || rpc.hostOperations.length > 32 || [...rpc.methods, ...rpc.hostOperations].some(name => !localId.test(name)) || Object.keys(rpc).some(key => !['methods', 'hostOperations', 'maxFrameBytes', 'maxPending'].includes(key)) || !Number.isInteger(rpc.maxFrameBytes) || rpc.maxFrameBytes < 128 || rpc.maxFrameBytes > 1024 * 1024 || !Number.isInteger(rpc.maxPending) || rpc.maxPending < 1 || rpc.maxPending > 64) fail('HELPER_INVALID_LOCK')
    } else if (entry.rpc !== undefined) fail('HELPER_INVALID_LOCK')
    if (typeof entry.purpose !== 'string' || !entry.purpose || entry.purpose.length > 1000 || computeDependencyDigest(entry) !== descriptor.sha256) fail('HELPER_DIGEST_MISMATCH')
    const identity = JSON.stringify([descriptor.id, descriptor.version, entry.platform])
    if (byIdentity.has(identity) && byIdentity.get(identity) !== descriptor.sha256) fail('HELPER_LOCK_CONFLICT')
    if (entries.has(key)) fail('HELPER_INVALID_LOCK')
    byIdentity.set(identity, descriptor.sha256); entries.set(key, entry)
  }
  const resolve = ref => { const entry = entries.get(dependencyKey(ref)); if (!entry) fail('HELPER_DEPENDENCY_MISSING'); if (entry.platform !== platform) fail('HELPER_PLATFORM_UNSUPPORTED'); return entry }
  const closure = ref => {
    const ordered = [], active = new Set(), seen = new Set()
    const visit = current => {
      const entry = resolve(current), key = dependencyKey(current)
      if (active.has(key)) fail('HELPER_DEPENDENCY_CYCLE')
      if (seen.has(key)) return
      active.add(key); for (const child of entry.requires) visit(child); active.delete(key); seen.add(key); ordered.push(entry)
    }
    visit(ref); return ordered
  }
  // Validate the complete closure, including unselected platforms, before trusting it.
  for (const entry of entries.values()) for (const ref of entry.requires) if (!entries.has(dependencyKey(ref))) fail('HELPER_DEPENDENCY_MISSING')
  return { entries, resolve, closure }
}
