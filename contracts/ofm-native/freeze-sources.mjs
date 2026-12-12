#!/usr/bin/env node
// Read-only public research. Never imports or executes downloaded package code.
import fs from 'node:fs'
import path from 'node:path'
import { gzipSync } from 'node:zlib'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { canonical, digest, inside, readJson, requireValue, sha256, writeJson } from './common.mjs'
import { loadPlan } from './inventory.mjs'
import { captureCommunityArchive, freezeCommunity, verifyExternalSources } from './community-source.mjs'
import { compareSnapshotWithPlan } from './snapshot-diff.mjs'

export async function fetchPublicJson(url, { fetcher = fetch, timeoutMs = 30000, maxBytes = 32 * 1024 * 1024, signal } = {}) {
  const target = new URL(url)
  requireValue(target.protocol === 'https:' && !target.username && !target.password, 'public source must use credential-free HTTPS')
  const response = await fetcher(target.href, { signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs), headers: { 'user-agent': 'OFM-MARKET-01-source-audit', accept: 'application/json' }, redirect: 'error' })
  requireValue(response.ok, `HTTP_${response.status}`)
  const chunks = []
  let bytes = 0
  const reader = response.body.getReader()
  try {
    while (true) {
      const next = await reader.read()
      if (next.done) break
      bytes += next.value.byteLength
      requireValue(bytes <= maxBytes, 'PUBLIC_SOURCE_TOO_LARGE')
      chunks.push(next.value)
    }
  } catch (error) { await reader.cancel().catch(() => {}); throw error }
  finally { reader.releaseLock() }
  const body = Buffer.concat(chunks)
  const data = JSON.parse(body.toString('utf8'))
  return { data, body, capture: { url: target.href, fetchedAt: new Date().toISOString(), bytes, sha256: sha256(body), httpStatus: response.status, serverDate: response.headers.get('date'), etag: response.headers.get('etag') } }
}

export function npmLock(sourcePackage, result, selector) {
  const row = result.data
  requireValue(row.name === sourcePackage, 'NPM_PACKAGE_IDENTITY_MISMATCH')
  requireValue(typeof row.version === 'string' && /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(row.version), 'NPM_EXACT_VERSION_MISSING')
  requireValue(typeof row.dist?.integrity === 'string' && /^sha(?:256|384|512)-[A-Za-z0-9+/=]+$/.test(row.dist.integrity), 'NPM_INTEGRITY_MISSING')
  const tarball = new URL(row.dist.tarball)
  requireValue(tarball.protocol === 'https:' && !tarball.username && !tarball.password, 'NPM_TARBALL_URL_INVALID')
  return {
    sourcePackage, selectedBy: selector, version: row.version, gitHead: /^[a-f0-9]{40}$/.test(row.gitHead ?? '') ? row.gitHead : null,
    tarball: tarball.href, integrity: row.dist.integrity, shasum: row.dist.shasum ?? null,
    repository: row.repository ?? null, license: row.license ?? null,
    dependencies: row.dependencies ?? {}, optionalDependencies: row.optionalDependencies ?? {}, peerDependencies: row.peerDependencies ?? {},
    engines: row.engines ?? {}, entrypoints: { main: row.main ?? null, module: row.module ?? null, exports: row.exports ?? null, bin: row.bin ?? null },
    metadata: result.capture, metadataDigest: digest(row),
    status: 'METADATA_LOCKED', archiveVerification: 'NOT_RUN', dependencyClosure: 'NOT_LOCKED', sourceCommitVerification: 'NOT_RUN',
    note: 'Public metadata only; no code imported, no behavior or license compatibility claimed.',
  }
}

export async function freezePackages({ hostRoot, extensionsRoot, includeDiscovery = false, concurrency = 4, fetcher, signal }) {
  const plan = loadPlan(hostRoot)
  const admitted = plan.maps['registry-map.json'].filter(row => row.decision === 'IMPLEMENT')
  const sources = new Map(admitted.map(row => [`registry:${row.sourcePackage}`, { sourceKey: `registry:${row.sourcePackage}`, package: row.sourcePackage, selector: 'latest', taskIds: [row.taskId], from: ['registry'] }]))
  if (includeDiscovery) for (const row of plan.maps['discovery-map.json'].filter(row => !row.decision.startsWith('EXCLUDED'))) {
    // Equal npm names do not prove equal author repositories or versions.
    sources.set(row.recordId, { sourceKey: row.recordId, package: row.package, selector: row.versionHint || 'latest', taskIds: ['D01'], from: [row.recordId], expectedRepository: row.repo })
  }
  const root = inside(extensionsRoot, 'catalog/ofm-market-01')
  const file = path.join(root, includeDiscovery ? 'discovery-metadata.lock.json' : 'package-metadata.lock.json')
  const previous = fs.existsSync(file) ? readJson(file) : null
  const rows = [...sources.values()].sort((a, b) => a.sourceKey.localeCompare(b.sourceKey))
  let next = 0, completed = 0
  const results = new Array(rows.length)
  async function worker() {
    while (next < rows.length && !signal?.aborted) {
      const index = next++, source = rows[index]
      // Restart resumes only exact completed metadata, never converts previous failures into success.
      const cached = previous?.packages.find(row => row.sourcePackage === source.package && row.selectedBy === source.selector && row.status === 'METADATA_LOCKED' && (!includeDiscovery || row.sourceKey === source.sourceKey))
      if (cached) results[index] = cached
      else {
        const url = `https://registry.npmjs.org/${encodeURIComponent(source.package)}/${encodeURIComponent(source.selector)}`
        try {
          const result = await fetchPublicJson(url, { fetcher, signal, maxBytes: 8 * 1024 * 1024 })
          results[index] = { ...npmLock(source.package, result, source.selector), sourceKey: source.sourceKey, expectedRepository: source.expectedRepository ?? null, repositoryCorrespondence: source.expectedRepository ? 'NOT_VERIFIED' : 'NOT_APPLICABLE', taskIds: source.taskIds, from: source.from }
        } catch (error) { results[index] = { sourcePackage: source.package, sourceKey: source.sourceKey, expectedRepository: source.expectedRepository ?? null, selectedBy: source.selector, taskIds: source.taskIds, from: source.from, status: signal?.aborted ? 'CANCELLED' : 'NOT_LOCKED', reason: error.message, attemptedAt: new Date().toISOString(), url } }
      }
      completed++
      if (completed % 20 === 0) console.log(`Source metadata ${completed}/${rows.length}`)
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, rows.length) }, worker))
  for (let i = 0; i < rows.length; i++) if (!results[i]) results[i] = { sourcePackage: rows[i].package, sourceKey: rows[i].sourceKey, selectedBy: rows[i].selector, status: 'NOT_RUN', reason: 'CANCELLED_BEFORE_FETCH' }
  const document = { schemaVersion: 1, controlPack: 'OFM-MARKET-01', capturedAt: new Date().toISOString(), scopeDigest: digest(plan.maps), purpose: 'research-source-identities; not runtime implementations or acceptance', packages: results }
  writeJson(file, document)
  return { path: file, packages: results.length, locked: results.filter(row => row.status === 'METADATA_LOCKED').length, unresolved: results.filter(row => row.status !== 'METADATA_LOCKED').length, acceptance: 'NOT_RUN' }
}

export async function freezeSnapshots({ hostRoot, extensionsRoot, fetcher, signal }) {
  const root = inside(extensionsRoot, 'catalog/ofm-market-01/source-captures')
  fs.mkdirSync(root, { recursive: true })
  const plan = loadPlan(hostRoot)
  const github = await fetchPublicJson('https://api.github.com/repos/magpie-community/plugins/commits/main', { fetcher, signal })
  const commit = github.data.sha
  requireValue(/^[a-f0-9]{40}$/.test(commit), 'invalid upstream commit')
  const distGithub = await fetchPublicJson('https://api.github.com/repos/magpie-community/plugins/commits/dist', { fetcher, signal })
  const discoveryCommit = distGithub.data.sha
  requireValue(/^[a-f0-9]{40}$/.test(discoveryCommit), 'invalid discovery dist commit')
  const sources = [
    ['registry', `https://raw.githubusercontent.com/magpie-community/plugins/${commit}/registry.json`],
    ['discovery', `https://raw.githubusercontent.com/magpie-community/plugins/${discoveryCommit}/tagged.json`],
    ['stats', 'https://usemagpie.ai/api/plugins/stats'], ['partners', 'https://usemagpie.ai/api/partners'],
    ['models', 'https://models.dev/api.json'], ['official-stable', 'https://api.github.com/repos/yetone/magpie-releases/releases/latest'],
  ]
  const results = []
  const archiveCache = new Map()
  for (const [kind, url] of sources) {
    try {
      let result
      try { result = await fetchPublicJson(url, { fetcher, signal }) }
      catch (error) {
        if (!['registry', 'discovery'].includes(kind)) throw error
        // Explicit, content-addressed source transport recovery. No provider or
        // business fallback is involved; the exact Git commit remains fixed.
        const sourceCommit = kind === 'discovery' ? discoveryCommit : commit
        if (!archiveCache.has(sourceCommit)) archiveCache.set(sourceCommit, await captureCommunityArchive(hostRoot, sourceCommit, { fetcher }))
        const fallbackArchive = archiveCache.get(sourceCommit)
        const memberPath = [...fallbackArchive.members.keys()].find(name => name.split('/').slice(1).join('/') === (kind === 'registry' ? 'registry.json' : 'tagged.json'))
        requireValue(memberPath, `PINNED_${kind.toUpperCase()}_NOT_IN_ARCHIVE`)
        const body = fallbackArchive.members.get(memberPath)
        result = { data: JSON.parse(body), body, capture: { url, fetchedAt: fallbackArchive.metadata.capturedAt, bytes: body.length, sha256: sha256(body), httpStatus: 200, transportRecovery: { reason: error.message, archive: fallbackArchive.metadata, memberPath } } }
      }
      const stored = gzipSync(result.body, { level: 9 })
      const file = `${kind}-${result.capture.sha256}.json.gz`
      const target = path.join(root, file)
      if (!fs.existsSync(target)) fs.writeFileSync(target, stored, { flag: 'wx' })
      const row = { kind, ...result.capture, file, storedSha256: sha256(stored), storedBytes: stored.length, status: 'CAPTURED' }
      if (['registry', 'discovery', 'models', 'partners', 'stats'].includes(kind)) Object.assign(row, compareSnapshotWithPlan(plan, kind, result.data))
      if (kind === 'registry') row.reportedCount = result.data.plugins.length
      if (kind === 'discovery') row.reportedCount = result.data.plugins.length
      if (kind === 'models') row.reportedCount = Object.keys(result.data).length
      if (kind === 'official-stable') row.release = { tag: result.data.tag_name, id: result.data.id, prerelease: result.data.prerelease, draft: result.data.draft, assets: result.data.assets.map(asset => ({ id: asset.id, name: asset.name, size: asset.size, digest: asset.digest, url: asset.browser_download_url })) }
      results.push(row)
    } catch (error) { results.push({ kind, url, status: 'NOT_CAPTURED', reason: error.message }) }
  }
  const file = path.join(root, `scan-${new Date().toISOString().replace(/[:.]/g, '-')}.json`)
  writeJson(file, { schemaVersion: 1, controlPack: 'OFM-MARKET-01', commit, commitMetadata: github.capture, discoveryCommit, discoveryCommitMetadata: distGithub.capture, capturedAt: new Date().toISOString(), results, acceptance: 'NOT_RUN' })
  writeJson(path.join(root, 'latest.json'), { file: path.basename(file), sha256: sha256(fs.readFileSync(file)) })
  return { path: file, sources: results.length, captured: results.filter(row => row.status === 'CAPTURED').length, differences: results.filter(row => row.added?.length || row.removed?.length || row.changed?.length), acceptance: 'NOT_RUN' }
}

async function main() {
  const hostRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
  const options = { hostRoot, extensionsRoot: path.resolve(hostRoot, '../ofm-extensions') }
  const flags = process.argv.slice(2)
  requireValue(flags.length === 2 && flags[0] === '--mode' && ['snapshots', 'packages', 'discovery', 'community', 'external-archives'].includes(flags[1]), 'usage: node contracts/ofm-native/freeze-sources.mjs --mode snapshots|packages|discovery|community|external-archives')
  const result = flags[1] === 'external-archives' ? await verifyExternalSources(hostRoot, options.extensionsRoot) : flags[1] === 'community' ? await freezeCommunity(hostRoot, options.extensionsRoot) : flags[1] === 'snapshots' ? await freezeSnapshots(options) : await freezePackages({ ...options, includeDiscovery: flags[1] === 'discovery' })
  console.log(JSON.stringify(result, null, 2))
  if (result.unresolved || result.captured !== undefined && result.captured !== result.sources) process.exitCode = 1
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try { await main() } catch (error) { console.error(JSON.stringify({ status: 'FAIL', error: error.message })); process.exitCode = 1 }
}
