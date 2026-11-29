import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { canonical, digest, inside, readJson, requireValue, sha256, writeJson } from './common.mjs'
import { loadPlan } from './inventory.mjs'
import { captureCommunityArchive, tarMembers, verifyNpmIntegrity } from './community-source.mjs'

export function fileInventory(members, prefix) {
  return [...members].filter(([name]) => name.startsWith(prefix)).map(([name, bytes]) => ({
    path: name.slice(prefix.length), size: bytes.length, sha256: sha256(bytes),
  })).sort((a, b) => a.path.localeCompare(b.path))
}

export function verifyFileInventory(members, prefix, declared) {
  const actual = fileInventory(members, prefix)
  requireValue(actual.length > 0 && Array.isArray(declared) && declared.length > 0, 'SOURCE_FILES_EMPTY')
  const expected = declared.map(({ path, size, sha256 }) => ({ path, size, sha256 })).sort((a, b) => a.path.localeCompare(b.path))
  requireValue(canonical(actual) === canonical(expected), 'SOURCE_FILE_INVENTORY_MISMATCH')
  return actual
}

export function compareSourceFiles(before, after) {
  const oldFiles = new Map(before.map(row => [row.path, row]))
  const newFiles = new Map(after.map(row => [row.path, row]))
  return {
    added: after.filter(row => !oldFiles.has(row.path)).map(row => row.path),
    removed: before.filter(row => !newFiles.has(row.path)).map(row => row.path),
    changed: after.filter(row => oldFiles.has(row.path) && oldFiles.get(row.path).sha256 !== row.sha256).map(row => row.path),
  }
}

function licenseEvidence(members, prefix, rootPrefix) {
  return [...members].filter(([name]) => (name.startsWith(prefix) || name.startsWith(rootPrefix) && !name.slice(rootPrefix.length).includes('/')) && /(?:^|\/)(?:licen[sc]e|notice|copying)(?:[.-][^/]*)?$/i.test(name))
    .map(([name, bytes]) => ({ path: name, bytes: bytes.length, sha256: sha256(bytes), scope: name.startsWith(prefix) ? 'package' : 'repository-root' }))
    .sort((a, b) => a.path.localeCompare(b.path))
}

function packageAt(members, sourcePackage) {
  const matches = []
  for (const [name, body] of members) {
    if (!/^[^/]+\/packages\/[^/]+\/package\.json$/.test(name)) continue
    const metadata = JSON.parse(body.toString('utf8'))
    if (metadata.name === sourcePackage) matches.push({ metadata, prefix: name.slice(0, -'package.json'.length) })
  }
  requireValue(matches.length <= 1, `DUPLICATE_SOURCE_PACKAGE_IDENTITY: ${sourcePackage}`)
  return matches[0]
}

// Re-read the actual research archives instead of trusting a status string in a
// lock. This proves captured bytes, not behavior, dependency closure or authorship.
export function verifySourceArchives(hostRoot, extensionsRoot, plan = loadPlan(hostRoot)) {
  const root = inside(extensionsRoot, 'catalog/ofm-market-01')
  const aggregate = readJson(inside(root, 'sources.lock.json'))
  const community = readJson(inside(root, 'community-source.lock.json'))
  const external = readJson(inside(root, 'external-source.lock.json'))
  const npm = readJson(inside(root, 'package-metadata.lock.json'))
  for (const lock of [aggregate, community, external, npm]) requireValue(lock.scopeDigest === digest(plan.maps), 'SOURCE_LOCK_SCOPE_MISMATCH')
  const archive = fs.readFileSync(inside(hostRoot, community.reference.researchArchive))
  requireValue(archive.length === community.reference.bytes && sha256(archive) === community.reference.sha256, 'COMMUNITY_ARCHIVE_BYTES_CHANGED')
  requireValue(community.reference.commit === plan.maps['summary.json'].pluginsCommit, 'COMMUNITY_COMMIT_MISMATCH')
  const communityMembers = tarMembers(archive)
  const rootPrefix = [...communityMembers.keys()][0].split('/')[0] + '/'
  requireValue(rootPrefix === `plugins-${community.reference.commit}/`, 'COMMUNITY_ARCHIVE_ROOT_MISMATCH')
  const results = []
  for (const target of plan.maps['registry-map.json'].filter(row => row.decision === 'IMPLEMENT')) {
    const identity = { packageId: target.targetPackageId, sourcePackage: target.sourcePackage, taskId: target.taskId }
    try {
      const selected = aggregate.packages.filter(row => row.packageId === identity.packageId && row.sourcePackage === identity.sourcePackage && row.taskId === identity.taskId)
      requireValue(selected.length === 1, 'SOURCE_LOCK_IDENTITY_MISMATCH')
      const source = selected[0]
      const found = packageAt(communityMembers, target.sourcePackage)
      let files, metadata, licenses, reference
      if (source.sourceType === 'pinned-community-git-directory') {
        requireValue(found, 'COMMUNITY_SOURCE_PACKAGE_MISSING')
        const lock = community.packages.find(row => row.sourcePackage === target.sourcePackage && row.targetPackageId === target.targetPackageId && row.taskId === target.taskId)
        requireValue(lock?.source.commit === community.reference.commit && lock.source.directory === found.prefix.slice(rootPrefix.length), 'COMMUNITY_SOURCE_MAPPING_MISMATCH')
        files = verifyFileInventory(communityMembers, found.prefix, lock.files)
        // Community's tree includes gitBlobSha1 too; bind to the full declared tree.
        requireValue(digest(lock.files) === lock.source.sourceTreeSha256 && source.sourceTreeSha256 === lock.source.sourceTreeSha256, 'COMMUNITY_TREE_DIGEST_MISMATCH')
        requireValue(source.archiveSha256 === sha256(archive) && source.commit === community.reference.commit && source.version === found.metadata.version, 'COMMUNITY_SOURCE_IDENTITY_MISMATCH')
        metadata = found.metadata
        licenses = licenseEvidence(communityMembers, found.prefix, rootPrefix)
        reference = { archiveSha256: sha256(archive), treeSha256: source.sourceTreeSha256, commit: source.commit, researchArchive: community.reference.researchArchive }
      } else {
        requireValue(!found && source.sourceType === 'npm-metadata', 'SOURCE_SELECTION_RULE_MISMATCH')
        const lock = external.packages.find(row => row.sourcePackage === target.sourcePackage && row.packageId === target.targetPackageId && row.taskId === target.taskId)
        const npmMetadata = npm.packages.find(row => row.sourcePackage === target.sourcePackage && row.version === source.version)
        requireValue(lock?.status === 'ARCHIVE_VERIFIED' && npmMetadata && lock.version === source.version && lock.npmIntegrity === npmMetadata.integrity && source.npmIntegrity === npmMetadata.integrity, 'NPM_SOURCE_MAPPING_MISMATCH')
        const bytes = fs.readFileSync(inside(hostRoot, lock.researchArchive))
        verifyNpmIntegrity(bytes, npmMetadata.integrity)
        requireValue(sha256(bytes) === lock.archiveSha256 && source.archiveSha256 === lock.archiveSha256, 'NPM_SOURCE_ARCHIVE_DIGEST_MISMATCH')
        const members = tarMembers(bytes)
        files = verifyFileInventory(members, '', lock.files)
        requireValue(digest(files) === lock.sourceTreeSha256 && source.sourceTreeSha256 === lock.sourceTreeSha256, 'NPM_SOURCE_TREE_DIGEST_MISMATCH')
        metadata = JSON.parse(members.get('package/package.json'))
        requireValue(metadata.name === target.sourcePackage && metadata.version === source.version, 'NPM_SOURCE_PACKAGE_IDENTITY_MISMATCH')
        licenses = licenseEvidence(members, 'package/', 'package/')
        reference = { archiveSha256: lock.archiveSha256, treeSha256: lock.sourceTreeSha256, npmIntegrity: lock.npmIntegrity, researchArchive: lock.researchArchive }
      }
      results.push({ ...identity, status: 'CAPTURE_BYTES_VERIFIED', sourceType: source.sourceType, version: metadata.version, reference, files: files.length,
        licenseDeclaration: metadata.license ?? null, licenseFiles: licenses, licenseReview: 'NOT_RUN', dependencyClosure: 'NOT_VERIFIED', behavior: 'NOT_RUN' })
    } catch (error) { results.push({ ...identity, status: 'NOT_VERIFIED', reason: error.message }) }
  }
  return { schemaVersion: 1, controlPack: 'OFM-MARKET-01', scopeDigest: digest(plan.maps), packages: results,
    verified: results.filter(row => row.status === 'CAPTURE_BYTES_VERIFIED').length, unresolved: results.filter(row => row.status !== 'CAPTURE_BYTES_VERIFIED').length,
    relationship: 'Public source was studied. This is not clean-room research and does not include source in the product.', acceptance: 'NOT_RUN' }
}

export async function reviewSourceRevision(hostRoot, extensionsRoot) {
  const plan = loadPlan(hostRoot), root = inside(extensionsRoot, 'catalog/ofm-market-01')
  const pointer = readJson(inside(root, 'source-captures/latest.json'))
  const scanBytes = fs.readFileSync(inside(root, `source-captures/${pointer.file}`))
  requireValue(sha256(scanBytes) === pointer.sha256, 'SOURCE_SCAN_CHANGED')
  const scan = JSON.parse(scanBytes), baselineCommit = plan.maps['summary.json'].pluginsCommit
  const before = await captureCommunityArchive(hostRoot, baselineCommit)
  const after = await captureCommunityArchive(hostRoot, scan.commit)
  const packages = []
  for (const target of plan.maps['registry-map.json'].filter(row => row.decision === 'IMPLEMENT')) {
    const old = packageAt(before.members, target.sourcePackage), current = packageAt(after.members, target.sourcePackage)
    const changes = compareSourceFiles(old ? fileInventory(before.members, old.prefix) : [], current ? fileInventory(after.members, current.prefix) : [])
    const status = !old ? 'EXTERNAL_SOURCE_NOT_COMPARED' : !current ? 'REMOVED_REQUIRES_REVIEW' : Object.values(changes).some(files => files.length) ? 'CHANGED_REQUIRES_CAPABILITY_REVIEW' : 'IDENTICAL_CAPTURED_SOURCE'
    packages.push({ sourcePackage: target.sourcePackage, packageId: target.targetPackageId, taskId: target.taskId, baselineVersion: old?.metadata.version ?? null, currentVersion: current?.metadata.version ?? null,
      baselineTreeSha256: old ? digest(fileInventory(before.members, old.prefix)) : null, currentTreeSha256: current ? digest(fileInventory(after.members, current.prefix)) : null, status, ...changes })
  }
  const document = { schemaVersion: 1, controlPack: 'OFM-MARKET-01', scopeDigest: digest(plan.maps), baseline: before.metadata, current: after.metadata,
    scan: { path: `source-captures/${pointer.file}`, sha256: pointer.sha256 }, packages, status: 'REVIEW_REQUIRED', behavior: 'NOT_RUN' }
  const target = inside(root, 'source-revision-review.json')
  writeJson(target, document)
  return { path: target, counts: Object.fromEntries([...new Set(packages.map(row => row.status))].map(status => [status, packages.filter(row => row.status === status).length])), acceptance: 'NOT_RUN' }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const hostRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
  const extensionsRoot = path.resolve(hostRoot, '../ofm-extensions')
  try {
    requireValue(process.argv.length === 3 && ['--verify-archives', '--review-revision'].includes(process.argv[2]), 'select --verify-archives or --review-revision')
    if (process.argv[2] === '--review-revision') console.log(JSON.stringify(await reviewSourceRevision(hostRoot, extensionsRoot), null, 2))
    else {
      const report = verifySourceArchives(hostRoot, extensionsRoot)
      const target = inside(extensionsRoot, 'catalog/ofm-market-01/source-byte-audit.json')
      writeJson(target, report)
      console.log(JSON.stringify({ path: target, verified: report.verified, unresolved: report.unresolved, acceptance: report.acceptance }, null, 2))
      process.exitCode = report.unresolved ? 1 : 0
    }
  } catch (error) { console.error(error.message); process.exitCode = 1 }
}
