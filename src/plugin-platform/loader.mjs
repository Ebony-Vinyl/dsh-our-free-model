import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import vm from 'node:vm'
import { serialize } from 'node:v8'
import { isMainThread, parentPort, workerData } from 'node:worker_threads'
import { normalizeManifestV3, assertContract } from '../../packages/plugin-sdk/src/index.mjs'
import { platformError } from './capabilities.mjs'

export const LOADER_CONTRACT = 'ofm-native-mechanism/1'
export const MAX_RPC_BYTES = 1024 * 1024
export const contentHash = bytes => crypto.createHash('sha256').update(bytes).digest('hex')
const canonical = value => Array.isArray(value) ? `[${value.map(canonical).join(',')}]` : value && typeof value === 'object' ? `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}` : JSON.stringify(value)
/** Digest of executable content only; distinct from F06's full artifact digest. */
export const runtimeContentHash = (manifest, files) => contentHash(canonical({ manifest: normalizeManifestV3(manifest), files }))

function filePath(root, relative) {
  if (typeof relative !== 'string' || !/^[A-Za-z0-9._@+-]+(?:\/[A-Za-z0-9._@+-]+)*$/.test(relative) || relative.split('/').some(part => part === '.' || part === '..')) throw platformError('UNSAFE_PACKAGE_PATH')
  const file = path.resolve(root, relative)
  const actual = fs.realpathSync(file), difference = path.relative(root, actual)
  if (difference.startsWith('..') || path.isAbsolute(difference) || !fs.statSync(actual).isFile()) throw platformError('UNSAFE_PACKAGE_PATH')
  return actual
}

/** Read every declared byte. Installation never evaluates an entry point. */
export function inspectPackage(input, { maxFiles = 128, maxFileBytes = 4 * 1024 * 1024, maxBytes = 64 * 1024 * 1024 } = {}) {
  for (const value of [maxFiles, maxFileBytes, maxBytes]) if (!Number.isSafeInteger(value) || value < 1) throw new TypeError('package limits must be positive integers')
  const manifest = normalizeManifestV3(input.manifest)
  const root = fs.realpathSync(input.root)
  const files = structuredClone(input.files)
  if (!files || Array.isArray(files) || typeof files !== 'object') throw platformError('PACKAGE_DIGESTS_REQUIRED')
  const names = Object.keys(files).sort()
  if (!names.length || names.length > maxFiles || canonical(names) !== canonical([...(manifest.files ?? [])].sort())) throw platformError('PACKAGE_FILE_SET_MISMATCH')
  const sources = Object.create(null)
  let size = 0
  for (const name of names) {
    if (!/^[a-f0-9]{64}$/.test(files[name])) throw platformError('PACKAGE_DIGEST_REQUIRED')
    const target = filePath(root, name), stat = fs.statSync(target)
    if (stat.size > maxFileBytes) throw platformError('PACKAGE_FILE_TOO_LARGE', name)
    if (size + stat.size > maxBytes) throw platformError('PACKAGE_TOO_LARGE')
    const bytes = fs.readFileSync(target)
    if (bytes.byteLength > maxFileBytes) throw platformError('PACKAGE_FILE_TOO_LARGE', name)
    size += bytes.byteLength
    if (size > maxBytes) throw platformError('PACKAGE_TOO_LARGE')
    if (contentHash(bytes) !== files[name]) throw platformError('PACKAGE_DIGEST_MISMATCH', name)
    sources[name] = bytes.toString('utf8')
  }
  if (input.packageSha256 !== undefined) throw platformError('AMBIGUOUS_PACKAGE_DIGEST', 'use runtimeContentSha256 and verified artifactDigest separately')
  const runtimeContentSha256 = runtimeContentHash(manifest, files)
  if (input.runtimeContentSha256 !== undefined && input.runtimeContentSha256 !== runtimeContentSha256) throw platformError('PACKAGE_DIGEST_MISMATCH')
  if (input.artifactDigest !== undefined && !/^[a-f0-9]{64}$/.test(input.artifactDigest)) throw platformError('INVALID_ARTIFACT_DIGEST')
  // F06 validates the full artifact (SDK/dependencies/license included). Preserve
  // that verified identity as provenance; do not claim it equals content bytes.
  const provenance = input.artifactDigest === undefined ? {} : { artifactDigest: input.artifactDigest }
  return { descriptor: { root, manifest, files, runtimeContentSha256, ...provenance }, sources }
}

async function workerMain() {
  // This VM/worker limits accidental interference. It is NOT an OS security sandbox.
  // No host import, filesystem, process, credential or network capability is granted.
  const { manifest, sources } = workerData
  const context = vm.createContext({ setTimeout, clearTimeout, TextEncoder, TextDecoder, AbortController, URL, URLSearchParams, structuredClone, console: Object.freeze({ log() {}, warn() {}, error() {} }) }, { codeGeneration: { strings: false, wasm: false } })
  const modules = new Map(), active = new Map()
  const errorReply = (requestId, error) => parentPort.postMessage({ type: 'error', requestId, error: { code: typeof error.code === 'string' ? error.code : 'PLUGIN_ERROR', message: String(error.message).slice(0, 1000) } })
  const checkResult = value => {
    if (serialize(value).byteLength > MAX_RPC_BYTES) throw platformError('RPC_PAYLOAD_TOO_LARGE')
    // VM objects have a different Object.prototype. Clone into the worker realm
    // before applying the SDK's plain-JSON check, as postMessage will also do.
    const cloned = structuredClone(value)
    if (serialize(cloned).byteLength > MAX_RPC_BYTES) throw platformError('RPC_PAYLOAD_TOO_LARGE')
    assertContract('JsonValue', cloned)
    return cloned
  }
  const moduleFor = name => {
    if (modules.has(name)) return modules.get(name)
    if (!Object.hasOwn(sources, name) || !name.endsWith('.mjs')) throw platformError('UNDECLARED_MODULE', name)
    const module = new vm.SourceTextModule(sources[name], {
      context, identifier: name,
      importModuleDynamically() { throw platformError('DYNAMIC_IMPORT_DENIED') },
    })
    modules.set(name, module)
    return module
  }
  const entry = moduleFor(manifest.main)
  await entry.link((specifier, referencing) => {
    if (!specifier.startsWith('./') && !specifier.startsWith('../')) throw platformError('HOST_IMPORT_DENIED')
    const target = path.posix.normalize(path.posix.join(path.posix.dirname(referencing.identifier), specifier))
    if (target.startsWith('../') || target.startsWith('/')) throw platformError('UNSAFE_PACKAGE_PATH')
    return moduleFor(target)
  })
  await entry.evaluate()
  if (typeof entry.namespace.createPlugin !== 'function') throw platformError('MISSING_PLUGIN_FACTORY')
  const plugin = await entry.namespace.createPlugin(Object.freeze({ contract: LOADER_CONTRACT, packageId: manifest.id, version: manifest.version }))
  if (!plugin || typeof plugin !== 'object') throw platformError('INVALID_PLUGIN_FACTORY')
  const staticKinds = new Set(['pages', 'panels', 'menus'])
  for (const [kind, entries] of Object.entries(manifest.contributes)) for (const contribution of entries) {
    if (!staticKinds.has(kind) && !plugin[kind]?.[contribution.id]) throw platformError('MISSING_CONTRIBUTION_HANDLER', `${kind}/${contribution.id}`)
  }
  parentPort.on('message', async message => {
    if (message.type === 'cancel') {
      const request = active.get(message.requestId)
      request?.controller.abort()
      if (request?.iterator?.return) Promise.resolve().then(() => request.iterator.return()).catch(() => {})
      return
    }
    if (message.type === 'pull') {
      const request = active.get(message.requestId)
      if (!request?.iterator) return
      if (request.pulling) { errorReply(message.requestId, platformError('STREAM_PULL_BUSY')); return }
      request.pulling = true
      try {
        const result = await request.iterator.next()
        if (!result || typeof result !== 'object') throw platformError('INVALID_STREAM_RESULT')
        if (result.done) {
          active.delete(message.requestId)
          parentPort.postMessage({ type: 'stream-chunk', requestId: message.requestId, done: true })
        } else parentPort.postMessage({ type: 'stream-chunk', requestId: message.requestId, done: false, value: checkResult(result.value) })
      } catch (error) {
        active.delete(message.requestId)
        errorReply(message.requestId, error)
      } finally { request.pulling = false }
      return
    }
    if (message.type !== 'call') return
    const controller = new AbortController()
    const request = { controller, iterator: null, pulling: false }
    active.set(message.requestId, request)
    try {
      const { kind, id, method, input, accountRef } = message
      if (!(manifest.contributes[kind] ?? []).some(row => row.id === id)) throw platformError('UNKNOWN_CONTRIBUTION')
      if (['pages', 'panels'].includes(kind) && !manifest.contributes[kind].find(row => row.id === id).rpcMethods.includes(method)) throw platformError('UNKNOWN_RPC_METHOD')
      const handlers = plugin[kind]?.[id]
      if (!handlers || !Object.hasOwn(handlers, method) || typeof handlers[method] !== 'function') throw platformError('UNKNOWN_RPC_METHOD')
      const result = await handlers[method](input, Object.freeze({ signal: controller.signal, accountRef, requestId: message.requestId }))
      if (result && typeof result[Symbol.asyncIterator] === 'function') {
        request.iterator = result[Symbol.asyncIterator]()
        if (typeof request.iterator?.next !== 'function') throw platformError('INVALID_STREAM_RESULT')
        parentPort.postMessage({ type: 'stream', requestId: message.requestId })
      } else parentPort.postMessage({ type: 'result', requestId: message.requestId, result: checkResult(result) })
    } catch (error) {
      request.iterator = null
      errorReply(message.requestId, error)
    } finally { if (!request.iterator) active.delete(message.requestId) }
  })
  parentPort.postMessage({ type: 'ready', contract: LOADER_CONTRACT })
}

if (!isMainThread && workerData?.contract === LOADER_CONTRACT) {
  workerMain().catch(error => {
    parentPort.postMessage({ type: 'activation-error', error: { code: error.code ?? 'ACTIVATION_FAILED', message: String(error.message).slice(0, 1000) } })
    parentPort.close()
  })
}
