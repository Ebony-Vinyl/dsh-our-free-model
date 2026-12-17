#!/usr/bin/env node
// Research only: read bytes and metadata. Never import, install or run captured code.
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { builtinModules } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { canonical, digest, inside, readJson, requireValue, sha256, writeJson } from './common.mjs'
import { loadPlan } from './inventory.mjs'
import { verifySourceArchives, verifyFileInventory } from './source-audit.mjs'
import { tarMembers, verifyNpmIntegrity } from './community-source.mjs'
import { analyzeDiscovery, loadDiscoveryInputs } from './discovery.mjs'

const CATALOG = 'catalog/ofm-market-01'
const EVIDENCE = '.verify/F00-dependencies-agent'
const EXACT = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/
const COMMIT = /^[a-f0-9]{40}$/
const HASH = /^[a-f0-9]{64}$/
const CODE = /\.(?:[cm]?[jt]sx?|html?|css|vue|svelte|py|go|sh|ps1|c|cpp|h|rs)$/i
const JS = /\.[cm]?[jt]sx?$/i
const LICENSE = /(?:^|\/)(?:licen[sc]e|notice|copying)(?:[.-][^/]*)?$/i
const BUILTIN = new Set(builtinModules.map(s => s.replace(/^node:/, '')))
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0
const sorted = a => [...new Set(a)].sort(compare)
const counts = (a, key) => Object.fromEntries(sorted(a.map(key)).map(k => [k, a.filter(r => key(r) === k).length]))
const escapePointer = value => value.replaceAll('~', '~0').replaceAll('/', '~1')

function capturedRole(file, bytes) {
  const magic = bytes.subarray(0, 4).toString('hex')
  if (/\.wasm$/i.test(file) || magic === '0061736d') return 'OPAQUE_WASM_ASSET_REQUIRES_PROVENANCE_AND_LICENSE'
  if (/\.(?:node|dll|so|dylib|exe)$/i.test(file) || magic === '7f454c46' || magic.startsWith('4d5a') || ['feedface', 'feedfacf', 'cefaedfe', 'cffaedfe', 'cafebabe', 'bebafeca'].includes(magic)) return 'NATIVE_BINARY_REQUIRES_PLATFORM_AND_LICENSE'
  if (/\.(?:zip|tgz|tar|gz)$/i.test(file) || magic === '504b0304' || magic.startsWith('1f8b')) return 'OPAQUE_ARCHIVE_REQUIRES_NESTED_BYTE_AND_LICENSE_AUDIT'
  return CODE.test(file) ? 'STUDIED_IMPLEMENTATION_REQUIRES_INDEPENDENT_OFM_IMPLEMENTATION' : 'CAPTURED_DATA_OR_METADATA'
}

export function dependencyDeclarations(manifest, evidence) {
  return ['dependencies', 'optionalDependencies', 'peerDependencies', 'devDependencies'].flatMap(kind => {
    const declarations = manifest[kind] ?? {}
    requireValue(declarations && typeof declarations === 'object' && !Array.isArray(declarations), 'INVALID_DEPENDENCY_DECLARATIONS')
    return Object.entries(declarations).sort(([a], [b]) => compare(a, b)).map(([name, spec]) => {
      requireValue(typeof spec === 'string', 'INVALID_DEPENDENCY_SPEC')
      return { kind, name, spec, resolution: EXACT.test(spec) ? 'EXACT_VERSION_DECLARED' : 'UNRESOLVED_VERSION_SPEC',
        requiredFor: kind === 'devDependencies' ? 'BUILD_OR_TEST_DECLARED' : kind === 'peerDependencies' ? 'HOST_CONTRACT' : 'RUNTIME_INCLUDING_OPTIONAL_PLATFORMS',
        evidence: { ...evidence, pointer: `/${kind}/${escapePointer(name)}` } }
    })
  })
}

// A lexical candidate extractor, not a JavaScript evaluator or a proof of
// exhaustive dependency discovery. Aliases, reflection, eval, regex ambiguity,
// generated code and host injection remain blockers even when no edge is found.
export function tokensOf(text) {
  const out = []
  let i = 0, line = 1
  const advance = () => { if (text[i++] === '\n') line++ }
  while (i < text.length) {
    const c = text[i], start = i, at = line
    if (/\s/.test(c)) { advance(); continue }
    if (c === '/' && text[i + 1] === '/') { while (i < text.length && text[i] !== '\n') advance(); continue }
    if (c === '/' && text[i + 1] === '*') {
      advance(); advance(); while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) advance()
      if (i < text.length) { advance(); advance() }
      else out.push({ type: 'unsupported', value: 'UNTERMINATED_COMMENT', start, line: at })
      continue
    }
    if (c === '"' || c === "'" || c === '`') {
      advance(); let value = '', dynamic = false, escaped = false, closed = false
      while (i < text.length) {
        if (text[i] === c) { advance(); closed = true; break }
        if (text[i] === '\\') { escaped = true; value += text[i]; advance(); if (i < text.length) { value += text[i]; advance() }; continue }
        if (c === '`' && text[i] === '$' && text[i + 1] === '{') dynamic = true
        value += text[i]; advance()
      }
      out.push({ type: !closed ? 'unsupported' : dynamic ? 'template' : escaped ? 'escaped-string' : 'string', value, start, line: at })
      continue
    }
    if (/[A-Za-z_$]/.test(c)) { advance(); while (i < text.length && /[A-Za-z0-9_$]/.test(text[i])) advance(); out.push({ type: 'id', value: text.slice(start, i), start, line: at }); continue }
    advance(); out.push({ type: 'punct', value: c, start, line: at })
  }
  return out
}

const LOAD_CALLS = new Map([
  ['import', 'dynamic-import'], ['require', 'require'], ['resolve', 'resolve-or-path'], ['URL', 'url-constructor'],
  ['readFile', 'resource-read'], ['readFileSync', 'resource-read'], ['createReadStream', 'resource-read'], ['open', 'resource-open'],
  ['fetch', 'network-or-resource'], ['Worker', 'worker'], ['SharedWorker', 'worker'], ['fork', 'child-process'],
  ['spawn', 'child-process'], ['spawnSync', 'child-process'], ['exec', 'child-process'], ['execFile', 'child-process'],
  ['execSync', 'child-process'], ['execFileSync', 'child-process'], ['dlopen', 'native-load'],
  ['createRequire', 'loader-factory'], ['eval', 'generated-code'], ['Function', 'generated-code'],
])

export function scanReferences(file, bytes) {
  const text = bytes.toString('utf8'), evidence = { file, sha256: sha256(bytes) }, rows = []
  const add = (kind, value, at, status = 'LITERAL_CANDIDATE') => rows.push({ kind, value, status, evidence: { ...evidence, line: at.line, offset: at.start } })
  if (bytes.length > 2 * 1024 * 1024) {
    add('source-scan-byte-limit', null, { line: 1, start: 0 }, 'UNRESOLVED')
    return rows
  }
  if (JS.test(file)) {
    const t = tokensOf(text)
    for (let i = 0; i < t.length; i++) {
      const token = t[i]
      if (token.type === 'unsupported') { add('unsupported-syntax', token.value, token, 'UNRESOLVED'); continue }
      if (token.type !== 'id') continue
      if ((token.value === 'import' || token.value === 'export') && t[i + 1]?.value !== '(' && t[i + 1]?.value !== '.') {
        if (t[i + 1]?.type === 'string') add('static-import', t[i + 1].value, token)
        else {
          let j = i + 1
          while (j < Math.min(t.length, i + 120) && t[j].value !== ';') {
            if (t[j].value === 'from') { const v = t[j + 1]; add('import-or-reexport', v?.type === 'string' ? v.value : null, token, v?.type === 'string' ? 'LITERAL_CANDIDATE' : 'UNRESOLVED'); break }
            j++
          }
        }
      }
      let call = i + 1
      if (token.value === 'require' && t[call]?.value === '.' && t[call + 1]?.value === 'resolve') call += 2
      const kind = LOAD_CALLS.get(token.value)
      if (kind && t[call]?.value === '(') {
        const arg = t[call + 1], next = t[call + 2]
        const literal = arg?.type === 'string' && [')', ','].includes(next?.value)
        add(kind, literal ? arg.value : null, token, literal ? 'LITERAL_CANDIDATE' : 'UNRESOLVED')
      }
      if (token.value === 'WebAssembly') add('wasm-runtime', null, token, 'UNRESOLVED')
    }
  } else if (/\.(?:html?|vue|svelte)$/i.test(file)) {
    for (const match of text.matchAll(/<(script|link|img|iframe|source|video|audio)\b[^>]*?\b(src|href)\s*=\s*(["'])(.*?)\3/gi)) add('html-resource', match[4], { line: text.slice(0, match.index).split('\n').length, start: match.index })
    if (/<script\b(?![^>]*\bsrc=)/i.test(text)) add('inline-script', null, { line: 1, start: 0 }, 'UNRESOLVED')
  } else if (/\.css$/i.test(file)) {
    for (const match of text.matchAll(/(?:url\(\s*|@import\s+)["']?([^\s"'()]+)["']?\s*\)?/gi)) add('css-resource', match[1], { line: text.slice(0, match.index).split('\n').length, start: match.index })
  } else if (CODE.test(file)) add('unsupported-source-language', null, { line: 1, start: 0 }, 'UNRESOLVED')
  return rows
}

export function resolveReference(reference, files) {
  const value = reference.value
  if (reference.status === 'UNRESOLVED' || typeof value !== 'string' || !value) return { ...reference, resolution: 'UNRESOLVED_DYNAMIC_OR_UNSUPPORTED' }
  if (value.includes('\0') || value.includes('\\') || /%[0-9a-f]{2}/i.test(value)) return { ...reference, resolution: 'UNRESOLVED_UNSAFE_OR_ENCODED_PATH' }
  if (value.startsWith('data:')) return { ...reference, resolution: 'INLINE_RESOURCE', literalSha256: sha256(value) }
  if (/^https?:/.test(value)) return { ...reference, resolution: 'UNRESOLVED_REMOTE_RESOURCE_OR_SERVICE' }
  if (BUILTIN.has(value.replace(/^node:/, '')) && ['static-import', 'import-or-reexport', 'dynamic-import', 'require'].includes(reference.kind)) return { ...reference, resolution: 'HOST_NODE_BUILTIN', runtimeVerification: 'NOT_RUN' }
  if (value.startsWith('.') || ['html-resource', 'css-resource', 'resource-read', 'url-constructor'].includes(reference.kind)) {
    if (/^[\/#]|^[A-Za-z]:|[?#]/.test(value)) return { ...reference, resolution: 'UNRESOLVED_ABSOLUTE_OR_QUALIFIED_PATH' }
    const target = path.posix.normalize(path.posix.join(path.posix.dirname(reference.evidence.file), value))
    if (target === '..' || target.startsWith('../') || target.startsWith('/')) return { ...reference, resolution: 'UNRESOLVED_PACKAGE_ESCAPE' }
    const found = files.get(target)
    // Node extension/directory/package-export conditions are never guessed.
    return found ? { ...reference, resolution: 'CAPTURED_RELATIVE_BYTES', target, targetSha256: sha256(found), targetBytes: found.length }
      : { ...reference, resolution: 'UNRESOLVED_RELATIVE_TARGET_MISSING', target }
  }
  if (['child-process', 'resource-open', 'network-or-resource', 'resolve-or-path', 'loader-factory', 'generated-code', 'native-load', 'worker'].includes(reference.kind)) return { ...reference, resolution: 'UNRESOLVED_RUNTIME_TOOL_OR_LOADER' }
  const name = value.startsWith('@') ? value.split('/').slice(0, 2).join('/') : value.split('/')[0]
  return /^[a-z0-9@][a-z0-9@/._-]*$/i.test(name) ? { ...reference, resolution: 'EXTERNAL_PACKAGE_REFERENCE', name }
    : { ...reference, resolution: 'UNRESOLVED_PACKAGE_SPECIFIER' }
}

function entrypointReferences(manifest, evidence) {
  const rows = []
  function walk(value, pointer) {
    if (typeof value === 'string') rows.push({ kind: 'manifest-entrypoint', value, status: 'LITERAL_CANDIDATE', evidence: { ...evidence, file: 'package.json', pointer } })
    else if (value && typeof value === 'object') for (const [key, child] of Object.entries(value)) walk(child, `${pointer}/${escapePointer(key)}`)
  }
  for (const key of ['main', 'module', 'exports', 'bin']) if (manifest[key]) walk(manifest[key], `/${key}`)
  for (const [kind, value] of Object.entries(manifest.magpie ?? {})) {
    if (typeof value === 'string') walk(value, `/magpie/${escapePointer(kind)}`)
    else if (value && typeof value === 'object') for (const key of ['file', 'icon', 'script', 'entry']) if (typeof value[key] === 'string') walk(value[key], `/magpie/${escapePointer(kind)}/${key}`)
  }
  return rows.map(row => ({ ...row, value: row.value.startsWith('.') ? row.value : `./${row.value}` }))
}

export function inspectPackage({ manifest, files, provenance, metadataEvidence, repositoryLicenseFiles = [] }) {
  requireValue(manifest?.name && EXACT.test(manifest.version ?? '') && files instanceof Map && files.size > 0, 'INVALID_SOURCE_PACKAGE')
  const packageJson = files.get('package.json')
  requireValue(packageJson && canonical(JSON.parse(packageJson)) === canonical(manifest), 'MANIFEST_BYTES_MISMATCH')
  for (const name of files.keys()) requireValue(typeof name === 'string' && name && !name.startsWith('/') && !name.includes('\\') && !name.split('/').some(p => !p || p === '.' || p === '..'), 'UNSAFE_SOURCE_PATH')
  const manifestEvidence = { ...provenance, file: 'package.json', member: `${provenance.memberPrefix ?? ''}package.json`, bytes: packageJson.length, sha256: sha256(packageJson) }
  const declarations = dependencyDeclarations(manifest, manifestEvidence)
  const inventory = [...files].map(([file, bytes]) => ({ path: file, bytes: bytes.length, sha256: sha256(bytes),
    useContext: /(?:^|\/)(?:tests?|__tests__|fixtures?|examples?|docs?)(?:\/|\.)|\.(?:test|spec)\.[cm]?[jt]sx?$/.test(file) ? 'TEST_EXAMPLE_OR_DOCUMENTATION' : /(?:^|\/)(?:build|scripts)(?:\/|\.)|(?:^|\/)(?:vite|vitest|tsup|rollup|webpack|esbuild)\.config\./.test(file) ? 'BUILD_OR_TOOL_CANDIDATE' : 'RUNTIME_OR_UNCLASSIFIED_REQUIRES_REVIEW',
    role: capturedRole(file, bytes),
  })).sort((a, b) => compare(a.path, b.path))
  const contexts = new Map(inventory.map(row => [row.path, row.useContext]))
  const references = [...entrypointReferences(manifest, manifestEvidence), ...[...files].filter(([file]) => CODE.test(file)).flatMap(([file, bytes]) => scanReferences(file, bytes))]
    .map(row => ({ ...resolveReference(row, files), useContext: contexts.get(row.evidence.file) ?? 'MANIFEST_DECLARATION' }))
  const licenses = [...inventory.filter(row => LICENSE.test(row.path)).map(row => ({ ...row, scope: 'package' })), ...repositoryLicenseFiles]
  const locks = [...files].filter(([name]) => /(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|bun\.lockb?|pnpm-lock\.yaml|yarn\.lock)$/.test(name)).map(([name, bytes]) => {
    let entries = null, reason = 'LOCK_SYNTAX_OR_CORRESPONDENCE_NOT_PROVEN'
    if (/\.json$/.test(name)) {
      try { const lock = JSON.parse(bytes); entries = Object.entries(lock.packages ?? {}).filter(([p]) => p).map(([p, item]) => ({ path: p, version: item.version ?? null, integrity: item.integrity ?? null, resolved: item.resolved ?? null, license: item.license ?? null })); reason = 'PIN_CANDIDATES_ONLY_RANGE_AND_INSTALL_GRAPH_NOT_PROVEN' } catch {}
    }
    return { file: name, sha256: sha256(bytes), entries, status: 'UNRESOLVED_LOCK_CORRESPONDENCE', reason }
  })
  const blockers = ['STATIC_REFERENCE_EXTRACTION_NOT_PROVEN_EXHAUSTIVE', 'INDEPENDENT_IMPLEMENTATION_AND_LICENSE_APPLICABILITY_NOT_REVIEWED']
  if (!licenses.length) blockers.push('LICENSE_BYTES_NOT_CAPTURED')
  if (!COMMIT.test(provenance.commit ?? '') || provenance.commitVerification !== 'VERIFIED_CAPTURE_COMMIT') blockers.push('SOURCE_COMMIT_CORRESPONDENCE_NOT_VERIFIED')
  if (declarations.some(row => row.resolution.startsWith('UNRESOLVED'))) blockers.push('DEPENDENCY_VERSION_SPEC_NOT_LOCKED')
  if (references.some(row => row.resolution.startsWith('UNRESOLVED'))) blockers.push('SOURCE_REFERENCE_UNRESOLVED')
  if (inventory.some(row => /OPAQUE_|NATIVE_BINARY/.test(row.role))) blockers.push('OPAQUE_ASSET_DEPENDENCY_AND_LICENSE_REVIEW_REQUIRED')
  return { nodeId: digest({ name: manifest.name, version: manifest.version, provenance }), sourcePackage: manifest.name, version: manifest.version,
    provenance, metadataEvidence: metadataEvidence ?? null, manifestEvidence, manifestSha256: sha256(packageJson), inventory, inventoryDigest: digest(inventory),
    metadata: { license: manifest.license ?? null, engines: manifest.engines ?? {}, os: manifest.os ?? [], cpu: manifest.cpu ?? [], scripts: manifest.scripts ?? {}, peerDependenciesMeta: manifest.peerDependenciesMeta ?? {}, bundledDependencies: manifest.bundledDependencies ?? manifest.bundleDependencies ?? [] },
    declarations, references, licenses, lockCandidates: locks, blockers: sorted(blockers),
    sourceBytes: 'CAPTURE_BYTES_VERIFIED', dependencyClosure: 'UNRESOLVED', behavior: 'NOT_RUN', licenseApplicability: 'NOT_RUN', independentRewritePermission: 'NOT_RUN' }
}

export function verifyDependencyReport(stored, actual) {
  requireValue(actual?.schemaVersion === 1 && actual.admitted?.length > 0 && actual.discovery?.length > 0 && actual.native?.length > 0 && actual.edges?.length > 0, 'DEPENDENCY_AUDIT_EMPTY_DOMAIN')
  requireValue(actual.counts.admitted === actual.admitted.length && actual.counts.discoveryRecords === actual.discovery.length && actual.counts.nativeRecords === actual.native.length, 'DEPENDENCY_AUDIT_COUNT_MISMATCH')
  requireValue(actual.acceptance === 'NOT_RUN' && actual.admitted.every(row => row.behavior === 'NOT_RUN' && row.independentRewritePermission === 'NOT_RUN'), 'DEPENDENCY_AUDIT_INVALID_ACCEPTANCE_CLAIM')
  requireValue(canonical(stored) === canonical(actual), 'DEPENDENCY_AUDIT_RECOMPUTATION_MISMATCH')
  return { status: 'BYTES_AND_GRAPH_RECOMPUTED', sha256: digest(actual), acceptance: 'NOT_RUN' }
}

function fileEvidence(root, relative, kind) {
  const file = inside(root, relative), bytes = fs.readFileSync(file)
  return { root: kind, path: relative, bytes: bytes.length, sha256: sha256(bytes) }
}

function npmUrl(value) {
  const url = new URL(value)
  requireValue(url.protocol === 'https:' && url.hostname === 'registry.npmjs.org' && !url.username && !url.password && !url.port && !url.search && !url.hash, 'UNTRUSTED_NPM_ORIGIN')
  requireValue(!/%(?:2f|5c|2e|25)/i.test(url.pathname.replace(/^\/%40[^/]+%2F/i, '/scope/')), 'UNSAFE_NPM_URL')
  return url.href
}

export function verifyNpmCapture(metadataBytes, archiveBytes, expected) {
  const metadata = JSON.parse(metadataBytes)
  requireValue(EXACT.test(expected.version ?? '') && metadata.name === expected.name && metadata.version === expected.version, 'NPM_EXACT_IDENTITY_MISMATCH')
  requireValue(typeof metadata.dist?.integrity === 'string', 'NPM_INTEGRITY_MISSING')
  npmUrl(metadata.dist.tarball)
  verifyNpmIntegrity(archiveBytes, metadata.dist.integrity)
  if (expected.integrity) requireValue(metadata.dist.integrity === expected.integrity, 'NPM_LOCK_INTEGRITY_MISMATCH')
  const members = tarMembers(archiveBytes), manifestBytes = members.get('package/package.json')
  requireValue(manifestBytes, 'NPM_MANIFEST_MISSING')
  const manifest = JSON.parse(manifestBytes)
  requireValue(manifest.name === expected.name && manifest.version === expected.version, 'NPM_TARBALL_IDENTITY_MISMATCH')
  for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies']) requireValue(canonical(manifest[field] ?? {}) === canonical(metadata[field] ?? {}), `NPM_METADATA_ARCHIVE_${field.toUpperCase()}_MISMATCH`)
  requireValue(canonical(manifest.license ?? null) === canonical(metadata.license ?? null), 'NPM_METADATA_ARCHIVE_LICENSE_MISMATCH')
  requireValue([...members.keys()].every(name => name.startsWith('package/')), 'NPM_UNEXPECTED_ARCHIVE_ROOT')
  return { manifest, files: new Map([...members].map(([name, body]) => [name.slice(8), body])), metadata,
    archiveSha256: sha256(archiveBytes), metadataSha256: sha256(metadataBytes), integrity: metadata.dist.integrity }
}

// Bounded public captures live only in the explicitly authorized evidence domain.
// Cached raw bytes are rehashed and revalidated. No credentials or redirects.
export async function captureExactNpm(hostRoot, name, version, { fetcher = fetch, capture = false, budget = { requests: 0, bytes: 0 }, maxRequests = 100, maxTotalBytes = 96 * 1024 * 1024 } = {}) {
  requireValue(typeof name === 'string' && name.length <= 214 && /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i.test(name) && EXACT.test(version), 'EXACT_NPM_IDENTITY_REQUIRED')
  requireValue(Number.isSafeInteger(maxRequests) && maxRequests >= 0 && maxRequests <= 100 && Number.isSafeInteger(maxTotalBytes) && maxTotalBytes >= 0 && maxTotalBytes <= 96 * 1024 * 1024, 'INVALID_PUBLIC_CAPTURE_LIMIT')
  const directory = inside(hostRoot, `${EVIDENCE}/raw`), key = digest({ name, version }), indexPath = path.join(directory, `${key}.json`)
  const options = { fetcher, capture, budget, maxRequests, maxTotalBytes }
  let entry, metadataBytes, archiveBytes
  if (fs.existsSync(indexPath)) {
    entry = readJson(indexPath)
    requireValue(entry.name === name && entry.version === version && HASH.test(entry.metadata?.sha256 ?? '') && HASH.test(entry.archive?.sha256 ?? ''), 'CAPTURE_INDEX_IDENTITY_INVALID')
    metadataBytes = fs.readFileSync(inside(directory, `${entry.metadata.sha256}.json`))
    archiveBytes = fs.readFileSync(inside(directory, `${entry.archive.sha256}.tgz`))
    requireValue(sha256(metadataBytes) === entry.metadata.sha256 && metadataBytes.length === entry.metadata.bytes && sha256(archiveBytes) === entry.archive.sha256 && archiveBytes.length === entry.archive.bytes, 'CAPTURE_RAW_HASH_MISMATCH')
    requireValue(entry.metadata.url === `https://registry.npmjs.org/${encodeURIComponent(name)}/${encodeURIComponent(version)}`, 'CAPTURE_METADATA_URL_MISMATCH')
  } else {
    requireValue(capture, 'EXACT_NPM_BYTES_NOT_CAPTURED')
    async function download(url, limit) {
      requireValue(budget.requests < options.maxRequests && budget.bytes < options.maxTotalBytes, 'PUBLIC_CAPTURE_BUDGET_EXHAUSTED')
      budget.requests++
      const response = await options.fetcher(npmUrl(url), { redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(15000), headers: { accept: '*/*', 'user-agent': 'OFM-MARKET-01-static-dependency-research' } })
      requireValue(response.ok, `PUBLIC_CAPTURE_HTTP_${response.status}`)
      const reader = response.body.getReader(), chunks = []; let size = 0
      try {
        while (true) {
          const row = await reader.read(); if (row.done) break
          size += row.value.byteLength; budget.bytes += row.value.byteLength
          requireValue(size <= limit && budget.bytes <= options.maxTotalBytes, 'PUBLIC_CAPTURE_BYTE_LIMIT')
          chunks.push(row.value)
        }
      } catch (error) { await reader.cancel().catch(() => {}); throw error } finally { reader.releaseLock() }
      return Buffer.concat(chunks)
    }
    const metadataUrl = `https://registry.npmjs.org/${encodeURIComponent(name)}/${encodeURIComponent(version)}`
    metadataBytes = await download(metadataUrl, 2 * 1024 * 1024)
    const metadata = JSON.parse(metadataBytes)
    requireValue(metadata.name === name && metadata.version === version && metadata.dist?.integrity, 'NPM_METADATA_IDENTITY_MISMATCH')
    archiveBytes = await download(metadata.dist.tarball, 24 * 1024 * 1024)
    verifyNpmCapture(metadataBytes, archiveBytes, { name, version })
    entry = { name, version, metadata: { url: metadataUrl, bytes: metadataBytes.length, sha256: sha256(metadataBytes) }, archive: { url: metadata.dist.tarball, bytes: archiveBytes.length, sha256: sha256(archiveBytes), integrity: metadata.dist.integrity }, capturedAt: new Date().toISOString(), relationship: 'public research bytes; never executed; not product code' }
    fs.mkdirSync(directory, { recursive: true })
    for (const [file, bytes] of [[`${entry.metadata.sha256}.json`, metadataBytes], [`${entry.archive.sha256}.tgz`, archiveBytes]]) {
      const target = inside(directory, file)
      if (!fs.existsSync(target)) fs.writeFileSync(target, bytes, { flag: 'wx' })
      else requireValue(sha256(fs.readFileSync(target)) === sha256(bytes), 'CONTENT_ADDRESSED_CAPTURE_CHANGED')
    }
    writeJson(indexPath, entry)
  }
  const verified = verifyNpmCapture(metadataBytes, archiveBytes, { name, version })
  requireValue(npmUrl(entry.archive.url) === npmUrl(verified.metadata.dist.tarball) && entry.archive.integrity === verified.integrity, 'CAPTURE_ARCHIVE_URL_OR_INTEGRITY_MISMATCH')
  return { ...verified, entry, evidence: { root: 'host', path: `${EVIDENCE}/raw/${key}.json`, sha256: sha256(fs.readFileSync(indexPath)) } }
}

function loadAdmitted(hostRoot, extensionsRoot, plan) {
  const verified = verifySourceArchives(hostRoot, extensionsRoot, plan)
  requireValue(verified.packages.length > 0 && verified.unresolved === 0, 'ADMITTED_SOURCE_BYTES_NOT_ALL_VERIFIED')
  const root = inside(extensionsRoot, CATALOG), community = readJson(inside(root, 'community-source.lock.json')), external = readJson(inside(root, 'external-source.lock.json'))
  const communityBytes = fs.readFileSync(inside(hostRoot, community.reference.researchArchive)), shared = tarMembers(communityBytes)
  const rootPrefix = `plugins-${community.reference.commit}/`
  const repositoryLicenses = [...shared].filter(([name]) => name.startsWith(rootPrefix) && !name.slice(rootPrefix.length).includes('/') && LICENSE.test(name)).map(([name, bytes]) => ({ path: name, bytes: bytes.length, sha256: sha256(bytes), scope: 'repository-root', archiveSha256: sha256(communityBytes) }))
  return verified.packages.map(result => {
    const row = community.packages.find(r => r.sourcePackage === result.sourcePackage && r.taskId === result.taskId)
    let members, prefix, provenance, metadataEvidence, repositoryLicenseFiles = []
    if (row) {
      prefix = `${rootPrefix}${row.source.directory}`; members = shared
      verifyFileInventory(members, prefix, row.files)
      provenance = { type: 'git-directory', repository: row.source.repository, commit: row.source.commit, commitVerification: 'ARCHIVE_AT_DECLARED_COMMIT_NOT_GIT_OBJECT_VERIFIED', archive: { root: 'host', path: community.reference.researchArchive, sha256: sha256(communityBytes), bytes: communityBytes.length }, memberPrefix: prefix, directory: row.source.directory, treeSha256: row.source.sourceTreeSha256 }
      repositoryLicenseFiles = repositoryLicenses
      metadataEvidence = { root: 'extensions', path: `${CATALOG}/community-source.lock.json`, pointer: `/packages/${community.packages.indexOf(row)}`, sha256: sha256(fs.readFileSync(inside(root, 'community-source.lock.json'))) }
    } else {
      const source = external.packages.find(r => r.sourcePackage === result.sourcePackage && r.taskId === result.taskId)
      const archive = fs.readFileSync(inside(hostRoot, source.researchArchive)); verifyNpmIntegrity(archive, source.npmIntegrity); members = tarMembers(archive); prefix = 'package/'
      verifyFileInventory(members, '', source.files)
      provenance = { type: 'npm-archive', gitHeadClaim: source.gitHead ?? null, commitVerification: 'NOT_VERIFIED', integrity: source.npmIntegrity, memberPrefix: prefix, archive: { root: 'host', path: source.researchArchive, bytes: archive.length, sha256: sha256(archive) }, treeSha256: source.sourceTreeSha256 }
      metadataEvidence = { root: 'extensions', path: `${CATALOG}/external-source.lock.json`, pointer: `/packages/${external.packages.indexOf(source)}`, sha256: sha256(fs.readFileSync(inside(root, 'external-source.lock.json'))) }
    }
    const files = new Map([...members].filter(([name]) => name.startsWith(prefix)).map(([name, body]) => [name.slice(prefix.length), body]))
    return { packageId: result.packageId, taskId: result.taskId, ...inspectPackage({ manifest: JSON.parse(files.get('package.json')), files, provenance, metadataEvidence, repositoryLicenseFiles }) }
  })
}

export async function auditDependencyGraph(hostRoot, extensionsRoot, options = {}) {
  const plan = loadPlan(hostRoot), admitted = loadAdmitted(hostRoot, extensionsRoot, plan)
  const discoveryInputs = loadDiscoveryInputs(hostRoot, extensionsRoot), discoveryAnalysis = analyzeDiscovery(discoveryInputs)
  const allNodes = [...admitted], byExact = new Map(), queue = [], edges = []
  const budget = { requests: 0, bytes: 0 }, maxNodes = options.maxNodes ?? 48
  requireValue(Number.isSafeInteger(maxNodes) && maxNodes >= 1 && maxNodes <= 48, 'INVALID_DEPENDENCY_NODE_LIMIT')
  for (const node of admitted) {
    const key = `${node.sourcePackage}@${node.version}`
    byExact.set(key, [...(byExact.get(key) ?? []), node])
    queue.push({ node, depth: 0 })
  }
  const captured = new Map(), failed = new Map()
  for (let cursor = 0; cursor < queue.length; cursor++) {
    const { node, depth } = queue[cursor]
    for (const declaration of node.declarations) {
      const edge = { from: node.nodeId, depth: depth + 1, relation: 'declared-package-dependency', ...declaration, to: null, dependencyBytes: 'UNRESOLVED' }
      edges.push(edge)
      if (!EXACT.test(edge.spec)) { edge.blocker = 'SEMVER_RANGE_OR_NON_NPM_SPEC_NOT_LOCKED'; continue }
      const key = `${edge.name}@${edge.spec}`
      if (byExact.has(key)) {
        const matches = byExact.get(key)
        if (matches.length === 1) { edge.to = matches[0].nodeId; edge.dependencyBytes = 'CAPTURE_BYTES_VERIFIED'; continue }
        edge.blocker = 'AMBIGUOUS_CAPTURED_PACKAGE_IDENTITY'; continue
      }
      // Dev graphs are recorded, not implicitly executed or treated as runtime.
      // Capture their exact bytes only when explicitly selected by --include-build.
      if (edge.kind === 'devDependencies' && !options.includeBuild) { edge.blocker = 'BUILD_DEPENDENCY_BYTES_NOT_CAPTURED'; continue }
      if (captured.has(key)) { edge.to = captured.get(key).nodeId; edge.dependencyBytes = 'CAPTURE_BYTES_VERIFIED'; continue }
      if (failed.has(key)) { edge.blocker = failed.get(key); continue }
      if (captured.size >= maxNodes || depth >= 8) { edge.blocker = 'DEPENDENCY_CAPTURE_NODE_OR_DEPTH_BUDGET'; continue }
      try {
        const result = await captureExactNpm(hostRoot, edge.name, edge.spec, { ...options, budget })
        const dependency = inspectPackage({ manifest: result.manifest, files: result.files, metadataEvidence: { ...result.evidence, rawMetadata: result.entry.metadata },
          provenance: { type: 'npm-archive', version: edge.spec, memberPrefix: 'package/', integrity: result.integrity, gitHeadClaim: result.metadata.gitHead ?? null, commitVerification: 'NOT_VERIFIED', archive: { root: 'host', path: `${EVIDENCE}/raw/${result.archiveSha256}.tgz`, sha256: result.archiveSha256, bytes: result.entry.archive.bytes }, rawMetadata: { root: 'host', path: `${EVIDENCE}/raw/${result.metadataSha256}.json`, sha256: result.metadataSha256, bytes: result.entry.metadata.bytes, url: result.entry.metadata.url } } })
        captured.set(key, dependency); allNodes.push(dependency); queue.push({ node: dependency, depth: depth + 1 })
        edge.to = dependency.nodeId; edge.dependencyBytes = 'CAPTURE_BYTES_VERIFIED'
      } catch (error) { failed.set(key, error.message); edge.blocker = error.message }
    }
    for (const reference of node.references.filter(row => row.resolution === 'EXTERNAL_PACKAGE_REFERENCE')) {
      const declared = node.declarations.filter(row => row.name === reference.name)
      edges.push({ from: node.nodeId, depth: depth + 1, relation: 'source-package-reference', name: reference.name, specifier: reference.value, evidence: reference.evidence, declarationPointers: declared.map(row => row.evidence.pointer), dependencyBytes: 'UNRESOLVED', blocker: declared.length ? 'FOLLOW_DECLARATION_EDGE_WITH_CONDITIONAL_EXPORT_REVIEW' : 'UNDECLARED_OR_HOST_INJECTED_PACKAGE_VERSION_UNRESOLVED' })
    }
  }
  for (const node of allNodes) {
    const own = edges.filter(edge => edge.from === node.nodeId)
    if (own.some(edge => edge.dependencyBytes === 'UNRESOLVED')) node.blockers = sorted([...node.blockers, 'PACKAGE_DEPENDENCY_EDGE_UNRESOLVED'])
    node.edgeIds = own.map(edge => digest(edge))
  }
  const discovery = discoveryAnalysis.records.map(record => {
    const sources = discoveryInputs.manifests.filter(item => item.manifest.name === record.package && item.manifest.version === record.versionHint && record.manifestEvidence.some(e => e.sha256 === item.evidence.sha256))
    const declarations = sources.flatMap(({ manifest, evidence }) => dependencyDeclarations(manifest, evidence))
    const matches = admitted.filter(row => row.sourcePackage === record.package && row.version === record.versionHint && record.sourceCorrespondence.some(r => r.taskId === row.taskId && r.status === 'EXACT_SOURCE_IDENTITY_MATCH'))
    return { recordId: record.recordId, sourceIdentity: record.sourceIdentity, sourcePackage: record.package, version: record.versionHint, frozenDecision: record.frozenDecision,
      classification: record.classification, sourceIdentityStatus: record.sourceIdentityStatus, metadataEvidence: record.manifestEvidence, declarations, admittedByteCandidateNodeIds: matches.map(row => row.nodeId),
      dependencyClosure: 'UNRESOLVED', blockers: sorted(['DISCOVERY_SOURCE_ARCHIVE_AND_COMMIT_CHAIN_REQUIRED', 'DISCOVERY_TRANSITIVE_DEPENDENCIES_AND_LICENSE_BYTES_NOT_VERIFIED', ...record.unresolved]), behavior: 'NOT_RUN', independentRewritePermission: 'NOT_RUN' }
  })
  const native = ['builtin-20.json', 'native-accounts.json', 'native-presets.json', 'partners-map.json'].flatMap(map => {
    const value = plan.maps[map], rows = Array.isArray(value) ? value : value.packages ?? value.channels ?? []
    return rows.map((row, index) => ({ domain: map, index, identity: row, dependencyClosure: 'UNRESOLVED', blockers: ['NATIVE_IMPLEMENTATION_SOURCE_ASSET_AND_RUNTIME_CLOSURE_NOT_AUDITED'], behavior: 'NOT_RUN' }))
  })
  const retainedAssets = []
  for (const relative of ['vendor/channel-pack/qoder-auth-wasm.wasm', 'vendor/channel-pack/src/qoder-auth-wasm.wasm', 'vendor/channel-pack/src/qoder-wasm.ts', 'vendor/channel-pack/src/opencode.ts', 'vendor/channel-pack/src/opencode-auth.ts', 'vendor/channel-pack/src/opencode-product.ts', 'vendor/channel-pack/NOTICE.md', 'vendor/channel-pack/LICENSE',
    'src/o2a/assets/ofm-agent-context.txt', 'src/o2a/assets/ofm-tool-contracts.json', 'src/o2a/asset-source.js', 'src/o2a/official-prompt.js', 'src/o2a/official-tools.js', 'src/o2a/version.js', 'docs/opencode-assets.md', 'LICENSE']) {
    if (!fs.existsSync(inside(hostRoot, relative))) { retainedAssets.push({ path: relative, status: 'UNRESOLVED_MISSING_LOCAL_ASSET' }); continue }
    const evidence = fileEvidence(hostRoot, relative, 'host')
    retainedAssets.push({ ...evidence, status: 'LOCAL_BYTES_HASHED_NOT_UPSTREAM_PROVENANCE_VERIFIED', disposition: relative.endsWith('.wasm') ? 'RETAIN_REQUIRED_OPAQUE_QODER_ASSET_PENDING_PROVENANCE_AND_LICENSE_REVIEW' : relative.startsWith('src/o2a/assets/') ? 'RETAIN_EXPLICIT_OPENCODE_TEXT_OR_TOOL_ASSET_PENDING_SOURCE_AND_DERIVATION_REVIEW' : /NOTICE|LICENSE|opencode-assets\.md/.test(relative) ? 'RETAIN_PROVENANCE_AND_LICENSE_EVIDENCE' : 'STUDIED_IMPLEMENTATION_REQUIRES_INDEPENDENT_OFM_IMPLEMENTATION',
      references: CODE.test(relative) ? scanReferences(relative, fs.readFileSync(inside(hostRoot, relative))) : [], upstreamChain: 'DECLARED_IN_NOTICE_NOT_VERIFIED_AGAINST_UPSTREAM_COMMIT', licenseApplicability: 'NOT_RUN', behavior: 'NOT_RUN' })
  }
  const opencodeCache = '.build-cache/opencode-v2.2.3/manifest.json'
  if (fs.existsSync(inside(hostRoot, opencodeCache))) {
    const capturedManifest = readJson(inside(hostRoot, opencodeCache)), files = []
    requireValue(capturedManifest.repo === 'sst/opencode' && capturedManifest.tag === 'v2.2.3' && Object.keys(capturedManifest.files ?? {}).length > 0, 'OPENCODE_CACHE_IDENTITY_MISMATCH')
    for (const [member, declared] of Object.entries(capturedManifest.files)) {
      const relative = `.build-cache/opencode-v2.2.3/${member}`, bytes = fs.readFileSync(inside(hostRoot, relative))
      const gitBlob = crypto.createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex')
      requireValue(bytes.length === declared.size && gitBlob === declared.sha, 'OPENCODE_CACHE_GIT_BLOB_MISMATCH')
      files.push({ ...fileEvidence(hostRoot, relative, 'host'), gitBlobSha1: gitBlob, sourceMember: member })
    }
    const prompt = files.find(row => row.sourceMember === 'packages/core/src/session/runner/prompt/system.txt')
    const localPrompt = retainedAssets.find(row => row.path === 'src/o2a/assets/ofm-agent-context.txt')
    retainedAssets.push({ type: 'opencode-source-capture', repository: 'sst/opencode', tag: 'v2.2.3', commit: null, manifestEvidence: fileEvidence(hostRoot, opencodeCache, 'host'), files,
      promptBytesEqual: Boolean(prompt && localPrompt && prompt.sha256 === localPrompt.sha256), toolSchemaDerivation: 'NOT_REEXECUTED_OR_PROVEN', status: 'GIT_BLOB_BYTES_VERIFIED_TAG_TO_COMMIT_UNRESOLVED', blockers: ['IMMUTABLE_COMMIT_NOT_CAPTURED', 'TAG_TO_COMMIT_TO_TREE_CHAIN_NOT_VERIFIED', 'UPSTREAM_LICENSE_AT_EXACT_COMMIT_NOT_CAPTURED', 'GENERATED_TOOL_ASSET_DERIVATION_NOT_REVERIFIED'], behavior: 'NOT_RUN', licenseApplicability: 'NOT_RUN' })
  } else retainedAssets.push({ type: 'opencode-source-capture', status: 'UNRESOLVED_CAPTURE_MISSING', commit: null })
  const evidencePaths = ['sources.lock.json', 'community-source.lock.json', 'external-source.lock.json', 'package-metadata.lock.json', 'discovery-metadata.lock.json']
  const inputEvidence = [...evidencePaths.map(name => fileEvidence(extensionsRoot, `${CATALOG}/${name}`, 'extensions')), ...discoveryInputs.inputEvidence,
    ...['dependency-audit.mjs', 'source-audit.mjs', 'community-source.mjs', 'discovery.mjs', 'inventory.mjs', 'common.mjs', 'policy.mjs'].map(name => fileEvidence(hostRoot, `contracts/ofm-native/${name}`, 'host')), fileEvidence(extensionsRoot, 'sdk/sdk.lock.json', 'extensions')]
  const sdk = readJson(inside(extensionsRoot, 'sdk/sdk.lock.json'))
  requireValue(sdk.artifactDigest === '794fdeda3190d3a61f801585d835956bfc75cf9cfdfb1e6c0d049d10ed64a246', 'F01_SDK_BASELINE_CHANGED')
  const report = { schemaVersion: 1, controlPack: 'OFM-MARKET-01', purpose: 'real captured-byte static dependency research; no package code executed and no task acceptance asserted',
    scopeDigest: digest(plan.maps), sdkArtifactDigest: sdk.artifactDigest, inputEvidence, capture: { maxNodes, includeBuild: Boolean(options.includeBuild), capturedRawEvidence: [...captured.values()].map(row => row.metadataEvidence), failures: [...failed].map(([identity, reason]) => ({ identity, reason })) },
    proofContract: { verifiedStatus: 'DEPENDENCY_BYTES_VERIFIED', required: ['exact root source identity and independently verified immutable source correspondence', 'complete direct and transitive source/resource/runtime edges including platform/conditional/dynamic alternatives', 'every required archive, member, integrity, metadata and license byte captured and revalidated', 'no unresolved edge or unproven scan coverage'],
      extractor: 'LEXICAL_CANDIDATES_ONLY_NOT_A_PROOF_OF_NO_DEPENDENCIES', ranges: 'BLOCKING_WITHOUT_VERIFIED_EXACT_RESOLUTION', lockFiles: 'EVIDENCE_ONLY_NOT_INSTALL_GRAPH_PROOF', runtimeBuiltins: 'RECORDED_HOST_REQUIREMENTS_NOT_BEHAVIOR_VERIFICATION', behavior: 'NOT_RUN', licenseApplicability: 'NOT_RUN', independentRewritePermission: 'NOT_RUN' },
    counts: { admitted: admitted.length, admittedFiles: admitted.reduce((s, r) => s + r.inventory.length, 0), additionalCapturedNodes: captured.size, declarationEdges: edges.filter(e => e.relation === 'declared-package-dependency').length,
      declarationKinds: counts(edges.filter(e => e.relation === 'declared-package-dependency'), e => e.kind), dependencyByteOutcomes: counts(edges, e => e.dependencyBytes), discoveryRecords: discovery.length, nativeRecords: native.length,
      dependencyClosuresVerified: 0, blockingPackages: admitted.length, unresolvedDiscoveryRecords: discovery.length, unresolvedNativeRecords: native.length },
    admitted, additionalNodes: allNodes.slice(admitted.length), edges: edges.map(edge => ({ edgeId: digest(edge), ...edge })), discovery, native, retainedAssets,
    scopeBoundary: '137 admitted is a snapshot, never a delivery ceiling; discovery/native remain separate required domains; final rescan required', acceptance: 'NOT_RUN' }
  Object.defineProperty(report, 'run', { value: { requests: budget.requests, downloadedBytes: budget.bytes }, enumerable: false })
  return report
}

async function main() {
  const hostRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
  let extensionsRoot = path.resolve(hostRoot, '../ofm-extensions'), capture = false, includeBuild = false, verifyReport = false
  for (let i = 2; i < process.argv.length; i++) {
    if (process.argv[i] === '--extensions-root' && process.argv[i + 1]) extensionsRoot = path.resolve(process.argv[++i])
    else if (process.argv[i] === '--capture-public') capture = true
    else if (process.argv[i] === '--include-build') includeBuild = true
    else if (process.argv[i] === '--verify-report') verifyReport = true
    else throw new Error('usage: dependency-audit.mjs [--extensions-root PATH] [--capture-public] [--include-build] [--verify-report]')
  }
  requireValue(!(verifyReport && capture), 'REPORT_VERIFICATION_MUST_BE_OFFLINE')
  const report = await auditDependencyGraph(hostRoot, extensionsRoot, { capture, includeBuild })
  const output = inside(extensionsRoot, `${CATALOG}/dependency-audit.json`)
  const verification = verifyReport ? verifyDependencyReport(readJson(output), report) : null
  if (!verifyReport) writeJson(output, report)
  console.log(JSON.stringify({ output, reportSha256: sha256(fs.readFileSync(output)), verification, counts: report.counts, capture: report.capture, run: report.run, acceptance: report.acceptance }, null, 2))
  process.exitCode = report.counts.blockingPackages || report.counts.unresolvedDiscoveryRecords || report.counts.unresolvedNativeRecords ? 1 : 0
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try { await main() } catch (error) { console.error(JSON.stringify({ status: 'ERROR', reason: error.message })); process.exitCode = 1 }
}
