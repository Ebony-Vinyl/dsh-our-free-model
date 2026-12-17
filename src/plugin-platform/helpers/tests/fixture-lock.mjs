import * as fs from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'
import { computeDependencyDigest, PLATFORM } from '../lock.mjs'
import { hashFile } from '../filesystem.mjs'

export const fixturePath = fileURLToPath(new URL('./fixtures/helper.mjs', import.meta.url))
const node = await hashFile(process.execPath)
const script = await hashFile(fixturePath)
const sha = value => createHash('sha256').update(value).digest('hex')
export const permissions = { process: true, files: 'session', ports: 'none', network: [] }
export const finalize = entry => { entry.descriptor.sha256 = computeDependencyDigest(entry); return entry }
export function fixtureLock({ args = [], hostOperations = [], ports = 'none', maxPending = 3, maxFrameBytes = 64 * 1024, platform = PLATFORM } = {}) {
  const runtime = finalize({ descriptor: { id: 'fixture-node', version: process.versions.node, platforms: [platform], sha256: '0'.repeat(64), runtime: 'node', optional: false, size: node.size }, platform, files: [{ path: process.platform === 'win32' ? 'node.exe' : 'node', ...node, executable: true, source: { kind: 'local', path: process.execPath } }], requires: [], permissions: structuredClone(permissions), purpose: 'Verified local Node fixture executable; no third-party download.' })
  const ref = { id: runtime.descriptor.id, version: runtime.descriptor.version, sha256: runtime.descriptor.sha256 }
  const helper = finalize({ descriptor: { id: 'fixture-helper', version: '1.0.0', platforms: [platform], sha256: '0'.repeat(64), runtime: 'cli', optional: false, size: script.size }, platform, files: [{ path: 'helper.mjs', ...script, source: { kind: 'local', path: fixturePath } }], requires: [ref], launch: { runtime: ref, executable: runtime.files[0].path, args: [{ file: 'helper.mjs' }, ...args], maxProcesses: 8, maxMemoryBytes: 512 * 1024 * 1024 }, permissions: { ...structuredClone(permissions), ports }, rpc: { methods: ['echo', 'hang', 'crash', 'huge', 'invalid', 'wrongId', 'fail', 'spawnTree', 'environment', 'hostAuth'], hostOperations, maxFrameBytes, maxPending }, purpose: 'OFM-owned deterministic process/RPC fixture. Does not implement a real provider.' })
  return { lock: { format: 'ofm-helper-lock/1', dependencies: [runtime, helper] }, ref: { id: helper.descriptor.id, version: helper.descriptor.version, sha256: helper.descriptor.sha256 }, runtimeRef: ref, runtime, helper }
}
export function assetLock(bytes, overrides = {}) {
  const entry = finalize({ descriptor: { id: 'fixture-asset', version: '1', platforms: [PLATFORM], sha256: '0'.repeat(64), runtime: 'wasm', optional: true, size: bytes.length }, platform: PLATFORM, files: [{ path: 'locked.bin', sha256: sha(bytes), size: bytes.length, source: { kind: 'host', id: 'fixture-source' } }], requires: [], permissions: structuredClone(permissions), purpose: 'Deterministic locked byte fixture.', ...overrides })
  return { lock: { format: 'ofm-helper-lock/1', dependencies: [entry] }, ref: { id: entry.descriptor.id, version: entry.descriptor.version, sha256: entry.descriptor.sha256 }, entry }
}
