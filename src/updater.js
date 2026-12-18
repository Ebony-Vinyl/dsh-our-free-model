/**
 * In-app plugin upgrade.
 *
 * The plugin updates itself from the same place the owner publishes it: a
 * manifest in the repository listing every file of the release with its size
 * and SHA-256. Applying an update is download → verify → stage → backup →
 * replace → verify → reload. Filesystem access failures can also prevent
 * rollback; in that case the verified backup is retained and the incomplete
 * transaction is reported explicitly:
 *
 * - downloads land in a staging directory under the plugin's data dir and are
 *   hash-checked before anything on the installed copy is touched;
 * - the running process keeps executing from its in-memory module graph, so
 *   replacing files on disk cannot disturb a live request;
 * - the installed package is backed up first, a failed verification restores
 *   it, and a failed reload also restores the disk from that same backup;
 * - replacements are written as `<file>.ofm-new` beside their target and
 *   renamed over it, so a crash mid-swap cannot truncate a file that the next
 *   boot will import (transient Windows EPERM from indexers is retried).
 *
 * The EAC profile gate forbids symlinks and junctions under the profile; this
 * module only ever copies plain files inside the plugin's own directory and
 * data dir, which keeps the gate's answer unchanged.
 *
 * @module src/updater.js
 */

import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { isUtf8 } from 'node:buffer'
import { gunzipSync } from 'node:zlib'
import { stableStringify } from './canonical-json.js'
import { restrictPermissions } from './open-external.js'

export { stableStringify }

const REPO = 'Ebony-Vinyl/dsh-our-free-model'
/** This package's own name, as a package manager records it in the profile. */
const PACKAGE_NAME = 'dsh-our-free-model'

/** Discovery locations, in preference order. The Releases API chooses a stable
 *  tag whose feed is resolved to an immutable commit. The main feed remains a
 *  compatibility path for existing installations and in-progress releases.
 *  Only the existing Ed25519 signature authorizes content. */
export const DEFAULT_MANIFEST_SOURCES = [
  `https://api.github.com/repos/${REPO}/releases/latest`,
  `https://raw.githubusercontent.com/${REPO}/main/feed/manifest.json`,
  `https://cdn.jsdelivr.net/gh/${REPO}@main/feed/manifest.json`,
]

/**
 * The Ed25519 public key (SPKI, base64) every release manifest must be signed
 * with before it may be applied. The matching private key lives with the
 * publisher (`scripts/build-manifest.mjs` signs when pointed at it); it is
 * deliberately not in this repository, because a trust root committed beside
 * the code it authenticates authenticates nothing.
 *
 * The sha256 per file pins content, but those hashes travel inside the manifest
 * itself — whoever forges the manifest forges the hashes. This key is the step
 * the forger cannot take.
 */
export const PINNED_MANIFEST_PUBLIC_KEY = 'MCowBQYDK2VwAyEAeLdSVwYFyazc2PIBC0oLsvo4LghGEQz9iXIl3CqRuXI='

/** The manifest fields a signature covers, in canonical (sorted-key) JSON. */
const SIGNED_FIELDS = ['version', 'base', 'publishedAt', 'notes', 'files', 'minSupported']

/** Reduce a manifest to exactly the fields a signature covers. */
function signaturePayload(payload) {
  const source = payload !== null && typeof payload === 'object' ? payload : {}
  const picked = {}
  for (const key of SIGNED_FIELDS) if (source[key] !== undefined) picked[key] = source[key]
  return picked
}

/**
 * Sign one manifest's canonical form with an Ed25519 private key (PEM).
 * @param {object} payload - the manifest document (any superset of the signed fields)
 * @param {string|crypto.KeyObject} privateKey - PKCS8 PEM, or a loaded key
 * @returns {string} base64 signature to store as the manifest's `signature`
 */
export function signManifest(payload, privateKey) {
  const key = privateKey instanceof crypto.KeyObject ? privateKey : crypto.createPrivateKey(privateKey)
  return crypto.sign(null, Buffer.from(stableStringify(signaturePayload(payload))), key).toString('base64')
}

/**
 * Verify a manifest's `signature` against an Ed25519 public key (SPKI, base64).
 * Any malformed input answers `false` — a signature that cannot be checked is
 * a signature that is not there.
 */
export function verifyManifestSignature(payload, publicKeyBase64) {
  const signature = payload !== null && typeof payload === 'object' && typeof payload.signature === 'string'
    ? payload.signature
    : ''
  if (signature === '' || typeof publicKeyBase64 !== 'string' || publicKeyBase64 === '') return false
  try {
    const key = crypto.createPublicKey({ key: Buffer.from(publicKeyBase64, 'base64'), format: 'der', type: 'spki' })
    return crypto.verify(null, Buffer.from(stableStringify(signaturePayload(payload))), key, Buffer.from(signature, 'base64'))
  } catch {
    return false
  }
}

/** Cache hint only: query strings cannot refresh jsDelivr's branch resolution. */
export function bustCdnCache(url, now = Date.now()) {
  try {
    const parsed = new URL(url)
    if (parsed.hostname.endsWith('.jsdelivr.net')) {
      parsed.searchParams.set('ofm', Math.floor(now / 60_000).toString())
      return parsed.href
    }
  } catch { /* malformed URL: let fetch report it */ }
  return url
}

const MAX_MANIFEST_BYTES = 256 * 1024
const MAX_ARCHIVE_BYTES = 16 * 1024 * 1024
const MAX_EXPANDED_BYTES = 64 * 1024 * 1024
const MAX_ARCHIVE_REPAIRS = 4
const MAX_FILE_BYTES = 4 * 1024 * 1024
const MAX_ENGINE_BYTES = 128 * 1024 * 1024
export const MAX_FILES = 512
const ENGINE_BINARY = /^vendor\/magpie\/bin\/magpie-(?:win32-(?:x64|arm64)\.exe|(?:linux|darwin)-(?:x64|arm64))$/
const LEGACY_PAYLOAD_DIRS = ['vendor/magpie/bin', 'src/engine-parts', 'vendor/magpie/engine-parts']
const isLegacyPayload = rel => LEGACY_PAYLOAD_DIRS.some(directory => rel.startsWith(`${directory}/`))
// Windows can report these for a file in use or a permissions failure.
const LOCKED_CODES = new Set(['EPERM', 'EACCES', 'EBUSY'])
const SHA_RE = /^[0-9a-f]{64}$/
const RESTART_MARKER = Symbol.for('our-free-model.restart-required-versions')
const PROCESS_EPOCH = Symbol.for('our-free-model.process-epoch')
const processEpoch = globalThis[PROCESS_EPOCH] ??= crypto.randomUUID()
const restartRequiredVersions = globalThis[RESTART_MARKER] ??= new Map()
// Hot reload evaluates a fresh updater module before the old request finishes.
// A process-wide lock keeps the successor from starting a second transaction.
const UPGRADE_LOCKS = Symbol.for('our-free-model.upgrade-locks')
const upgradeLocks = globalThis[UPGRADE_LOCKS] ??= new Set()
const UPGRADE_LOCK_TOKENS = Symbol.for('our-free-model.upgrade-lock-tokens')
const upgradeLockTokens = globalThis[UPGRADE_LOCK_TOKENS] ??= new Map()

// Semver comparison lives in ./semver.js — the standalone package ships
// without the updater but with the extension platform, which compares a
// registry entry's minHost against the host version.
import { parseVersion, compareVersions } from './semver.js'
export { parseVersion, compareVersions }

/** Detect a plugin install whose package files still belong to a package-manager store. */
export function packageUsesHardLinks(pkgDir) {
  for (const rel of ['package.json', 'index.js', 'client.js']) {
    try { if (fs.statSync(path.join(pkgDir, rel)).nlink > 1) return true } catch { /* incomplete package: normal startup diagnostics handle it */ }
  }
  return false
}

/** Detect either store-linked bytes or a package-manager-owned installed copy. */
export function installationIsManaged(pkgDir) {
  return packageUsesHardLinks(pkgDir) || isPackageManagerOwned(pkgDir)
}

/**
 * Validate the manifest document.
 * @param {unknown} payload
 * @returns {object} {version, notes, publishedAt, base, files}
 * @throws {Error} with a reason the settings page can show
 */
export function parseManifest(payload) {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('manifest must be a JSON object')
  }
  const version = typeof payload.version === 'string' ? payload.version.trim() : ''
  if (parseVersion(version) === null) throw new Error(`manifest version "${version}" is not a valid semver`)
  const base = typeof payload.base === 'string' && payload.base !== '' ? payload.base : '../'
  // The base is resolved against the manifest's own URL, so it must stay
  // relative: an absolute or protocol-relative value would point every download
  // at a host of the manifest author's choosing, and the sha256 pins would ride
  // along inside the same forged document. A relative URL cannot leave the
  // origin it resolves against.
  if (/^[a-z][a-z0-9+.-]*:/i.test(base) || base.startsWith('//') || base.startsWith('/') || base.includes('\\')) {
    throw new Error(`manifest base "${base}" must be a path relative to the manifest`)
  }
  const rows = payload.files
  if (!Array.isArray(rows) || rows.length === 0) throw new Error('manifest carries no file list')
  if (rows.length > MAX_FILES) throw new Error(`manifest lists ${rows.length} files, above the ${MAX_FILES} cap`)
  const files = []
  const seen = new Set()
  for (const row of rows) {
    const file = parseFileEntry(row)
    if (seen.has(file.path)) throw new Error(`manifest lists ${file.path} twice`)
    seen.add(file.path)
    files.push(file)
  }
  if (!seen.has('package.json')) throw new Error('manifest must include package.json')
  return {
    version,
    base,
    files,
    notes: typeof payload.notes === 'string' ? payload.notes.slice(0, 32 * 1024) : '',
    publishedAt: timestampOf(payload.publishedAt) ?? 0,
    ...typeof payload.minSupported === 'string' ? { minSupported: payload.minSupported } : {},
    ...typeof payload.signature === 'string' ? { signature: payload.signature } : {},
  }
}

function parseFileEntry(row) {
  const rel = typeof row?.path === 'string' ? row.path.trim() : ''
  const normalized = rel.replace(/\\/g, '/')
  if (normalized === '' || normalized.startsWith('/') || normalized.includes('../') || normalized.endsWith('..')
    || /[A-Za-z]:/.test(normalized) || normalized.split('/').includes('')) {
    throw new Error(`manifest file path "${rel}" is not a safe relative path`)
  }
  const sha256 = typeof row?.sha256 === 'string' ? row.sha256.toLowerCase() : ''
  if (!SHA_RE.test(sha256)) throw new Error(`manifest entry "${normalized}" has no valid sha256`)
  const size = row?.size
  const limit = ENGINE_BINARY.test(normalized) ? MAX_ENGINE_BYTES : MAX_FILE_BYTES
  if (!Number.isInteger(size) || size <= 0 || size > limit) {
    throw new Error(`manifest entry "${normalized}" has an out-of-range size`)
  }
  return { path: normalized, sha256, size }
}

function timestampOf(value) {
  if (typeof value !== 'string' || value === '') return undefined
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : undefined
}

/** Resolve one manifest-relative path against the URL the manifest came from. */
export function fileUrlOf(manifestUrl, manifest, relativePath) {
  const source = new URL(manifestUrl)
  const revision = source.searchParams.get('ref')
  if (source.origin + source.pathname === CONTENTS_FEED && /^[a-f0-9]{40}$/.test(revision ?? '')) {
    manifestUrl = `https://raw.githubusercontent.com/${REPO}/${revision}/feed/manifest.json`
  }
  return new URL(manifest.base + relativePath.split('/').map(encodeURIComponent).join('/'), manifestUrl).href
}

/** Git pkt-line lengths count bytes, including UTF-8 ref names. */
export function parseUploadPackRefs(body) {
  const bytes = Buffer.isBuffer(body) ? body : Buffer.from(body)
  const refs = new Map()
  let offset = 0
  let ended = false
  while (offset < bytes.length) {
    const header = bytes.subarray(offset, offset + 4).toString('latin1')
    if (!/^[0-9a-fA-F]{4}$/.test(header)) throw new Error('invalid ref advertisement packet')
    const length = Number.parseInt(header, 16)
    if (length <= 2) {
      offset += 4
      ended = offset === bytes.length && (length === 0 || length === 2)
      continue
    }
    ended = false
    if (length < 4 || offset + length > bytes.length) throw new Error('truncated ref advertisement packet')
    const payload = bytes.subarray(offset + 4, offset + length).toString('utf8').split('\0')[0]
    const match = /^([a-f0-9]{40}) ([^\s]+)\n?$/.exec(payload)
    if (match !== null) refs.set(match[2], match[1])
    offset += length
  }
  if (!ended) throw new Error('incomplete ref advertisement packet sequence')
  return refs
}

async function resolveViaApi(ref, fetchImpl, signal) {
  const response = await fetchImpl(`https://api.github.com/repos/${REPO}/commits/${encodeURIComponent(ref)}`, {
    redirect: 'error', signal,
    headers: { accept: 'application/vnd.github.sha', 'user-agent': 'our-free-model-updater' },
  })
  if (!response.ok) {
    const remaining = response.headers?.get('x-ratelimit-remaining')
    const limited = response.status === 429 || (response.status === 403 && remaining === '0')
    const diagnostics = ['x-ratelimit-remaining', 'x-ratelimit-reset', 'retry-after'].flatMap(name => {
      const value = response.headers?.get(name)
      return value !== null && /^\d{1,16}$/.test(value) ? [`${name}=${value}`] : []
    })
    throw new Error(`HTTP ${response.status}${limited ? '; GitHub API rate limit exceeded' : ''}${diagnostics.length ? '; ' + diagnostics.join('; ') : ''}`)
  }
  const text = (await boundedBody(response, MAX_MANIFEST_BYTES, 'snapshot resolution response', signal)).toString('utf8').trim()
  const sha = /^[a-f0-9]{40}$/.test(text) ? text : JSON.parse(text)?.sha
  if (typeof sha !== 'string' || !/^[a-f0-9]{40}$/.test(sha)) throw new Error('snapshot resolution did not return a full commit SHA')
  return sha
}

async function resolveViaRefAdvertisement(ref, fetchImpl, signal) {
  const response = await fetchImpl(`https://github.com/${REPO}/info/refs?service=git-upload-pack`, {
    redirect: 'error', signal,
    headers: { accept: 'application/x-git-upload-pack-advertisement', 'user-agent': 'our-free-model-updater' },
  })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  const body = await boundedBody(response, MAX_MANIFEST_BYTES * 8, 'ref advertisement', signal)
  const refs = parseUploadPackRefs(body)
  for (const name of [`refs/heads/${ref}`, `refs/tags/${ref}^{}`, `refs/tags/${ref}`, ...(ref === 'HEAD' ? ['HEAD'] : [])]) {
    if (refs.has(name)) return refs.get(name)
  }
  throw new Error(`no full commit SHA for ${ref} in ref advertisement`)
}

async function resolveViaCommitFeed(ref, fetchImpl, signal) {
  const response = await fetchImpl(`https://github.com/${REPO}/commits/${encodeURIComponent(ref)}.atom`, {
    redirect: 'error', signal,
    headers: { accept: 'application/atom+xml', 'user-agent': 'our-free-model-updater' },
  })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  const body = (await boundedBody(response, MAX_MANIFEST_BYTES * 8, 'commit feed', signal)).toString('utf8')
  const entry = /<entry(?:\s[^>]*)?>([\s\S]*?)<\/entry>/.exec(body)
  const match = entry && /<id>\s*tag:github\.com,2008:Grit::Commit\/([a-f0-9]{40})\s*<\/id>/.exec(entry[1])
  if (!match) throw new Error('commit feed carried no full commit SHA')
  return match[1]
}

const OFFICIAL_RELEASES_LATEST = `https://api.github.com/repos/${REPO}/releases/latest`
const CONTENTS_FEED = `https://api.github.com/repos/${REPO}/contents/feed/manifest.json`
const OFFICIAL_RELEASE_TAG = /^v?\d+\.\d+\.\d+$/
const archiveName = version => `dsh-our-free-model-${version}.tgz`

/** Cap bytes as they arrive, including chunked responses without a length. */
async function boundedBody(response, limit, label, signal, idleMs) {
  const tooLarge = () => new Error(`${label} too large`)
  if (!response.headers?.get('content-encoding') && Number(response.headers?.get('content-length')) > limit) {
    response.body?.cancel().catch(() => {})
    throw tooLarge()
  }
  if (!response.body) return Buffer.alloc(0)
  const reader = response.body.getReader()
  const cancel = () => { reader.cancel().catch(() => {}) }
  signal.addEventListener('abort', cancel, { once: true })
  const chunks = []
  let length = 0
  let stalled = false
  const idle = idleMs ? setTimeout(() => { stalled = true; cancel() }, idleMs) : undefined
  try {
    for (;;) {
      signal.throwIfAborted()
      const { done, value } = await reader.read()
      signal.throwIfAborted()
      if (stalled) throw new DOMException('release download stalled', 'TimeoutError')
      if (done) return Buffer.concat(chunks, length)
      if (value.byteLength > 0) idle?.refresh()
      length += value.byteLength
      if (length > limit) {
        cancel()
        throw tooLarge()
      }
      chunks.push(value)
    }
  } finally {
    clearTimeout(idle)
    signal.removeEventListener('abort', cancel)
    reader.releaseLock()
  }
}

/** Resolve GitHub's stable latest-release pointer, then read the signed feed at
 * that release's immutable repository tag. The API chooses a tag only. The
 * Ed25519 feed remains the authority for all installed bytes. */
async function resolveLatestRelease(source, fetchImpl, signal) {
  if (source !== OFFICIAL_RELEASES_LATEST) return undefined
  const response = await fetchImpl(source, {
    redirect: 'error', signal,
    headers: { accept: 'application/vnd.github+json', 'user-agent': 'our-free-model-updater' },
  })
  if (!response.ok) throw new Error(`GitHub Releases latest returned HTTP ${response.status}`)
  const release = JSON.parse(await boundedBody(response, MAX_MANIFEST_BYTES, 'GitHub Releases latest response', signal))
  const tag = typeof release?.tag_name === 'string' ? release.tag_name : ''
  const version = tag.startsWith('v') ? tag.slice(1) : tag
  if (release?.draft === true || release?.prerelease === true
    || !OFFICIAL_RELEASE_TAG.test(tag) || parseVersion(version) === null) {
    throw new Error('GitHub Releases latest did not identify a stable semver release')
  }
  // Treat GitHub metadata only as a transport hint. Construct both URLs here
  // so an asset's url/browser_download_url can never choose a download host.
  const matches = Array.isArray(release.assets) ? release.assets.filter(asset => asset?.name === archiveName(version)) : []
  const asset = matches.length === 1 ? matches[0] : undefined
  const releaseAsset = asset && Number.isSafeInteger(asset.size) && asset.size > 0 && asset.size <= MAX_ARCHIVE_BYTES
    ? { tag, size: asset.size, id: asset.id } : undefined
  return {
    tag,
    version,
    releaseAsset,
    manifestSources: [
      `${CONTENTS_FEED}?ref=${tag}`,
      `https://raw.githubusercontent.com/${REPO}/${tag}/feed/manifest.json`,
      `https://cdn.jsdelivr.net/gh/${REPO}@${tag}/feed/manifest.json`,
    ],
  }
}


/** Pin an official discovery URL without changing the signed manifest format.
 *  A resolution is reused across mirrors in this check, so a moving branch
 *  cannot select different snapshots when raw fails and the CDN takes over.
 *  Custom/local sources and already immutable SHA URLs retain their semantics.
 *  The resolver supplies a location, never authority to install its contents. */
async function snapshotManifestSource(source, fetchImpl, signal, revisions, resolverTimeoutMs) {
  const url = new URL(source)
  if (url.protocol !== 'https:' || url.port || url.username || url.password) return source
  const rawPrefix = `/${REPO}/`
  const cdnPrefix = `/gh/${REPO}@`
  const prefix = url.hostname === 'raw.githubusercontent.com' ? rawPrefix
    : ['cdn.jsdelivr.net', 'gcore.jsdelivr.net'].includes(url.hostname) ? cdnPrefix
      : null
  const contents = url.origin + url.pathname === CONTENTS_FEED
  if (!contents && (!prefix || !url.pathname.startsWith(prefix))) return source
  const ref = contents ? url.searchParams.get('ref') : /^([^/]+)\/feed\/manifest\.json$/.exec(url.pathname.slice(prefix.length))?.[1]
  if (!ref) return source
  if (/^[a-f0-9]{40}$/.test(ref)) return source
  // Never insert arbitrary URL/path syntax in a resolver request.
  if (!/^[A-Za-z0-9._-]+$/.test(ref)) throw new Error('unsupported update source ref')
  let revision = revisions.get(ref)
  if (revision instanceof Error) throw revision
  if (revision === undefined) {
    const failures = []
    for (const [name, resolve] of [['api', resolveViaApi], ['refs', resolveViaRefAdvertisement], ['feed', resolveViaCommitFeed]]) {
      try {
        // Leave time for the remaining resolvers and the signed manifest even
        // when one official endpoint accepts a connection but never responds.
        const timeout = AbortSignal.timeout(resolverTimeoutMs)
        const routeSignal = signal ? AbortSignal.any([signal, timeout]) : timeout
        revision = await resolve(ref, fetchImpl, routeSignal)
        break
      } catch (error) {
        failures.push(`${name}: ${error?.message ?? error}`)
        if (signal?.aborted) break
      }
    }
    if (revision === undefined) {
      const error = new Error(`snapshot resolution failed for ${ref} (${failures.join('; ')})`)
      // An exhausted deadline gets another budget on the next mirror. A
      // completed failed lookup is shared so mirrors do not repeat API limits.
      if (!signal?.aborted) revisions.set(ref, error)
      throw error
    }
    revisions.set(ref, revision)
  }
  if (contents) url.searchParams.set('ref', revision)
  else url.pathname = `${prefix}${revision}/feed/manifest.json`
  return url.href
}

/**
 * Prefer the official Release. A valid signed feed at its tag ends discovery.
 * Custom source sets still select the highest publisher-signed release.
 *
 * A source is only believed when its document carries a signature made with
 * `verifyKey` (see {@link verifyManifestSignature}): every mirror — the
 * repository's own raw URLs and third-party CDNs alike — is equally untrusted
 * as a *code* source, and equally usable once the manifest itself is the thing
 * being authenticated.
 *
 * @param {string[]} sources
 * @param {{timeoutMs?: number, fetchImpl?: typeof fetch, verifyKey?: string}} [options]
 * @returns {Promise<{manifest: object, source: string, signed: boolean, releaseTag?: string, releaseAsset?: object}>}
 */
export async function downloadManifest(sources, { timeoutMs = 15000, fetchImpl = fetch, verifyKey = PINNED_MANIFEST_PUBLIC_KEY } = {}) {
  const failures = []
  const revisions = new Map()
  const candidates = []
  const official = sources[0] === OFFICIAL_RELEASES_LATEST || sources[0]?.startsWith(`${CONTENTS_FEED}?ref=`)
  // The UI waits 60 seconds for a check. Bound all six official transports
  // together, including resolution and reading bodies, leaving time to respond.
  const checkDeadline = official ? AbortSignal.timeout(50_000) : undefined
  const legSignal = () => checkDeadline
    ? AbortSignal.any([checkDeadline, AbortSignal.timeout(Math.min(timeoutMs, 8000))])
    : AbortSignal.timeout(timeoutMs)
  for (const source of sources) {
    if (checkDeadline?.aborted) break
    let release
    try {
      release = await resolveLatestRelease(source, fetchImpl, legSignal())
    } catch (error) {
      failures.push(`${source} -> ${error?.message ?? error}`)
      continue
    }
    const manifestSources = release?.manifestSources ?? [source]
    for (const manifestSource of manifestSources) {
      try {
        const signal = legSignal()
        const snapshot = await snapshotManifestSource(manifestSource, fetchImpl, signal, revisions, Math.max(1, Math.min(3000, Math.floor(timeoutMs / 4))))
        const contents = snapshot.startsWith(`${CONTENTS_FEED}?ref=`)
        const response = await fetchImpl(bustCdnCache(snapshot), {
          redirect: 'error',
          headers: contents ? { accept: 'application/vnd.github.raw+json', 'user-agent': 'our-free-model-updater' } : { accept: 'application/json' },
          signal,
        })
        if (!response.ok) { failures.push(`${manifestSource} -> HTTP ${response.status}`); continue }
        const manifest = parseManifest(JSON.parse(await boundedBody(response, MAX_MANIFEST_BYTES, 'manifest', signal)))
        if (!verifyManifestSignature(manifest, verifyKey)) {
          failures.push(`${manifestSource} -> manifest signature missing or not made with the release key`)
          continue
        }
        if (release !== undefined && manifest.version !== release.version) {
          failures.push(`${manifestSource} -> signed feed version ${manifest.version} does not match release tag ${release.tag}`)
          continue
        }
        if (release !== undefined) {
          const releaseAsset = release.releaseAsset && { ...release.releaseAsset, revision: revisions.get(release.tag) }
          return { manifest, source: snapshot, signed: true, releaseTag: release.tag, releaseAsset }
        }
        if (official) return { manifest, source: snapshot, signed: true }
        candidates.push({ manifest, source: snapshot, signed: true })
      } catch (error) {
        failures.push(`${manifestSource} -> ${error?.message ?? error}`)
      }
    }
  }
  candidates.sort((left, right) => compareVersions(right.manifest.version, left.manifest.version)
    || Number(isOfficialManifestSource(right.source)) - Number(isOfficialManifestSource(left.source)))
  if (candidates.length > 0) return candidates[0]
  throw new Error(`no manifest source answered (${failures.join('; ')})`)
}

function isOfficialManifestSource(source) {
  const url = new URL(source)
  return url.protocol === 'https:' && url.hostname === 'raw.githubusercontent.com'
    && !url.port && !url.username && !url.password && url.pathname.startsWith(`/${REPO}/`)
}

function updateFailure(code, message, cause, details = {}) {
  const recovery = code === 'UPDATE_ROLLBACK_INCOMPLETE'
    ? 'Close the host and its Magpie child processes, retain the verified rollback directory, reinstall an official release into the plugin directory, then restart the host.'
    : 'Close the host and its Magpie child processes, restart the host, then retry the update. For a 3.0.1 client, install an official release with the host closed to replace the old upgrader.'
  return Object.assign(new Error(`${code}: ${message}. Recovery: ${recovery}`, { cause }), { code, recovery, ...details })
}

function updateErrorCode(error) {
  if (['UPDATE_FILE_LOCKED', 'UPDATE_WRITE_FAILED', 'UPDATE_ROLLBACK_INCOMPLETE'].includes(error?.code)) return error.code
  return LOCKED_CODES.has(error?.code) ? 'UPDATE_FILE_LOCKED' : 'UPDATE_WRITE_FAILED'
}

function writeUpdateRecord(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const pending = `${file}.tmp`
  fs.writeFileSync(pending, JSON.stringify(value), { mode: 0o600 })
  restrictPermissions(pending)
  fs.renameSync(pending, file)
}

function upgradeLeasePath(dataDir) {
  return path.join(dataDir, 'upgrade-lock.json')
}

function readUpgradeLease(file) {
  let stat
  try { stat = fs.statSync(file) } catch (error) { if (error?.code === 'ENOENT') return undefined; throw error }
  try {
    const lease = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (!Number.isSafeInteger(lease?.pid) || lease.pid <= 0 || typeof lease.token !== 'string' || lease.token === '') {
      throw new Error('invalid upgrade lock record')
    }
    try {
      process.kill(lease.pid, 0)
      return lease
    } catch (error) {
      if (error?.code !== 'ESRCH') return lease
      return undefined
    }
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined
    // A crashed owner may have created the exclusive file but stopped before
    // writing the record. Give a live write a short grace period, then permit
    // stale-lock recovery. Invalid contents never authorize an update by itself.
    return stat.mtimeMs > Date.now() - 60_000 ? { unavailable: true } : undefined
  }
}

function acquireUpgradeLease(file, pkgDir) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const lease = { pid: process.pid, token: crypto.randomUUID(), startedAt: Date.now(), pkgDir: path.resolve(pkgDir) }
    let descriptor
    try {
      descriptor = fs.openSync(file, 'wx', 0o600)
      fs.writeFileSync(descriptor, JSON.stringify(lease))
      fs.fsyncSync(descriptor)
      fs.closeSync(descriptor)
      descriptor = undefined
      restrictPermissions(file)
      return lease
    } catch (error) {
      if (descriptor !== undefined) {
        try { fs.closeSync(descriptor) } catch { /* preserve the original failure */ }
      }
      if (error?.code !== 'EEXIST') {
        try {
          if (JSON.parse(fs.readFileSync(file, 'utf8')).token === lease.token) fs.rmSync(file, { force: true })
        } catch { /* preserve the original failure */ }
        throw error
      }
      const existing = readUpgradeLease(file)
      if (existing !== undefined) {
        throw Object.assign(new Error(existing.unavailable ? 'an upgrade lock is being initialized' : 'an upgrade is already running'), { statusCode: 409 })
      }
      const stale = `${file}.stale-${crypto.randomUUID()}`
      try {
        fs.renameSync(file, stale)
        const moved = readUpgradeLease(stale)
        if (moved !== undefined) {
          try { fs.renameSync(stale, file) } catch { /* another owner will retry after this lease is visible */ }
          throw Object.assign(new Error('an upgrade lock changed while recovering a stale lock'), { statusCode: 409 })
        }
        fs.rmSync(stale, { force: true })
      } catch (removeError) {
        if (removeError?.code === 'ENOENT') continue
        throw removeError
      }
    }
  }
  throw Object.assign(new Error('an upgrade lock changed while acquiring it'), { statusCode: 409 })
}

function releaseUpgradeLease(file, token) {
  try {
    const lease = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (lease.token === token && lease.pid === process.pid) fs.rmSync(file, { force: true })
  } catch (error) { if (error?.code !== 'ENOENT') throw error }
}

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}

/**
 * Download and hash-verify the whole release into `stageDir`.
 * @returns {Promise<{bytes: number, files: number, reused: boolean}>}
 */
const STAGE_ATTEMPTS = 3
const STAGE_BACKOFF_MS = 700
const STAGE_MIN_BYTES_PER_SECOND = 64 * 1024
const STAGE_MAX_TIMEOUT_MS = 10 * 60 * 1000
// The settings page waits ten minutes for check, staging, swap and reload.
// Reserve time for the non-download phases even on legacy per-file fallbacks.
const STAGE_TOTAL_TIMEOUT_MS = 8 * 60 * 1000

/** Slow links need a size-dependent window, while stalled files stay bounded. */
export function stageTimeoutFor(size, baseTimeoutMs = 30000) {
  const base = Number.isFinite(baseTimeoutMs) && baseTimeoutMs > 0 ? baseTimeoutMs : 30000
  const bytes = Number.isFinite(size) && size > 0 ? size : 0
  return Math.min(STAGE_MAX_TIMEOUT_MS, Math.max(base, Math.ceil(bytes * 1000 / STAGE_MIN_BYTES_PER_SECOND)))
}


/** A CN egress to the CDN drops connections regularly, and a one-shot staging
 * turned one flaky second into a whole failed upgrade ("fetch failed" on a
 * random file). Transport-class failures retry with a short backoff; integrity
 * failures (size/digest) never do — a wrong body is the trust chain refusing,
 * not a bad hair day. */
function isTransientDownloadError(error) {
  if (error?.name === 'TimeoutError' || error?.name === 'AbortError') return true
  return /fetch failed|network|ECONN|ETIMEDOUT|EAI_AGAIN|terminated|socket/i.test(String(error?.message ?? error))
}

/** A signed feed discovered from the official raw source may use one CDN
 * transport at the same immutable commit. Never follow a redirect or change
 * the selected release while downloading its files. */
function stagedFileSources(manifestUrl, manifest, relativePath) {
  const file = fileUrlOf(manifestUrl, manifest, relativePath)
  const url = new URL(file)
  if (url.protocol !== 'https:' || url.port || url.username || url.password) return [file]
  const cdnPrefix = `/gh/${REPO}@`
  const rawPrefix = `/${REPO}/`
  let suffix
  if (['cdn.jsdelivr.net', 'gcore.jsdelivr.net'].includes(url.hostname) && url.pathname.startsWith(cdnPrefix)) {
    suffix = url.pathname.slice(cdnPrefix.length)
  } else if (url.hostname === 'raw.githubusercontent.com' && url.pathname.startsWith(rawPrefix)) {
    suffix = url.pathname.slice(rawPrefix.length)
  } else return [file]
  if (!/^[a-f0-9]{40}\//.test(suffix)) return [file]
  const alternate = url.hostname === 'raw.githubusercontent.com'
    ? `https://cdn.jsdelivr.net/gh/${REPO}@${suffix}`
    : `https://raw.githubusercontent.com/${REPO}/${suffix}`
  return [file, alternate]
}

const ASSET_HOSTS = new Set(['release-assets.githubusercontent.com', 'objects.githubusercontent.com', 'github-releases.githubusercontent.com'])

/** GitHub redirects a public asset to a short-lived, signed CDN URL. Keep
 * that URL in memory, never in update history or error diagnostics. */
async function downloadReleaseArchive(asset, version, fetchImpl, timeoutMs, stageDeadline) {
  if (!OFFICIAL_RELEASE_TAG.test(asset.tag) || asset.tag.replace(/^v/, '') !== version
    || !Number.isSafeInteger(asset.size) || asset.size <= 0 || asset.size > MAX_ARCHIVE_BYTES) {
    throw new Error('invalid GitHub release asset')
  }
  const sources = [`https://github.com/${REPO}/releases/download/${asset.tag}/${archiveName(version)}`]
  if (Number.isSafeInteger(asset.id) && asset.id > 0) sources.push(`https://api.github.com/repos/${REPO}/releases/assets/${asset.id}`)
  for (const source of sources) {
    const remaining = stageDeadline - Date.now()
    if (remaining <= 0) throw new DOMException('release download deadline exceeded', 'TimeoutError')
    const deadline = AbortSignal.timeout(remaining)
    let url = source
    for (let hops = 0; hops <= 3; hops++) {
      let response
      const headersTimeout = new AbortController()
      const timer = setTimeout(() => headersTimeout.abort(), Math.min(10_000, timeoutMs))
      try {
        response = await fetchImpl(url, {
          signal: AbortSignal.any([deadline, headersTimeout.signal]), redirect: 'manual', credentials: 'omit',
          headers: { accept: 'application/octet-stream', 'user-agent': 'our-free-model-updater' },
        })
      } catch { break } finally { clearTimeout(timer) }
      if (response.redirected) throw new Error('unexpected automatic release redirect')
      if (response.status === 200) {
        let body
        try { body = await boundedBody(response, asset.size, 'release archive', deadline, Math.min(90_000, stageTimeoutFor(asset.size, timeoutMs))) }
        catch (error) {
          if (deadline.aborted || isTransientDownloadError(error)) break
          throw error
        }
        if (body.length !== asset.size) throw new Error('release archive size mismatch')
        return body
      }
      response.body?.cancel().catch(() => {})
      if (![301, 302, 303, 307, 308].includes(response.status)) break
      const location = response.headers.get('location')
      if (!location || hops === 3) throw new Error('invalid GitHub release redirect')
      const next = new URL(location, url)
      if (next.protocol !== 'https:' || next.port || next.username || next.password || !ASSET_HOSTS.has(next.hostname)) {
        throw new Error('unsafe GitHub release redirect')
      }
      url = next.href
    }
  }
  // Old releases and hosts blocking both asset endpoints retain the same-SHA
  // file transport. A received archive must pass verification in its entirety.
  return undefined
}

const RELEASE_TEXT = /\.(?:[cm]?js|json|html|css|svg|ya?ml|md|txt)$/i

function transportLimit(file) {
  return RELEASE_TEXT.test(file.path) ? 2 * file.size : file.size
}

/** Some Windows releases contain CRLF while scripts/lib/published-bytes.mjs
 * signs LF. Remove only CR bytes immediately before LF. Exact signed bytes,
 * including intentionally signed CRLF or binary files, always take priority. */
function signedFileBytes(file, bytes) {
  if (bytes.length > file.size && bytes.length <= transportLimit(file) && !bytes.includes(0) && isUtf8(bytes)) {
    const lf = Buffer.alloc(file.size)
    let written = 0
    for (let i = 0; i < bytes.length; i++) {
      if (bytes[i] === 13 && bytes[i + 1] === 10) continue
      if (written === file.size) return undefined
      lf[written++] = bytes[i]
    }
    if (written !== file.size) return undefined
    bytes = lf
  }
  if (bytes.length === file.size && crypto.createHash('sha256').update(bytes).digest('hex') === file.sha256) return bytes
  return undefined
}

async function readSignedFile(response, file, signal) {
  const bytes = await boundedBody(response, transportLimit(file), 'download size', signal)
  const verified = signedFileBytes(file, bytes)
  if (!verified) throw new Error('download size or sha256 mismatch')
  return verified
}

function archivePathParts(member) {
  const parts = packagePathParts(member)
  if (!parts || parts.some(part => /[\x00-\x1f<>"|?*\ufffd]|[. ]$/.test(part) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) {
    throw new Error('unsafe release archive path')
  }
  return parts
}

/** npm pack emits ustar regular members. Parse in memory without interpreting
 * link targets, modes or extension records. Only manifest paths reach disk. */
async function verifiedArchiveFiles(archive, manifest, revision, fetchImpl, timeoutMs, stageDeadline) {
  const expected = new Map(manifest.files.map(file => [file.path, file]))
  const payloadSize = manifest.files.reduce((sum, file) => sum + file.size, 0)
  // Allow for headers, block padding and npm's automatically included README.
  const tar = gunzipSync(archive, { maxOutputLength: Math.min(MAX_EXPANDED_BYTES, payloadSize + 2 * 1024 * 1024) })
  const members = new Map()
  const seen = new Set()
  let offset = 0
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512)
    if (header.every(byte => byte === 0)) break
    const field = (start, length) => header.subarray(start, start + length).toString('utf8').split('\0')[0]
    const octal = (start, length) => {
      const value = field(start, length).trim()
      if (!/^[0-7]+$/.test(value)) throw new Error('invalid release archive number')
      return Number.parseInt(value, 8)
    }
    const checksum = header.reduce((sum, byte, index) => sum + (index >= 148 && index < 156 ? 32 : byte), 0)
    if (checksum !== octal(148, 8) || field(257, 6) !== 'ustar') throw new Error('invalid release archive header')
    const size = octal(124, 12)
    const type = field(156, 1)
    const directory = type === '5' && size === 0
    if (!directory && type !== '' && type !== '0') throw new Error('unsupported release archive entry type')
    const name = [field(345, 155), field(0, 100)].filter(Boolean).join('/')
    const member = directory ? name.replace(/\/$/, '') : name
    const parts = archivePathParts(member)
    if (parts[0] !== 'package' || (!directory && parts.length < 2)) {
      throw new Error('unsafe release archive path')
    }
    const key = member.toLowerCase()
    if (seen.has(key)) throw new Error('duplicate release archive path')
    seen.add(key)
    if (seen.size > MAX_FILES * 2) throw new Error('too many release archive entries')
    offset += 512
    if (offset + size > tar.length) throw new Error('truncated release archive member')
    const relative = parts.slice(1).join('/')
    const file = expected.get(relative)
    if (file && !directory) {
      const bytes = signedFileBytes(file, tar.subarray(offset, offset + size))
      if (bytes) members.set(relative, bytes)
    }
    offset += Math.ceil(size / 512) * 512
  }
  if (tar.length % 512 || offset + 1024 > tar.length || tar.subarray(offset).some(byte => byte !== 0)) {
    throw new Error('invalid release archive trailer')
  }
  // A release asset can predate a correction in the signed tree. Drop any
  // different bytes and request only the missing hashes from that exact SHA.
  const missing = manifest.files.filter(file => !members.has(file.path))
  if (missing.length > MAX_ARCHIVE_REPAIRS || (missing.length && !/^[a-f0-9]{40}$/.test(revision ?? ''))) {
    throw new Error(`release archive missing ${missing.length} signed files or matching digests`)
  }
  for (const file of missing) {
    const parts = archivePathParts(file.path)
    const url = `https://api.github.com/repos/${REPO}/contents/${parts.map(encodeURIComponent).join('/')}?ref=${revision}`
    const remaining = stageDeadline - Date.now()
    if (remaining <= 0) throw new DOMException('release repair deadline exceeded', 'TimeoutError')
    const signal = AbortSignal.timeout(Math.min(remaining, stageTimeoutFor(file.size, timeoutMs)))
    const response = await fetchImpl(url, {
      signal, redirect: 'error', credentials: 'omit',
      headers: { accept: 'application/vnd.github.raw+json', 'user-agent': 'our-free-model-updater' },
    })
    if (!response.ok || response.redirected) throw new Error(`release repair ${file.path}: HTTP ${response.status}`)
    members.set(file.path, await readSignedFile(response, file, signal))
  }
  if (JSON.parse(members.get('package.json')).version !== manifest.version) throw new Error('release archive package version mismatch')
  return members
}

export async function stageRelease({ manifest, manifestUrl, releaseAsset, verifyKey = PINNED_MANIFEST_PUBLIC_KEY, stageDir, fetchImpl = fetch, concurrency = 4, onProgress = () => {}, timeoutMs = 30000 }) {
  if (releaseAsset && !verifyManifestSignature(manifest, verifyKey)) throw new Error('release archive requires a signed manifest')
  const stageDeadline = Date.now() + STAGE_TOTAL_TIMEOUT_MS
  // A retry after a failure in a later phase — the backup rename, the swap —
  // would otherwise wipe a staging copy that already verified and re-download
  // the whole release. On a slow CN egress that turns one transient refusal into
  // minutes of spinner, which is what "the update is stuck on loading" looks like
  // from the settings page. An existing copy is only kept when it hashes clean
  // against *this* manifest, so a stage left over from another release is wiped.
  try {
    verifyStaged(stageDir, manifest)
    onProgress({ phase: 'download', reused: true, done: manifest.files.length, total: manifest.files.length })
    return {
      bytes: manifest.files.reduce((sum, file) => sum + file.size, 0),
      files: manifest.files.length,
      reused: true,
    }
  } catch { /* nothing to reuse; stage from scratch below */ }
  fs.rmSync(stageDir, { recursive: true, force: true })
  let done = 0
  let bytes = 0
  if (releaseAsset) {
    const archive = await downloadReleaseArchive(releaseAsset, manifest.version, fetchImpl, timeoutMs, stageDeadline)
    if (archive) {
      const members = await verifiedArchiveFiles(archive, manifest, releaseAsset.revision, fetchImpl, timeoutMs, stageDeadline)
      try {
        for (const file of manifest.files) {
          const target = path.join(stageDir, ...file.path.split('/'))
          fs.mkdirSync(path.dirname(target), { recursive: true })
          fs.writeFileSync(target, members.get(file.path), { flag: 'wx' })
          done += 1
          bytes += file.size
          onProgress({ done, total: manifest.files.length, file: file.path })
        }
        return { bytes, files: done, reused: false }
      } catch (error) {
        fs.rmSync(stageDir, { recursive: true, force: true })
        throw error
      }
    }
  }
  fs.mkdirSync(stageDir, { recursive: true })
  let cursor = 0
  const failures = []
  const workers = Array.from({ length: Math.min(concurrency, manifest.files.length) }, async () => {
    while (!failures.length && cursor < manifest.files.length) {
      const file = manifest.files[cursor++]
      const target = path.join(stageDir, ...file.path.split('/'))
      const sources = stagedFileSources(manifestUrl, manifest, file.path)
      const fileTimeoutMs = stageTimeoutFor(file.size, timeoutMs)
      // Mirror fallback gets a fresh attempt, but cannot hold one file forever.
      const deadline = Math.min(stageDeadline, Date.now() + fileTimeoutMs * STAGE_ATTEMPTS * sources.length)
      let lastError
      for (let attempt = 1; attempt <= STAGE_ATTEMPTS; attempt += 1) {
        try {
          let body
          for (let mirror = 0; mirror < sources.length; mirror++) {
            const remaining = deadline - Date.now()
            if (remaining <= 0) throw new DOMException('file download deadline exceeded', 'TimeoutError')
            const signal = AbortSignal.timeout(Math.min(fileTimeoutMs, remaining))
            try {
              const response = await fetchImpl(bustCdnCache(sources[mirror]), { redirect: 'error', signal })
              if (!response.ok) throw new Error(`HTTP ${response.status}`)
              body = await readSignedFile(response, file, signal)
              break
            } catch (error) {
              const status = /^HTTP (\d{3})$/.exec(String(error?.message ?? ''))?.[1]
              // A 403 is an authorization refusal, and switching hosts on it
              // would look like a way around one. The single exception is a file
              // jsDelivr structurally cannot serve: its size ceiling answers 403
              // for the vendored engine binary, so the same pinned commit's raw
              // transport is tried instead. Any other 403 still stops here.
              const host = new URL(sources[mirror]).hostname
              const oversized = status === '403' && ENGINE_BINARY.test(file.path)
                && (host === 'cdn.jsdelivr.net' || host === 'gcore.jsdelivr.net')
              const canFallback = status
                ? /^(3\d\d|404|429|5\d\d)$/.test(status) || oversized
                : isTransientDownloadError(error)
              if (!canFallback || mirror === sources.length - 1) throw error
            }
          }
          fs.mkdirSync(path.dirname(target), { recursive: true })
          fs.writeFileSync(target, body)
          done += 1
          bytes += body.length
          onProgress({ done, total: manifest.files.length, file: file.path })
          lastError = null
          break
        } catch (error) {
          lastError = error
          const httpStatus = /^HTTP (\d{3})$/.exec(String(error?.message ?? ''))?.[1]
          const retryable = httpStatus ? httpStatus === '429' || httpStatus.startsWith('5') : isTransientDownloadError(error)
          if (attempt >= STAGE_ATTEMPTS || !retryable || Date.now() >= deadline) break
          await new Promise(resolve => setTimeout(resolve, STAGE_BACKOFF_MS * attempt))
        }
      }
      if (lastError) failures.push(`${file.path}: ${lastError?.message ?? lastError}`)
    }
  })
  await Promise.all(workers)
  if (failures.length > 0) {
    // A half-written stage must never be the one a later retry hashes clean
    // against, so it is removed here rather than left for reuse.
    fs.rmSync(stageDir, { recursive: true, force: true })
    throw new Error(`staging failed: ${failures.join('; ')}`)
  }
  return { bytes, files: done, reused: false }
}

/** The staged copy is checked against the manifest before install touches anything. */
export function verifyStaged(stageDir, manifest) {
  for (const file of manifest.files) {
    const target = path.join(stageDir, ...file.path.split('/'))
    let stat
    try { stat = fs.statSync(target) } catch { throw new Error(`staged file missing: ${file.path}`) }
    if (stat.size !== file.size) throw new Error(`staged size drift for ${file.path}`)
    if (sha256File(target) !== file.sha256) throw new Error(`staged hash drift for ${file.path}`)
  }
  const pkg = JSON.parse(fs.readFileSync(path.join(stageDir, 'package.json'), 'utf8'))
  if (pkg.version !== manifest.version) throw new Error(`staged package.json says ${pkg.version}, manifest says ${manifest.version}`)
}

/**
 * Top-level directories and files that belong to the repository rather than to a
 * release. An installed copy never has them; a git-clone or linked development
 * copy always does, and it is the same directory the upgrader operates on.
 * `catalog` travels with ecosystem packs rather than with a release, and
 * `worker` and vendor development sources ship for self-hosters — a sweep that treats them as "files
 * the new release dropped" would delete the pack's readiness records out from
 * under the harness's bundle validation on the first in-app upgrade.
 */
const REPOSITORY_SCAFFOLDING = ['feed', 'scripts', 'tests', 'docs', 'promo', 'node_modules', 'catalog', 'worker', 'vendor', 'packages', 'tsconfig.json']
// Actual published runtime assets must participate in backup and rollback,
// including when an upgrade crosses the 1.x/2.x boundary. Keep vendor source
// trees protected; package.json is overwritten during installation, so it
// cannot be the sole authority for identifying old runtime files to clean up.
const VENDOR_RUNTIME_FILES = [
  'vendor/channel-pack/pack.js',
  'vendor/channel-pack/qoder-auth-wasm.wasm',
  'vendor/channel-pack/NOTICE.md',
  'vendor/channel-pack/LICENSE',
  'vendor/magpie/engine.json',
  'vendor/magpie/LICENSE',
  'vendor/magpie/NOTICE.md',
  'vendor/ofm-native/active.json',
]
const PLUGIN_SDK_RUNTIME_FILES = [
  'packages/plugin-sdk/src/index.mjs',
  'packages/plugin-sdk/src/policy.mjs',
  'packages/plugin-sdk/src/legacy.mjs',
  'packages/plugin-sdk/src/legacy-schema.mjs',
  'packages/plugin-sdk/src/legacy-semver.mjs',
  'packages/plugin-sdk/src/spec.mjs',
  'packages/plugin-sdk/src/validate.mjs',
]
const PLUGIN_SDK_RUNTIME_SET = new Set(PLUGIN_SDK_RUNTIME_FILES)
const PLUGIN_SDK_GENERATED = 'packages/plugin-sdk/generated'
// Runtime package trees deliberately excluded from the general package walk.
// Keep this list scoped to shipped owner roots so development caches and
// generated build trees cannot silently join the backup or deletion sweep.
const PACKAGE_RUNTIME_DIRS = [
  'packages/local-hub',
  'packages/standalone/web',
  'packages/plugin-studio/web',
]
const PACKAGE_RUNTIME_FILES = [
  'packages/standalone/workbench.mjs',
  'packages/standalone/library.mjs',
  'packages/standalone/embeddings-forward.mjs',
  'packages/standalone/client-terminal.mjs',
  'packages/standalone/open-external.mjs',
]
const PACKAGE_RUNTIME_FILE_SET = new Set(PACKAGE_RUNTIME_FILES)
const NATIVE_BUNDLE_ARCHIVE = /^bundle-[0-9a-f]{64}\.json\.gz$/
const isGeneratedSdkFile = name => name !== '' && !name.includes('/') && !name.startsWith('.')
  && !name.endsWith('.ofm-new') && !name.endsWith('.ofm-old')
const isShippedPackageRuntimeFile = rel => PLUGIN_SDK_RUNTIME_SET.has(rel)
  || (rel.startsWith(`${PLUGIN_SDK_GENERATED}/`) && isGeneratedSdkFile(rel.slice(PLUGIN_SDK_GENERATED.length + 1)))
  || PACKAGE_RUNTIME_FILE_SET.has(rel)
  || PACKAGE_RUNTIME_DIRS.some(directory => rel.startsWith(`${directory}/`))

// Resolve the chosen package directory once. Links outside that directory
// are normal on macOS and on Windows profiles redirected through a junction.
function existingPackageRoot(dir) {
  return fs.lstatSync(dir, { throwIfNoEntry: false }) === undefined ? null : fs.realpathSync(dir)
}

function createPackageRoot(dir) {
  fs.mkdirSync(dir, { recursive: true })
  return fs.realpathSync(dir)
}

function packagePathParts(rel) {
  if (typeof rel !== 'string' || rel.includes('\\') || rel.includes(':')) return null
  const parts = rel.split('/')
  return parts.some(part => part === '' || part === '.' || part === '..') ? null : parts
}

function isWithinRoot(realRoot, candidate) {
  const rel = path.relative(realRoot, candidate)
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
}

/**
 * Walk every existing path segment beneath `realRoot` for an explicit package
 * relative path, refusing any symlink/junction ancestor or realpath escape.
 * Returns `{ path, stat }` when the full path exists, or `null` when absent.
 */
function inspectPackagePath(realRoot, rel, { requireDirectoryAncestors = false } = {}) {
  const parts = packagePathParts(rel)
  if (parts === null) {
    throw new Error(`unsafe package path "${rel}": invalid relative path`)
  }
  let cursor = realRoot
  for (let i = 0; i < parts.length; i += 1) {
    cursor = path.join(cursor, parts[i])
    const stat = fs.lstatSync(cursor, { throwIfNoEntry: false })
    if (stat === undefined) return null
    if (stat.isSymbolicLink()) {
      throw new Error(`unsafe package path "${rel}": symlink or junction at "${parts.slice(0, i + 1).join('/')}"`)
    }
    const resolved = fs.realpathSync(cursor)
    if (!isWithinRoot(realRoot, resolved)) {
      throw new Error(`unsafe package path "${rel}": escapes package root at "${parts.slice(0, i + 1).join('/')}"`)
    }
    if (i < parts.length - 1 && !stat.isDirectory()) {
      if (requireDirectoryAncestors) {
        throw new Error(`unsafe package path "${rel}": non-directory ancestor at "${parts.slice(0, i + 1).join('/')}"`)
      }
      return null
    }
    if (i === parts.length - 1) return { path: resolved, stat }
  }
  return null
}

function assertSafePackageTarget(realRoot, rel) {
  return inspectPackagePath(realRoot, rel, { requireDirectoryAncestors: true })
}

function listContainedRuntimeDir(realRoot, dirRel, matchName) {
  const found = inspectPackagePath(realRoot, dirRel)
  if (!found?.stat.isDirectory()) return []
  const out = []
  for (const entry of fs.readdirSync(found.path, { withFileTypes: true })) {
    if (!matchName(entry.name)) continue
    const rel = `${dirRel}/${entry.name}`
    const child = inspectPackagePath(realRoot, rel)
    if (child?.stat.isFile()) out.push(rel)
  }
  return out
}

/**
 * Walk a directory into relative file paths, skipping release scratch files and
 * anything that belongs to the repository rather than to the package.
 *
 * The skip matters twice over: the backup must not copy a `.git` directory, and
 * `installStaged` must not delete the development copy's test suite or feed
 * directory as "a file the new release dropped".
 */
export function listPackageFiles(dir) {
  const out = []
  const realRoot = existingPackageRoot(dir)
  if (realRoot === null) return out
  const visit = (current, rel) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      if (entry.name.endsWith('.ofm-new') || entry.name.endsWith('.ofm-old')) continue
      if (rel === '' && (entry.name.startsWith('.') || REPOSITORY_SCAFFOLDING.includes(entry.name))) continue
      const child = path.join(current, entry.name)
      const childRel = rel === '' ? entry.name : `${rel}/${entry.name}`
      if (LEGACY_PAYLOAD_DIRS.includes(childRel)) continue
      if (entry.isDirectory()) visit(child, childRel)
      else if (entry.isFile()) out.push(childRel)
    }
  }
  visit(realRoot, '')
  for (const rel of [...VENDOR_RUNTIME_FILES, ...PLUGIN_SDK_RUNTIME_FILES]) {
    const found = inspectPackagePath(realRoot, rel)
    if (found?.stat.isFile()) out.push(rel)
  }
  for (const directory of PACKAGE_RUNTIME_DIRS) out.push(...listContainedRuntimeTree(realRoot, directory))
  for (const rel of PACKAGE_RUNTIME_FILES) {
    const found = inspectPackagePath(realRoot, rel)
    if (found?.stat.isFile()) out.push(rel)
  }
  out.push(...listContainedRuntimeDir(realRoot, 'vendor/ofm-native', name => NATIVE_BUNDLE_ARCHIVE.test(name)))
  out.push(...listContainedRuntimeDir(realRoot, PLUGIN_SDK_GENERATED, isGeneratedSdkFile))
  return out
}

function listContainedRuntimeTree(realRoot, directory) {
  const found = inspectPackagePath(realRoot, directory)
  if (!found?.stat.isDirectory()) return []
  const files = []
  const visit = relative => {
    const current = inspectPackagePath(realRoot, relative)
    if (!current?.stat.isDirectory()) return
    for (const entry of fs.readdirSync(current.path, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules'
        || entry.name.endsWith('.ofm-new') || entry.name.endsWith('.ofm-old')) continue
      const child = `${relative}/${entry.name}`
      const target = inspectPackagePath(realRoot, child)
      if (target?.stat.isDirectory()) visit(child)
      else if (target?.stat.isFile()) files.push(child)
    }
  }
  visit(directory)
  return files
}

// Linked worktrees have a .git file, ordinary checkouts a directory. Neither
// should lose tracked engine assets just because the npm file list omits them.
function isSourceCheckout(realRoot) {
  return fs.lstatSync(path.join(realRoot, '.git'), { throwIfNoEntry: false }) !== undefined
}

function listLegacyPayloadFiles(realRoot) {
  if (realRoot === null || isSourceCheckout(realRoot)) return []
  const files = []
  const visit = rel => {
    const found = assertSafePackageTarget(realRoot, rel)
    if (found?.stat.isFile()) files.push(rel)
    else if (found?.stat.isDirectory()) {
      for (const name of fs.readdirSync(found.path)) visit(`${rel}/${name}`)
    }
  }
  for (const directory of LEGACY_PAYLOAD_DIRS) visit(directory)
  return files
}

function obsoletePackageFiles(realRoot, kept) {
  if (realRoot === null) return []
  const obsolete = listPackageFiles(realRoot).filter(rel => !kept.has(rel))
  for (const rel of obsolete) assertSafePackageTarget(realRoot, rel)
  return obsolete
}

/**
 * Copy the current package aside so a failed swap can be undone.
 *
 * The two directory renames move a tree that was just written, which is exactly
 * what a real-time scanner or indexer holds open on Windows: they go through
 * `renameWithRetry`, the same seam the file swap uses, so one transient EPERM
 * does not abort a transaction that has not touched the installed package yet.
 * @returns {Promise<number>} files backed up
 */
export async function backupPackage(pkgDir, backupDir) {
  const realPkgRoot = existingPackageRoot(pkgDir) ?? pkgDir
  const snapshot = packageSnapshot(realPkgRoot)
  const pending = `${backupDir}.pending-${crypto.randomUUID()}`
  const previous = `${backupDir}.previous-${crypto.randomUUID()}`
  let movedPrevious = false
  try {
    fs.mkdirSync(pending, { recursive: true })
    for (const file of snapshot.files) {
      const target = path.join(pending, ...file.path.split('/'))
      fs.mkdirSync(path.dirname(target), { recursive: true })
      fs.copyFileSync(path.join(realPkgRoot, ...file.path.split('/')), target)
    }
    verifySnapshot(pending, snapshot)
    // Detect edits during backup too: the copy must describe the preimage
    // that is actually about to be replaced.
    verifySnapshot(realPkgRoot, snapshot)
    fs.writeFileSync(path.join(pending, '.ofm-backup.json'), JSON.stringify(snapshot))
    if (fs.existsSync(backupDir)) {
      await renameWithRetry(backupDir, previous)
      movedPrevious = true
    }
    try {
      await renameWithRetry(pending, backupDir)
    } catch (error) {
      if (movedPrevious) await renameWithRetry(previous, backupDir)
      throw error
    }
    // Failure to clean an older copy does not invalidate the new verified copy.
    if (movedPrevious) {
      try { fs.rmSync(previous, { recursive: true, force: true }) } catch { /* retain it */ }
    }
    return snapshot.files.length
  } finally {
    try { fs.rmSync(pending, { recursive: true, force: true }) } catch { /* retain it */ }
  }
}

function packageSnapshot(dir) {
  const files = listPackageFiles(dir).sort().map(rel => {
    const found = assertSafePackageTarget(dir, rel)
    if (!found?.stat.isFile()) throw new Error(`rollback file missing: ${rel}`)
    return { path: rel, size: found.stat.size, sha256: sha256File(found.path) }
  })
  if (!files.some(file => file.path === 'package.json') || !files.some(file => file.path === 'index.js')) {
    throw new Error(`no complete rollback copy in ${dir} — package.json and index.js are required`)
  }
  return { files }
}

function verifySnapshot(dir, snapshot) {
  const realRoot = existingPackageRoot(dir)
  const paths = realRoot === null ? [] : listPackageFiles(realRoot).sort()
  if (paths.join('\n') !== snapshot.files.map(file => file.path).sort().join('\n')) {
    throw new Error('rollback file set mismatch')
  }
  for (const file of snapshot.files) {
    const found = assertSafePackageTarget(realRoot, file.path)
    if (!found?.stat.isFile() || found.stat.size !== file.size || sha256File(found.path) !== file.sha256) {
      throw new Error(`rollback hash drift for ${file.path}`)
    }
  }
}

function backupSnapshot(backupDir, expectedVersion) {
  if (listPackageFiles(backupDir).length === 0) {
    throw new Error(`no rollback copy in ${backupDir} — leaving the installed package untouched`)
  }
  const metadata = assertSafePackageTarget(backupDir, '.ofm-backup.json')
  if (expectedVersion !== undefined && !metadata?.stat.isFile()) {
    throw new Error('rollback receipt does not match the interrupted upgrade')
  }
  // Older releases did not leave a receipt. Keep their complete backups usable.
  if (metadata === null) return packageSnapshot(backupDir)
  if (!metadata.stat.isFile()) throw new Error('invalid rollback receipt')
  const snapshot = JSON.parse(fs.readFileSync(metadata.path, 'utf8'))
  if (!Array.isArray(snapshot?.files) || snapshot.files.length === 0
    || snapshot.files.some(file => file === null || typeof file !== 'object')
    || !snapshot.files.some(file => file.path === 'package.json')
    || !snapshot.files.some(file => file.path === 'index.js')
    || snapshot.files.some(file => packagePathParts(file.path) === null
      || !SHA_RE.test(file.sha256) || !Number.isInteger(file.size) || file.size < 0)
    || new Set(snapshot.files.map(file => file.path)).size !== snapshot.files.length) {
    throw new Error('invalid rollback receipt')
  }
  // Older development-install receipts can include local tools and caches.
  // Keep the shipped SDK entries and leave those development bytes in place.
  const runtimeSnapshot = {
    files: snapshot.files.filter(file => {
      const top = file.path.split('/', 1)[0]
      return !isLegacyPayload(file.path) && top !== 'scripts' && top !== 'tests'
        && (top !== 'packages' || isShippedPackageRuntimeFile(file.path))
    }),
  }
  verifySnapshot(backupDir, runtimeSnapshot)
  if (expectedVersion !== undefined) {
    const pkg = JSON.parse(fs.readFileSync(path.join(backupDir, 'package.json'), 'utf8'))
    if (pkg.version !== expectedVersion) throw new Error('rollback receipt does not match the interrupted upgrade')
  }
  return runtimeSnapshot
}

/** Put a backed-up copy back in place (used when a swap or reload fails). */
export function restoreBackup(backupDir, pkgDir, expectedVersion) {
  // Never let a missing rollback copy turn into a wipe: listPackageFiles
  // answers [] for a directory that does not exist, and an install that has
  // never applied an update has no rollback copy at all — walking into the
  // delete loop with nothing to put back would empty the package (index.js,
  // client.js, src/*) while the running process keeps going from memory.
  const realBackupRoot = existingPackageRoot(backupDir) ?? backupDir
  const snapshot = backupSnapshot(realBackupRoot, expectedVersion)
  const kept = new Set(snapshot.files.map(file => file.path))
  let realPkgRoot = existingPackageRoot(pkgDir)
  if (realPkgRoot !== null) for (const rel of kept) assertSafePackageTarget(realPkgRoot, rel)
  const obsolete = obsoletePackageFiles(realPkgRoot, kept)
  realPkgRoot ??= createPackageRoot(pkgDir)
  const failures = []
  for (const file of snapshot.files) {
    const parts = file.path.split('/')
    const target = path.join(realPkgRoot, ...parts)
    // A denied replacement can leave the original file intact and locked.
    // The verified receipt lets us avoid writing it again during rollback.
    try {
      const stat = fs.lstatSync(target, { throwIfNoEntry: false })
      if (stat?.isFile() && stat.size === file.size && sha256File(target) === file.sha256) continue
    } catch { /* Try restoring a target that could not be verified. */ }
    // Attempt every entry even when a previous file could not be restored.
    try {
      copyIntoPackage(path.join(realBackupRoot, ...parts), target, realPkgRoot, file)
      if (fs.statSync(target).size !== file.size || sha256File(target) !== file.sha256) {
        throw new Error(`restored hash drift for ${file.path}`)
      }
    } catch (error) { failures.push(`${file.path} (${error?.message ?? error})`) }
  }
  // Restore first. Deleting every installed file before copying made a denied
  // copy destroy files that could otherwise still have been used for recovery.
  try {
    for (const rel of obsolete) {
      try {
        assertSafePackageTarget(realPkgRoot, rel)
        fs.rmSync(path.join(realPkgRoot, ...rel.split('/')), { force: true })
      }
      catch (error) { failures.push(`${rel} (${error?.message ?? error})`) }
    }
    verifySnapshot(realPkgRoot, snapshot)
  } catch (error) { failures.push(String(error?.message ?? error)) }
  if (failures.length > 0) throw updateFailure('UPDATE_ROLLBACK_INCOMPLETE', `rollback incomplete: ${failures.slice(0, 3).join('; ')}${failures.length > 3 ? ` +${failures.length - 3} more` : ''}`)
}

function copyIntoPackage(source, target, realRoot, file) {
  fs.mkdirSync(path.dirname(target), { recursive: true })
  const pendingRel = `${file.path}.ofm-new`
  const pending = `${target}.ofm-new`
  const stale = pendingInstallFile(realRoot, pendingRel)
  if (stale !== null) fs.rmSync(stale.path, { force: true })
  let cleanPending = false
  try {
    try {
      fs.copyFileSync(source, pending, fs.constants.COPYFILE_EXCL)
      cleanPending = true
    } catch (error) {
      cleanPending = error?.code !== 'EEXIST'
      throw error
    }
    if (fs.statSync(pending).size !== file.size || sha256File(pending) !== file.sha256) {
      throw new Error(`rollback staging hash drift for ${file.path}`)
    }
    pendingInstallFile(realRoot, pendingRel)
    assertSafePackageTarget(realRoot, file.path)
    const stat = fs.statSync(target, { throwIfNoEntry: false })
    if (stat?.isFile()) fs.chmodSync(pending, stat.mode)
    try {
      fs.renameSync(pending, target)
    } catch (error) {
      if (!LOCKED_CODES.has(error?.code) || !stat?.isFile()) throw error
      try { fs.chmodSync(target, stat.mode | 0o200) } catch { throw error }
      try {
        fs.renameSync(pending, target)
      } catch (retryError) {
        try { fs.chmodSync(target, stat.mode) } catch (modeError) {
          throw new Error(`${retryError?.message ?? retryError}; restoring file permissions failed (${modeError?.message ?? modeError})`, { cause: retryError })
        }
        throw retryError
      }
    }
  } finally {
    if (cleanPending) {
      try {
        const partial = pendingInstallFile(realRoot, pendingRel)
        if (partial !== null) fs.rmSync(partial.path, { force: true })
      } catch { }
    }
  }
}

/** Windows can transiently refuse a rename while a file is scanned; retry briefly. */
async function renameWithRetry(from, to, beforeRename) {
  let delay = 60
  for (let attempt = 0; ; attempt += 1) {
    beforeRename?.()
    try {
      fs.renameSync(from, to)
      return
    } catch (error) {
      if (attempt >= 4 || (!LOCKED_CODES.has(error?.code) && error?.code !== 'ENOENT')) throw error
      await new Promise(resolve => setTimeout(resolve, delay))
      delay *= 4
    }
  }
}

/**
 * Move a verified staging directory into the installed package location.
 * Every file goes through a same-directory `<name>.ofm-new` so the final
 * hop is a same-volume rename; the running module graph is unaffected.
 *
 * Reports obsolete files that could not be removed because they may be in
 * use or inaccessible. The caller still verifies all installed manifest files.
 */
export async function installStaged(stageDir, pkgDir, files) {
  return installStagedFiles(stageDir, pkgDir, files)
}

function pendingInstallFile(realRoot, rel) {
  const pending = assertSafePackageTarget(realRoot, rel)
  if (pending !== null && !pending.stat.isFile()) {
    throw new Error(`unsafe package path "${rel}": installation scratch must be a regular file`)
  }
  return pending
}

async function installStagedFiles(stageDir, pkgDir, files, onStart, manifestFiles) {
  const realStageRoot = fs.realpathSync(stageDir)
  let realPkgRoot = existingPackageRoot(pkgDir)
  for (const rel of files) {
    if (!assertSafePackageTarget(realStageRoot, rel)?.stat.isFile()) throw new Error(`staged file missing: ${rel}`)
    if (realPkgRoot !== null) {
      assertSafePackageTarget(realPkgRoot, rel)
      pendingInstallFile(realPkgRoot, `${rel}.ofm-new`)
    }
  }
  const kept = new Set(files)
  const obsolete = [...obsoletePackageFiles(realPkgRoot, kept), ...listLegacyPayloadFiles(realPkgRoot).filter(rel => !kept.has(rel))]
  // The caller records the transaction only after the read-only preflight.
  onStart?.()
  realPkgRoot ??= createPackageRoot(pkgDir)
  for (const rel of files) {
    const parts = rel.split('/')
    const source = path.join(realStageRoot, ...parts)
    const target = path.join(realPkgRoot, ...parts)
    const pendingRel = `${rel}.ofm-new`
    const pending = `${target}.ofm-new`
    const expected = manifestFiles?.find(file => file.path === rel) ?? { size: fs.statSync(source).size, sha256: sha256File(source) }
    let cleanPending = false
    try {
      assertSafePackageTarget(realPkgRoot, rel)
      const stale = pendingInstallFile(realPkgRoot, pendingRel)
      fs.mkdirSync(path.dirname(target), { recursive: true })
      if (stale !== null) fs.rmSync(stale.path, { force: true })
      try {
        fs.copyFileSync(source, pending, fs.constants.COPYFILE_EXCL)
        cleanPending = true
      } catch (error) {
        // EEXIST means the exclusive copy did not own the path.
        cleanPending = error?.code !== 'EEXIST'
        throw error
      }
      if (fs.statSync(pending).size !== expected.size || sha256File(pending) !== expected.sha256) {
        throw new Error(`staged write hash drift for ${rel}`)
      }
      await renameWithRetry(pending, target, () => {
        pendingInstallFile(realPkgRoot, pendingRel)
        assertSafePackageTarget(realPkgRoot, rel)
      })
      if (fs.statSync(target).size !== expected.size || sha256File(target) !== expected.sha256) {
        throw new Error(`installed write hash drift for ${rel}`)
      }
    } catch (error) {
      if (cleanPending) {
        try {
          const partial = pendingInstallFile(realPkgRoot, pendingRel)
          if (partial !== null) fs.rmSync(partial.path, { force: true })
        } catch { /* Preserve the original failure. */ }
      }
      const locked = LOCKED_CODES.has(error?.code)
      throw updateFailure(locked ? 'UPDATE_FILE_LOCKED' : 'UPDATE_WRITE_FAILED',
        `cannot replace ${rel} (${error?.code ?? 'writeFailed'}): ${locked ? 'the file or its directory may be in use or access may be denied' : error?.message ?? error}`,
        error, { path: rel, writeFailed: true })
    }
  }
  // Report obsolete files that cannot be removed with the current access.
  const retained = []
  for (const rel of obsolete) {
    assertSafePackageTarget(realPkgRoot, rel)
    const target = path.join(realPkgRoot, ...rel.split('/'))
    try {
      fs.rmSync(target, { force: true })
    } catch (error) {
      if (!LOCKED_CODES.has(error?.code)) throw updateFailure('UPDATE_WRITE_FAILED', `cannot remove obsolete file ${rel} (${error?.message ?? error})`, error, { path: rel, writeFailed: true })
      retained.push({ path: rel, code: error.code })
    }
  }
  return { retained }
}

/** Read back everything that was just written; one drifted byte aborts the swap. */
export function verifyInstalled(pkgDir, manifest) {
  const realPkgRoot = fs.realpathSync(pkgDir)
  for (const file of manifest.files) {
    const target = assertSafePackageTarget(realPkgRoot, file.path)
    if (!target?.stat.isFile()) throw new Error(`installed file missing: ${file.path}`)
    if (target.stat.size !== file.size) throw new Error(`installed size drift for ${file.path}`)
    if (sha256File(target.path) !== file.sha256) throw new Error(`installed hash drift for ${file.path}`)
  }
}

/**
 * Does a package manager own the installed copy?
 *
 * The desktop "real directory" install adds the plugin to the profile's
 * `dependencies`, which hands `<profile>/node_modules/dsh-our-free-model` to
 * pnpm. With the default `distribution: self` the in-app upgrader then becomes
 * a second writer on a pnpm-owned directory; on Windows pnpm's own atomic
 * replace fails partway and leaves `dsh-our-free-model_tmp_<pid>_<n>` behind.
 *
 * Two exact, filesystem-local records prove that ownership, both read beside
 * the profile root (two levels above `pkgDir`):
 *
 * - the profile's `pnpm-lock.yaml` declares this package as a dependency: a
 *   `specifier` entry keyed by the package name;
 * - the profile's `node_modules/.modules.yaml` lists
 *   `dsh-our-free-model@<specifier>` under `hoistedLocations`.
 *
 * A `node_modules/` directory inside the plugin copy is deliberately not a
 * signal: under pnpm's hoisted linker a tarball dependency installs without
 * one, so that heuristic would miss exactly the installs this guards.
 *
 * @param {string} pkgDir - the installed package directory
 * @returns {boolean}
 */
export function isPackageManagerOwned(pkgDir, packageName = PACKAGE_NAME) {
  // A real virtual-store copy is owned even when only a workspace importer
  // depends on it, and even when pnpm uses copy rather than hard links. That
  // is different from an unrelated importer beside a plain release install.
  let physical
  try { physical = fs.realpathSync(pkgDir) } catch { physical = path.resolve(pkgDir) }
  const physicalProfile = profileDirOf(physical)
  const segments = path.relative(physicalProfile, physical).split(path.sep)
  if (segments[0] === 'node_modules' && segments[1] === '.pnpm'
    && segments[2] && segments[3] === 'node_modules'
    && segments.slice(4).join('/') === packageName
    && (readTextFile(path.join(physicalProfile, 'node_modules', '.modules.yaml')) !== undefined
      || readTextFile(path.join(physicalProfile, 'node_modules', '.pnpm', 'lock.yaml')) !== undefined)) {
    try {
      if (JSON.parse(fs.readFileSync(path.join(physical, 'package.json'), 'utf8')).name === packageName) return true
    } catch { /* other ownership records may still prove the install */ }
  }
  const profileDir = profileDirOf(pkgDir)
  const lockfile = readTextFile(path.join(profileDir, 'pnpm-lock.yaml'))
  if (lockfile !== undefined && lockfileDeclaresPackage(lockfile, packageName)) return true
  const modules = readTextFile(path.join(profileDir, 'node_modules', '.modules.yaml'))
  return modules !== undefined && modulesHoistsPackage(modules, packageName)
}

/**
 * The profile root a package directory belongs to.
 *
 * A bare install is <profile>/node_modules/<name>; a scoped one is
 * <profile>/node_modules/@scope/<name>. Walking to node_modules instead of
 * counting two parents keeps both layouts pointed at the profile, where pnpm
 * writes its lockfile and .modules.yaml (issue #773).
 */
export function profileDirOf(pkgDir) {
  // The profile root is the parent of the *outermost* node_modules segment.
  // Walking to the *first* node_modules on the way up stops inside pnpm's
  // isolated store: an isolated install sits at
  //   <profile>/node_modules/.pnpm/<name>@<version>/node_modules/<name>
  // so the first match is the store's inner node_modules and the lockfile
  // lookup then points at the store, never at the profile. The guard misses
  // every isolated install that way (issue #343 review asked for the real
  // linker matrix). Splitting on the separator keeps hoisted, scoped and
  // nested-dependency layouts on the same profile root.
  const resolved = path.resolve(pkgDir)
  const parts = resolved.split(path.sep)
  const outermost = parts.indexOf('node_modules')
  if (outermost <= 0) return path.dirname(resolved)
  const prefix = parts.slice(0, outermost).join(path.sep)
  return prefix === path.parse(resolved).root.replace(/[\\/]$/, '') ? path.parse(resolved).root : prefix || path.sep
}

function readTextFile(file) {
  try { return fs.readFileSync(file, 'utf8') } catch { return undefined }
}

/** True when a pnpm lockfile records a `specifier` for `name` as a dependency.
 *  Only the profile's own importer counts. A lockfile may also carry workspace
 *  importers (`packages/app:`) whose dependencies are not installed into the
 *  profile's node_modules; matching one of those would refuse an upgrade on an
 *  install the profile never handed to pnpm (issue #343 review: cross-importer
 *  matching is not byte ownership). A lockfile without an `importers:` section
 *  (v6 style) keeps its root dependencies at the top level, so the whole text is
 *  the root scope.
 *
 *  A `link:` specifier is deliberately not ownership: pnpm records no version
 *  and no integrity for a link, so it owns the junction and never the bytes.
 *  Refusing there would disable the one self-upgrade shape that survives a
 *  full install — a real tree inside the profile declared as a relative
 *  `link:`. A `file:`, tarball-URL or registry specifier does record a source
 *  pnpm can re-extract, and stays "owned". */
export function lockfileDeclaresPackage(text, name) {
  const lines = text.split(/\r?\n/)
  const importers = lines.findIndex(line => /^importers:\s*$/.test(line))
  let scope = lines
  if (importers !== -1) {
    const rootStart = lines.findIndex((line, index) => index > importers && /^\s{2}(?:\.|'\.'|"\.")\s*:\s*(?:#.*)?$/.test(line))
    if (rootStart === -1) return false
    let end = rootStart + 1
    while (end < lines.length && (lines[end].trim() === '' || /^\s{4,}/.test(lines[end]))) end += 1
    scope = lines.slice(rootStart + 1, end)
  }
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const entry = new RegExp(`^(\\s*)['"]?${escaped}['"]?\\s*:\\s*$`)
  for (let index = 0; index < scope.length; index += 1) {
    const match = entry.exec(scope[index])
    if (match === null) continue
    const indent = match[1].length
    for (let child = index + 1; child < scope.length; child += 1) {
      const line = scope[child]
      if (line.trim() === '') continue
      if (line.length - line.trimStart().length <= indent) break
      if (/^\s*"?specifier"?\s*:\s*['"]?link:/.test(line)) return false
      if (/^\s*"?specifier"?\s*:/.test(line)) return true
    }
  }
  return false
}

/** True when .modules.yaml records this package in its hoisted locations. */
function modulesHoistsPackage(text, name) {
  let parsed
  try { parsed = JSON.parse(text) } catch { parsed = undefined }
  if (parsed !== undefined) {
    const hoisted = parsed?.hoistedLocations
    if (hoisted === null || typeof hoisted !== 'object') return false
    return Object.keys(hoisted).some(key => key.startsWith(`${name}@`))
  }
  const lines = text.split(/\r?\n/)
  const header = /^(\s*)"?hoistedLocations"?\s*:/
  for (let index = 0; index < lines.length; index += 1) {
    const match = header.exec(lines[index])
    if (match === null) continue
    const indent = match[1].length
    for (let child = index + 1; child < lines.length; child += 1) {
      const line = lines[child]
      if (line.trim() === '') continue
      if (line.length - line.trimStart().length <= indent) break
      if (line.includes(`${name}@`)) return true
    }
  }
  return false
}

/** The refusal `apply` raises for a package-manager-owned copy. Carries
 *  `statusCode: 409`, the settings API's refusal convention for an install
 *  whose bytes another writer owns (see index.js `MANAGED_MESSAGE`). */
const PACKAGE_MANAGER_REFUSAL = 'this installation is owned by pnpm; the in-app upgrade would be a second writer and can corrupt the copy — update it with pnpm, or set distribution: managed in the profile so pnpm stays the only writer, or reinstall from a release; a relative link: dependency keeps in-app upgrades safe'

/**
 * The upgrade lifecycle. The optional activate callback lets the Host include
 * hot reload in the transaction; standalone release audits only install files.
 */
export class PluginUpdater {
  /**
   * @param {object} deps
   * @param {string} deps.pkgDir - installed package directory
   * @param {string} deps.dataDir - plugin data dir (staging, backup, history)
   * @param {() => {updateCheckHours?: number}} deps.settings
   * @param {(message: string) => void} [deps.log]
   * @param {typeof fetch} [deps.fetchImpl]
   * @param {string} [deps.manifestPublicKey] - SPKI base64; tests substitute a
   *   throwaway keypair here, installs pin the release key
   * @param {string} [deps.runningVersion] - version captured by the running module
   * @param {function(): (void|Promise<void>)} [deps.beforeInstall] - awaited after the backup and before the swap, so a running engine can release the files this release drops
   */
  constructor({ pkgDir, dataDir, settings, log = () => {}, fetchImpl = fetch, defaultSources = DEFAULT_MANIFEST_SOURCES, manifestPublicKey = PINNED_MANIFEST_PUBLIC_KEY, runningVersion, beforeInstall = null, managed = false, processEpoch: epoch = processEpoch }) {
    managed = managed || installationIsManaged(pkgDir)
    this.deps = { pkgDir, dataDir, settings, log, fetchImpl, defaultSources, manifestPublicKey, runningVersion, beforeInstall, managed, processEpoch: epoch }
    this.latest = undefined
    this.checkedAt = 0
    this.error = ''
    this.errorCode = ''
    this.applying = false
    this.history = this.loadHistory()
    if (!managed) this.retryDeferredCleanup({ migrate: true })
    try { if (!managed) this.reconcileRecovery() } catch (error) {
      this.error = `could not commit startup upgrade state (${error?.message ?? error}); close the host and restart to retry`
      this.errorCode = LOCKED_CODES.has(error?.code) ? 'UPDATE_FILE_LOCKED' : 'UPDATE_WRITE_FAILED'
      this.deps.log?.(`our-free-model: ${this.error}`)
    }
  }

  get stageDir() { return path.join(this.deps.dataDir, 'upgrade-stage') }
  get backupDir() { return path.join(this.deps.dataDir, 'rollback') }
  get stateFile() { return path.join(this.deps.dataDir, 'upgrade-state.json') }
  get cleanupFile() { return path.join(this.deps.dataDir, 'upgrade-cleanup.json') }
  get leaseFile() { return upgradeLeasePath(this.deps.dataDir) }

  hasForeignUpgradeLease() {
    const lease = readUpgradeLease(this.leaseFile)
    return lease !== undefined && (lease.unavailable || lease.token !== upgradeLockTokens.get(this.deps.pkgDir))
  }

  retryDeferredCleanup({ migrate = false, force = false } = {}) {
    if ((upgradeLocks.has(this.deps.pkgDir) || this.hasForeignUpgradeLease()) && !force) return this.deferredCleanup ?? []
    try {
      const realRoot = existingPackageRoot(this.deps.pkgDir)
      if (realRoot !== null && isSourceCheckout(realRoot)) return this.deferredCleanup = []
      const state = this.loadUpgradeState()
      if (['installing', 'activating', 'recovery-required'].includes(state?.phase)) return this.deferredCleanup ?? []
      let entries = []
      try {
        const receipt = JSON.parse(fs.readFileSync(this.cleanupFile, 'utf8'))
        if (receipt.pkgDir !== path.resolve(this.deps.pkgDir) || !Array.isArray(receipt.files)
          || receipt.files.some(file => packagePathParts(file?.path) === null || !isLegacyPayload(file.path))) {
          throw new Error('invalid deferred cleanup receipt')
        }
        entries = receipt.files
      } catch (error) { if (error?.code !== 'ENOENT') throw error }
      if (realRoot !== null && (migrate || entries.length > 0)) {
        const pkg = JSON.parse(fs.readFileSync(path.join(realRoot, 'package.json'), 'utf8'))
        const shipped = pkg.files
        // A manual reinstall can make a previously obsolete engine live again.
        // A cleanup receipt from the old target must not remove that engine.
        if (state?.phase === 'pending' && pkg.version !== state.to) return this.deferredCleanup = []
        if (Array.isArray(shipped) && shipped.some(rel => typeof rel === 'string'
          && LEGACY_PAYLOAD_DIRS.some(directory => rel === directory || rel.startsWith(`${directory}/`) || directory.startsWith(`${rel}/`)))) {
          return this.deferredCleanup = []
        }
        if (migrate && Array.isArray(shipped)) {
          entries.push(...listLegacyPayloadFiles(realRoot).map(rel => ({ path: rel, code: 'pending' })))
        }
      }
      const unique = [...new Map(entries.map(file => [file.path, file])).values()]
      if (unique.length === 0) return this.deferredCleanup = []
      writeUpdateRecord(this.cleanupFile, { pkgDir: path.resolve(this.deps.pkgDir), files: unique })
      const remaining = []
      for (const file of unique) {
        try {
          const found = realRoot === null ? null : assertSafePackageTarget(realRoot, file.path)
          if (found !== null && !found.stat.isFile()) throw new Error('deferred cleanup requires a regular file')
          if (found !== null) fs.rmSync(found.path, { force: true })
        } catch (error) {
          remaining.push({ path: file.path, code: error?.code ?? 'UPDATE_WRITE_FAILED' })
        }
      }
      this.deferredCleanup = remaining
      writeUpdateRecord(this.cleanupFile, { pkgDir: path.resolve(this.deps.pkgDir), files: remaining })
      return remaining
    } catch (error) {
      this.deps.log?.(`our-free-model: deferred engine cleanup pending (${error?.message ?? error}); close the host and restart to retry`)
      return this.deferredCleanup ?? []
    }
  }

  loadUpgradeState() {
    try {
      const state = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'))
      if (state === null || !['installing', 'activating', 'pending', 'recovery-required', 'rolled-back', 'complete'].includes(state.phase)) {
        throw new Error('invalid transaction phase')
      }
      return state
    }
    catch (error) {
      if (error?.code === 'ENOENT') return undefined
      return { phase: 'recovery-required', error: `could not read upgrade state (${error?.message ?? error})` }
    }
  }

  saveUpgradeState(state) {
    writeUpdateRecord(this.stateFile, state)
  }

  reconcileRecovery() {
    if (this.deps.managed || upgradeLocks.has(this.deps.pkgDir) || this.hasForeignUpgradeLease()) return
    const state = this.loadUpgradeState()
    if (!state) return
    const installedVersion = this.currentVersion()
    const running = this.deps.runningVersion ?? installedVersion
    const restartMarker = restartRequiredVersions.get(this.deps.pkgDir)
    const legacyRestore = state.phase === 'complete' && state.restartRequired === true
      && restartMarker?.version === state.to && restartMarker.epoch === this.deps.processEpoch
      && running === state.from && installedVersion === state.from
    if (state.phase === 'pending' || (state.phase === 'recovery-required' && state.verifyOnly === true) || legacyRestore) {
      if (running !== installedVersion && (installedVersion === state.to || installedVersion === state.from)) return
      this.verifyPendingInstallation(state, installedVersion)
      return
    }
    if (state.phase === 'rolled-back' && state.restartRequired === true && running === state.from && installedVersion === state.from) {
      this.saveUpgradeState({ ...state, restartRequired: false, diskRestored: true, runtimeRestored: true })
      return
    }
    if (!['installing', 'activating', 'recovery-required'].includes(state.phase)) return
    if (typeof state.from !== 'string' || parseVersion(state.from) === null
      || typeof state.to !== 'string' || parseVersion(state.to) === null) return
    if (installedVersion && installedVersion !== state.from && installedVersion !== state.to) return
    if (state.phase === 'recovery-required' && state.manifest === undefined && installedVersion === state.to) {
      // Older updater transactions did not persist the signed manifest. Keep
      // an already-installed target intact until check() can match it against
      // the official signed feed for that exact release.
      return
    }
    const lease = acquireUpgradeLease(this.leaseFile, this.deps.pkgDir)
    try {
      if (state.manifest && installedVersion === state.to) {
        try {
          this.commitRecoveredRelease(state, state.manifest)
          return
        } catch (error) {
          this.deps.log?.(`our-free-model: interrupted release could not be verified (${error?.message ?? error})`)
        }
      }
      restoreBackup(this.backupDir, this.deps.pkgDir, state.from)
      const runtimeMatches = running === state.from
      this.saveUpgradeState({
        ...state,
        phase: 'rolled-back',
        error: '',
        errorCode: '',
        diskRestored: true,
        runtimeRestored: runtimeMatches,
        restartRequired: !runtimeMatches,
      })
    } catch (error) {
      try {
        this.saveUpgradeState({
          ...state,
          phase: 'recovery-required',
          error: `interrupted upgrade recovery failed (${error?.message ?? error})`,
          errorCode: error?.code ?? 'UPDATE_ROLLBACK_INCOMPLETE',
        })
      } catch { /* keep the last durable recovery state */ }
    } finally { releaseUpgradeLease(this.leaseFile, lease.token) }
  }

  // Pending means the swap finished. A different disk image may be a manual
  // repair, so subsequent checks must only verify it, never overwrite it.
  verifyPendingInstallation(state, installed) {
    const replaced = installed !== state.to && installed !== state.from
    if (state.phase === 'recovery-required' && replaced) return // check() fetches this version's signed release.
    const lease = acquireUpgradeLease(this.leaseFile, this.deps.pkgDir)
    try {
      if (this.currentVersion() !== installed || JSON.stringify(state) !== JSON.stringify(this.loadUpgradeState())) return
      if (!installed || replaced) {
        this.saveUpgradeState({
          ...state, phase: 'recovery-required', verifyOnly: true, restartRequired: false,
          error: 'installed version changed after upgrade; check for updates to verify the installed release or restore the retained backup',
        })
      } else if (installed === state.from) {
        const snapshot = backupSnapshot(existingPackageRoot(this.backupDir) ?? this.backupDir, state.from)
        verifySnapshot(this.deps.pkgDir, snapshot)
        this.saveUpgradeState({
          ...state, phase: 'rolled-back', verifyOnly: false, restartRequired: false,
          diskRestored: true, runtimeRestored: true, error: '', errorCode: '',
        })
      } else {
        this.commitRecoveredRelease({ ...state, committedAt: Date.now() }, state.manifest)
      }
      restartRequiredVersions.delete(this.deps.pkgDir)
    } catch (error) {
      this.saveUpgradeState({
        ...state, phase: 'recovery-required', verifyOnly: true, restartRequired: false,
        error: `pending release verification failed (${error?.message ?? error})`, errorCode: 'UPDATE_WRITE_FAILED',
      })
      restartRequiredVersions.delete(this.deps.pkgDir)
    } finally { releaseUpgradeLease(this.leaseFile, lease.token) }
  }

  commitRecoveredRelease(state, manifest) {
    // Signed release responses carry an ISO date. Current receipts persist its
    // parsed value, whose milliseconds must survive another parse on restart.
    const parsed = parseManifest(manifest)
    if (Number.isSafeInteger(manifest.publishedAt)) parsed.publishedAt = manifest.publishedAt
    if (parsed.version !== this.currentVersion() || !verifyManifestSignature(parsed, this.deps.manifestPublicKey)) {
      throw new Error('recovered release signature or version is invalid')
    }
    verifyInstalled(this.deps.pkgDir, parsed)
    const activated = (this.deps.runningVersion ?? parsed.version) === parsed.version
    this.saveUpgradeState({
      ...state, to: parsed.version, manifest: parsed, activated, phase: activated ? 'complete' : 'pending', verifyOnly: false,
      error: '', errorCode: '', diskRestored: false, runtimeRestored: activated, restartRequired: !activated,
    })
  }

  currentVersion() {
    try {
      return String(JSON.parse(fs.readFileSync(path.join(this.deps.pkgDir, 'package.json'), 'utf8')).version ?? '')
    } catch {
      return ''
    }
  }

  loadHistory() {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(this.deps.dataDir, 'updates.json'), 'utf8'))
      return Array.isArray(parsed?.applied) ? parsed.applied : []
    } catch {
      return []
    }
  }

  recordHistory(entry) {
    // A hot reload creates a successor before the caller finishes. Merge with
    // durable history, and let both instances read the final outcome.
    this.history = [...this.loadHistory(), entry].slice(-20)
    try {
      fs.mkdirSync(this.deps.dataDir, { recursive: true })
      fs.writeFileSync(path.join(this.deps.dataDir, 'updates.json'), JSON.stringify({ applied: this.history }, undefined, 2))
    } catch (error) {
      this.deps.log?.(`our-free-model: could not write update history (${error?.message ?? error})`)
    }
  }

  status() {
    const installedVersion = this.currentVersion()
    const current = this.deps.runningVersion ?? installedVersion
    const state = this.loadUpgradeState()
    const active = upgradeLocks.has(this.deps.pkgDir) || this.hasForeignUpgradeLease()
    const unfinished = ['installing', 'activating'].includes(state?.phase)
    const recoveryRequired = state?.phase === 'recovery-required' || (unfinished && !active)
    const restartMarker = restartRequiredVersions.get(this.deps.pkgDir)
    const restartRequired = state?.phase === 'pending' || (state?.phase === 'rolled-back' && state.restartRequired === true)
      || (restartMarker?.epoch === this.deps.processEpoch && restartMarker.version === installedVersion)
    /* Availability is version order alone. A manifest that re-signs different
       bytes under the same version number is NOT an update offer: the repo's
       main branch is the live source, so "same version, new hashes" would turn
       every push into a silent release to every self-managed install. */
    const versionOrder = this.latest === undefined ? -1 : compareVersions(this.latest.version, current)
    const available = !restartRequired && this.latest !== undefined && versionOrder > 0
    this.history = this.loadHistory()
    return {
      current,
      runningVersion: current,
      installedVersion,
      versionMismatch: current !== installedVersion,
      recoveryRequired,
      restartRequired,
      phase: state?.phase ?? 'idle',
      latest: this.latest?.version ?? '',
      available,
      notes: this.latest?.notes ?? '',
      publishedAt: this.latest?.publishedAt ?? 0,
      checkedAt: this.checkedAt,
      applying: active,
      error: state?.error || this.error,
      errorCode: state?.errorCode || this.errorCode,
      cleanupPending: this.deferredCleanup ?? [],
      recoveryBackup: recoveryRequired ? this.backupDir : undefined,
      lastApplied: this.history[this.history.length - 1] ?? undefined,
    }
  }

  /** Manifest sources. Deliberately immune to the `feedUrl` setting: an update
   *  source is a code source, and a settings value pointing it anywhere else is
   *  the one-step path from "wrote a config field" to "executed arbitrary code
   *  in the host process". Announcements may be mirrored by their user; the
   *  update channel may not. */
  sources() {
    return this.deps.defaultSources
  }

  /**
   * Fetch and evaluate the latest manifest.
   * @returns {Promise<{available: boolean, current: string, latest: string}>}
   */
  async check() {
    if (this.deps.managed) throw Object.assign(new Error(PACKAGE_MANAGER_REFUSAL), { statusCode: 409 })
    try {
      this.reconcileRecovery()
      this.retryDeferredCleanup()
      const { manifest, source, releaseAsset } = await downloadManifest(this.sources(), { fetchImpl: this.deps.fetchImpl, verifyKey: this.deps.manifestPublicKey })
      await this.reconcileLegacyRecovery(manifest)
      const current = this.deps.runningVersion ?? this.currentVersion()
      if (manifest.minSupported !== undefined && current !== '' && compareVersions(current, manifest.minSupported) < 0) {
        throw new Error(`update path requires at least ${manifest.minSupported}; ${current} is installed`)
      }
      this.latest = manifest
      this.manifestUrl = source
      this.releaseAsset = releaseAsset
      this.checkedAt = Date.now()
      this.error = ''
      this.errorCode = ''
      this.deps.log?.(`our-free-model: update check via ${source} -> ${manifest.version} (installed ${current})`)
      return { available: compareVersions(manifest.version, current) > 0, current, latest: manifest.version }
    } catch (error) {
      this.error = String(error?.message ?? error)
      throw error
    }
  }

  async reconcileLegacyRecovery(latestManifest) {
    const state = this.loadUpgradeState()
    if (!['installing', 'activating', 'recovery-required'].includes(state?.phase)
      || typeof state.from !== 'string' || parseVersion(state.from) === null
      || typeof state.to !== 'string' || parseVersion(state.to) === null
      || upgradeLocks.has(this.deps.pkgDir) || this.hasForeignUpgradeLease()) return
    const installed = this.currentVersion()
    const legacyTarget = state.manifest === undefined && installed === state.to
    const newerInstall = compareVersions(installed, state.to) > 0 && installed === latestManifest.version
    const replacedPending = state.verifyOnly === true && installed !== state.from
    if (!legacyTarget && !newerInstall && !replacedPending) return
    let installedManifest = latestManifest
    if (latestManifest.version !== installed) {
      if (!OFFICIAL_RELEASE_TAG.test(installed)) return
      const tag = `v${installed}`
      try {
        installedManifest = (await downloadManifest([
          `${CONTENTS_FEED}?ref=${tag}`,
          `https://raw.githubusercontent.com/${REPO}/${tag}/feed/manifest.json`,
          `https://cdn.jsdelivr.net/gh/${REPO}@${tag}/feed/manifest.json`,
        ], {
          fetchImpl: this.deps.fetchImpl,
          verifyKey: this.deps.manifestPublicKey,
        })).manifest
      } catch (error) {
        this.deps.log?.(`our-free-model: could not load the signed release for ${installed} (${error?.message ?? error})`)
        return
      }
    }
    if (installedManifest.version !== installed) return
    const lease = acquireUpgradeLease(this.leaseFile, this.deps.pkgDir)
    try {
      if (this.currentVersion() !== installed || JSON.stringify(state) !== JSON.stringify(this.loadUpgradeState())) return
      this.commitRecoveredRelease({ ...state, migratedLegacyState: true }, installedManifest)
    } catch (error) {
      this.deps.log?.(`our-free-model: could not verify legacy installed release ${installed} (${error?.message ?? error})`)
    } finally { releaseUpgradeLease(this.leaseFile, lease.token) }
  }

  /**
   * Download, verify and install one manifest. Idempotent for the same version.
   * @param {{version?: string, onProgress?: (progress: object) => void, activate?: (result: object) => Promise<object>, beforeInstall?: () => (void|Promise<void>)}} [options]
   * @returns {Promise<{version: string, files: number, bytes: number, previous: string}>}
   */
  async apply({ version, onProgress = () => {}, activate, beforeInstall = this.deps.beforeInstall } = {}) {
    if (this.deps.managed) throw Object.assign(new Error(PACKAGE_MANAGER_REFUSAL), { statusCode: 409 })
    if (this.status().restartRequired) throw new Error('the installed version is ready; restart the host before applying another update')
    if (upgradeLocks.has(this.deps.pkgDir)) throw new Error('an upgrade is already running')
    if (this.hasForeignUpgradeLease()) throw Object.assign(new Error('an upgrade is already running'), { statusCode: 409 })
    // A package-manager-owned copy is refused before any transaction state is
    // touched or a manifest is fetched: the in-app upgrader would be a second
    // writer on a directory pnpm replaces atomically, which corrupts the
    // install on Windows.
    if (installationIsManaged(this.deps.pkgDir)) {
      throw Object.assign(new Error(PACKAGE_MANAGER_REFUSAL), { statusCode: 409 })
    }
    this.reconcileRecovery()
    if (this.status().restartRequired) throw new Error('restart the host after recovery before applying another update')
    const priorState = this.loadUpgradeState()
    if (['installing', 'activating', 'recovery-required'].includes(priorState?.phase)) {
      throw new Error(`previous upgrade requires recovery; restore the verified backup in ${this.backupDir} and restart before upgrading again`)
    }
    const lease = acquireUpgradeLease(this.leaseFile, this.deps.pkgDir)
    this.applying = true
    upgradeLocks.add(this.deps.pkgDir)
    upgradeLockTokens.set(this.deps.pkgDir, lease.token)
    const previous = this.currentVersion()
    let targetVersion = version ?? this.latest?.version ?? ''
    let state
    let installed = false
    let activated = false
    let restartRequired = false
    try {
      // Re-check immediately before installing: the owner may have pushed a new
      // manifest since the last check, and a stale cached manifest would verify
      // downloads against hashes the repository no longer stands behind.
      await this.check()
      const manifest = this.latest
      if (manifest === undefined) throw new Error('no manifest available')
      targetVersion = manifest.version
      if (version !== undefined && manifest.version !== version) throw new Error(`manifest offers ${manifest.version}, not ${version}`)
      if (compareVersions(manifest.version, previous) < 0) throw new Error(`installed ${previous} is newer than ${manifest.version}`)
      /* Equal version is refused too. The only way a same-version manifest can
         differ is that its files were re-signed, and honouring that made every
         push to main a release in disguise (see status()). An owner who really
         needs to replace bytes bumps the version. */
      if (compareVersions(manifest.version, previous) === 0) throw new Error(`${manifest.version} is already installed; bump the version to publish a new build`)

      onProgress({ phase: 'download' })
      // `check` above only accepts signed manifests, but this guard is cheap and
      // keeps `apply` honest on its own: a manifest that cannot be attributed to
      // the release key must not reach the file swap, whatever path delivered it.
      if (manifest.signature === undefined || !verifyManifestSignature(manifest, this.deps.manifestPublicKey)) {
        throw new Error('the manifest is not signed with the pinned release key')
      }
      const staged = await stageRelease({
        manifest, manifestUrl: this.manifestUrl ?? this.sources()[0], stageDir: this.stageDir,
        releaseAsset: this.releaseAsset, verifyKey: this.deps.manifestPublicKey,
        fetchImpl: this.deps.fetchImpl, onProgress,
      })
      verifyStaged(this.stageDir, manifest)

      onProgress({ phase: 'install' })
      const pkgRoot = existingPackageRoot(this.deps.pkgDir) ?? this.deps.pkgDir
      const backedUp = await backupPackage(pkgRoot, this.backupDir)
      // Let the host release files this release drops (a running engine image,
      // a locked cache) while the verified backup already exists. A throw here
      // leaves the installed package byte-for-byte untouched.
      if (typeof beforeInstall === 'function') await beforeInstall()
      this.retryDeferredCleanup({ force: true })
      const result = { version: manifest.version, previous, files: manifest.files.length, bytes: staged.bytes }
      try {
        const swap = await installStagedFiles(this.stageDir, pkgRoot, manifest.files.map(file => file.path), () => {
          state = { from: previous, to: manifest.version, at: Date.now(), phase: 'installing', manifest }
          // Persist the intent before the first installed byte changes.
          this.saveUpgradeState(state)
          installed = true
        }, manifest.files)
        if (swap.retained.length > 0) {
          result.retained = swap.retained
          this.deps.log(`upgrade could not remove ${swap.retained.length} obsolete file(s): ${swap.retained.map(item => `${item.path} (${item.code})`).join(', ')}`)
          const legacy = swap.retained.filter(file => isLegacyPayload(file.path))
          if (legacy.length > 0) {
            this.deferredCleanup = legacy
            writeUpdateRecord(this.cleanupFile, { pkgDir: path.resolve(this.deps.pkgDir), files: legacy })
          }
        }
        verifyInstalled(pkgRoot, manifest)
        if (activate !== undefined) {
          state = { ...state, phase: 'activating' }
          this.saveUpgradeState(state)
          onProgress({ phase: 'reload' })
          const activation = await activate(result)
          if (activation?.restartRequired === true) {
            // The installed files are fully verified, but this host cannot safely
            // replace its live module graph. Keep the good disk install and ask
            // for a host restart instead of rolling the package back.
            restartRequired = true
          } else if (activation?.ok !== true) {
            if (activation?.restored === true) {
              // The previous module graph is intact, while the new files are
              // already hash-verified on disk. Keep them and activate after
              // restart instead of silently restoring the old package bytes.
              restartRequired = true
            } else {
              throw Object.assign(new Error(activation?.error ?? 'hot reload did not confirm activation'), { runtimeRestored: false })
            }
          } else if (activation.version !== manifest.version) {
            throw new Error(`activation version mismatch: expected ${manifest.version}, got ${String(activation.version ?? '(missing)')}`)
          } else {
            activated = true
          }
        }
      } catch (error) {
        if (!installed) throw error
        // The installed copy is now in an unknown state: put the old one back
        // before surfacing the failure, so the next boot still works. A failed
        // restore must not mask the install failure that caused it, and the
        // "previous version restored" claim is only true when it succeeded.
        const safeToKeepInstalled = state.phase === 'activating' && error.runtimeRestored === true
        let restoreError = null
        if (!safeToKeepInstalled) {
          try { restoreBackup(this.backupDir, pkgRoot) } catch (rollbackError) { restoreError = rollbackError }
        } else {
          restartRequired = true
        }
        state = {
          ...state,
          phase: safeToKeepInstalled ? 'complete' : restoreError !== null || (state.phase === 'activating' && error.runtimeRestored !== true) ? 'recovery-required' : 'rolled-back',
          diskRestored: safeToKeepInstalled || restoreError === null,
          runtimeRestored: state.phase !== 'activating' || error.runtimeRestored === true,
        }
        if (safeToKeepInstalled) {
          // Activation failed, but selfReload restored the old in-memory
          // generation. The new signed files are verified on disk; require a
          // process restart rather than rolling them back invisibly.
        } else if (restoreError !== null) {
          throw updateFailure('UPDATE_ROLLBACK_INCOMPLETE', `upgrade failed (${error?.message ?? error}); rollback also failed (${restoreError?.message ?? restoreError}); verified backup: ${this.backupDir}`, restoreError)
        }
        if (!safeToKeepInstalled) throw updateFailure(updateErrorCode(error), `upgrade failed, previous files restored (${error?.message ?? error})`, error)
      }
      this.saveUpgradeState({ ...state, phase: restartRequired ? 'pending' : 'complete', activated, restartRequired })
      if (restartRequired) restartRequiredVersions.set(this.deps.pkgDir, { version: manifest.version, epoch: this.deps.processEpoch })
      try { fs.rmSync(this.stageDir, { recursive: true, force: true }) } catch (error) { this.deps.log?.(`our-free-model: staging cleanup failed (${error?.message ?? error})`) }
      const record = { from: previous, to: manifest.version, at: Date.now(), ok: true, files: manifest.files.length, bytes: staged.bytes, backedUp, activated, restartRequired, retained: result.retained, reused: staged.reused }
      this.recordHistory(record)
      this.checkedAt = Date.now()
      this.deps.log?.(`our-free-model: upgraded ${previous} -> ${manifest.version} (${manifest.files.length} files)`)
      return activate === undefined ? result : { ...result, activated, restartRequired }
    } catch (error) {
      this.error = String(error?.message ?? error)
      this.errorCode = error?.code ?? ''
      if (state !== undefined && installed) {
        try {
          this.saveUpgradeState({ ...state, phase: activated ? 'complete' : state.phase, error: this.error, errorCode: this.errorCode, activated })
        } catch (stateError) {
          this.error += `; could not persist upgrade outcome (${stateError?.message ?? stateError})`
        }
      }
      const record = { from: previous, to: targetVersion, at: Date.now(), ok: false, error: this.error }
      this.recordHistory(record)
      throw Object.assign(new Error(this.error, { cause: error }), { code: this.errorCode, recovery: error?.recovery })
    } finally {
      this.applying = false
      upgradeLocks.delete(this.deps.pkgDir)
      if (upgradeLockTokens.get(this.deps.pkgDir) === lease.token) upgradeLockTokens.delete(this.deps.pkgDir)
      try { releaseUpgradeLease(this.leaseFile, lease.token) } catch (error) {
        this.deps.log?.(`our-free-model: could not release upgrade lock (${error?.message ?? error})`)
      }
    }
  }
}
