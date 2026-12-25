// Exact OFM artifact verifier consumer. The extension repo owns the implementation;
// this host wrapper supplies its locked SDK and exposes only verification.
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath, pathToFileURL } from 'node:url'

const packageRoot = fileURLToPath(new URL('../../../', import.meta.url))
const root = fileURLToPath(new URL('./consumer/', import.meta.url))
const sdkAuthority = fileURLToPath(new URL('../../../packages/plugin-sdk/', import.meta.url))
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex')
function requireValue(value, code) { if (!value) { const error = new Error(code); error.code = code; throw error } }
function resolvePackageBase(base) {
  const realPkg = fs.realpathSync(packageRoot)
  const relative = path.relative(path.resolve(packageRoot), path.resolve(base))
  requireValue(relative && !relative.startsWith('..') && !path.isAbsolute(relative), 'ARTIFACT_VERIFIER_PATH_UNSAFE')
  let cursor = realPkg
  for (const part of relative.split(path.sep).filter(Boolean)) {
    cursor = path.join(cursor, part)
    requireValue(!fs.lstatSync(cursor).isSymbolicLink(), 'ARTIFACT_VERIFIER_SYMLINK')
  }
  requireValue(fs.lstatSync(cursor).isDirectory(), 'ARTIFACT_VERIFIER_PATH_UNSAFE')
  return cursor
}
function read(safeBase, relative) {
  requireValue(/^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/.test(relative) && relative.split('/').every(part => !['.', '..'].includes(part)), 'ARTIFACT_VERIFIER_PATH_UNSAFE')
  let cursor = safeBase
  for (const part of relative.split('/')) { cursor = path.join(cursor, part); requireValue(!fs.lstatSync(cursor).isSymbolicLink(), 'ARTIFACT_VERIFIER_SYMLINK') }
  const stat = fs.lstatSync(cursor)
  // Package managers such as pnpm hard-link installed package files from a
  // shared content-addressable store (nlink > 1); integrity is enforced by SHA-256 locks.
  requireValue(stat.isFile() && !stat.isSymbolicLink() && stat.size <= 4 * 1024 * 1024, 'ARTIFACT_VERIFIER_FILE_UNSAFE')
  const bytes = fs.readFileSync(cursor)
  requireValue(bytes.length === stat.size, 'ARTIFACT_VERIFIER_FILE_CHANGED')
  return bytes
}
function verifyConsumerState() {
  const consumerRoot = resolvePackageBase(root), sdkRoot = resolvePackageBase(sdkAuthority)
  const lock = JSON.parse(read(consumerRoot, 'consumer.lock.json')), { digest, ...core } = lock
  requireValue(core.format === 'ofm-artifact-verifier/1' && hash(JSON.stringify(core)) === digest && Array.isArray(core.files) && core.files.length > 0 && core.files.length <= 128, 'ARTIFACT_VERIFIER_LOCK_INVALID')
  const expected = new Set(['consumer.lock.json'])
  for (const row of lock.files) {
    requireValue(!expected.has(row.path), 'ARTIFACT_VERIFIER_DUPLICATE_FILE'); expected.add(row.path)
    const bytes = read(consumerRoot, row.path)
    requireValue(bytes.length === row.bytes && hash(bytes) === row.sha256, 'ARTIFACT_VERIFIER_BYTES_MISMATCH')
  }
  const visit = (directory, prefix = '') => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      requireValue(!entry.isSymbolicLink(), 'ARTIFACT_VERIFIER_SYMLINK')
      const relative = prefix + entry.name
      if (entry.isDirectory()) visit(path.join(directory, entry.name), relative + '/')
      else requireValue(expected.delete(relative), 'ARTIFACT_VERIFIER_UNLOCKED_FILE')
    }
  }
  visit(consumerRoot); requireValue(expected.size === 0, 'ARTIFACT_VERIFIER_MISSING_FILE')
  const sdkLock = JSON.parse(read(consumerRoot, 'sdk/sdk.lock.json'))
  requireValue(sdkLock.artifactDigest === lock.sdkArtifactDigest && sdkLock.artifactDigest === hash(JSON.stringify(sdkLock.files)), 'ARTIFACT_VERIFIER_SDK_LOCK_MISMATCH')
  for (const row of sdkLock.files) {
    requireValue(/^artifact\/(?:src|generated)\/[A-Za-z0-9.-]+$/.test(row.path), 'ARTIFACT_VERIFIER_SDK_LOCK_MISMATCH')
    const bytes = read(sdkRoot, row.path.slice('artifact/'.length))
    requireValue(bytes.length === row.bytes && hash(bytes) === row.sha256, 'ARTIFACT_VERIFIER_SDK_AUTHORITY_DRIFT')
  }
  return { consumerRoot, summary: { digest: lock.digest, sdkArtifactDigest: lock.sdkArtifactDigest, files: lock.files.length } }
}
export function verifyConsumer() { return verifyConsumerState().summary }
const initial = verifyConsumerState()
const api = await import(pathToFileURL(path.join(initial.consumerRoot, 'scripts/artifact-lib/index.mjs')).href)
export function verifyArtifact(directory, { expectedDigest } = {}) {
  verifyConsumer()
  try {
    return api.verifyArtifact(directory, { expectedDigest, expectedSdk: api.sdkBinding() })
  } catch (error) {
    if (error && typeof error === 'object' && !error.code) {
      const code = /^([A-Z][A-Z0-9_]{2,})(?::|$)/.exec(String(error.message ?? ''))?.[1]
      if (code) {
        try { Object.defineProperty(error, 'code', { value: code, configurable: true, writable: true }) } catch { /* best effort */ }
      }
    }
    throw error
  }
}
export const artifactVerifierBinding = () => ({ ...verifyConsumer(), sdk: api.sdkBinding() })
