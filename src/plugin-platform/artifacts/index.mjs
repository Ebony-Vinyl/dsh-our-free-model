// Exact OFM artifact verifier consumer. The extension repo owns the implementation;
// this host wrapper supplies its locked SDK and exposes only verification.
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = fileURLToPath(new URL('./consumer/', import.meta.url))
const sdkAuthority = fileURLToPath(new URL('../../../packages/plugin-sdk/', import.meta.url))
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex')
function requireValue(value, code) { if (!value) { const error = new Error(code); error.code = code; throw error } }
function read(base, relative) {
  requireValue(/^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/.test(relative) && relative.split('/').every(part => !['.', '..'].includes(part)), 'ARTIFACT_VERIFIER_PATH_UNSAFE')
  const file = path.resolve(base, relative), anchor = path.parse(file).root
  let cursor = anchor
  for (const part of path.relative(anchor, file).split(path.sep).filter(Boolean)) { cursor = path.join(cursor, part); requireValue(!fs.lstatSync(cursor).isSymbolicLink(), 'ARTIFACT_VERIFIER_SYMLINK') }
  const stat = fs.lstatSync(file)
  requireValue(stat.isFile() && stat.nlink === 1 && stat.size <= 4 * 1024 * 1024, 'ARTIFACT_VERIFIER_FILE_UNSAFE')
  const bytes = fs.readFileSync(file)
  requireValue(bytes.length === stat.size, 'ARTIFACT_VERIFIER_FILE_CHANGED')
  return bytes
}
export function verifyConsumer() {
  const lock = JSON.parse(read(root, 'consumer.lock.json')), { digest, ...core } = lock
  requireValue(core.format === 'ofm-artifact-verifier/1' && hash(JSON.stringify(core)) === digest && Array.isArray(core.files) && core.files.length > 0 && core.files.length <= 128, 'ARTIFACT_VERIFIER_LOCK_INVALID')
  const expected = new Set(['consumer.lock.json'])
  for (const row of lock.files) {
    requireValue(!expected.has(row.path), 'ARTIFACT_VERIFIER_DUPLICATE_FILE'); expected.add(row.path)
    const bytes = read(root, row.path)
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
  visit(root); requireValue(expected.size === 0, 'ARTIFACT_VERIFIER_MISSING_FILE')
  const sdkLock = JSON.parse(read(root, 'sdk/sdk.lock.json'))
  requireValue(sdkLock.artifactDigest === lock.sdkArtifactDigest && sdkLock.artifactDigest === hash(JSON.stringify(sdkLock.files)), 'ARTIFACT_VERIFIER_SDK_LOCK_MISMATCH')
  for (const row of sdkLock.files) {
    requireValue(/^artifact\/(?:src|generated)\/[A-Za-z0-9.-]+$/.test(row.path), 'ARTIFACT_VERIFIER_SDK_LOCK_MISMATCH')
    const bytes = read(sdkAuthority, row.path.slice('artifact/'.length))
    requireValue(bytes.length === row.bytes && hash(bytes) === row.sha256, 'ARTIFACT_VERIFIER_SDK_AUTHORITY_DRIFT')
  }
  return { digest: lock.digest, sdkArtifactDigest: lock.sdkArtifactDigest, files: lock.files.length }
}
verifyConsumer()
const api = await import(pathToFileURL(path.join(root, 'scripts/artifact-lib/index.mjs')).href)
export function verifyArtifact(directory, { expectedDigest } = {}) {
  verifyConsumer()
  return api.verifyArtifact(directory, { expectedDigest, expectedSdk: api.sdkBinding() })
}
export const artifactVerifierBinding = () => ({ ...verifyConsumer(), sdk: api.sdkBinding() })
