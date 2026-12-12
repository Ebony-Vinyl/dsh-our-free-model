import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { gunzipSync } from 'node:zlib'
import { digest, inside, requireValue, sha256, writeJson } from './common.mjs'
import { loadPlan } from './inventory.mjs'

export function verifyNpmIntegrity(bytes, integrity) {
  const entries = integrity.split(/\s+/).map(value => /^sha(256|384|512)-([A-Za-z0-9+/=]+)$/.exec(value)).filter(Boolean)
  requireValue(entries.length > 0, 'UNSUPPORTED_NPM_INTEGRITY')
  const strongest = Math.max(...entries.map(match => Number(match[1])))
  requireValue(entries.filter(match => Number(match[1]) === strongest).some(match => {
    const expected = Buffer.from(match[2], 'base64')
    const actual = crypto.createHash(`sha${strongest}`).update(bytes).digest()
    return expected.length === actual.length && crypto.timingSafeEqual(expected, actual)
  }), 'NPM_ARCHIVE_INTEGRITY_MISMATCH')
}

export async function verifyExternalSources(hostRoot, extensionsRoot, { fetcher = fetch } = {}) {
  const aggregatePath = inside(extensionsRoot, 'catalog/ofm-market-01/sources.lock.json')
  const aggregate = JSON.parse(fs.readFileSync(aggregatePath, 'utf8'))
  const npm = JSON.parse(fs.readFileSync(inside(extensionsRoot, 'catalog/ofm-market-01/package-metadata.lock.json'), 'utf8'))
  const results = []
  for (const row of aggregate.packages.filter(item => item.sourceType === 'npm-metadata')) {
    const metadata = npm.packages.find(item => item.sourcePackage === row.sourcePackage && item.version === row.version)
    try {
      requireValue(metadata, 'NPM_METADATA_MISSING')
      const url = new URL(metadata.tarball)
      requireValue(url.protocol === 'https:' && url.hostname === 'registry.npmjs.org' && !url.username && !url.password, 'NPM_ARCHIVE_ORIGIN_NOT_VERIFIED')
      const target = inside(hostRoot, `.verify/ofm-market-01/research/npm-${digest({ package: row.sourcePackage, version: row.version, integrity: metadata.integrity })}.tgz`)
      let archive
      if (fs.existsSync(target)) archive = fs.readFileSync(target)
      else {
        const response = await fetcher(url.href, { signal: AbortSignal.timeout(60000), redirect: 'error' })
        requireValue(response.ok, `NPM_ARCHIVE_HTTP_${response.status}`)
        let size = 0; const chunks = [], reader = response.body.getReader()
        try {
          while (true) {
            const next = await reader.read(); if (next.done) break
            size += next.value.byteLength
            requireValue(size <= 64 * 1024 * 1024, 'NPM_ARCHIVE_TOO_LARGE')
            chunks.push(next.value)
          }
        } catch (error) { await reader.cancel().catch(() => {}); throw error }
        finally { reader.releaseLock() }
        archive = Buffer.concat(chunks)
        verifyNpmIntegrity(archive, metadata.integrity)
        fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, archive, { flag: 'wx' })
      }
      verifyNpmIntegrity(archive, metadata.integrity)
      const members = tarMembers(archive)
      const packageJson = members.get('package/package.json')
      requireValue(packageJson, 'NPM_PACKAGE_JSON_MISSING')
      const actual = JSON.parse(packageJson)
      requireValue(actual.name === row.sourcePackage && actual.version === row.version, 'NPM_ARCHIVE_PACKAGE_IDENTITY_MISMATCH')
      const files = [...members].map(([name, bytes]) => ({ path: name, size: bytes.length, sha256: sha256(bytes) })).sort((a, b) => a.path.localeCompare(b.path))
      const source = { sourcePackage: row.sourcePackage, packageId: row.packageId, taskId: row.taskId, version: row.version, gitHead: metadata.gitHead, archiveSha256: sha256(archive), npmIntegrity: metadata.integrity, sourceTreeSha256: digest(files), researchArchive: path.relative(hostRoot, target).replaceAll('\\', '/'), files, metadata: { license: actual.license ?? metadata.license, dependencies: actual.dependencies ?? {}, optionalDependencies: actual.optionalDependencies ?? {}, peerDependencies: actual.peerDependencies ?? {}, main: actual.main ?? null, exports: actual.exports ?? null }, status: 'ARCHIVE_VERIFIED', sourceCommitVerification: 'NOT_RUN', behavior: 'NOT_RUN' }
      results.push(source)
      Object.assign(row, { archiveSha256: source.archiveSha256, sourceTreeSha256: source.sourceTreeSha256, status: metadata.gitHead ? 'SOURCE_LOCKED_COMMIT_UNVERIFIED' : 'SOURCE_COMMIT_NOT_LOCKED' })
    } catch (error) {
      row.status = 'SOURCE_ARCHIVE_VERIFICATION_FAILED'
      results.push({ sourcePackage: row.sourcePackage, packageId: row.packageId, status: 'NOT_VERIFIED', reason: error.message })
    }
  }
  const file = inside(extensionsRoot, 'catalog/ofm-market-01/external-source.lock.json')
  writeJson(file, { schemaVersion: 1, controlPack: 'OFM-MARKET-01', scopeDigest: aggregate.scopeDigest, relationship: 'studied-upstream-source; never executed or included in OFM runtime', packages: results, acceptance: 'NOT_RUN' })
  writeJson(aggregatePath, aggregate)
  return { path: file, archives: results.length, verified: results.filter(row => row.status === 'ARCHIVE_VERIFIED').length, unresolved: results.filter(row => row.status !== 'ARCHIVE_VERIFIED').length, commitVerification: 'NOT_RUN', dependencyClosure: 'NOT_RUN', acceptance: 'NOT_RUN' }
}

// Read TAR members in memory. No member is extracted or executed, and extended
// headers are not treated as executable entries. Package source stays in .verify.
export function tarMembers(archive) {
  const tar = gunzipSync(archive, { maxOutputLength: 256 * 1024 * 1024 })
  const members = new Map()
  let offset = 0
  let pax = {}, globalPax = {}, longName = null
  function parsePax(body) {
    const values = {}; let cursor = 0
    while (cursor < body.length) {
      const space = body.indexOf(32, cursor)
      requireValue(space > cursor, 'TAR_INVALID_PAX_HEADER')
      const length = Number(body.subarray(cursor, space).toString('ascii'))
      requireValue(Number.isSafeInteger(length) && length > space - cursor + 1 && cursor + length <= body.length, 'TAR_INVALID_PAX_LENGTH')
      const record = body.subarray(space + 1, cursor + length - 1).toString('utf8')
      const equals = record.indexOf('=')
      requireValue(equals > 0, 'TAR_INVALID_PAX_RECORD')
      values[record.slice(0, equals)] = record.slice(equals + 1)
      cursor += length
    }
    return values
  }
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512)
    if (header.every(byte => byte === 0)) break
    const text = (start, size) => header.subarray(start, start + size).toString('utf8').split('\0')[0]
    const storedChecksum = parseInt(text(148, 8).trim(), 8)
    const actualChecksum = header.reduce((sum, byte, index) => sum + (index >= 148 && index < 156 ? 32 : byte), 0)
    requireValue(storedChecksum === actualChecksum, 'TAR_CHECKSUM_MISMATCH')
    const size = parseInt(text(124, 12).trim() || '0', 8)
    requireValue(Number.isSafeInteger(size) && size >= 0 && size <= 64 * 1024 * 1024, 'TAR_MEMBER_SIZE_INVALID')
    const headerName = [text(345, 155), text(0, 100)].filter(Boolean).join('/')
    offset += 512
    requireValue(offset + size <= tar.length, 'TAR_TRUNCATED')
    const type = text(156, 1)
    const body = tar.subarray(offset, offset + size)
    const name = pax.path ?? longName ?? globalPax.path ?? headerName
    requireValue(!name.startsWith('/') && !name.includes('\\') && !name.split('/').some(part => part === '..'), 'TAR_UNSAFE_MEMBER')
    if (type === '0' || type === '') {
      requireValue(!members.has(name), 'TAR_DUPLICATE_MEMBER')
      members.set(name, body)
      pax = {}; longName = null
    } else if (type === 'x') pax = parsePax(body)
    else if (type === 'g') globalPax = { ...globalPax, ...parsePax(body) }
    else if (type === 'L') longName = body.toString('utf8').replace(/\0.*$/s, '').replace(/\n$/, '')
    else if (type !== '5') {
      throw new Error(`TAR_UNSUPPORTED_MEMBER_TYPE: ${type}`)
    }
    offset += Math.ceil(size / 512) * 512
  }
  requireValue(members.size > 0, 'EMPTY_TAR_ARCHIVE')
  return members
}

export async function captureCommunityArchive(hostRoot, commit, { fetcher = fetch } = {}) {
  requireValue(/^[a-f0-9]{40}$/.test(commit), 'community commit must be exact')
  const url = `https://codeload.github.com/magpie-community/plugins/tar.gz/${commit}`
  const target = inside(hostRoot, `.verify/ofm-market-01/research/community-${commit}.tgz`)
  let archive, capturedAt
  if (fs.existsSync(target)) {
    archive = fs.readFileSync(target); capturedAt = fs.statSync(target).mtime.toISOString()
  } else {
    const response = await fetcher(url, { signal: AbortSignal.timeout(120000), redirect: 'error', headers: { 'user-agent': 'OFM-MARKET-01-source-audit' } })
    requireValue(response.ok, `COMMUNITY_ARCHIVE_HTTP_${response.status}`)
    const chunks = []; let bytes = 0
    const reader = response.body.getReader()
    try {
      while (true) {
        const next = await reader.read(); if (next.done) break
        bytes += next.value.byteLength
        requireValue(bytes <= 128 * 1024 * 1024, 'COMMUNITY_ARCHIVE_TOO_LARGE')
        chunks.push(next.value)
      }
    } catch (error) { await reader.cancel().catch(() => {}); throw error }
    finally { reader.releaseLock() }
    archive = Buffer.concat(chunks); capturedAt = new Date().toISOString()
    tarMembers(archive)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, archive, { flag: 'wx' })
  }
  return { archive, members: tarMembers(archive), metadata: { url, commit, sha256: sha256(archive), bytes: archive.length, capturedAt, researchArchive: path.relative(hostRoot, target).replaceAll('\\', '/'), relationship: 'studied-upstream-source; not clean-room; not runtime code' } }
}

export async function freezeCommunity(hostRoot, extensionsRoot) {
  const plan = loadPlan(hostRoot)
  const commit = plan.maps['summary.json'].pluginsCommit
  const captured = await captureCommunityArchive(hostRoot, commit)
  const packages = []
  for (const [file, body] of captured.members) {
    if (!/^[^/]+\/packages\/[^/]+\/package\.json$/.test(file)) continue
    const metadata = JSON.parse(body.toString('utf8'))
    const target = plan.maps['registry-map.json'].find(row => row.sourcePackage === metadata.name && row.decision === 'IMPLEMENT')
    if (!target) continue
    const prefix = file.slice(0, -'package.json'.length)
    const files = [...captured.members].filter(([name]) => name.startsWith(prefix)).map(([name, bytes]) => ({ path: name.slice(prefix.length), size: bytes.length, sha256: sha256(bytes), gitBlobSha1: crypto.createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex') })).sort((a, b) => a.path.localeCompare(b.path))
    packages.push({
      sourcePackage: metadata.name, targetPackageId: target.targetPackageId, taskId: target.taskId,
      source: { type: 'git-directory', repository: 'https://github.com/magpie-community/plugins', commit, directory: prefix.split('/').slice(1).join('/'), version: metadata.version, sourceTreeSha256: digest(files), archiveSha256: captured.metadata.sha256 },
      metadata: { main: metadata.main ?? null, exports: metadata.exports ?? null, type: metadata.type ?? null, license: metadata.license ?? null, dependencies: metadata.dependencies ?? {}, optionalDependencies: metadata.optionalDependencies ?? {}, peerDependencies: metadata.peerDependencies ?? {}, scripts: metadata.scripts ?? {}, magpie: metadata.magpie ?? null },
      files, status: 'SOURCE_LOCKED', implementation: 'NOT_STARTED', capabilities: 'NOT_FROZEN', dependencyClosure: 'NOT_LOCKED',
    })
  }
  packages.sort((a, b) => a.sourcePackage.localeCompare(b.sourcePackage))
  const unresolved = plan.maps['registry-map.json'].filter(row => row.decision === 'IMPLEMENT' && row.communityMaintained && !packages.some(item => item.sourcePackage === row.sourcePackage)).map(row => ({ sourcePackage: row.sourcePackage, taskId: row.taskId, reason: 'NO_EXACT_PACKAGE_IDENTITY_IN_PINNED_COMMUNITY_ARCHIVE' }))
  const file = inside(extensionsRoot, 'catalog/ofm-market-01/community-source.lock.json')
  writeJson(file, { schemaVersion: 1, controlPack: 'OFM-MARKET-01', scopeDigest: digest(plan.maps), reference: captured.metadata, packages, unresolved, acceptance: 'NOT_RUN' })
  const npmFile = inside(extensionsRoot, 'catalog/ofm-market-01/package-metadata.lock.json')
  const npm = fs.existsSync(npmFile) ? JSON.parse(fs.readFileSync(npmFile, 'utf8')).packages : []
  const all = plan.maps['registry-map.json'].filter(row => row.decision === 'IMPLEMENT').map(row => {
    const community = packages.find(item => item.sourcePackage === row.sourcePackage)
    const metadata = npm.find(item => item.sourcePackage === row.sourcePackage && item.status === 'METADATA_LOCKED')
    return { sourcePackage: row.sourcePackage, packageId: row.targetPackageId, taskId: row.taskId, sourceType: community ? 'pinned-community-git-directory' : metadata ? 'npm-metadata' : 'UNRESOLVED', version: community?.source.version ?? metadata?.version ?? null, commit: community?.source.commit ?? metadata?.gitHead ?? null, sourceTreeSha256: community?.source.sourceTreeSha256 ?? null, archiveSha256: community?.source.archiveSha256 ?? null, npmIntegrity: metadata?.integrity ?? null, npmTarball: metadata?.tarball ?? null, dependencies: community?.metadata.dependencies ?? metadata?.dependencies ?? {}, status: community ? 'SOURCE_LOCKED' : metadata ? 'METADATA_LOCKED_ARCHIVE_NOT_VERIFIED' : 'NOT_LOCKED', capabilities: 'NOT_FROZEN', behavior: 'NOT_RUN' }
  })
  const aggregateFile = inside(extensionsRoot, 'catalog/ofm-market-01/sources.lock.json')
  writeJson(aggregateFile, { schemaVersion: 1, controlPack: 'OFM-MARKET-01', scopeDigest: digest(plan.maps), selectedSourceRule: 'exact identity in pinned community archive; otherwise public npm version metadata; archive/dependency verification remains mandatory', packages: all, acceptance: 'NOT_RUN' })
  return { path: file, aggregatePath: aggregateFile, sourcePackages: packages.length, externalCommunityPackages: unresolved.length, identified: all.filter(row => row.sourceType !== 'UNRESOLVED').length, archiveNotVerified: all.filter(row => row.status === 'METADATA_LOCKED_ARCHIVE_NOT_VERIFIED').length, dependencyClosuresVerified: 0, acceptance: 'NOT_RUN' }
}
