#!/usr/bin/env node
// Research only. Never imports or executes downloaded package code.
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { canonical, digest, inside, readJson, requireValue, sha256, writeJson } from './common.mjs'
import { excludedIdentity } from './policy.mjs'
import { tarMembers, verifyNpmIntegrity } from './community-source.mjs'

const CONTROL = '\u5de5\u7a0b\u63a7\u5236/OFM-MARKET-01'
const CATALOG = 'catalog/ofm-market-01'
const CAPTURES = `${CATALOG}/discovery-source-captures`
const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/
const HASH = /^[a-f0-9]{64}$/
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0
const sorted = values => [...new Set(values)].sort(compare)
const countBy = (rows, key) => Object.fromEntries(sorted(rows.map(key)).map(value => [value, rows.filter(row => key(row) === value).length]))
const pointedEvidence = (evidence, pointer) => evidence?.encoding === 'base64' ? { ...evidence, decodedPointer: pointer } : { ...evidence, pointer }

// A shared npm name, homepage or description never proves correspondence.
export function normalizeRepository(value) {
  let text = typeof value === 'object' && value ? value.url : value
  if (typeof text !== 'string') return null
  text = text.trim().replace(/^git\+/, '').replace(/^github:/i, '')
    .replace(/^git@github\.com:/i, '').replace(/^ssh:\/\/git@github\.com\//i, '')
  if (/^[\w.-]+\/[\w.-]+(?:\.git)?$/.test(text)) text = `https://github.com/${text}`
  let url
  try { url = new URL(text) } catch { return null }
  if (!['https:', 'http:', 'git:'].includes(url.protocol) || url.hostname.toLowerCase() !== 'github.com' || url.username || url.password || url.port) return null
  const parts = url.pathname.replace(/\/$/, '').replace(/\.git$/i, '').split('/').filter(Boolean)
  if (parts.length !== 2 || parts.some(part => !/^[\w.-]+$/.test(part)) || url.search || url.hash) return null
  return `github.com/${parts.join('/').toLowerCase()}`
}

export function sourceIdentity(row) {
  const repository = normalizeRepository(row.repo ?? row.repository)
  const version = row.versionHint ?? row.version
  return repository && typeof row.package === 'string' && EXACT_VERSION.test(version ?? '')
    ? `${repository}|${row.package}|${version}` : null
}

export function compareIdentity(record, candidate) {
  if (candidate.sourcePackage !== record.package) return 'DIFFERENT_PACKAGE'
  const expected = normalizeRepository(record.repo), actual = normalizeRepository(candidate.repository)
  if (!expected || !actual) return 'REPOSITORY_UNRESOLVED'
  if (expected !== actual) return 'SAME_NAME_DIFFERENT_REPOSITORY'
  if (!EXACT_VERSION.test(record.versionHint ?? '') || !EXACT_VERSION.test(candidate.version ?? '')) return 'VERSION_UNRESOLVED'
  return candidate.version === record.versionHint ? 'EXACT_SOURCE_IDENTITY_MATCH' : 'VERSION_DRIFT'
}

// Manifest declarations are not execution results. Ordinary exports and
// discovery.kind do not identify a provider or demonstrate behavior.
export function declaredContributions(manifest, evidence) {
  const rows = [], magpie = manifest?.magpie
  if (!magpie || typeof magpie !== 'object' || Array.isArray(magpie)) return rows
  for (const kind of ['page', 'agent', 'middleware', 'hooks']) {
    const declaration = magpie[kind]
    if (!declaration || !['string', 'object'].includes(typeof declaration)) continue
    rows.push({ kind, id: `${kind}:${manifest.name}`, declaration, identityBasis: 'MANIFEST_ENTRYPOINT', evidence: pointedEvidence(evidence, `/magpie/${kind}`) })
  }
  const providers = magpie.providers ?? magpie.provider
  const entries = Array.isArray(providers) ? providers.map((value, index) => [String(index), value])
    : providers && typeof providers === 'object' ? Object.entries(providers) : []
  for (const [key, value] of entries) {
    const id = typeof value === 'string' ? value : value?.id ?? value?.providerId ?? (!/^\d+$/.test(key) ? key : null)
    if (typeof id !== 'string' || !id) continue
    rows.push({ kind: 'provider', id, providerId: id, aliases: Array.isArray(value?.aliases) ? value.aliases.filter(item => typeof item === 'string') : [], declaration: value, identityBasis: 'MANIFEST_PROVIDER_ID', evidence: pointedEvidence(evidence, `/magpie/${magpie.providers ? 'providers' : 'provider'}/${key}`) })
  }
  return rows
}

export function filterDeclaredContributions(contributions, record) {
  const family = excludedIdentity(record.package) ?? excludedIdentity(record.repo)
  return contributions.map(row => {
    const explicit = row.kind === 'provider' || row.providerId !== undefined
    const denied = excludedIdentity({ id: row.providerId ?? row.id, aliases: row.aliases }) ?? (explicit ? null : family)
    return { ...row, disposition: denied ? 'EXCLUDED_FAMILY_IDENTITY' : 'REQUIRES_OFM_MAPPING', excludedIdentity: denied }
  })
}

export function analyzeDiscovery({ discovery, metadata = [], registry = [], candidates = [], manifests = [], sourceFacts = [], inputEvidence = [], captureIssues = [] }) {
  requireValue(Array.isArray(discovery) && discovery.length > 0, 'EMPTY_DISCOVERY')
  const ids = new Set(), metadataByKey = new Map(), groups = new Map()
  for (const row of discovery) {
    requireValue(typeof row.recordId === 'string' && row.recordId && !ids.has(row.recordId), 'DUPLICATE_OR_MISSING_RECORD_ID')
    requireValue(typeof row.package === 'string' && row.package && typeof row.repo === 'string' && row.repo, `INVALID_RECORD:${row.recordId}`)
    ids.add(row.recordId)
    const identity = sourceIdentity(row)
    if (identity) groups.set(identity, [...(groups.get(identity) ?? []), row.recordId])
  }
  for (const row of metadata) if (row.sourceKey) {
    requireValue(!metadataByKey.has(row.sourceKey), `DUPLICATE_METADATA_SOURCE_KEY:${row.sourceKey}`)
    metadataByKey.set(row.sourceKey, row)
  }
  const records = discovery.map((record, recordIndex) => {
    const identity = sourceIdentity(record), locked = metadataByKey.get(record.recordId), observations = []
    if (!locked) observations.push('METADATA_MISSING')
    else if (locked.sourcePackage !== record.package) observations.push('METADATA_PACKAGE_MISMATCH')
    else if (locked.status !== 'METADATA_LOCKED') observations.push(`METADATA_UNAVAILABLE:${locked.reason ?? locked.status}`)
    else observations.push(compareIdentity(record, locked))
    const possible = candidates.filter(row => row.sourcePackage === record.package)
    const recordFile = inputEvidence.find(item => item.path.endsWith('/inventories/discovery-map.json'))
    const component = (key, expected, actual, candidateEvidence, candidatePointer) => ({ expected, actual,
      expectedEvidence: recordFile ? { ...recordFile, pointer: `/${recordIndex}/${key}` } : null,
      actualEvidence: candidateEvidence ? { ...candidateEvidence, pointer: candidatePointer } : null,
      status: expected == null || actual == null ? 'UNRESOLVED' : expected === actual ? 'MATCH' : 'MISMATCH' })
    const correspondence = possible.map(row => ({ taskId: row.taskId ?? null, packageId: row.packageId ?? null, version: row.version ?? null, repository: normalizeRepository(row.repository), status: compareIdentity(record, row), evidence: row.evidence,
      components: {
        repository: component('repo', normalizeRepository(record.repo), normalizeRepository(row.repository), row.evidence, '/repository'),
        version: component('versionHint', record.versionHint ?? null, row.version ?? null, row.evidence, '/version'),
        commit: component('sourceCommit', record.sourceCommit ?? null, row.evidence?.commit ?? row.commit ?? null, row.commitEvidence ?? null, row.commitPointer ?? null),
      }, commitCorrespondence: record.sourceCommit && record.sourceCommit === (row.evidence?.commit ?? row.commit) ? 'MATCH_REQUIRES_REPOSITORY_ARCHIVE_PROOF' : 'NOT_VERIFIED',
    }))
    const exact = correspondence.filter(row => row.status === 'EXACT_SOURCE_IDENTITY_MATCH')
    const matching = manifests.filter(row => HASH.test(row.evidence?.sha256 ?? '') && row.manifest?.name === record.package && compareIdentity(record, { sourcePackage: row.manifest.name, version: row.manifest.version, repository: row.manifest.repository }) === 'EXACT_SOURCE_IDENTITY_MATCH')
    const facts = sourceFacts.filter(row => row.recordId === record.recordId && row.sourceIdentity === identity && HASH.test(row.evidence?.sha256 ?? ''))
    let contributions = [...matching.flatMap(row => declaredContributions(row.manifest, row.evidence)), ...facts.map(({ recordId, sourceIdentity, ...row }) => row)]
    for (const match of exact) {
      const entryIndex = registry.findIndex(row => row.sourcePackage === record.package && row.taskId === match.taskId && row.decision === 'IMPLEMENT')
      const entry = registry[entryIndex]
      const registryEvidence = inputEvidence.find(item => item.path.endsWith('/inventories/registry-map.json'))
      if (entry?.kind === 'provider') for (const [providerIndex, id] of (entry.providerIds ?? []).entries()) contributions.push({ kind: 'provider', id, providerId: id, identityBasis: 'REGISTRY_PROVIDER_ID_AND_EXACT_SOURCE_IDENTITY',
        evidence: registryEvidence ? { ...registryEvidence, pointer: `/${entryIndex}/providerIds/${providerIndex}` } : match.evidence,
        identityEvidence: match.components,
      })
    }
    const seen = new Set()
    contributions = filterDeclaredContributions(contributions.filter(row => {
      const key = canonical([row.kind, row.id, row.evidence]); if (seen.has(key)) return false; seen.add(key); return true
    }), record)
    const allowed = contributions.filter(row => row.disposition === 'REQUIRES_OFM_MAPPING')
    const denied = contributions.filter(row => row.disposition === 'EXCLUDED_FAMILY_IDENTITY')
    const family = excludedIdentity(record.package) ?? excludedIdentity(record.repo)
    const classification = allowed.length ? 'DECLARED_CONTRIBUTIONS_CONFIRMED' : denied.length || family ? 'EXCLUDED_FAMILY_IDENTITY' : 'UNRESOLVED'
    const gaps = []
    if (!matching.length && !exact.length && !family) gaps.push('EXACT_REPOSITORY_VERSION_SOURCE_REQUIRED')
    if (!contributions.length && !family) gaps.push('CONTRIBUTION_ENTRYPOINTS_NOT_CONFIRMED')
    if (!EXACT_VERSION.test(record.versionHint ?? '')) gaps.push('EXACT_VERSION_REQUIRED')
    if (correspondence.some(row => row.status === 'VERSION_DRIFT')) gaps.push('REGISTRY_VERSION_DRIFT_REVIEW')
    if (correspondence.some(row => row.status === 'SAME_NAME_DIFFERENT_REPOSITORY')) gaps.push('SAME_NAME_REPOSITORY_CORRESPONDENCE_REVIEW')
    if (contributions.length || !family) gaps.push('SOURCE_COMMIT_CORRESPONDENCE_REQUIRED', 'DEPENDENCY_CLOSURE_REQUIRED', 'CAPABILITY_AND_BEHAVIOR_VERIFICATION_REQUIRED')
    if (family && !contributions.length) gaps.push('DEDICATED_FAMILY_IDENTITY_ONLY_CONTRIBUTIONS_NOT_INSPECTED')
    return {
      recordId: record.recordId, package: record.package, repository: record.repo, normalizedRepository: normalizeRepository(record.repo), versionHint: record.versionHint ?? null, spec: record.spec ?? null,
      discoveryMetadataKind: record.metadataKind ?? '', metadataKindUsedAsBehaviorEvidence: false,
      sourceIdentity: identity, duplicateRecordIds: identity ? sorted(groups.get(identity).filter(id => id !== record.recordId)) : [],
      metadataObservations: observations, metadataSourceKey: locked?.sourceKey ?? null,
      sourceCorrespondence: correspondence, registryCoverage: exact.length ? 'EXACT_SOURCE_IDENTITY_MATCH' : possible.length ? 'NOT_EXACT' : 'NO_REGISTRY_PACKAGE',
      matchedRegistryTaskIds: sorted(exact.map(row => row.taskId).filter(Boolean)),
      classification, familyIdentity: family, frozenDecision: record.decision ?? null,
      frozenExclusionIdentityUnresolved: record.decision === 'EXCLUDED_FAMILY_IDENTITY' && !family && !denied.length,
      coverageStatus: 'NOT_VERIFIED', sourceIdentityStatus: 'REPOSITORY_VERSION_ONLY_COMMIT_CORRESPONDENCE_REQUIRED',
      contributions, contributionKinds: sorted(allowed.map(row => row.kind)),
      manifestEvidence: matching.map(row => row.evidence), unresolved: sorted(gaps),
      implementation: 'NOT_STARTED', behavior: 'NOT_RUN', closure: 'NOT_CLOSED',
    }
  })
  const confirmed = records.filter(row => row.classification === 'DECLARED_CONTRIBUTIONS_CONFIRMED')
  return {
    schemaVersion: 1, controlPack: 'OFM-MARKET-01', purpose: 'deterministic-source-research; not a production registry or behavioral acceptance', inputEvidence, captureIssues,
    rules: { allRecordsPreserved: true, packageNamesDoNotProveIdentity: true, exactRepositoryAndVersionRequired: true, npm404DoesNotProveInvalid: true, metadataKindIsNotBehaviorEvidence: true, exclusionsApplyPerContribution: true, metadataDeclarationsAreNotBehaviorVerification: true, noRuntimeCodeLoaded: true },
    counts: {
      discoveryRecords: records.length, distinctPackageNames: new Set(records.map(row => row.package)).size,
      metadataRows: metadata.length, metadataLocked: metadata.filter(row => row.status === 'METADATA_LOCKED').length,
      recordsWithExactRawManifest: records.filter(row => row.manifestEvidence.length).length,
      recordsWithExactRegistrySource: records.filter(row => row.registryCoverage === 'EXACT_SOURCE_IDENTITY_MATCH').length,
      classifications: countBy(records, row => row.classification),
      confirmedContributionKinds: Object.fromEntries(sorted(confirmed.flatMap(row => row.contributionKinds)).map(kind => [kind, confirmed.filter(row => row.contributionKinds.includes(kind)).length])),
      confirmedContributionRecords: confirmed.length, contributionDeclarations: records.reduce((sum, row) => sum + row.contributions.length, 0),
      excludedContributionDeclarations: records.reduce((sum, row) => sum + row.contributions.filter(item => item.disposition === 'EXCLUDED_FAMILY_IDENTITY').length, 0),
      exactDuplicateGroups: [...groups.values()].filter(ids => ids.length > 1).length,
      behaviorVerified: 0, closedRecords: 0, unresolvedRecords: records.filter(row => row.classification === 'UNRESOLVED').length,
    }, records, acceptance: { F00: 'NOT_PASS', D01: 'NOT_PASS', behavior: 'NOT_RUN', finalCandidate: 'NOT_RUN' },
  }
}

export function proposeDiscoveryTasks(analysis) {
  const tasks = [], groups = new Map()
  for (const row of analysis.records) {
    const collectionType = row.classification === 'EXCLUDED_FAMILY_IDENTITY' || row.frozenExclusionIdentityUnresolved ? 'EXCLUSION_IDENTITY_REVIEW' : 'SOURCE_COLLECTION'
    tasks.push({ id: `D01-COLLECT-${row.recordId}`, type: collectionType, status: 'PROPOSED_NOT_STARTED', recordIds: [row.recordId], dependsOn: ['F00'],
      exclusiveDomains: [`extensions:${CAPTURES}/records/${row.recordId}/**`],
      source: { repository: row.repository, package: row.package, exactVersion: row.versionHint, npmFailureIsNotDisposition: true },
      requiredEvidence: ['Freeze original repository commit and hashed manifest at exactly versionHint; retain missing evidence, never substitute latest.', 'Verify repository/commit/archive/npm integrity correspondence and dependency closure.', 'Read source entrypoints without executing them; identify every provider and mixed excluded identity.', 'Freeze models, auth, operations, pages, tools, hooks, middleware and agents; declarations are not tested behavior.'],
      unresolved: row.unresolved, sourceEvidence: row.manifestEvidence,
    })
    if (row.classification !== 'DECLARED_CONTRIBUTIONS_CONFIRMED') continue
    const key = row.sourceIdentity ?? digest(row.recordId)
    groups.set(key, [...(groups.get(key) ?? []), row])
  }
  for (const [identity, rows] of [...groups].sort(([a], [b]) => compare(a, b))) {
    const token = digest(identity).slice(0, 16), specId = `D01-SPEC-${token}`
    const existingRegistryTaskIds = sorted(rows.flatMap(row => row.matchedRegistryTaskIds))
    tasks.push({ id: specId, type: 'CAPABILITY_FREEZE', status: 'PROPOSED_NOT_STARTED', recordIds: rows.map(row => row.recordId), dependsOn: ['F00', ...rows.map(row => `D01-COLLECT-${row.recordId}`)],
      exclusiveDomains: [`extensions:${CATALOG}/discovery-capabilities/${token}.json`], sourceIdentity: identity, existingRegistryTaskIds,
      contributionKinds: sorted(rows.flatMap(row => row.contributionKinds)),
      requiredEvidence: ['Freeze every allowed contribution and its exclusions with source evidence.', 'Define actual requests, persistence, failure, cancellation, restart and migration oracles and credential/platform conditions.'], sourceEvidence: rows.flatMap(row => row.manifestEvidence),
    })
    tasks.push({ id: `D01-MAP-${token}`, type: existingRegistryTaskIds.length ? 'EXISTING_TASK_DELTA_REVIEW' : 'INDEPENDENT_IMPLEMENTATION', status: 'PROPOSED_NOT_STARTED', recordIds: rows.map(row => row.recordId), dependsOn: ['F01', 'F07', 'F12', specId],
      exclusiveDomains: [`extensions:packages/discovery-${token}/**`], sourceIdentity: identity, existingRegistryTaskIds,
      requiredEvidence: ['Register this exclusive domain before implementation; review exact overlap and map every contribution to the existing task or independent OFM implementation.', 'Implement and package all allowed contributions within this delivery.', 'Validate on F25 candidate host; same account/environment/model/request as successful Magpie control, with real behavior evidence and final F20/F22 rerun.'],
    })
  }
  tasks.push({ id: 'D01-RESCAN-ALL-SOURCES', type: 'FINAL_DISCOVERY_CLOSURE', status: 'PROPOSED_NOT_STARTED', recordIds: analysis.records.map(row => row.recordId), dependsOn: tasks.map(row => row.id),
    exclusiveDomains: [`extensions:${CATALOG}/discovery-final-rescan/**`],
    requiredEvidence: ['Rescan every source, pagination, installed runtime export and custom source; retain added/removed/changed records.', 'Keep every allowed contribution in this delivery; 56 channels and 618 snapshot records are not scope ceilings.', 'Freeze final candidate; require all required real behavior evidence and close the discovery delta. NOT_RUN is not PASS.'],
  })
  return { schemaVersion: 1, controlPack: 'OFM-MARKET-01', purpose: 'proposals-only; domains require integration registration; all targets belong to current delivery', analysisDigest: digest(analysis), counts: { tasks: tasks.length, types: countBy(tasks, row => row.type) }, tasks, acceptance: 'NOT_RUN' }
}

function inputFile(root, relative) {
  const file = inside(root, relative), bytes = fs.readFileSync(file)
  return { data: JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, '')), evidence: { root: relative.startsWith('catalog/') ? 'extensions' : 'host', path: relative, sha256: sha256(bytes) } }
}

export function loadDiscoveryInputs(hostRoot, extensionsRoot) {
  const inputs = {}, inputEvidence = []
  for (const [key, root, relative] of [
    ['discovery', hostRoot, `${CONTROL}/inventories/discovery-map.json`], ['registry', hostRoot, `${CONTROL}/inventories/registry-map.json`],
    ['metadata', extensionsRoot, `${CATALOG}/discovery-metadata.lock.json`], ['aggregate', extensionsRoot, `${CATALOG}/sources.lock.json`],
    ['community', extensionsRoot, `${CATALOG}/community-source.lock.json`], ['external', extensionsRoot, `${CATALOG}/external-source.lock.json`],
    ['npm', extensionsRoot, `${CATALOG}/package-metadata.lock.json`],
  ]) { const result = inputFile(root, relative); inputs[key] = result.data; inputEvidence.push(result.evidence) }
  const manifests = [], candidates = [], captureIssues = [], sourceFacts = []
  const archiveCache = new Map()
  function archive(relative, expectedHash, integrity) {
    const key = `${relative}|${expectedHash}|${integrity ?? ''}`
    if (archiveCache.has(key)) return archiveCache.get(key)
    const bytes = fs.readFileSync(inside(hostRoot, relative))
    requireValue(HASH.test(expectedHash ?? '') && sha256(bytes) === expectedHash, `ARCHIVE_HASH_MISMATCH:${relative}`)
    if (integrity) verifyNpmIntegrity(bytes, integrity)
    const members = tarMembers(bytes); archiveCache.set(key, members); return members
  }
  for (const row of inputs.community.packages) {
    const relative = inputs.community.reference.researchArchive
    const members = archive(relative, row.source.archiveSha256)
    const prefix = `plugins-${row.source.commit}/${row.source.directory}`
    const member = `${prefix}package.json`, bytes = members.get(member)
    requireValue(bytes, `COMMUNITY_MANIFEST_MISSING:${row.sourcePackage}`)
    const frozen = row.files.find(file => file.path === 'package.json')
    requireValue(frozen?.sha256 === sha256(bytes), `COMMUNITY_MANIFEST_HASH_MISMATCH:${row.sourcePackage}`)
    const manifest = JSON.parse(bytes)
    requireValue(manifest.name === row.sourcePackage && manifest.version === row.source.version, `COMMUNITY_IDENTITY_MISMATCH:${row.sourcePackage}`)
    const evidence = { root: 'host', path: relative, archiveSha256: row.source.archiveSha256, member, sha256: sha256(bytes), commit: row.source.commit }
    manifests.push({ manifest, evidence })
    candidates.push({ sourcePackage: row.sourcePackage, version: row.source.version, repository: manifest.repository, taskId: row.taskId, packageId: row.targetPackageId, evidence,
      commit: row.source.commit, commitEvidence: { ...inputEvidence.find(item => item.path.endsWith('/community-source.lock.json')) }, commitPointer: `/packages/${inputs.community.packages.indexOf(row)}/source/commit` })
  }
  for (const row of inputs.external.packages) {
    requireValue(row.status === 'ARCHIVE_VERIFIED', `EXTERNAL_ARCHIVE_NOT_VERIFIED:${row.sourcePackage}`)
    const members = archive(row.researchArchive, row.archiveSha256, row.npmIntegrity)
    const bytes = members.get('package/package.json'), frozen = row.files.find(file => file.path === 'package/package.json')
    requireValue(bytes && frozen?.sha256 === sha256(bytes), `EXTERNAL_MANIFEST_HASH_MISMATCH:${row.sourcePackage}`)
    const manifest = JSON.parse(bytes)
    requireValue(manifest.name === row.sourcePackage && manifest.version === row.version, `EXTERNAL_IDENTITY_MISMATCH:${row.sourcePackage}`)
    const evidence = { root: 'host', path: row.researchArchive, archiveSha256: row.archiveSha256, member: 'package/package.json', sha256: sha256(bytes), npmIntegrity: row.npmIntegrity }
    manifests.push({ manifest, evidence })
    candidates.push({ sourcePackage: row.sourcePackage, version: row.version, repository: manifest.repository, taskId: row.taskId, packageId: row.packageId, evidence })
  }
  // Do not infer aggregate repository identity when it is absent. Verified
  // archive manifests above supply it. Record any aggregate omission explicitly.
  for (const row of inputs.aggregate.packages) if (!candidates.some(item => item.sourcePackage === row.sourcePackage && item.version === row.version && item.taskId === row.taskId)) {
    candidates.push({ ...row, repository: row.repository ?? null, evidence: inputEvidence.find(item => item.path.endsWith('/sources.lock.json')) })
  }
  const indexPath = inside(extensionsRoot, `${CAPTURES}/index.json`)
  if (fs.existsSync(indexPath)) {
    const index = readJson(indexPath)
    inputEvidence.push({ root: 'extensions', path: `${CAPTURES}/index.json`, sha256: sha256(fs.readFileSync(indexPath)) })
    for (const row of index.results) {
      if (row.status !== 'CAPTURED') { captureIssues.push({ sourceKey: row.sourceKey, reason: row.reason }); continue }
      requireValue(typeof row.file === 'string' && /^npm-[a-f0-9]{64}\.json$/.test(row.file), 'UNSAFE_CAPTURE_PATH')
      const relative = `${CAPTURES}/${row.file}`, bytes = fs.readFileSync(inside(extensionsRoot, relative))
      requireValue(row.sha256 === sha256(bytes) && row.bytes === bytes.length, `CAPTURE_HASH_MISMATCH:${row.sourceKey}`)
      const manifest = JSON.parse(bytes)
      const lock = inputs.metadata.packages.find(item => item.sourceKey === row.sourceKey)
      requireValue(lock?.status === 'METADATA_LOCKED' && manifest.name === lock.sourcePackage && manifest.version === lock.version, `CAPTURE_IDENTITY_MISMATCH:${row.sourceKey}`)
      requireValue(manifest.dist?.integrity === lock.integrity && digest(manifest) === lock.metadataDigest, `CAPTURE_LOCK_MISMATCH:${row.sourceKey}`)
      manifests.push({ manifest, evidence: { root: 'extensions', path: relative, sha256: row.sha256, url: row.url, npmIntegrity: lock.integrity } })
    }
  }
  const repositoryCaptures = inside(extensionsRoot, `${CAPTURES}/records`)
  if (fs.existsSync(repositoryCaptures)) for (const directory of fs.readdirSync(repositoryCaptures).sort(compare)) {
    requireValue(/^DISC-[A-Za-z0-9-]+$/.test(directory), 'UNSAFE_RECORD_CAPTURE_DIRECTORY')
    const prefix = `${CAPTURES}/records/${directory}`, index = inputFile(extensionsRoot, `${prefix}/index.json`)
    inputEvidence.push(index.evidence)
    const row = index.data, record = inputs.discovery.find(item => item.recordId === row.recordId)
    requireValue(record && directory === row.recordId && /^[a-f0-9]{40}$/.test(row.commit) && normalizeRepository(record.repo) === normalizeRepository(row.repository), 'REPOSITORY_CAPTURE_IDENTITY_MISMATCH')
    function capturedFile(file, hash) {
      requireValue(/^[A-Za-z0-9-]+\.json$/.test(file), 'UNSAFE_RECORD_CAPTURE_FILE')
      const value = inputFile(extensionsRoot, `${prefix}/${file}`)
      requireValue(value.evidence.sha256 === hash, 'REPOSITORY_CAPTURE_HASH_MISMATCH')
      return value
    }
    const commit = capturedFile(row.commitEvidence.file, row.commitEvidence.sha256)
    requireValue(commit.data.sha === row.commit && row.commitEvidence.url === `https://api.github.com/repos/${row.repository}/commits/HEAD`, 'REPOSITORY_CAPTURE_COMMIT_MISMATCH')
    const contents = row.files.map(item => {
      const value = capturedFile(item.file, item.sha256)
      requireValue(value.data.encoding === 'base64' && typeof value.data.content === 'string' && value.data.path === item.sourcePath, 'REPOSITORY_CAPTURE_CONTENT_INVALID')
      requireValue(item.url === `https://api.github.com/repos/${row.repository}/contents/${item.sourcePath}?ref=${row.commit}`, 'REPOSITORY_CAPTURE_REF_MISMATCH')
      const bytes = Buffer.from(value.data.content, 'base64')
      const gitBlob = crypto.createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex')
      requireValue(sha256(bytes) === item.contentSha256 && gitBlob === item.gitBlobSha1 && gitBlob === value.data.sha, 'REPOSITORY_CAPTURE_GIT_BLOB_MISMATCH')
      return { sourcePath: item.sourcePath, bytes, evidence: { ...value.evidence, pointer: '/content', encoding: 'base64', contentSha256: item.contentSha256, gitBlobSha1: gitBlob, repository: row.repository, commit: row.commit, url: item.url, commitEvidence: commit.evidence } }
    })
    const packageFile = contents.find(item => item.sourcePath === 'package.json')
    requireValue(packageFile, 'REPOSITORY_CAPTURE_MANIFEST_MISSING')
    const manifest = JSON.parse(packageFile.bytes)
    requireValue(manifest.name === record.package && manifest.version === record.versionHint && normalizeRepository(manifest.repository) === normalizeRepository(record.repo), 'REPOSITORY_CAPTURE_MANIFEST_IDENTITY_MISMATCH')
    manifests.push({ manifest, evidence: packageFile.evidence })
    // Narrow source identity chains for the two aliases already excluded by
    // the frozen scope. These are executable references in hashed source,
    // not keyword matches in descriptions or README prose.
    for (const file of contents.filter(item => item.sourcePath !== 'package.json')) {
      const text = file.bytes.toString('utf8')
      if (manifest.name === 'magpie-wpt' && normalizeRepository(record.repo) === 'github.com/fenyan5312/magpie-wpt' && text.includes('const COMMUNITY = "@magpie-community/opencode-workbuddy-auth";') && text.includes('return mod.WorkBuddyAuthPlugin;')) {
        sourceFacts.push({ recordId: record.recordId, sourceIdentity: sourceIdentity(record), kind: 'provider-auth-extension', id: 'workbuddy', providerId: 'workbuddy', identityBasis: 'SOURCE_IMPORT_OF_WORKBUDDY_AUTH_FACTORY', evidence: { ...file.evidence, selectors: ['const COMMUNITY = "@magpie-community/opencode-workbuddy-auth";', 'return mod.WorkBuddyAuthPlugin;'] } })
      }
      if (manifest.name === 'magpie-xiaoyiwork-auth' && normalizeRepository(record.repo) === 'github.com/xuediner-source/magpie-xiaoyiwork-auth' && text.includes("const PROVIDER = 'xiaoyiwork'") && text.includes("https://oauth-login.cloud.huawei.com/oauth2/v3/authorize") && text.includes('provider: PROVIDER')) {
        sourceFacts.push({ recordId: record.recordId, sourceIdentity: sourceIdentity(record), kind: 'provider', id: 'xiaoyiwork', providerId: 'xiaoyiwork', aliases: ['huawei-cloud'], identityBasis: 'SOURCE_AUTH_PROVIDER_AND_HUAWEI_OAUTH_ENDPOINT', evidence: { ...file.evidence, selectors: ["const PROVIDER = 'xiaoyiwork'", 'provider: PROVIDER', 'https://oauth-login.cloud.huawei.com/oauth2/v3/authorize'] } })
      }
    }
  }
  return { discovery: inputs.discovery, metadata: inputs.metadata.packages, registry: inputs.registry, candidates, manifests, sourceFacts, inputEvidence, captureIssues }
}

// Finite, credential-free public JSON collection, with per-response and total
// limits. Existing valid captures are reused; metadata lock is never changed.
export async function captureDiscoveryMetadata(hostRoot, extensionsRoot, { fetcher = fetch, maxRequests = 160, maxResponseBytes = 2 * 1024 * 1024, maxTotalBytes = 24 * 1024 * 1024 } = {}) {
  requireValue(Number.isSafeInteger(maxRequests) && maxRequests >= 1 && maxRequests <= 200, 'INVALID_CAPTURE_REQUEST_LIMIT')
  const lock = readJson(inside(extensionsRoot, `${CATALOG}/discovery-metadata.lock.json`))
  const targets = lock.packages.filter(row => row.sourceKey?.startsWith('DISC-') && row.status === 'METADATA_LOCKED')
  const root = inside(extensionsRoot, CAPTURES), indexFile = path.join(root, 'index.json')
  const previous = fs.existsSync(indexFile) ? readJson(indexFile).results : []
  fs.mkdirSync(root, { recursive: true })
  const results = [], pending = [], seen = new Map()
  let requests = 0, totalBytes = 0
  for (const target of targets) {
    const cached = previous.find(row => row.sourceKey === target.sourceKey && row.status === 'CAPTURED')
    if (cached && /^npm-[a-f0-9]{64}\.json$/.test(cached.file ?? '') && fs.existsSync(path.join(root, cached.file))) {
      const bytes = fs.readFileSync(path.join(root, cached.file))
      if (sha256(bytes) === cached.sha256 && digest(JSON.parse(bytes)) === target.metadataDigest) { results.push(cached); continue }
    }
    pending.push(target)
  }
  for (const target of pending) {
    const url = `https://registry.npmjs.org/${encodeURIComponent(target.sourcePackage)}/${encodeURIComponent(target.version)}`
    const key = `${url}|${target.metadataDigest}`
    if (seen.has(key)) { results.push({ ...seen.get(key), sourceKey: target.sourceKey }); continue }
    if (requests >= maxRequests || totalBytes >= maxTotalBytes) { results.push({ sourceKey: target.sourceKey, status: 'NOT_CAPTURED', reason: 'CAPTURE_BUDGET_EXHAUSTED', url }); continue }
    requests++
    let result
    try {
      requireValue(EXACT_VERSION.test(target.version), 'EXACT_VERSION_REQUIRED')
      const response = await fetcher(url, { redirect: 'error', signal: AbortSignal.timeout(12000), headers: { accept: 'application/json', 'user-agent': 'OFM-MARKET-01-discovery-research' } })
      requireValue(response.ok, `HTTP_${response.status}`)
      const chunks = [], reader = response.body.getReader(); let size = 0
      try {
        while (true) {
          const next = await reader.read(); if (next.done) break
          size += next.value.byteLength; totalBytes += next.value.byteLength
          requireValue(size <= maxResponseBytes && totalBytes <= maxTotalBytes, 'CAPTURE_BYTE_BUDGET_EXCEEDED')
          chunks.push(next.value)
        }
      } catch (error) { await reader.cancel().catch(() => {}); throw error } finally { reader.releaseLock() }
      const bytes = Buffer.concat(chunks), manifest = JSON.parse(bytes)
      requireValue(manifest.name === target.sourcePackage && manifest.version === target.version && manifest.dist?.integrity === target.integrity && digest(manifest) === target.metadataDigest, 'RAW_METADATA_LOCK_MISMATCH')
      const hash = sha256(bytes), file = `npm-${hash}.json`
      if (!fs.existsSync(path.join(root, file))) fs.writeFileSync(path.join(root, file), bytes, { flag: 'wx' })
      result = { sourceKey: target.sourceKey, status: 'CAPTURED', file, sha256: hash, bytes: bytes.length, url }
    } catch (error) { result = { sourceKey: target.sourceKey, status: 'NOT_CAPTURED', reason: error.message, url } }
    seen.set(key, result); results.push(result)
    // A checkpoint makes interruption recoverable without repeating successes.
    writeJson(indexFile, { schemaVersion: 1, purpose: 'raw exact-version npm metadata; not behavior evidence', limits: { maxRequests, maxResponseBytes, maxTotalBytes }, results: [...results].sort((a, b) => compare(a.sourceKey, b.sourceKey)) })
  }
  const index = { schemaVersion: 1, purpose: 'raw exact-version npm metadata; not behavior evidence', limits: { maxRequests, maxResponseBytes, maxTotalBytes }, results: results.sort((a, b) => compare(a.sourceKey, b.sourceKey)) }
  writeJson(indexFile, index)
  return { requests, downloadedBytes: totalBytes, captured: results.filter(row => row.status === 'CAPTURED').length, unresolved: results.filter(row => row.status !== 'CAPTURED').length }
}

export function writeDiscoveryAnalysis(hostRoot, extensionsRoot) {
  const analysis = analyzeDiscovery(loadDiscoveryInputs(hostRoot, extensionsRoot)), tasks = proposeDiscoveryTasks(analysis)
  writeJson(inside(extensionsRoot, `${CATALOG}/discovery-analysis.json`), analysis)
  writeJson(inside(extensionsRoot, `${CATALOG}/discovery-tasks.proposed.json`), tasks)
  return { counts: analysis.counts, proposedTasks: tasks.counts, acceptance: analysis.acceptance, analysisDigest: digest(analysis) }
}

async function main() {
  const hostRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
  const flags = process.argv.slice(2)
  let extensionsRoot = path.resolve(hostRoot, '../ofm-extensions'), capture = false
  for (let index = 0; index < flags.length; index++) {
    if (flags[index] === '--extensions-root' && flags[index + 1]) extensionsRoot = path.resolve(flags[++index])
    else if (flags[index] === '--capture-public-metadata') capture = true
    else throw new Error('usage: node contracts/ofm-native/discovery.mjs [--extensions-root PATH] [--capture-public-metadata]')
  }
  if (capture) console.log(JSON.stringify({ capture: await captureDiscoveryMetadata(hostRoot, extensionsRoot) }))
  console.log(JSON.stringify(writeDiscoveryAnalysis(hostRoot, extensionsRoot), null, 2))
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try { await main() } catch (error) { console.error(JSON.stringify({ status: 'ERROR', error: error.message })); process.exitCode = 1 }
}
