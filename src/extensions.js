/**
 * The OFM plugin platform: signed registry, verified install, sandboxed run.
 *
 * The lane is adapted to this host's constraints (zero runtime dependencies,
 * the host's own trust fence, one data directory per service):
 *
 *   - **The marketplace is a repo**, `Ebony-Vinyl/ofm-extensions`: a
 *     deterministic `registry.json` generated from each package's
 *     `ofm-plugin.json` plus its code and page files, signed by the
 *     maintainer's Ed25519 key into
 *     `registry.sig`. Authors submit pull requests; CI validates schema, code
 *     and tests; a human reviews. "Users upload" means "users open a PR" —
 *     curated distribution with a signature on the index.
 *   - **Install is verify-then-write**: the registry (signed) carries each
 *     package's manifest inline and its `main.mjs` sha256; the client
 *     downloads only from the registry repo's own hosts, checks size + digest,
 *     statically scans the source, writes it under the plugin's data dir, and
 *     records everything in an append-only audit log. One version stays on
 *     disk for rollback; the updater's package sweep never walks this
 *     directory (it lives in the data dir, not the package).
 *   - **Run is sandboxed**, in the honest sense available to a Node plugin: a
 *     `worker_threads` Worker with a fixed resource budget evaluates the
 *     extension inside `vm.SourceTextModule` context whose only import is the
 *     synthetic `ofm:sdk` module — no `require`, no `process`, no filesystem,
 *     no sockets of its own. Everything a channel needs — outbound HTTP,
 *     secrets, storage, logs — crosses the bridge as plain JSON, and the
 *     bridge enforces the manifest's declared network origins. This is
 *     defense-in-depth against accidents, not a security boundary against a
 *     determined author: the load-bearing gates are the signature, the review
 *     and the static scan, exactly as the settings page says before an
 *     install.
 *   - **Channels are thin.** An extension channel declares its models (static
 *     or via `listModels`) and turns one harness request into
 *     `{ url, headers, body, wire }`; the host performs the actual HTTP and
 *     SSE through the same shared streaming core the aggregate lane uses.
 *     Enhancement extensions get `onRequest` / `onModels` / `onUsage` hooks
 *     with short timeouts and fail-open semantics.
 *
 * @module src/extensions.js
 */

import { discardResponseBody } from './response-body.js'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { removeSync } from './safe-remove.mjs'
import { Worker } from 'node:worker_threads'
import { stableStringify } from './canonical-json.js'
import { restrictPermissions } from './open-external.js'
import { buildExtensionCatalog, extensionReplaces } from './catalog.js'
import { compareVersions } from './semver.js'
import { DEFAULT_EXTENSIONS_REPO, marketRegistryMirrors, registryMirrors } from './registry-locators.js'
import { createNativeRuntime, requireAdmission, readIndex } from './plugin-platform/dist/host.mjs'
import { assertIdentityAllowed } from '../packages/plugin-sdk/src/index.mjs'
import {
  parsePluginManifest,
  manifestHasChannel,
  manifestHasEnhancement,
  manifestHasPage,
  safePluginPath,
  scanExtensionSource,
  scanPageAsset,
  REGISTRY_FALLBACK,
} from './plugins.js'

export { parseExtensionManifest, scanExtensionSource } from './plugins.js'

// ── constants ────────────────────────────────────────────────────────────────

const REGISTRY_TTL_MS = 6 * 60 * 60 * 1000
const REGISTRY_MAX_BYTES = 16 * 1024 * 1024
const EXTENSION_SOURCE_MAX_BYTES = 256 * 1024
const PAGE_ASSET_MAX_BYTES = 2 * 1024 * 1024
const PAGE_FILE_LIMIT = 32
const LOCAL_PACKAGE_OPEN_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0)
/** The cover is display-only; a bigger file would outweigh every source. */
const COVER_MAX_BYTES = 192 * 1024
const COVER_NAME_RE = /^[\w.-]+\.(?:png|jpe?g|webp|svg)$/i
const COVER_TYPES = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', svg: 'image/svg+xml' }
const MAX_INSTALLED = 32
const AUDIT_MAX_LINES = 2000
const RESERVED_KEYS = new Set(['__proto__', 'prototype', 'constructor'])

/** A slow enhancement can miss its deadline while its worker remains responsive. */
const OBSERVATION_HOOKS = new Set(['onRequest', 'onModels', 'onUsage'])
const HOOK_TIMEOUT_MS = {
  ping: 1_000,
  load: 10_000,
  listModels: 10_000,
  prepareChat: 20_000,
  onRequest: 2_000,
  onModels: 2_000,
  onUsage: 1_000,
  selfTest: 10_000,
}

/**
 * How long an update must have been visible in the signed registry before the
 * automatic updater will install it. VS Code adopted the same two-hour soak
 * for exactly this reason: an upstream compromise surfaces in mirrors, issue
 * trackers and the marketplace's own commit history long before the soak ends.
 * A user who wants the bytes sooner clicks 更新 — the soak only governs the
 * updates nobody has asked for.
 */
const AUTO_UPDATE_SOAK_MS = 2 * 60 * 60 * 1000

/** The registry repo, and the only hosts an extension's code may download from. */
const EXTENSIONS_REPO = process.env.OFM_EXTENSIONS_REPO ?? DEFAULT_EXTENSIONS_REPO
const REGISTRY_HOSTS = new Set(['raw.githubusercontent.com', 'cdn.jsdelivr.net', 'gcore.jsdelivr.net', 'gh-proxy.com'])

/**
 * The registry's Ed25519 public key (SPKI, base64). The matching private key
 * lives with the publisher (GitHub Actions secret `OFM_EXTENSIONS_SIGNING_KEY`
 * and the maintainer's machine), never beside this constant — same rule as the
 * release manifest's key in src/updater.js. Tests override it through
 * `OFM_EXTENSIONS_PUBLIC_KEY` together with `OFM_EXTENSIONS_REGISTRY`.
 */
export const PINNED_EXTENSIONS_PUBLIC_KEY = process.env.OFM_EXTENSIONS_PUBLIC_KEY
  ?? 'MCowBQYDK2VwAyEA7jxuBMdejAlGd9EnkxEpqKpAnxT8vr3sdVBFHxssy/U='

/**
 * Registry sources, first alive wins: raw, then the two jsDelivr edges, then
 * the same plain-read proxy the release-introduction reader uses (its comment on
 * mirrors applies verbatim here).
 */
export function registrySources() {
  const override = process.env.OFM_EXTENSIONS_REGISTRY
  if (override !== undefined && override !== '') return [String(override)]
  return registryMirrors(EXTENSIONS_REPO).map(mirror => mirror.indexUrl)
}

/**
 * What the marketplace reads: the native index first, the legacy shelf second.
 *
 * `registrySources()` stays legacy-only because it is also the default for
 * callers that speak the old single-document format; the market needs both, and
 * the native document is the one whose rows carry their own artifact digests.
 * An explicit override still means exactly one document, as before.
 */
export function marketRegistrySources() {
  const override = process.env.OFM_EXTENSIONS_REGISTRY
  if (override !== undefined && override !== '') return [String(override)]
  return marketRegistryMirrors(EXTENSIONS_REPO).map(mirror => mirror.indexUrl)
}

/** The sibling `.sig` URL for one registry URL. */
function signatureUrlFor(registryUrl) {
  const override = process.env.OFM_EXTENSIONS_REGISTRY
  if (override !== undefined && override !== '') return `${override.replace(/\.json$/, '')}.sig`
  if (registryUrl.includes('raw.githubusercontent.com')) return `${registryUrl.replace(/\.json$/, '')}.sig`
  if (registryUrl.includes('jsdelivr.net')) return registryUrl.replace(/registry\.json/, 'registry.sig')
  if (registryUrl.startsWith('https://gh-proxy.com/')) return `${registryUrl.replace(/\.json$/, '')}.sig`
  return `${registryUrl.replace(/\.json$/, '')}.sig`
}

// ── manifest ─────────────────────────────────────────────────────────────────

// Manifest parsing lives in ./plugins/manifest.js. v1 and v2 both normalize to
// the same shape, so the installer and runtime below never branch on
// schemaVersion; `parseExtensionManifest` is re-exported above for callers that
// used the old entry point.

/** Like a strict URL check, but a loopback http address is also accepted — the
 *  offline suite and self-hosted registries live there. */
function safeTransportUrl(value) {
  if (typeof value !== 'string' || value === '') return ''
  try {
    const parsed = new URL(value)
    if (parsed.protocol === 'https:') return parsed.href
    if (parsed.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname)) return parsed.href
    return ''
  } catch { return '' }
}

// ── registry ─────────────────────────────────────────────────────────────────

/**
 * Verify one registry document's Ed25519 signature over its canonical form.
 * A signature that cannot be checked is a signature that is not there.
 */
export function verifyRegistrySignature(registry, signatureBase64, publicKeyBase64) {
  if (typeof signatureBase64 !== 'string' || signatureBase64 === '') return false
  if (typeof publicKeyBase64 !== 'string' || publicKeyBase64 === '') return false
  try {
    const key = crypto.createPublicKey({ key: Buffer.from(publicKeyBase64, 'base64'), format: 'der', type: 'spki' })
    return crypto.verify(null, Buffer.from(stableStringify(registry)), key, Buffer.from(signatureBase64, 'base64'))
  } catch {
    return false
  }
}

/** Validate the registry document's entries; drops malformed ones silently. */
export function parseRegistry(payload, { registryUrl = process.env.OFM_EXTENSIONS_REGISTRY ?? registrySources()[0], artifactBaseUrl = new URL('./artifacts/', registryUrl).href, host = {} } = {}) {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('registry document must be a JSON object')
  if (payload.format === 'ofm-native-registry/1') {
    // Use the native source authority's descriptor/runtime/SDK digest checks.
    // Catalog projection never authorizes API3 code in the legacy VM installer.
    const parsed = readIndex(payload, { source: { format: 'native' }, limits: {
      maxPackages: 256, maxVersions: 32, maxFiles: 128, maxFileBytes: 4 * 1024 * 1024, maxArtifactBytes: 64 * 1024 * 1024,
    } })
    const grouped = new Map()
    for (const row of parsed.rows) {
      const files = row.files.map(file => {
        const url = safeTransportUrl(new URL(file.remotePath, artifactBaseUrl).href)
        if (!url || !hostAllowed(url)) throw new Error('native artifact URL is not an accepted mirror')
        return { path: file.path.replace(/^files\//, ''), url, size: file.bytes, sha256: file.sha256 }
      })
      // The host capabilities decide `apiCompatible`, which is what the market's
      // install button gates on. Parsing without them negotiated against an empty
      // host, so every native row came back apiCompatible:false and the whole
      // shelf was visible but uninstallable.
      const manifest = parsePluginManifest(row.manifest, { source: 'registry', host })
      const primary = files.find(file => file.path === manifest.main) ?? files[0]
      const version = { version: row.version, manifest, files, url: primary.url, size: row.totalBytes, sha256: row.artifactDigest,
        artifactDigest: row.artifactDigest, runtimeContentSha256: row.runtimeContentSha256, publishedAt: '' }
      const entry = grouped.get(row.id) ?? []
      entry.push({ version, row }); grouped.set(row.id, entry)
    }
    const plugins = [...grouped.values()].map(entries => {
      entries.sort((a, b) => compareVersions(b.version.version, a.version.version))
      const { version, row } = entries[0]
      return { ...version, admissionManifest: admissionDeclarations(row.manifest),
        nativeArtifact: { format: 'ofm-artifact/1', descriptor: row.descriptor, sdk: payload.sdk },
        summary: row.manifest.description?.slice(0, 300) ?? '', tags: [], changelog: [],
        versions: entries.map(item => item.version) }
    })
    return { schemaVersion: 3, format: payload.format, generatedAt: parsed.generatedAt, plugins }
  }
  if (!Array.isArray(payload.plugins)) throw new Error('registry document must carry a plugins array')
  const seen = new Set()
  const plugins = []
  for (const row of payload.plugins.slice(0, 256)) {
    try {
      const manifest = parsePluginManifest(row)
      requireAdmission(row, 'catalog')
      const files = registryFiles(row, manifest)
      if (files.length === 0) throw new Error('entry carries no downloadable files')
      const primary = files.find(file => file.path === manifest.main) ?? files[0]
      // The cover is cosmetic — a malformed one costs the image, never the
      // entry: a broken picture must not take a channel down with it.
      let cover
      const rawCover = row.cover !== null && typeof row.cover === 'object' && !Array.isArray(row.cover) ? row.cover : {}
      const coverUrl = safeTransportUrl(rawCover.url)
      if (coverUrl !== '' && hostAllowed(coverUrl)
        && Number.isInteger(rawCover.size) && rawCover.size > 0 && rawCover.size <= COVER_MAX_BYTES
        && typeof rawCover.sha256 === 'string' && /^[0-9a-f]{64}$/.test(rawCover.sha256)) {
        const extension = coverUrl.split('.').pop().split('?')[0].toLowerCase()
        if (COVER_TYPES[extension] !== undefined) cover = { url: coverUrl, size: rawCover.size, sha256: rawCover.sha256, contentType: COVER_TYPES[extension] }
      }
      const versions = Array.isArray(row.versions) ? row.versions.slice(0, 32).flatMap(version => {
        if (!version || typeof version !== 'object' || Array.isArray(version) || typeof version.version !== 'string' || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version.version)) return []
        const files = Array.isArray(version.files) ? version.files.map(file => registryFile(file?.path, file, 4 * 1024 * 1024)).filter(Boolean) : []
        if (files.length === 0 || typeof version.manifest !== 'object' || Array.isArray(version.manifest)) return []
        try {
          const historical = parsePluginManifest({ ...version.manifest, id: manifest.id, version: version.version }, { source: 'registry' })
          return [{ version: historical.version, manifest: historical, files, url: files[0].url, size: files.reduce((sum, file) => sum + file.size, 0), sha256: typeof version.sha256 === 'string' ? version.sha256 : files[0].sha256, publishedAt: typeof version.publishedAt === 'string' ? version.publishedAt : '' }]
        } catch { return [] }
      }) : []
      plugins.push({
        manifest,
        admissionManifest: admissionDeclarations(row),
        url: primary.url,
        size: primary.size,
        sha256: primary.sha256,
        files,
        cover,
        summary: typeof row.summary === 'string' ? row.summary.slice(0, 300) : '',
        tags: Array.isArray(row.tags) ? row.tags.slice(0, 8).map(String) : [],
        publishedAt: typeof row.publishedAt === 'string' ? row.publishedAt : '',
        changelog: Array.isArray(row.changelog) ? row.changelog.slice(0, 8).map(String) : [],
        versions,
      })
      seen.add(manifest.id)
    } catch (error) {
      // A broken entry is one card fewer, never a broken market. The opt-in
      // diagnostic exists so an author can see which rule their row missed.
      if (process.env.OFM_PLUGIN_DEBUG === '1') console.error(`plugin entry ${row?.id ?? '?'} refused: ${String(error?.message ?? error)}`)
    }
  }
  return { schemaVersion: payload.schemaVersion === 2 ? 2 : 1, generatedAt: typeof payload.generatedAt === 'string' ? payload.generatedAt : '', plugins }
}

// Keep identity declarations separately from the compatibility DTO. The
// legacy parser intentionally drops unknown fields; it cannot be the source
// of truth for admission of mixed contributions or historical aliases.
function admissionDeclarations(raw) {
  return structuredClone(Object.fromEntries(['id', 'packageId', 'providerId', 'providerIds', 'aliases', 'sourcePackage', 'repository', 'contributes', 'pages', 'models']
    .filter(key => raw[key] !== undefined).map(key => [key, raw[key]])))
}

/** One registry file row: path + transport URL + signed size/digest. */
function registryFile(pathValue, raw, max) {
  const filePath = safePluginPath(pathValue)
  if (filePath === null) throw new Error(`entry file path "${pathValue}" is not a safe package path`)
  const source = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const url = safeTransportUrl(source.url)
  if (url === '') throw new Error(`entry ${filePath}.url must be an https (or loopback http) URL`)
  if (!Number.isInteger(source.size) || source.size <= 0 || source.size > max) throw new Error(`entry ${filePath}.size is out of range`)
  if (typeof source.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(source.sha256)) throw new Error(`entry ${filePath}.sha256 is malformed`)
  if (!hostAllowed(url)) throw new Error(`entry ${filePath}.url host is not an accepted mirror: ${url}`)
  return { path: filePath, url, size: source.size, sha256: source.sha256 }
}

/**
 * Collect every downloadable file a registry entry names: the code entry, the
 * page bundle, and (for v1) the single `main` object. A v2 entry must not name
 * a file the manifest did not declare, so the signed manifest and the signed
 * file list cannot disagree about what a package contains.
 */
function registryFiles(row, manifest) {
  const declared = new Set(Array.isArray(manifest.files) ? manifest.files : [])
  const files = []
  const seen = new Set()
  const add = (pathValue, raw, max) => {
    const file = registryFile(pathValue, raw, max)
    if (declared.size > 0 && !declared.has(file.path)) throw new Error(`entry file "${file.path}" is not in the manifest files list`)
    if (seen.has(file.path)) throw new Error(`entry file "${file.path}" is listed twice`)
    seen.add(file.path)
    files.push(file)
  }
  if (manifest.main !== '') add(manifest.main, row.main, EXTENSION_SOURCE_MAX_BYTES)
  const ui = row.ui !== null && typeof row.ui === 'object' && !Array.isArray(row.ui) ? row.ui : {}
  const uiFiles = Array.isArray(ui.files) ? ui.files.slice(0, PAGE_FILE_LIMIT) : []
  for (const file of uiFiles) {
    if (file === null || typeof file !== 'object' || Array.isArray(file)) throw new Error('entry ui.files rows must be objects')
    add(file.path, file, PAGE_ASSET_MAX_BYTES)
  }
  if (manifest.pages.length > 0) {
    const listed = new Set(files.map(file => file.path))
    for (const page of manifest.pages) {
      if (!listed.has(page.entry)) throw new Error(`page "${page.id}" entry "${page.entry}" is missing from ui.files`)
    }
    const uiPaths = files.filter(file => file !== undefined && file.path !== manifest.main)
    if (uiPaths.length > PAGE_FILE_LIMIT) throw new Error(`entry ships ${uiPaths.length} page files; the limit is ${PAGE_FILE_LIMIT}`)
  }
  return files
}

/** Only the registry repo's own hosts serve extension code — plus, when the
 *  registry source itself is overridden (the offline suite, a self-hosted
 *  mirror), that override's own origin. */
function hostAllowed(url) {
  const override = process.env.OFM_EXTENSIONS_REGISTRY
  if (override !== undefined && override !== '') {
    try {
      const registryOrigin = new URL(override).origin
      const parsed = new URL(url)
      if (parsed.origin === registryOrigin) return true
    } catch { /* fall through to the standard hosts */ }
  }
  try {
    const parsed = new URL(url)
    if (!REGISTRY_HOSTS.has(parsed.hostname)) return false
    if (parsed.protocol !== 'https:') return false
    if (parsed.hostname === 'raw.githubusercontent.com') return parsed.pathname.startsWith(`/${EXTENSIONS_REPO}/`)
    if (parsed.hostname.endsWith('jsdelivr.net')) return parsed.pathname.startsWith(`/gh/${EXTENSIONS_REPO}@`)
    if (parsed.hostname === 'gh-proxy.com') return parsed.pathname.includes(`raw.githubusercontent.com/${EXTENSIONS_REPO}/`)
    return false
  } catch { return false }
}

// ── static scan ──────────────────────────────────────────────────────────────

// Code and page scans live in ./plugins/scanner.js; `scanExtensionSource` is
// re-exported above so the old import surface keeps working.

// ── the sandbox worker ───────────────────────────────────────────────────────

/**
 * The worker source, inlined like the Bun worker's (`src/bun-fetch.js`): one
 * Worker per enabled extension, each loading its module inside a `vm` context
 * whose only import is the synthetic `ofm:sdk`. No request content is
 * evaluated; the bridge talks JSON in both directions.
 */
const WORKER_SOURCE = `
import { parentPort } from 'node:worker_threads'
import vm from 'node:vm'

let state = null // { manifest, hooks, config, sdk }
let rpcId = 0
const pending = new Map()

parentPort.on('message', async message => {
  try {
    if (message === null || typeof message !== 'object') return
    if (message.event === 'rpc-reply') {
      const entry = pending.get(message.id)
      if (entry === undefined) return
      pending.delete(message.id)
      if (message.ok) entry.resolve(message.result)
      else entry.reject(new Error(String(message.error ?? 'bridge call failed')))
      return
    }
    const reply = { id: message.id }
    try {
      reply.result = await handle(message)
      reply.ok = true
    } catch (error) {
      reply.ok = false
      reply.error = String(error?.message ?? error)
    }
    parentPort.postMessage(reply)
  } catch (error) {
    parentPort.postMessage({ id: message?.id, ok: false, error: String(error?.message ?? error) })
  }
})

function bridge(method, params) {
  rpcId += 1
  const id = rpcId
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject })
    parentPort.postMessage({ event: 'rpc', id, method, params })
    setTimeout(() => {
      if (pending.has(id)) { pending.delete(id); reject(new Error('bridge call timed out')) }
    }, 15000).unref()
  })
}

async function handle(message) {
  if (message.action === 'ping') return true
  if (message.action === 'load') {
    const manifest = message.manifest
    const allowed = (manifest.permissions?.network ?? []).map(origin => String(origin).replace(/\\/+$/, ''))
    const sdk = {
      config: message.config ?? {},
      meta: { id: manifest.id, version: manifest.version, type: manifest.type, host: message.hostVersion ?? '' },
      log: (...args) => { void bridge('log', { args: args.map(value => typeof value === 'string' ? value.slice(0, 500) : JSON.stringify(value)?.slice(0, 500) ?? String(value)) }) },
      fetch: async (url, init) => {
        const target = new URL(String(url))
        const origin = target.origin
        if (!allowed.includes(origin)) throw new Error(\`network origin "\${origin}" is not in this extension's permissions\`)
        if (target.protocol !== 'https:' && target.protocol !== 'http:') throw new Error('only http(s) is available')
        const response = await fetch(target, {
          method: init?.method ?? 'GET',
          headers: init?.headers,
          body: init?.body === undefined ? undefined : typeof init.body === 'string' ? init.body : JSON.stringify(init.body),
          redirect: 'error',
        })
        const text = await response.text()
        return { status: response.status, ok: response.ok, headers: Object.fromEntries(response.headers.entries()), text, json: () => JSON.parse(text) }
      },
      storage: {
        get: async key => (await bridge('storage-get', { key })) ?? null,
        set: async (key, value) => { await bridge('storage-set', { key, value }) },
        delete: async key => { await bridge('storage-delete', { key }) },
      },
      secrets: {
        get: async key => (await bridge('secrets-get', { key })) ?? null,
      },
    }
    const context = vm.createContext({
      defineChannel: value => ({ type: 'channel', value }),
      defineEnhancement: value => ({ type: 'enhancement', value }),
    })
    const module = new vm.SourceTextModule(message.source, { identifier: manifest.main, context })
    const sdkModule = new vm.SyntheticModule(['sdk'], () => {
      // setExport rides the module itself (the evaluate callback's arguments
      // differ across Node lines, so the closure is the portable handle).
      sdkModule.setExport('sdk', sdk)
    }, { context })
    await module.link(specifier => {
      if (specifier === 'ofm:sdk') return sdkModule
      throw new Error(\`import of "\${specifier}" is not available in the extension sandbox\`)
    })
    await module.evaluate({ timeout: 5000 })
    const exported = module.namespace.default
    const value = exported?.value ?? exported
    if (value === null || typeof value !== 'object') throw new Error('the module must default-export defineChannel({...}) or defineEnhancement({...})')
    const declaredType = exported?.type ?? manifest.type
    if (declaredType !== manifest.type) throw new Error(\`the module exports a \${declaredType} but the manifest declares a \${manifest.type}\`)
    const hooks = {}
    for (const hook of manifest.type === 'channel' ? ['listModels', 'prepareChat'] : (manifest.hooks ?? ['onRequest'])) {
      if (typeof value[hook] === 'function') hooks[hook] = value[hook]
    }
    if (typeof value.selfTest === 'function') hooks.selfTest = value.selfTest
    const required = manifest.type === 'channel' ? ['prepareChat'] : (manifest.hooks ?? ['onRequest'])
    for (const hook of required) {
      if (typeof hooks[hook] !== 'function') throw new Error(\`the module does not implement the \${hook} hook its manifest declares\`)
    }
    state = { manifest, hooks, config: message.config ?? {}, sdk }
    return { ok: true, hooks: Object.keys(hooks) }
  }
  if (message.action === 'call') {
    if (state === null) throw new Error('the extension is not loaded')
    const hook = state.hooks[message.hook]
    if (typeof hook !== 'function') throw new Error(\`the extension does not implement \${message.hook}\`)
    const ctx = { manifest: state.manifest, config: state.config, ...state.sdk, ...(message.context ?? {}) }
    const result = await hook(ctx, ...message.args)
    return JSON.parse(JSON.stringify(result ?? null))
  }
  throw new Error('unknown action')
}
`

// ── durable state ────────────────────────────────────────────────────────────

/** A JSON store object from disk, never an array, null or primitive. */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

const isLockState = value => isPlainObject(value) && isPlainObject(value.extensions)
const isValuesState = value => isPlainObject(value) && isPlainObject(value.values)

/**
 * Read a durable JSON store, treating only "the file does not exist yet" as an
 * empty store. A file that exists but cannot be parsed or has the wrong shape
 * is corruption: callers that mutate state must refuse to overwrite it rather
 * than silently resetting the user's installs, configuration or secrets.
 */
function readStateFile(file, fallback, validate, message = `invalid extension state file "${file}"`) {
  let source
  try {
    source = fs.readFileSync(file, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return structuredClone(fallback)
    throw error
  }
  let value
  try {
    value = JSON.parse(source)
  } catch {
    throw Object.assign(new Error(message), { code: 'EXTENSION_STATE_CORRUPT' })
  }
  if (typeof validate === 'function' && !validate(value)) {
    throw Object.assign(new Error(message), { code: 'EXTENSION_STATE_CORRUPT' })
  }
  return value
}

// ── the runtime ──────────────────────────────────────────────────────────────

/**
 * One installed extension's live process. Owns its Worker, its RPC sequence,
 * its timeout policy and its restart-on-crash; everything above this class
 * speaks plain async calls.
 */
class ExtensionProcess {
  constructor({ manifest, source, config, secrets, hostVersion, logger }) {
    this.manifest = manifest
    this.source = source
    this.config = config
    this.secrets = secrets
    this.hostVersion = hostVersion
    this.logger = logger
    this.worker = null
    this.rpcId = 0
    this.pending = new Map()
    this.checkingWorker = false
    this.starting = null
    this.state = 'stopped' // stopped | starting | ready | failed
    this.error = ''
    this.hooks = [] // what the module actually implements, reported by load
  }

  async start() {
    if (this.starting !== null) return this.starting
    if (this.worker !== null) return
    this.state = 'starting'
    this.starting = (async () => {
      try {
        this.worker = new Worker(WORKER_SOURCE, {
          eval: true,
          execArgv: ['--experimental-vm-modules'],
          resourceLimits: { maxOldGenerationSizeMb: 64, maxYoungGenerationSizeMb: 16 },
        })
        this.worker.unref()
        this.worker.on('message', message => this.onMessage(message))
        this.worker.on('error', error => this.onDeath(String(error?.message ?? error)))
        this.worker.on('exit', code => this.onDeath(code === 0 ? 'the extension stopped' : `the extension exited with code ${code}`))
        const loaded = await this.request({ action: 'load', manifest: this.manifest, source: this.source, config: this.config, hostVersion: this.hostVersion }, HOOK_TIMEOUT_MS.load)
        this.hooks = Array.isArray(loaded?.hooks) ? loaded.hooks : []
        this.state = 'ready'
        this.error = ''
      } catch (error) {
        this.state = 'failed'
        this.error = String(error?.message ?? error)
        this.kill()
        throw error
      } finally {
        this.starting = null
      }
    })()
    return this.starting
  }

  onMessage(message) {
    if (message === null || typeof message !== 'object') return
    if (message.event === 'rpc') {
      void this.handleBridge(message)
      return
    }
    const entry = this.pending.get(message.id)
    if (entry === undefined) return
    this.pending.delete(message.id)
    clearTimeout(entry.timer)
    if (message.ok) entry.resolve(message.result)
    else entry.reject(new Error(String(message.error ?? 'the extension failed')))
  }

  async handleBridge(message) {
    const params = message.params ?? {}
    try {
      if (message.method === 'log') {
        this.logger?.warn?.(`extension ${this.manifest.id}: ${String(params.args ?? []).join(' ').slice(0, 500)}`)
      } else if (message.method === 'storage-get') {
        this.reply(message.id, true, this.storageRead()[String(params.key ?? '').slice(0, 128)] ?? null)
      } else if (message.method === 'storage-set') {
        const store = this.storageRead()
        store[String(params.key ?? '').slice(0, 128)] = params.value ?? null
        this.storageWrite(store)
        this.reply(message.id, true, null)
      } else if (message.method === 'storage-delete') {
        const store = this.storageRead()
        delete store[String(params.key ?? '').slice(0, 128)]
        this.storageWrite(store)
        this.reply(message.id, true, null)
      } else if (message.method === 'secrets-get') {
        const key = String(params.key ?? '')
        if (!this.manifest.permissions.secrets.includes(key)) {
          this.reply(message.id, false, `secret "${key}" is not in this extension's permissions`)
          return
        }
        this.reply(message.id, true, this.secrets[key] ?? null)
      } else {
        this.reply(message.id, false, 'unknown bridge method')
      }
    } catch (error) {
      this.reply(message.id, false, String(error?.message ?? error))
    }
  }

  reply(id, ok, result) {
    if (ok) {
      this.worker?.postMessage({ id, ok: true, result, event: 'rpc-reply' })
      return
    }
    // The worker reads failures from message.error, matching the parent-side
    // request/reply protocol above.
    this.worker?.postMessage({ id, ok: false, error: String(result ?? 'bridge call failed'), event: 'rpc-reply' })
  }

  storagePath() { return this.paths?.storage }
  storageRead() {
    const file = this.storagePath()
    if (file === undefined) return {}
    return readStateFile(file, {}, isPlainObject, `invalid extension storage file "${file}"`)
  }
  storageWrite(value) {
    const file = this.storagePath()
    if (file === undefined) return
    // Never replace a storage file that exists but cannot be read: the silent
    // reset would erase the extension's data. Throwing lets handleBridge report
    // the failure instead of pretending the write succeeded.
    readStateFile(file, {}, isPlainObject, `invalid extension storage file "${file}"`)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const staged = `${file}.tmp`
    fs.writeFileSync(staged, JSON.stringify(value, null, 1), { mode: 0o600 })
    fs.renameSync(staged, file)
    restrictPermissions(file)
  }

  onDeath(reason) {
    if (this.worker === null) return
    this.worker = null
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer)
      entry.reject(new Error(`the extension stopped: ${reason}`))
    }
    this.pending.clear()
    if (this.state !== 'failed') {
      this.state = 'stopped'
      this.error = reason
    }
  }

  kill() {
    const worker = this.worker
    this.worker = null
    const termination = worker?.terminate().catch(() => {}) ?? Promise.resolve()
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer)
      entry.reject(new Error('the extension was stopped'))
    }
    this.pending.clear()
    if (this.state !== 'failed') this.state = 'stopped'
    return termination
  }

  request(payload, timeoutMs) {
    if (this.worker === null) return Promise.reject(new Error('the extension is not running'))
    this.rpcId += 1
    const id = this.rpcId
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        const operation = payload.hook ?? payload.action
        const error = `the extension did not answer ${operation} within ${Math.round(timeoutMs / 1000)}s`
        reject(new Error(error))
        if (OBSERVATION_HOOKS.has(payload.hook)) {
          // Late replies are ignored by id. A blocked worker cannot answer a
          // separate ping, so it still takes the normal fatal timeout path.
          if (!this.checkingWorker) {
            this.checkingWorker = true
            this.request({ action: 'ping' }, HOOK_TIMEOUT_MS.ping)
              .catch(() => {})
              .finally(() => { this.checkingWorker = false })
          }
          return
        }
        this.state = 'failed'
        this.error = error
        this.logger?.warn?.(`our-free-model: extension ${this.manifest.id} ${this.error}; stopping it`)
        this.kill()
      }, timeoutMs)
      timer.unref?.()
      this.pending.set(id, { resolve, reject, timer })
      this.worker.postMessage({ id, ...payload })
    })
  }

  async call(hook, args, context, timeoutKey = hook) {
    if (this.state === 'failed') throw new Error(this.error)
    if (this.state !== 'ready') await this.start()
    return this.request({ action: 'call', hook, args, context }, HOOK_TIMEOUT_MS[timeoutKey] ?? 10_000)
  }
}

/**
 * The extension runtime: the install store, the registry client, and the live
 * processes of every enabled extension — the one object `index.js` holds.
 */
export function createExtensionRuntime({
  dataDir,
  logger = console,
  hostVersion = '0.0.0',
  onCatalogChanged = () => {},
  // Explicit candidate capability advertisement. F25 supplies the actual
  // auth/network/tool adapters; the legacy worker never receives API 3 code.
  nativeHost,
  nativeOptions = {},
  nativeSnapshot,
  identityPolicy = {},
} = {}) {
  if (nativeSnapshot !== undefined && !nativeHost) throw new Error('native snapshot requires explicit host capabilities')
  const native = nativeHost ? createNativeRuntime({ ...nativeOptions, identityPolicy, host: { hostVersion, ...nativeHost } }) : null
  const admissionOptions = structuredClone(identityPolicy)
  let nativeInitialization
  const rootDir = path.join(dataDir, 'extensions')
  const installDir = id => path.join(rootDir, 'packages', id)
  const lockPath = path.join(rootDir, 'installed.json')
  const registryCachePath = path.join(rootDir, 'registry-cache.json')
  const auditPath = path.join(rootDir, 'audit.jsonl')
  const configPath = path.join(rootDir, 'config.json')
  const secretsPath = path.join(rootDir, 'secrets.json')

  /** id -> ExtensionProcess (channels and enhancements, enabled only). */
  const processes = new Map()
  /** id -> {manifest, contributions}; always enabled, never uninstallable. */
  const builtins = new Map()
  /** id -> why an enabled plugin is waiting (a required host capability). */
  const pending = new Map()
  /** stable-per-boot capability tokens for sandboxed page assets. */
  const pageTokens = new Map()
  const providedCapabilities = new Set([
    'ui', 'channels', 'enhancements', 'providers', 'clients', 'formats',
    'network', 'storage', 'secrets', 'http',
  ])
  const pageRpcWindow = new Map()
  let watchTimer = null
  let registryCache = null
  let channelRows = []
  let channelManifests = new Map()
  let disposed = false
  let disposing
  /** file path -> last corrupt/unreadable state error, surfaced to the page. */
  const stateErrors = new Map()
  const lifecycle = new AbortController()
  const activeRequests = new Set()
  function assertRunning() {
    if (disposed) throw new Error('the extension runtime is stopped')
  }
  function runtimeSignal(timeoutMs) {
    return AbortSignal.any([lifecycle.signal, AbortSignal.timeout(timeoutMs)])
  }
  function trackRequest(promise) {
    activeRequests.add(promise)
    const release = () => { activeRequests.delete(promise) }
    promise.then(release, release)
    return promise
  }

  const readJson = (file, fallback) => {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return structuredClone(fallback) }
  }
  const writeJson = (file, value) => {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const staged = `${file}.tmp`
    fs.writeFileSync(staged, JSON.stringify(value, null, 1), { mode: 0o600 })
    fs.renameSync(staged, file)
    restrictPermissions(file)
  }
  function recordStateError(file, error) {
    stateErrors.set(file, String(error?.message ?? error).slice(0, 240))
  }
  function stateErrorText() {
    return [...stateErrors.values()].join('; ')
  }
  function readState(file, fallback, validate, message) {
    try {
      const value = readStateFile(file, fallback, validate, message)
      stateErrors.delete(file)
      return value
    } catch (error) {
      recordStateError(file, error)
      throw error
    }
  }
  function readStateOr(file, fallback, validate, message) {
    try { return readState(file, fallback, validate, message) } catch { return structuredClone(fallback) }
  }
  function writeState(file, value, fallback, validate, message) {
    // Re-validate the existing file immediately before replacing it so a store
    // that became corrupt since the caller's read is preserved for recovery.
    readState(file, fallback, validate, message)
    writeJson(file, value)
  }
  const emptyLock = { version: 1, extensions: {} }
  const emptyValues = { version: 1, values: {} }
  const valuesMessage = file => `invalid extension values store "${file}"`
  const readLock = () => readState(lockPath, emptyLock, isLockState)
  const readLockSafe = () => readStateOr(lockPath, emptyLock, isLockState)
  const writeLock = lock => writeState(lockPath, lock, emptyLock, isLockState)
  const readConfigStore = () => readState(configPath, emptyValues, isValuesState, valuesMessage(configPath))
  const readConfigStoreSafe = () => readStateOr(configPath, emptyValues, isValuesState, valuesMessage(configPath))
  const writeConfigStore = store => writeState(configPath, store, emptyValues, isValuesState, valuesMessage(configPath))
  const readSecrets = () => readState(secretsPath, emptyValues, isValuesState, valuesMessage(secretsPath))
  const readSecretsSafe = () => readStateOr(secretsPath, emptyValues, isValuesState, valuesMessage(secretsPath))
  const writeSecrets = store => writeState(secretsPath, store, emptyValues, isValuesState, valuesMessage(secretsPath))
  const storagePathFor = id => path.join(rootDir, 'storage', `${id}.json`)

  function readStorageFile(id) {
    const file = storagePathFor(id)
    return readState(file, {}, isPlainObject, `invalid extension storage file "${file}"`)
  }

  function writeStorageFile(id, value) {
    const file = storagePathFor(id)
    writeState(file, value, {}, isPlainObject, `invalid extension storage file "${file}"`)
  }

  /**
   * Register a built-in contribution. Built-ins use the same manifest and
   * contribution shapes as third-party plugins, but their implementation lives
   * in core code: they are essential, always ready, and cannot be uninstalled.
   * Registering them here is what makes the plugin center one list rather than
   * two worlds.
   */
  function registerBuiltin(descriptor) {
    assertRunning()
    if (descriptor === null || typeof descriptor !== 'object') throw new Error('builtin descriptor must be an object')
    const manifest = parsePluginManifest({
      schemaVersion: 2,
      kind: 'bundle',
      apiVersion: '^2',
      version: hostVersion,
      ...descriptor.manifest,
      essential: true,
    }, { source: 'builtin' })
    if (builtins.has(manifest.id)) throw new Error(`builtin "${manifest.id}" is already registered`)
    builtins.set(manifest.id, { manifest, contributions: descriptor.contributions ?? {} })
    for (const capability of manifest.provides) providedCapabilities.add(capability)
    return builtins.get(manifest.id)
  }

  function builtinRecord(entry) {
    const { manifest, contributions } = entry
    return {
      id: manifest.id,
      name: manifest.name,
      version: manifest.version,
      kind: manifest.kind,
      kinds: manifest.kinds,
      type: manifest.type,
      description: manifest.description,
      author: manifest.author,
      license: manifest.license,
      homepage: manifest.homepage,
      repository: manifest.repository,
      icon: manifest.icon,
      permissions: manifest.permissions,
      config: [],
      hooks: manifest.hooks ?? [],
      enabled: true,
      builtin: true,
      essential: true,
      verified: true,
      source: 'builtin',
      installedAt: '',
      state: 'ready',
      error: '',
      selfTestAvailable: false,
      secrets: [],
      values: {},
      pages: [],
      pageCount: 0,
      modelCount: Array.isArray(contributions.channels) ? contributions.channels.length : 0,
      provides: manifest.provides,
      requires: manifest.requires,
      apiVersion: manifest.apiVersion,
    }
  }

  /** The first missing host capability, or '' when the plugin can mount. */
  function missingRequirement(manifest) {
    for (const capability of Array.isArray(manifest.requires) ? manifest.requires : []) {
      if (!providedCapabilities.has(capability)) return `需要宿主能力：${capability}`
    }
    return ''
  }

  function policyProblem(record) {
    try { requireAdmission(record.admissionManifest ?? record.manifest, 'enable', admissionOptions); return '' }
    catch (error) { return error.code ?? 'PACKAGE_ADMISSION_INVALID' }
  }

  function audit(action, id, detail = {}) {
    try {
      fs.mkdirSync(rootDir, { recursive: true })
      let lines = []
      try { lines = fs.readFileSync(auditPath, 'utf8').split('\n').filter(Boolean).slice(-AUDIT_MAX_LINES) } catch { /* fresh log */ }
      lines.push(JSON.stringify({ at: new Date().toISOString(), action, id, ...detail }))
      while (lines.length > AUDIT_MAX_LINES) lines.shift()
      fs.writeFileSync(auditPath, `${lines.join('\n')}\n`, { mode: 0o600 })
    } catch { /* the audit trail never blocks the lane */ }
  }

  /** Verify an installed package still hashes to what the registry signed. */
  function verifyInstalled(id) {
    const record = readLockSafe().extensions[id]
    if (record === undefined) throw new Error(`extension "${id}" is not installed`)
    const base = path.resolve(installDir(id), record.manifest.version)
    const files = Array.isArray(record.files) && record.files.length > 0
      ? record.files
      : (record.manifest.main !== '' ? [{ path: record.manifest.main, sha256: record.sha256 }] : [])
    let source
    for (const file of files) {
      const full = path.resolve(base, ...String(file.path).split('/'))
      if (full !== base && !full.startsWith(`${base}${path.sep}`)) throw new Error(`extension "${id}" has an unsafe file path`)
      let bytes
      try { bytes = fs.readFileSync(full) } catch { throw new Error(`extension "${id}" is missing ${file.path} on disk`) }
      const digest = crypto.createHash('sha256').update(bytes).digest('hex')
      if (typeof file.sha256 === 'string' && digest !== file.sha256) throw new Error(`extension "${id}" failed its integrity check; reinstall it`)
      if (file.path === record.manifest.main) source = bytes.toString('utf8')
    }
    return { record, source, files }
  }

  function isPackageDescendant(root, target) {
    const prefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`
    return target !== root && target.startsWith(prefix)
  }

  function packageFileTarget(dir, relPath) {
    const base = path.resolve(dir)
    const target = path.resolve(base, ...String(relPath).split('/'))
    if (!isPackageDescendant(base, target)) throw new Error(`unsafe package path "${relPath}"`)
    return target
  }

  function readLocalPackageFile(root, relPath, maxBytes = Infinity) {
    const label = `local plugin file "${relPath}"`
    const source = packageFileTarget(root, relPath)
    let stat
    try { stat = fs.lstatSync(source, { bigint: true }) } catch { throw new Error(`${label} is missing`) }
    if (!stat.isFile()) throw new Error(`${label} must be a regular file`)

    const resolved = fs.realpathSync.native(source)
    if (!isPackageDescendant(root, resolved)) throw new Error(`${label} escapes its directory`)
    const fd = fs.openSync(resolved, LOCAL_PACKAGE_OPEN_FLAGS)
    try {
      // Check the file that was opened, then read its bytes through the same descriptor.
      const opened = fs.fstatSync(fd, { bigint: true })
      if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino
        || fs.realpathSync.native(resolved) !== resolved) {
        throw new Error(`${label} changed while being opened`)
      }
      if (opened.size <= 0n || opened.size > maxBytes) throw new Error(`${label} is out of range`)
      const bytes = fs.readFileSync(fd)
      if (bytes.length === 0 || bytes.length > maxBytes) throw new Error(`${label} is out of range`)
      return bytes
    } finally {
      fs.closeSync(fd)
    }
  }

  function defaultEnabled(manifest) {
    if (manifestHasChannel(manifest) || manifestHasPage(manifest)) return true
    return false
  }

  async function startExtension(record, source) {
    assertRunning()
    return trackRequest(startExtensionImpl(record, source))
  }

  async function startExtensionImpl(record, source) {
    const { manifest } = record
    requireAdmission(record.admissionManifest ?? manifest, 'enable', admissionOptions)
    const config = readConfigStoreSafe().values[manifest.id] ?? {}
    const secrets = readSecretsSafe().values[manifest.id] ?? {}
    const paths = { storage: path.join(rootDir, 'storage', `${manifest.id}.json`) }
    // Retire whatever process already holds this id before taking its slot.
    // The map keeps exactly one worker per extension, so an entry overwritten
    // in place would leave its thread running with no handle left to stop it —
    // unreachable, unbounded, and re-running the module's `load` side effects.
    const retired = processes.get(manifest.id)
    if (retired !== undefined) {
      processes.delete(manifest.id)
      await retired.kill()
    }
    assertRunning()
    const process_ = new ExtensionProcess({ manifest, source, config, secrets, hostVersion, logger })
    process_.paths = paths
    processes.set(manifest.id, process_)
    try {
      await process_.start()
      if (disposed) {
        if (processes.get(manifest.id) === process_) processes.delete(manifest.id)
        await process_.kill()
        throw new Error('the extension runtime is stopped')
      }
    } catch (error) {
      if (processes.get(manifest.id) === process_) processes.delete(manifest.id)
      throw error
    }
    return process_
  }

  async function stopExtension(id) {
    const process_ = processes.get(id)
    processes.delete(id)
    process_?.kill()
    await Promise.resolve()
  }

  /** Stop and start one extension so it re-reads config/secrets from disk. */
  async function restartExtension(id) {
    assertRunning()
    return trackRequest(restartExtensionImpl(id))
  }

  async function restartExtensionImpl(id) {
    const lock = readLockSafe()
    const record = lock.extensions[id]
    if (record === undefined || record.enabled !== true) return
    requireAdmission(record.admissionManifest ?? record.manifest, 'enable', admissionOptions)
    if (record.manifest.main === '') return // a page-only plugin has no worker
    try {
      const { source } = verifyInstalled(id)
      await stopExtension(id)
      assertRunning()
      const process_ = await startExtension(record, source)
      if (disposed) return
      if (manifestHasChannel(record.manifest)) {
        const rows = await listChannelModels(process_, record.manifest)
        if (disposed) return
        const nextRows = await applyModelHooks([
          ...channelRows.filter(row => row.extensionId !== id),
          ...buildExtensionCatalog(record.manifest, rows),
        ])
        if (disposed) return
        channelManifests.set(id, record.manifest)
        channelRows = nextRows
        onCatalogChanged()
      }
    } catch (error) {
      if (disposed) return
      logger?.warn?.(`our-free-model: extension "${id}" restart failed (${String(error?.message ?? error).slice(0, 200)})`)
    }
  }

  // ── install / uninstall ──────────────────────────────────────────────────

  async function fetchSignedFile(file) {
    assertRunning()
    return trackRequest((async () => {
      const response = await fetch(file.url, { redirect: 'error', signal: runtimeSignal(20_000) })
      if (!response.ok) {
        discardResponseBody(response)
        throw new Error(`${file.path} answered HTTP ${response.status}`)
      }
      const raw = Buffer.from(await response.arrayBuffer())
      assertRunning()
      // Legacy registries also signed decoded text with its UTF-16 length.
      // Only accept that size when its re-encoded bytes match the signed digest.
      const text = new TextDecoder().decode(raw)
      const textBytes = Buffer.from(text, 'utf8')
      const textDigest = crypto.createHash('sha256').update(textBytes).digest('hex')
      if (textDigest === file.sha256) {
        if (textBytes.length !== file.size && text.length !== file.size) {
          throw new Error(`${file.path} is ${textBytes.length} bytes, the registry signed ${file.size}`)
        }
        return { bytes: textBytes, text }
      }
      const byteDigest = crypto.createHash('sha256').update(raw).digest('hex')
      if (byteDigest === file.sha256) {
        if (raw.length !== file.size) throw new Error(`${file.path} is ${raw.length} bytes, the registry signed ${file.size}`)
        return { bytes: raw, text }
      }
      throw new Error(`${file.path} does not match its signed digest (the registry signed ${file.size})`)
    })())
  }

  function scanInstalledFile(manifest, file, bytes) {
    const maxBytes = file.path === manifest.main ? EXTENSION_SOURCE_MAX_BYTES : PAGE_ASSET_MAX_BYTES
    if (bytes.length > maxBytes) return { ok: false, violations: [`${file.path} exceeds ${maxBytes} bytes`] }
    const name = file.path.toLowerCase()
    const text = bytes.toString('utf8')
    if (file.path === manifest.main) return scanExtensionSource(text, { manifest })
    if (name.endsWith('.mjs') || name.endsWith('.js') || name.endsWith('.html') || name.endsWith('.css')) {
      return scanPageAsset({ path: file.path, text })
    }
    return { ok: true, violations: [] }
  }

  async function install(id, { version } = {}) {
    return installSignedVersion(id, version)
  }

  function assertPinnedVersion(record, version) {
    if (record?.pinnedVersion && record.pinnedVersion !== version) {
      throw new Error(`extension "${record.manifest.id}" is pinned to ${record.pinnedVersion}; cancel the pin before updating`)
    }
  }

  // Only the explicit rollback API may replace a pin. Ordinary install callers
  // (including stale UI batches and the automatic updater) cannot bypass it.
  async function installSignedVersion(id, version, { rollingBack = false, observation } = {}) {
    assertRunning()
    assertIdentityAllowed(id, 'install', admissionOptions)
    const registry = await refreshRegistry()
    const entry = registry.plugins.find(plugin => plugin.manifest.id === id)
    if (entry === undefined) throw new Error(`the registry does not carry "${id}"`)
    const selected = version === undefined || version === entry.manifest.version
      ? entry
      : entry.versions?.find(candidate => candidate.version === version)
    if (selected === undefined) throw new Error(`the registry does not carry a signed version "${id}@${version}"`)
    const selectedManifest = selected.manifest ?? entry.manifest
    requireAdmission(entry.admissionManifest ?? selectedManifest, 'install', admissionOptions)
    if (builtins.has(id)) throw new Error(`"${id}" is reserved by a built-in plugin`)
    if (compareVersions(hostVersion, selectedManifest.minHost) < 0) {
      throw new Error(`the extension requires host >= ${selectedManifest.minHost}, this host is ${hostVersion}`)
    }
    if (selectedManifest.apiCompatible === false) {
      throw new Error(`the extension requires plugin API ${selectedManifest.apiVersion}, this host implements 2.x`)
    }
    // Only the automatic updater needs a live, uninterrupted observation.
    // A later refresh can move the requested version into signed history,
    // and a pin/unpin during the download can invalidate the same version.
    function checkObservation(record) {
      if (!observation) return
      const offered = registryCache?.view.plugins.find(plugin => plugin.manifest.id === id)
      if (offered?.manifest.version !== version || record?.enabled !== true || record.manifest.version !== observation.from
        || record.updateSeenVersion !== version || record.updateSeen !== observation.seenAt) {
        throw new Error('automatic update observation changed; refresh and retry')
      }
    }
    let lock = readLock()
    const initial = lock.extensions[id]
    checkObservation(initial)
    if (rollingBack) {
      if (initial === undefined) throw new Error(`extension "${id}" is not installed`)
      if (compareVersions(selectedManifest.version, initial.manifest.version) >= 0) throw new Error('rollback requires an older signed version')
    } else assertPinnedVersion(initial, selectedManifest.version)
    if (Object.keys(lock.extensions).length >= MAX_INSTALLED && initial === undefined) {
      throw new Error(`at most ${MAX_INSTALLED} extensions may be installed at once`)
    }
    // Download every file the signed registry names, verify size + digest,
    // then scan before the first byte reaches the package directory.
    const downloaded = []
    for (const file of selected.files) {
      const { bytes } = await fetchSignedFile(file)
      const scan = scanInstalledFile(selectedManifest, file, bytes)
      if (!scan.ok) throw new Error(`the extension failed its pre-install scan: ${file.path}: ${scan.violations.join('; ')}`)
      downloaded.push({ file, bytes })
    }
    // Downloads yield to management requests. Re-read before writing so a pin,
    // uninstall or another version change during that wait cannot be lost.
    lock = readLock()
    const previous = lock.extensions[id]
    checkObservation(previous)
    if (initial && (!previous || previous.manifest.version !== initial.manifest.version)) throw new Error('installed version changed during download; refresh and retry')
    if (rollingBack) {
      if (previous?.pinnedVersion !== initial?.pinnedVersion) throw new Error('version pin changed during rollback; refresh and retry')
    } else assertPinnedVersion(previous, selectedManifest.version)
    if (Object.keys(lock.extensions).length >= MAX_INSTALLED && previous === undefined) throw new Error(`at most ${MAX_INSTALLED} extensions may be installed at once`)
    assertRunning()
    const dir = path.join(installDir(id), selectedManifest.version)
    fs.mkdirSync(dir, { recursive: true })
    for (const { file, bytes } of downloaded) {
      const target = packageFileTarget(dir, file.path)
      fs.mkdirSync(path.dirname(target), { recursive: true })
      fs.writeFileSync(target, bytes, { mode: 0o600 })
      restrictPermissions(target)
    }
    lock.extensions[id] = {
      manifest: selectedManifest,
      admissionManifest: entry.admissionManifest,
      sha256: selected.sha256,
      url: selected.url,
      files: selected.files.map(file => ({ path: file.path, size: file.size, sha256: file.sha256 })),
      source: 'registry',
      verified: true,
      installedAt: new Date().toISOString(),
      enabled: previous?.enabled ?? defaultEnabled(selectedManifest),
      pinnedVersion: rollingBack ? selectedManifest.version : previous?.pinnedVersion,
    }
    writeLock(lock)
    audit('install', id, { version: selectedManifest.version, sha256: selected.sha256, files: selected.files.length, previous: previous?.manifest.version })
    // The bytes may differ even when the version matches (a republished
    // package). Retire the running worker first so remount's reuse path cannot
    // keep serving the source that was on disk a moment ago.
    await stopExtension(id)
    await remount()
    onCatalogChanged()
    return publicRecord(lock.extensions[id])
  }

  /**
   * Install a local, unsigned package from a directory. Developer mode only:
   * the caller (the management layer) enforces the setting and the explicit
   * acknowledgement. The package must declare every file it ships; nothing
   * outside that list is read or copied.
   */
  async function installLocal({ path: sourceDir, acknowledgeUnsigned = false } = {}) {
    assertRunning()
    if (acknowledgeUnsigned !== true) throw new Error('local plugins require an explicit unsigned-package acknowledgement')
    if (typeof sourceDir !== 'string' || sourceDir.trim() === '') throw new Error('local plugin path is required')
    // Use the same native canonical spelling for the root and its files.
    const root = fs.realpathSync.native(path.resolve(sourceDir))
    if (!fs.statSync(root).isDirectory()) throw new Error('local plugin path must be a directory')
    let raw
    try { raw = JSON.parse(readLocalPackageFile(root, 'ofm-plugin.json').toString('utf8')) } catch { throw new Error('local plugin is missing a readable ofm-plugin.json') }
    const manifest = parsePluginManifest(raw, { source: 'local' })
    requireAdmission(raw, 'import', admissionOptions)
    if (builtins.has(manifest.id)) throw new Error(`"${manifest.id}" is reserved by a built-in plugin`)
    if (compareVersions(hostVersion, manifest.minHost) < 0) {
      throw new Error(`the plugin requires host >= ${manifest.minHost}, this host is ${hostVersion}`)
    }
    if (manifest.apiCompatible === false) {
      throw new Error(`the plugin requires API ${manifest.apiVersion}, this host implements 2.x`)
    }
    const declared = Array.isArray(manifest.files) ? manifest.files : []
    if (declared.length === 0) throw new Error('local plugins must list every shipped file in manifest.files')
    if (manifest.main === '' && manifest.pages.length === 0) throw new Error('local plugin ships no code entry and no page')
    const lock = readLock()
    assertPinnedVersion(lock.extensions[manifest.id], manifest.version)
    if (Object.keys(lock.extensions).length >= MAX_INSTALLED && lock.extensions[manifest.id] === undefined) {
      throw new Error(`at most ${MAX_INSTALLED} extensions may be installed at once`)
    }
    const staged = []
    for (const relPath of declared) {
      const max = relPath === manifest.main ? EXTENSION_SOURCE_MAX_BYTES : PAGE_ASSET_MAX_BYTES
      const bytes = readLocalPackageFile(root, relPath, max)
      const scan = scanInstalledFile(manifest, { path: relPath }, bytes)
      if (!scan.ok) throw new Error(`local plugin failed its scan: ${relPath}: ${scan.violations.join('; ')}`)
      staged.push({ path: relPath, bytes, size: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex') })
    }
    const dir = path.join(installDir(manifest.id), manifest.version)
    fs.mkdirSync(dir, { recursive: true })
    for (const file of staged) {
      const target = packageFileTarget(dir, file.path)
      fs.mkdirSync(path.dirname(target), { recursive: true })
      fs.writeFileSync(target, file.bytes, { mode: 0o600 })
      restrictPermissions(target)
    }
    const previous = lock.extensions[manifest.id]
    const primary = staged.find(file => file.path === manifest.main) ?? staged[0]
    lock.extensions[manifest.id] = {
      manifest,
      admissionManifest: admissionDeclarations(raw),
      sha256: primary.sha256,
      url: `local:${root}`,
      files: staged.map(file => ({ path: file.path, size: file.size, sha256: file.sha256 })),
      source: 'local',
      verified: false,
      installedAt: new Date().toISOString(),
      enabled: previous?.enabled ?? defaultEnabled(manifest),
      pinnedVersion: previous?.pinnedVersion,
    }
    writeLock(lock)
    audit('install-local', manifest.id, { version: manifest.version, files: staged.length })
    await stopExtension(manifest.id)
    await remount()
    onCatalogChanged()
    return publicRecord(lock.extensions[manifest.id])
  }

  function invalidatePageTokens(id) {
    for (const [token, value] of pageTokens) if (value.pluginId === id) pageTokens.delete(token)
  }

  function removeStoredValues(file, id, store) {
    if (!Object.hasOwn(store.values, id)) return
    delete store.values[id]
    if (Object.keys(store.values).length === 0) fs.rmSync(file, { force: true })
    else writeState(file, store, emptyValues, isValuesState, valuesMessage(file))
  }

  async function uninstall(id) {
    assertRunning()
    if (builtins.has(id)) throw new Error(`builtin plugin "${id}" cannot be uninstalled`)
    const lock = readLock()
    if (lock.extensions[id] === undefined) throw new Error(`extension "${id}" is not installed`)
    // Parse both value stores before stopping or deleting anything: a corrupt
    // store aborts the uninstall with every byte still in place for recovery.
    const configStore = readConfigStore()
    const secretsStore = readSecrets()
    await stopExtension(id)
    invalidatePageTokens(id)
    removeStoredValues(configPath, id, configStore)
    removeStoredValues(secretsPath, id, secretsStore)
    fs.rmSync(storagePathFor(id), { force: true })
    removeSync(installDir(id), { recursive: true, force: true })
    delete lock.extensions[id]
    writeLock(lock)
    audit('uninstall', id)
    await remount()
    onCatalogChanged()
  }

  async function setEnabled(id, enabled) {
    assertRunning()
    if (builtins.has(id)) throw new Error(`builtin plugin "${id}" is always enabled`)
    const lock = readLock()
    const record = lock.extensions[id]
    if (record === undefined) throw new Error(`extension "${id}" is not installed`)
    if (enabled === true) requireAdmission(record.admissionManifest ?? record.manifest, 'enable', admissionOptions)
    record.enabled = enabled === true
    writeLock(lock)
    invalidatePageTokens(id)
    audit('set-enabled', id, { enabled: record.enabled })
    await remount()
    onCatalogChanged()
    return publicRecord(record)
  }

  function signedVersions(entry) {
    const candidates = [entry, ...(entry.versions ?? [])]
    const seen = new Set()
    return candidates.flatMap(candidate => {
      const manifest = candidate.manifest
      if (seen.has(manifest.version)) return []
      seen.add(manifest.version)
      return [{
        version: manifest.version, publishedAt: candidate.publishedAt, sha256: candidate.sha256,
        source: 'registry', minHost: manifest.minHost, apiVersion: manifest.apiVersion,
        installable: compareVersions(hostVersion, manifest.minHost) >= 0 && manifest.apiCompatible !== false,
        // Version-specific permissions must be disclosed, not the latest one's.
        permissions: manifest.permissions, requires: manifest.requires, provides: manifest.provides,
      }]
    }).sort((a, b) => compareVersions(b.version, a.version))
  }

  function installedHistory(id) {
    const current = readLockSafe().extensions[id]
    if (current === undefined) throw new Error(`extension "${id}" is not installed`)
    const registry = registryCache?.view?.plugins?.find(entry => entry.manifest.id === id)
    const versions = registry ? signedVersions(registry) : []
    if (!versions.some(row => row.version === current.manifest.version)) versions.push({
      version: current.manifest.version, source: current.source, installable: false,
    })
    return versions.map(row => ({
      ...row,
      current: row.version === current.manifest.version,
      installedAt: row.version === current.manifest.version ? current.installedAt : undefined,
      pinned: row.version === current.pinnedVersion,
      rollbackAvailable: row.installable === true && compareVersions(row.version, current.manifest.version) < 0,
    })).sort((a, b) => compareVersions(b.version, a.version))
  }

  function clearObservation(record) {
    delete record.updateSeen
    delete record.updateSeenVersion
  }

  function setPinnedVersion(id, version) {
    assertRunning()
    if (builtins.has(id)) throw new Error(`builtin plugin "${id}" cannot be pinned`)
    const lock = readLock(), record = lock.extensions[id]
    if (record === undefined) throw new Error(`extension "${id}" is not installed`)
    if (version !== null && (typeof version !== 'string' || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version))) throw new Error('invalid pinned version')
    if (version !== null && version !== record.manifest.version) throw new Error('only the installed version can be pinned; install or roll back to that version first')
    record.pinnedVersion = version
    // Start a fresh observation window after unpinning a deliberately parked
    // release; an old soak timestamp must not trigger an immediate auto-update.
    if (version === null) clearObservation(record)
    writeLock(lock); audit('pin', id, { version }); return publicRecord(record)
  }

  async function rollback(id, version) {
    assertRunning()
    if (typeof version !== 'string' || version === '') throw new Error('rollback version is required')
    const result = await installSignedVersion(id, version, { rollingBack: true })
    audit('rollback', id, { version })
    return result
  }

  async function saveConfig(id, values) {
    assertRunning()
    const lock = readLock()
    const record = lock.extensions[id]
    if (record === undefined) throw new Error(`extension "${id}" is not installed`)
    const store = readConfigStore()
    const previous = store.values[id] ?? {}
    const clean = {}
    for (const field of record.manifest.config) {
      if (!(field.key in values)) continue
      clean[field.key] = sanitizeValue(values[field.key], field)
    }
    store.values[id] = { ...previous, ...clean }
    writeConfigStore(store)
    // The worker captured its config at load; a running extension must restart
    // to see new values (a hot patch would race the module's own reads). The
    // caller awaits the restart, so the next turn already sees the new values.
    await restartExtension(id)
    return publicRecord(record)
  }

  async function saveSecret(id, key, value) {
    assertRunning()
    const lock = readLock()
    const record = lock.extensions[id]
    if (record === undefined) throw new Error(`extension "${id}" is not installed`)
    if (!record.manifest.permissions.secrets.includes(key)) throw new Error(`secret "${key}" is not declared by "${id}"`)
    const store = readSecrets()
    store.values[id] = { ...(store.values[id] ?? {}), [key]: String(value ?? '') }
    writeSecrets(store)
    audit('set-secret', id, { key })
    // Same freshness rule as saveConfig: secrets are read at load.
    await restartExtension(id)
    return publicRecord(record)
  }

  function sanitizeValue(value, field) {
    const type = field.type
    if (type === 'toggle') return value === true
    if (type === 'number') {
      const parsed = Number(value)
      if (Number.isFinite(parsed)) return parsed
      return Number.isFinite(Number(field.default)) ? Number(field.default) : 0
    }
    if (type === 'select') {
      // Only a listed option is a value; anything else falls back to the
      // default the manifest signed, then to the first option.
      const options = field.options ?? []
      const chosen = String(value ?? '')
      if (options.includes(chosen)) return chosen
      if (options.includes(String(field.default))) return String(field.default)
      return options[0] ?? ''
    }
    return String(value ?? '').slice(0, 300)
  }

  /** The manifest's optional selfTest(ctx), run on demand from the marketplace
   *  card. The hook speaks for itself: a bare boolean, or an {ok, message};
   *  a thrown hook is the failure. Disabled extensions have no process to
   *  ask — that is a verdict, not an error. */
  async function runSelfTest(id) {
    assertRunning()
    const lock = readLockSafe()
    const record = lock.extensions[id]
    if (record === undefined) throw new Error(`extension "${id}" is not installed`)
    if (record.enabled !== true) return { ok: false, message: 'the extension is disabled' }
    const process_ = processes.get(id)
    if (process_ === undefined) return { ok: false, message: 'the extension is not running' }
    try {
      const result = await process_.call('selfTest', [])
      if (result && typeof result === 'object' && typeof result.ok === 'boolean') {
        return { ok: result.ok, message: typeof result.message === 'string' ? result.message.slice(0, 200) : '' }
      }
      return { ok: true, message: '' }
    } catch (error) {
      return { ok: false, message: String(error?.message ?? error).slice(0, 200) }
    }
  }

  // ── registry ─────────────────────────────────────────────────────────────

  /** The in-flight registry read: the boot warm-up, a page's first look and a
   *  manual refresh all want the same document, and racing them would fetch the
   *  index three times. */
  let refreshing = null
  /** Why the last read failed, or '' when it succeeded. The page needs the
   *  sentence, not just the fact: "unreachable" and "failed its signature
   *  check" send the reader after different problems. */
  let registryFailure = ''

  /** The registry snapshot shipped with the build. It is a build-time artifact,
   *  not a network trust root: used only when every mirror fails, so a fresh
   *  install still shows the official shelf instead of an empty market. */
  let bundledRegistry
  function readBundledRegistry() {
    if (bundledRegistry !== undefined) return bundledRegistry
    try {
      const payload = REGISTRY_FALLBACK
      bundledRegistry = { payload, view: parseRegistry(payload, { host: { hostVersion, ...(nativeHost ?? {}) } }) }
    } catch {
      bundledRegistry = null
    }
    return bundledRegistry
  }

  /**
   * Native rows first, then the legacy shelf. A package present in both is one
   * card: the native row wins because its install is pinned to a published
   * artifact digest, while the legacy row points at loose files.
   */
  function mergeRegistryViews(views) {
    const seen = new Set()
    const plugins = []
    let generatedAt = ''
    for (const view of views) {
      if (typeof view.generatedAt === 'string' && view.generatedAt > generatedAt) generatedAt = view.generatedAt
      for (const entry of view.plugins) {
        const id = entry.manifest.id
        if (seen.has(id)) continue
        seen.add(id)
        plugins.push(entry)
      }
    }
    return { schemaVersion: 3, generatedAt, plugins }
  }

  async function refreshRegistry({ force = false } = {}) {
    assertRunning()
    const cached = readJson(registryCachePath, null)
    // Version 1 caches hold the legacy-only shelf. Reuse them for a first paint
    // only after a refresh attempt, never as a fresh answer: otherwise an
    // upgraded host would keep showing 17 rows for the whole six-hour TTL.
    if (cached !== null && !force && cached.cacheVersion === 2 && Date.now() - (cached.fetchedAt ?? 0) < REGISTRY_TTL_MS && Array.isArray(cached.view?.plugins)) {
      registryCache = cached
      return cached.view
    }
    if (refreshing !== null) return refreshing
    const run = trackRequest(readRegistry(cached))
    refreshing = run
    try {
      return await run
    } finally {
      if (refreshing === run) refreshing = null
    }
  }

  /** One pass over the mirror list, first alive wins. */
  async function readRegistry(cached) {
    const errors = []
    // The mirrors are raced, not walked. Eight serial attempts at a ten-second
    // timeout is eighty seconds of a page that has nothing to show, and a
    // blocked network makes every one of them time out. Racing them costs the
    // slowest attempt at most, and the first success is the answer either way.
    const attempt = async source => {
      let registryResponse
      let signatureResponse
      try {
        const [registryResult, signatureResult] = await Promise.allSettled([
          fetch(source, { redirect: 'error', signal: runtimeSignal(10_000) }),
          fetch(signatureUrlFor(source), { redirect: 'error', signal: runtimeSignal(10_000) }),
        ])
        if (registryResult.status === 'fulfilled') registryResponse = registryResult.value
        if (signatureResult.status === 'fulfilled') signatureResponse = signatureResult.value
        if (registryResult.status === 'rejected') throw registryResult.reason
        if (signatureResult.status === 'rejected') throw signatureResult.reason
        if (!registryResponse.ok) throw new Error(`HTTP ${registryResponse.status}`)
        const text = await registryResponse.text()
        if (text.length > REGISTRY_MAX_BYTES) throw new Error(`the registry is ${text.length} bytes; the limit is ${REGISTRY_MAX_BYTES}`)
        const payload = JSON.parse(text)
        const signature = (await signatureResponse.text()).trim()
        const publicKey = process.env.OFM_EXTENSIONS_PUBLIC_KEY ?? PINNED_EXTENSIONS_PUBLIC_KEY
        const allowUnsigned = process.env.OFM_EXTENSIONS_ALLOW_UNSIGNED === '1' && process.env.OFM_EXTENSIONS_REGISTRY !== undefined
        if (!allowUnsigned && !verifyRegistrySignature(payload, signature, publicKey)) {
          throw new Error('the registry failed its signature check')
        }
        const view = parseRegistry(payload, { registryUrl: source, host: { hostVersion, ...(nativeHost ?? {}) } })
        if (view.plugins.length === 0) throw new Error('the registry carries no readable entries')
        return { source, payload, signature, view }
      } finally {
        discardResponseBody(registryResponse)
        discardResponseBody(signatureResponse)
      }
    }
    const settled = await Promise.allSettled(marketRegistrySources().map(source => attempt(source).then(
      result => result,
      error => { errors.push(`${new URL(source).hostname}: ${String(error?.message ?? error).slice(0, 120)}`); throw error },
    )))
    assertRunning()
    const wins = settled.filter(result => result.status === 'fulfilled').map(result => result.value)
    if (wins.length > 0) {
      const view = mergeRegistryViews(wins.map(win => win.view))
      registryCache = {
        cacheVersion: 2,
        fetchedAt: Date.now(),
        source: wins[0].source,
        sources: wins.map(win => win.source),
        registry: wins[0].payload,
        signature: wins[0].signature,
        view,
      }
      writeJson(registryCachePath, registryCache)
      registryFailure = ''
      return view
    }
    registryFailure = errors.join('; ')
    if (cached !== null && Array.isArray(cached.view?.plugins)) {
      logger?.warn?.(`our-free-model: the extension registry could not be refreshed (${errors.join('; ')}); serving the cache from ${new Date(cached.fetchedAt).toISOString()}`)
      registryCache = cached
      return cached.view
    }
    const bundled = readBundledRegistry()
    if (bundled !== null && bundled.view.plugins.length > 0) {
      logger?.warn?.(`our-free-model: the extension registry could not be refreshed (${errors.join('; ')}); serving the bundled shelf`)
      registryCache = { fetchedAt: 0, source: 'bundled', registry: bundled.payload, signature: '', view: bundled.view }
      return bundled.view
    }
    throw new Error(`the extension registry is unreachable (${errors.join('; ')})`)
  }

  /**
   * The registry for a first paint, with a bounded wait for a read already in
   * flight. Without this the page a user opens during the boot warm-up is told
   * the index is unreadable — for a document that lands a few hundred
   * milliseconds later — and never asks again.
   */
  async function registryStatusSoon(waitMs = 3000) {
    if (registryCache === null && refreshing !== null) {
      // The warm-up owns the failure; this caller only wants to stop waiting.
      await Promise.race([
        refreshing.catch(() => {}),
        new Promise(resolve => { const timer = setTimeout(resolve, waitMs); timer.unref?.() }),
      ])
    }
    return { registry: registryView(), error: registryFailure, stateError: stateErrorText() }
  }

  // ── covers ───────────────────────────────────────────────────────────────

  let coverFetchSeq = 0

  /**
   * One entry's cover image, verified and cached: the marketplace card's
   * banner. The bytes are display-only, so the failure mode is deliberately
   * soft — `null` means "render without a cover", never an error to the page.
   * Digest-checked against the signed registry before the first write, then
   * served from the data dir by digest (immutable per sha256).
   */
  function coverImage(id) {
    if (disposed) return Promise.resolve(null)
    return trackRequest(loadCoverImage(id))
  }

  async function loadCoverImage(id) {
    const entry = registryCache?.view?.plugins?.find(plugin => plugin.manifest.id === id)
    const cover = entry?.cover
    if (cover === undefined) return null
    const extension = cover.url.split('.').pop().split('?')[0].toLowerCase()
    const cachePath = path.join(rootDir, 'covers', `${cover.sha256}.${extension}`)
    try {
      const cached = fs.readFileSync(cachePath)
      if (crypto.createHash('sha256').update(cached).digest('hex') === cover.sha256) {
        return { bytes: cached, contentType: cover.contentType }
      }
    } catch { /* not cached yet — fetch below */ }
    try {
      const response = await fetch(cover.url, { redirect: 'error', signal: runtimeSignal(15_000) })
      if (!response.ok) {
        discardResponseBody(response)
        return null
      }
      const bytes = Buffer.from(await response.arrayBuffer())
      if (disposed) return null
      if (bytes.length !== cover.size) return null
      if (crypto.createHash('sha256').update(bytes).digest('hex') !== cover.sha256) return null
      // A unique staged name: two parallel requests for the same cover must
      // not interleave into one truncated file — each renames its own complete
      // buffer, and the loser's rename is a no-op overwrite of equal bytes.
      const staged = `${cachePath}.${Date.now()}-${coverFetchSeq += 1}.tmp`
      fs.mkdirSync(path.dirname(cachePath), { recursive: true })
      fs.writeFileSync(staged, bytes, { mode: 0o644 })
      fs.renameSync(staged, cachePath)
      return { bytes, contentType: cover.contentType }
    } catch {
      // A mirror hiccup costs the banner for this request only; the next one
      // (or the browser's own retry) tries again.
      return null
    }
  }

  // ── lifecycle ────────────────────────────────────────────────────────────

  /** (Re)start every enabled extension and rebuild the channel lane's rows. */
  async function remount() {
    if (disposed) return
    return trackRequest(remountImpl())
  }

  async function remountImpl() {
    const lock = readLockSafe()
    pending.clear()
    // Retire only the processes nobody wants any more: one whose extension was
    // removed or disabled, one whose version changed, and one that already
    // failed. Everything else keeps its worker — a reconcile that rebuilt the
    // healthy ones would re-run their `load` on every marketplace action, and
    // the replaced worker would leak.
    for (const [id, process_] of [...processes]) {
      const record = lock.extensions[id]
      const wanted = record !== undefined && record.enabled === true
        && record.manifest.version === process_.manifest.version && policyProblem(record) === ''
      if (wanted && process_.state !== 'failed') continue
      processes.delete(id)
      process_.kill()
    }
    channelRows = []
    channelManifests = new Map()
    for (const [id, record] of Object.entries(lock.extensions)) {
      if (disposed) return
      if (record.enabled !== true) continue
      const policyError = policyProblem(record)
      if (policyError) { pending.set(id, policyError); continue }
      const missing = missingRequirement(record.manifest)
      if (missing !== '') {
        pending.set(id, missing)
        const stale = processes.get(id)
        if (stale !== undefined) { processes.delete(id); stale.kill() }
        continue
      }
      // A page-only plugin has no worker; its contribution is the files on disk.
      if (record.manifest.main === '') continue
      try {
        const { source } = verifyInstalled(id)
        const existing = processes.get(id)
        const process_ = existing !== undefined ? existing : await startExtension(record, source)
        if (disposed) return
        if (manifestHasChannel(record.manifest)) {
          const rows = await listChannelModels(process_, record.manifest)
          if (disposed) return
          channelManifests.set(id, record.manifest)
          channelRows = channelRows.concat(buildExtensionCatalog(record.manifest, rows))
        }
      } catch (error) {
        if (disposed) return
        // A row whose bytes no longer hash to the signed digest is not served:
        // stop it, and let the warning say why.
        const stale = processes.get(id)
        if (stale !== undefined) {
          processes.delete(id)
          stale.kill()
        }
        logger?.warn?.(`our-free-model: extension "${id}" did not start (${String(error?.message ?? error).slice(0, 200)})`)
      }
    }
    if (disposed) return
    const hooked = await applyModelHooks(channelRows)
    if (disposed) return
    channelRows = hooked
  }

  async function listChannelModels(process_, manifest) {
    if (Array.isArray(manifest.models)) return manifest.models
    try {
      return await process_.call('listModels', [], { manifest }, 'listModels')
    } catch (error) {
      if (disposed) return []
      logger?.warn?.(`our-free-model: extension "${manifest.id}" model list failed (${String(error?.message ?? error).slice(0, 200)})`)
      return []
    }
  }

  /**
   * Enhancement `onModels`: a fail-open filter over the extension lane's rows.
   * A hook may remove or rewrite rows but cannot introduce a row that is not
   * already an extension row, and a thrown/timed-out hook ships the catalog
   * unchanged. This is the hook the manifest has always declared; it is wired
   * here so it is not a dead surface.
   */
  async function applyModelHooks(rows) {
    let current = Array.isArray(rows) ? rows : []
    for (const [id, process_] of processes) {
      if (disposed) break
      if (!manifestHasEnhancement(process_.manifest)) continue
      if (!Array.isArray(process_.manifest.hooks) || !process_.manifest.hooks.includes('onModels')) continue
      try {
        const result = await process_.call('onModels', [current], { manifest: process_.manifest }, 'onModels')
        if (disposed) break
        if (Array.isArray(result)) {
          current = result.filter(row => row !== null && typeof row === 'object'
            && typeof row.id === 'string' && row.channel === 'extension')
        }
      } catch (error) {
        if (disposed) break
        logger?.warn?.(`our-free-model: enhancement "${id}" onModels failed (${String(error?.message ?? error).slice(0, 160)}); the catalog ships unchanged`)
      }
    }
    return current
  }

  // ── the lane surface the adapter calls ───────────────────────────────────

  /**
   * Turn one harness request into the upstream call an extension channel
   * serves. The adapter has already built the wire-shaped payload; the
   * extension names where it goes and with which headers, and may rewrite the
   * body (never the model or the stream flag).
   */
  async function prepareChat(entry, payload, session) {
    const record = readLockSafe().extensions[entry.extensionId]
    if (!record || record.enabled !== true) throw new Error('extension is not enabled')
    requireAdmission(record.admissionManifest ?? record.manifest, 'use', admissionOptions)
    const process_ = processes.get(entry.extensionId)
    if (process_ === undefined) throw new Error(`extension "${entry.extensionId}" is not running`)
    const request = {
      model: entry.modelId,
      wire: entry.wire,
      messages: payload.messages ?? payload.input ?? [],
      tools: payload.tools,
      maxTokens: payload.max_tokens ?? payload.max_completion_tokens,
      temperature: payload.temperature,
      sessionId: session ?? '',
    }
    const prepared = await process_.call('prepareChat', [request], { manifest: process_.manifest }, 'prepareChat')
    if (prepared === null || typeof prepared !== 'object' || typeof prepared.url !== 'string') {
      throw new Error(`extension "${entry.extensionId}" returned no url for this turn`)
    }
    const target = new URL(prepared.url)
    const allowed = process_.manifest.permissions.network
    if (!allowed.includes(target.origin)) {
      throw new Error(`extension "${entry.extensionId}" named ${target.origin}, which its permissions do not allow`)
    }
    if (target.protocol !== 'https:' && target.protocol !== 'http:') {
      throw new Error(`extension "${entry.extensionId}" named a ${target.protocol} endpoint`)
    }
    const headers = {}
    for (const [key, value] of Object.entries(prepared.headers ?? {})) {
      const name = String(key).toLowerCase()
      // The extension's own credentials ride its headers; the hop-by-hop set
      // and anything that would re-frame or re-address the request do not.
      if (['host', 'content-length', 'connection', 'transfer-encoding', 'cookie'].includes(name)) continue
      if (typeof value !== 'string' || value.length > 2048) continue
      headers[name] = value
    }
    let body = prepared.body
    if (body !== undefined && body !== null) {
      if (typeof body === 'string') {
        try { body = JSON.parse(body) } catch { throw new Error(`extension "${entry.extensionId}" returned a body that is not JSON`) }
      }
      if (body === null || typeof body !== 'object' || Array.isArray(body)) {
        throw new Error(`extension "${entry.extensionId}" returned a non-object body`)
      }
    } else {
      body = { ...payload }
      delete body.sessionId
    }
    body.model = entry.modelId
    body.stream = true
    if (entry.wire === 'chat' && body.stream_options === undefined) body.stream_options = { include_usage: true }
    const wire = ['chat', 'responses', 'messages'].includes(prepared.wire) ? prepared.wire : entry.wire
    // Serialized: the shared streaming core posts bodies as bytes, exactly as
    // the aggregate lane's resolver hands it a string.
    return { url: target.href, headers, body: JSON.stringify(body), wire, model: entry.modelId, secret: '' }
  }

  /** Enhancement hook: rewrite one outgoing body (fail-open). */
  async function applyRequestHooks(payload, meta) {
    let body = payload
    for (const [id, process_] of processes) {
      if (disposed) break
      if (!manifestHasEnhancement(process_.manifest)) continue
      if (!Array.isArray(process_.manifest.hooks) || !process_.manifest.hooks.includes('onRequest')) continue
      try {
        const result = await process_.call('onRequest', [body, meta], { manifest: process_.manifest }, 'onRequest')
        if (disposed) break
        if (result !== null && typeof result === 'object' && !Array.isArray(result)) body = result
      } catch (error) {
        if (disposed) break
        logger?.warn?.(`our-free-model: enhancement "${id}" onRequest failed (${String(error?.message ?? error).slice(0, 160)}); the body ships unchanged`)
      }
    }
    return body
  }

  /** Enhancement hook: observe one usage record (never mutates it). */
  function noteUsage(record) {
    for (const [id, process_] of processes) {
      if (!manifestHasEnhancement(process_.manifest)) continue
      if (!Array.isArray(process_.manifest.hooks) || !process_.manifest.hooks.includes('onUsage')) continue
      process_.call('onUsage', [record, {}], { manifest: process_.manifest }, 'onUsage')
        .catch(error => logger?.warn?.(`our-free-model: enhancement "${id}" onUsage failed (${String(error?.message ?? error).slice(0, 160)})`))
    }
  }

  // ── read models for the API ──────────────────────────────────────────────

  const MASK = value => typeof value === 'string' && value.length >= 8 ? `…${value.slice(-4)}` : '…'

  const PAGE_MIME = {
    html: 'text/html; charset=utf-8',
    js: 'text/javascript; charset=utf-8',
    mjs: 'text/javascript; charset=utf-8',
    css: 'text/css; charset=utf-8',
    svg: 'image/svg+xml',
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    webp: 'image/webp',
    gif: 'image/gif',
    woff2: 'font/woff2',
    json: 'application/json; charset=utf-8',
    txt: 'text/plain; charset=utf-8',
  }

  const pageTokenKeys = new Map()

  function pageTokenFor(pluginId, version, pageId, entry) {
    const key = `${pluginId}@${version}:${pageId}`
    let token = pageTokenKeys.get(key)
    if (token === undefined || !pageTokens.has(token)) {
      token = crypto.randomBytes(16).toString('hex')
      pageTokenKeys.set(key, token)
      pageTokens.set(token, { pluginId, version, pageId, entry })
    }
    return token
  }

  function recordFor(pluginId) {
    if (builtins.has(pluginId)) return { builtin: true, entry: builtins.get(pluginId), record: undefined }
    const record = readLockSafe().extensions[pluginId]
    return record === undefined ? undefined : { builtin: false, record, entry: undefined }
  }

  /** Every page contribution the console may render, one per enabled plugin. */
  function pages() {
    assertRunning()
    const out = []
    for (const [id, entry] of builtins) {
      for (const page of Array.isArray(entry.contributions?.pages) ? entry.contributions.pages : []) {
        const token = pageTokenFor(id, entry.manifest.version, page.id, page.entry)
        out.push({
          id: `plugin:${id}:${page.id}`,
          pluginId: id,
          pageId: page.id,
          title: page.title,
          description: page.description ?? '',
          group: page.group ?? '插件',
          order: page.order ?? 100,
          icon: page.icon ?? 'puzzle',
          url: `/api/management/plugins/assets/${token}/${page.entry}`,
          builtin: true,
          version: entry.manifest.version,
        })
      }
    }
    const lock = readLockSafe()
    for (const [id, record] of Object.entries(lock.extensions)) {
      if (record.enabled !== true || pending.has(id) || policyProblem(record)) continue
      for (const page of Array.isArray(record.manifest.pages) ? record.manifest.pages : []) {
        const token = pageTokenFor(id, record.manifest.version, page.id, page.entry)
        out.push({
          id: `plugin:${id}:${page.id}`,
          pluginId: id,
          pageId: page.id,
          title: page.title,
          description: page.description ?? '',
          group: page.group ?? '插件',
          order: page.order ?? 100,
          icon: page.icon ?? 'puzzle',
          url: `/api/management/plugins/assets/${token}/${page.entry}`,
          builtin: false,
          version: record.manifest.version,
        })
      }
    }
    return out.sort((left, right) => left.order - right.order || left.title.localeCompare(right.title))
  }

  /**
   * One declared page asset. The token is the capability: a sandboxed iframe
   * has an opaque origin and no session, so the path itself authorizes exactly
   * the files the plugin declared and nothing else.
   */
  function pageAsset(token, relPath) {
    const value = pageTokens.get(String(token ?? ''))
    if (value === undefined) return null
    const found = recordFor(value.pluginId)
    if (found === undefined) return null
    if (!found.builtin && policyProblem(found.record)) return null
    const manifest = found.builtin ? found.entry.manifest : found.record.manifest
    const enabled = found.builtin || (found.record.enabled === true && !pending.has(value.pluginId))
    if (!enabled) return null
    if (!found.builtin && found.record.manifest.version !== value.version) return null
    const pathValue = safePluginPath(relPath)
    if (pathValue === null || pathValue === manifest.main) return null
    const files = found.builtin
      ? (Array.isArray(found.entry.contributions?.files) ? found.entry.contributions.files : [])
      : (Array.isArray(found.record.files) ? found.record.files.map(file => file.path) : [])
    if (!files.includes(pathValue)) return null
    const recordFiles = found.builtin || !Array.isArray(found.record.files) ? [] : found.record.files
    const base = found.builtin
      ? path.join(rootDir, 'builtin-assets', value.pluginId)
      : path.join(installDir(value.pluginId), value.version)
    let bytes
    try { bytes = fs.readFileSync(packageFileTarget(base, pathValue)) } catch { return null }
    if (!found.builtin) {
      const expected = recordFiles.find(file => file.path === pathValue)?.sha256
      if (typeof expected === 'string' && crypto.createHash('sha256').update(bytes).digest('hex') !== expected) return null
    }
    const extension = pathValue.split('.').pop().toLowerCase()
    return { bytes, type: PAGE_MIME[extension] ?? 'application/octet-stream', pluginId: value.pluginId, pageId: value.pageId }
  }

  function configWithDefaults(manifest) {
    const values = readConfigStoreSafe().values[manifest.id] ?? {}
    const out = {}
    for (const field of manifest.config) out[field.key] = field.default
    return { ...out, ...values }
  }

  /**
   * A page plugin's only door to the host. Mirrored by the bridge injected
   * into its HTML; every method is allowlisted here, and the iframe never sees
   * a secret value or a management session.
   */
  async function pageRpc(pluginId, pageId, method, params = {}) {
    assertRunning()
    return trackRequest(executePageRpc(pluginId, pageId, method, params))
  }

  async function executePageRpc(pluginId, pageId, method, params = {}) {
    const found = recordFor(String(pluginId ?? ''))
    if (found === undefined) throw new Error('plugin is not installed')
    const manifest = found.builtin ? found.entry.manifest : found.record.manifest
    if (!found.builtin) requireAdmission(found.record.admissionManifest ?? manifest, 'use', admissionOptions)
    const enabled = found.builtin || (found.record.enabled === true && !pending.has(manifest.id))
    if (!enabled) throw new Error('plugin is not enabled')
    if (!manifest.pages.some(page => page.id === pageId)) throw new Error('page is not declared by this plugin')
    const key = manifest.id
    const now = Date.now()
    const window_ = pageRpcWindow.get(key)
    if (window_ === undefined || now - window_.at > 60_000) pageRpcWindow.set(key, { at: now, count: 1 })
    else if (++window_.count > 120) throw new Error('页面调用过于频繁，请稍后再试')
    const name = String(method ?? '')
    if (name === 'plugin.info') {
      return { id: manifest.id, name: manifest.name, version: manifest.version, pageId }
    }
    if (name === 'config.get') return configWithDefaults(manifest)
    if (name === 'storage.get' || name === 'storage.set' || name === 'storage.delete') {
      if (manifest.permissions.storage !== true) throw new Error('this plugin did not declare storage permission')
      const store = readStorageFile(manifest.id)
      const storageKey = String(params.key ?? '').slice(0, 128)
      if (storageKey === '') throw new Error('storage key is required')
      if (RESERVED_KEYS.has(storageKey)) throw new Error('storage key is reserved')
      if (name === 'storage.get') return Object.hasOwn(store, storageKey) ? store[storageKey] : null
      if (name === 'storage.set') {
        store[storageKey] = params.value ?? null
        writeStorageFile(manifest.id, store)
        return null
      }
      delete store[storageKey]
      writeStorageFile(manifest.id, store)
      return null
    }
    if (name === 'http.fetch') {
      const target = String(params.url ?? '')
      let url
      try { url = new URL(target) } catch { throw new Error('invalid URL') }
      if (!manifest.permissions.network.includes(url.origin)) throw new Error(`network origin "${url.origin}" is not in this plugin's permissions`)
      if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('only http(s) is available')
      const requestMethod = String(params.method ?? 'GET').toUpperCase()
      if (requestMethod !== 'GET' && requestMethod !== 'POST') throw new Error('only GET and POST are available')
      const headers = {}
      if (params.headers !== null && typeof params.headers === 'object' && !Array.isArray(params.headers)) {
        for (const [header, value] of Object.entries(params.headers).slice(0, 32)) {
          const headerName = String(header).toLowerCase()
          if (RESERVED_KEYS.has(headerName)) continue
          if (['host', 'content-length', 'connection', 'transfer-encoding', 'cookie'].includes(headerName)) continue
          if (typeof value === 'string' && value.length <= 2048) headers[headerName] = value
        }
      }
      const body = params.body === undefined || params.body === null ? undefined
        : typeof params.body === 'string' ? params.body.slice(0, 64 * 1024)
          : JSON.stringify(params.body).slice(0, 64 * 1024)
      const response = await fetch(url, {
        method: requestMethod, headers, body,
        redirect: 'error', signal: runtimeSignal(20_000),
      })
      const text = (await response.text()).slice(0, 1024 * 1024)
      return { status: response.status, ok: response.ok, headers: Object.fromEntries(response.headers.entries()), text }
    }
    throw new Error(`unknown page method "${name}"`)
  }

  function auditTail(limit = 100) {
    const count = Number.isInteger(limit) ? Math.max(1, Math.min(200, limit)) : 100
    let lines = []
    try { lines = fs.readFileSync(auditPath, 'utf8').split('\n').filter(Boolean) } catch { return [] }
    const out = []
    for (const line of lines.slice(-count)) {
      try { out.push(JSON.parse(line)) } catch { /* one corrupt line is one row fewer */ }
    }
    return out
  }

  function contributions() {
    const out = {
      pages: pages(), channels: [], enhancements: [], providers: [], clients: [], formats: [], themes: [],
    }
    for (const [, entry] of builtins) {
      for (const key of ['channels', 'providers', 'clients', 'formats', 'themes']) {
        if (Array.isArray(entry.contributions?.[key])) out[key].push(...entry.contributions[key])
      }
    }
    const lock = readLockSafe()
    for (const [id, record] of Object.entries(lock.extensions)) {
      if (record.enabled !== true || pending.has(id) || policyProblem(record)) continue
      if (manifestHasChannel(record.manifest)) out.channels.push({ id, name: record.manifest.name, kind: 'installed' })
      if (manifestHasEnhancement(record.manifest)) out.enhancements.push({ id, name: record.manifest.name, hooks: record.manifest.hooks ?? [] })
    }
    return out
  }

  /** Optional 2s reconciler for config/lock edits made outside the API. */
  function startWatching({ intervalMs = 2000 } = {}) {
    if (disposed || watchTimer !== null) return
    const stamps = new Map()
    const stamp = file => { try { const stat = fs.statSync(file); return `${stat.mtimeMs}:${stat.size}` } catch { return '' } }
    const files = [lockPath, configPath, secretsPath]
    for (const file of files) stamps.set(file, stamp(file))
    let running = false
    watchTimer = setInterval(async () => {
      if (disposed || running) return
      let changed = false
      for (const file of files) {
        const next = stamp(file)
        if (next !== stamps.get(file)) { stamps.set(file, next); changed = true }
      }
      if (!changed) return
      running = true
      try { await remount() } catch { /* the next tick retries */ } finally { running = false }
    }, Math.max(500, intervalMs))
    watchTimer.unref?.()
  }

  function publicRecord(record) {
    const manifest = record.manifest
    const policyError = policyProblem(record)
    const process_ = processes.get(manifest.id)
    const wait = pending.get(manifest.id)
    const state = record.enabled !== true || policyError ? 'disabled'
      : wait !== undefined ? 'pending'
        : manifest.main === '' ? 'ready'
          : process_ === undefined ? 'stopped' : process_.state
    return {
      id: manifest.id,
      name: manifest.name,
      version: manifest.version,
      pinnedVersion: record.pinnedVersion,
      kind: manifest.kind,
      kinds: manifest.kinds,
      type: manifest.type,
      description: manifest.description,
      author: manifest.author,
      license: manifest.license,
      homepage: manifest.homepage,
      repository: manifest.repository,
      icon: manifest.icon,
      replaces: manifest.replaces,
      permissions: manifest.permissions,
      config: manifest.config,
      hooks: manifest.hooks ?? [],
      enabled: record.enabled === true && !policyError,
      ...(policyError ? { policyBlocked: policyError, configuredEnabled: record.enabled === true } : {}),
      builtin: false,
      essential: false,
      source: record.source ?? 'registry',
      verified: record.verified !== false,
      installedAt: record.installedAt,
      state,
      error: policyError || wait || process_?.error || '',
      apiVersion: manifest.apiVersion,
      requires: manifest.requires,
      provides: manifest.provides,
      selfTestAvailable: process_?.hooks?.includes('selfTest') === true,
      secrets: manifest.permissions.secrets.map(key => {
        const current = (readSecretsSafe().values[manifest.id] ?? {})[key]
        return { key, hasValue: typeof current === 'string' && current !== '', hint: typeof current === 'string' && current.length >= 4 ? MASK(current) : '' }
      }),
      values: readConfigStoreSafe().values[manifest.id] ?? {},
      pages: Array.isArray(manifest.pages) ? manifest.pages : [],
      pageCount: Array.isArray(manifest.pages) ? manifest.pages.length : 0,
      fileCount: Array.isArray(record.files) ? record.files.length : (record.manifest.main === '' ? 0 : 1),
      modelCount: channelManifests.has(manifest.id)
        ? channelRows.filter(row => row.extensionId === manifest.id).length
        : undefined,
    }
  }

  function listInstalled() {
    const records = [...builtins.values()].map(entry => builtinRecord(entry))
    const lock = readLockSafe()
    records.push(...Object.values(lock.extensions).map(record => publicRecord(record)))
    return records
  }

  function installedVersions() {
    return Object.fromEntries(Object.entries(readLockSafe().extensions).map(([id, record]) => [id, record.manifest.version]))
  }

  /** Registry entries joined with install state — the marketplace page's data. */
  function registryView() {
    const lock = readLockSafe()
    const view = registryCache?.view ?? null
    if (view === null) return null
    return {
      generatedAt: view.generatedAt,
      plugins: view.plugins.map(entry => {
        const installed = lock.extensions[entry.manifest.id]
        return {
          ...entry.manifest,
          summary: entry.summary,
          tags: entry.tags,
          publishedAt: entry.publishedAt,
          changelog: entry.changelog,
          cover: entry.cover,
          // The signed source file's own URL — the detail view's "read the code
          // before you trust it" link.
          sourceUrl: entry.url,
          fileCount: entry.files.length,
          installed: installed !== undefined,
          installedVersion: installed?.manifest.version,
          enabled: installed?.enabled === true,
          updateAvailable: installed !== undefined && !installed.pinnedVersion && compareVersions(installed.manifest.version, entry.manifest.version) < 0,
          pinnedVersion: installed?.pinnedVersion,
          versions: signedVersions(entry),
          // Native rows install through the plugin-platform store, not the
          // legacy VM installer. The page has to be able to tell the two apart,
          // or it sends a native row to `/extensions/install`, which rejects its
          // relative imports with "only ofm:sdk is available". `nativeArtifact`
          // is that marker; `artifactDigest` is what `packages.plan` pins the
          // install to, so the store installs exactly the bytes the signed index
          // described.
          nativeArtifact: entry.nativeArtifact,
          artifactDigest: entry.artifactDigest,
          // The install button's gate: host floor and plugin API range.
          installable: compareVersions(hostVersion, entry.manifest.minHost) >= 0 && entry.manifest.apiCompatible !== false,
          state: pending.get(entry.manifest.id) !== undefined ? 'pending' : (processes.get(entry.manifest.id)?.state ?? 'stopped'),
        }
      }),
    }
  }

  /**
   * Every installed extension the live registry carries at a newer version.
   *
   * The first observation of a newer version stamps `updateSeen` into the
   * install record — that stamp, not the registry's own timestamps, starts the
   * auto-update soak clock. A read here is also the only place the stamp is
   * written: the marketplace page calls this on every load, so a version the
   * user saw in the UI is a version the soak has been counting for.
   *
   * The stamp is bound to the version it was taken for (`updateSeenVersion`).
   * A bare timestamp outlives the update it was counting: the record carried
   * the stamp into the new version, so the *next* release was already hours
   * "seen" the moment the registry published it and installed itself with no
   * soak at all — exactly the window this clock exists to keep open. A record
   * written before the pairing existed has a stamp no version owns, and is
   * treated as unseen: a delayed soak is recoverable, a skipped one is not.
   */
  function updatesAvailable() {
    assertRunning()
    const view = registryCache?.view ?? null
    if (view === null) return []
    let lock
    try { lock = readLock() } catch { return [] }
    let changed = false
    const candidates = new Set()
    const now = Date.now()
    const out = []
    for (const entry of view.plugins) {
      const record = lock.extensions[entry.manifest.id]
      if (record === undefined) continue
      if (record.pinnedVersion) continue
      if (policyProblem(record)) continue
      if (compareVersions(record.manifest.version, entry.manifest.version) >= 0) continue
      // An update the host could not even run (minHost floor, dead API range)
      // never enters the soak: the badge would promise an install that the
      // gate refuses the moment it fires.
      if (compareVersions(hostVersion, entry.manifest.minHost) < 0 || entry.manifest.apiCompatible === false) continue
      candidates.add(entry.manifest.id)
      const counted = record.updateSeenVersion === entry.manifest.version
        && Number.isFinite(record.updateSeen) && record.updateSeen > 0 && record.updateSeen <= now
      const seenAt = counted ? record.updateSeen : now
      if (!counted) {
        record.updateSeen = seenAt
        record.updateSeenVersion = entry.manifest.version
        changed = true
      }
      out.push({
        id: entry.manifest.id,
        from: record.manifest.version,
        to: entry.manifest.version,
        seenAt,
        ready: now - seenAt >= AUTO_UPDATE_SOAK_MS,
        soakRemainingMs: Math.max(0, AUTO_UPDATE_SOAK_MS - (now - seenAt)),
        enabled: record.enabled === true,
      })
    }
    // A withdrawn or rolled-back offer stops being observed. Relisting it
    // later must not count the time it spent off the shelf.
    for (const [id, record] of Object.entries(lock.extensions)) {
      if (candidates.has(id) || (record?.updateSeen === undefined && record?.updateSeenVersion === undefined)) continue
      clearObservation(record)
      changed = true
    }
    if (changed) writeLock(lock)
    return out
  }

  /**
   * The automatic updater, driven by the registry tick (6h) rather than the
   * page: an update that has soaked past the window installs itself, then the
   * same install/verify/scan path a button press takes. Disabled extensions
   * are never auto-enabled — a update the user parked stays parked.
   */
  async function autoUpdate() {
    assertRunning()
    // Both hosts start the registry refresh and auto-update on the same tick.
    if (refreshing !== null) await refreshing
    assertRunning()
    const updates = updatesAvailable().filter(update => update.ready === true && update.enabled === true)
    const installedRows = []
    const failed = []
    for (const update of updates) {
      if (disposed) break
      try {
        const record = await installSignedVersion(update.id, update.to, { observation: update })
        installedRows.push({ id: update.id, from: update.from, to: record.version })
        audit('auto-update', update.id, { from: update.from, to: update.to })
      } catch (error) {
        failed.push({ id: update.id, reason: String(error?.message ?? error).slice(0, 200) })
      }
    }
    return { installed: installedRows, failed, checked: updates.length }
  }

  /** Where the served registry snapshot came from, for the page's source pill:
   *  a `bundled` answer reads very differently from a live mirror one. */
  function registryMeta() {
    return {
      source: registryCache?.source ?? '',
      sources: registryCache?.sources ?? (registryCache?.source ? [registryCache.source] : []),
      fetchedAt: typeof registryCache?.fetchedAt === 'number' ? registryCache.fetchedAt : 0,
      generatedAt: registryCache?.view?.generatedAt ?? '',
      soakHours: AUTO_UPDATE_SOAK_MS / 3_600_000,
      stateError: stateErrorText(),
    }
  }

  async function initialize() {
    assertRunning()
    if (native && !nativeInitialization) {
      // Snapshot bytes and durable install transactions belong to the host's
      // verified store (F08). Restoring here rechecks every declared file and
      // capability, without evaluating any package factory.
      nativeInitialization = nativeSnapshot === undefined ? Promise.resolve() : native.restore(nativeSnapshot)
    }
    await nativeInitialization
    assertRunning()
    await remount()
  }

  return {
    init: initialize,
    // Host-private mechanism port. It is not exposed by the marketplace RPC
    // and does not bypass registry authenticity/installation checks in F08.
    native,
    dispose() {
      if (disposing !== undefined) return disposing
      disposed = true
      lifecycle.abort()
      if (watchTimer !== null) { clearInterval(watchTimer); watchTimer = null }
      pageTokens.clear()
      pageTokenKeys.clear()
      pending.clear()
      channelRows = []
      channelManifests = new Map()
      const terminations = []
      if (native) terminations.push(native.shutdown())
      for (const [, process_] of processes) terminations.push(process_.kill())
      processes.clear()
      for (const request of [...activeRequests]) terminations.push(request)
      // Worker termination is async; the host's dispose effect may return this
      // so a hot reload does not race a dying worker against a fresh mount.
      disposing = (async () => {
        const settled = await Promise.allSettled(terminations)
        // A lifecycle task that was mid-await may have created a worker while
        // dispose was settling; terminate anything that appeared.
        const late = []
        for (const [id, process_] of [...processes]) {
          processes.delete(id)
          late.push(process_.kill())
        }
        if (late.length === 0) return settled
        return [...settled, ...await Promise.allSettled(late)]
      })()
      return disposing
    },
    install, installLocal, uninstall, setEnabled, installedHistory, setPinnedVersion, rollback, saveConfig, saveSecret, runSelfTest,
    refreshRegistry, registryStatusSoon, coverImage, updatesAvailable, autoUpdate, registryMeta,
    hasLegacyInstallation: id => builtins.has(id) || Object.hasOwn(readLockSafe().extensions, id),
    listInstalled, registryView, installedVersions,
    registerBuiltin, contributions, pages, pageAsset, pageRpc, auditTail, startWatching,
    // The lane surface.
    get catalog() { return channelRows },
    get replacesLane() {
      for (const manifest of channelManifests.values()) {
        const lane = extensionReplaces(manifest)
        if (lane !== null) return lane
      }
      return null
    },
    prepareChat, applyRequestHooks, noteUsage,
    isRunning: id => processes.get(id)?.state === 'ready',
  }
}
