import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { canonical, digest, inside, readJson, sha256 } from '../common.mjs'
import { analyzeDiscovery, loadDiscoveryInputs, normalizeRepository, proposeDiscoveryTasks, sourceIdentity } from '../discovery.mjs'

const hostRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')
const extensionsRoot = path.resolve(process.env.OFM_EXTENSIONS_ROOT ?? path.join(hostRoot, '../ofm-extensions'))
const control = '\u5de5\u7a0b\u63a7\u5236/OFM-MARKET-01'
const catalog = 'catalog/ofm-market-01'
const hash = /^[a-f0-9]{64}$/
const commit = /^[a-f0-9]{40}$/
const classifications = new Set(['DECLARED_CONTRIBUTIONS_CONFIRMED', 'EXCLUDED_FAMILY_IDENTITY', 'UNRESOLVED'])
const idsOf = rows => rows.map(row => row.recordId)
const sample = rows => rows.slice(0, 8).map(row => row.recordId ?? row.id).join(', ')
const countBy = (rows, field) => rows.reduce((counts, row) => ({ ...counts, [row[field]]: (counts[row[field]] ?? 0) + 1 }), {})

// This check reads the actual frozen inputs and verifies captured bytes. It
// never fetches or executes third-party code, and never writes the datasets.
// Recomputing prevents a stored PASS or edited summary count from becoming
// behavior, source-correspondence or task-registration evidence.
let loaded
function snapshot() {
  if (loaded) return loaded
  const inputs = loadDiscoveryInputs(hostRoot, extensionsRoot)
  const analysis = analyzeDiscovery(inputs)
  const proposals = proposeDiscoveryTasks(analysis)
  loaded = {
    inputs, analysis, proposals,
    storedAnalysis: readJson(inside(extensionsRoot, `${catalog}/discovery-analysis.json`)),
    storedProposals: readJson(inside(extensionsRoot, `${catalog}/discovery-tasks.proposed.json`)),
    formalTasks: readJson(inside(hostRoot, `${control}/inventories/task-map.json`)),
  }
  return loaded
}

test('D01 data: preserve every discovery record and its exact source identity', { timeout: 90000 }, () => {
  const { inputs, analysis, storedAnalysis } = snapshot()
  // These are the frozen minimums, never a ceiling on newly discovered work.
  assert.ok(inputs.discovery.length >= 618, 'D01_FROZEN_DISCOVERY_RECORDS_REMOVED')
  assert.ok(new Set(inputs.discovery.map(row => row.package)).size >= 586, 'D01_FROZEN_PACKAGE_NAMES_REMOVED')
  assert.equal(new Set(idsOf(inputs.discovery)).size, inputs.discovery.length)
  assert.deepEqual(idsOf(analysis.records), idsOf(inputs.discovery))
  assert.deepEqual(idsOf(storedAnalysis.records), idsOf(inputs.discovery))
  assert.equal(analysis.counts.discoveryRecords, inputs.discovery.length)
  for (const [index, source] of inputs.discovery.entries()) {
    const row = analysis.records[index], stored = storedAnalysis.records[index]
    for (const actual of [row, stored]) {
      assert.equal(actual.package, source.package, source.recordId)
      assert.equal(actual.repository, source.repo, source.recordId)
      assert.equal(actual.normalizedRepository, normalizeRepository(source.repo), source.recordId)
      assert.equal(actual.versionHint, source.versionHint ?? null, source.recordId)
      assert.equal(actual.spec, source.spec ?? null, source.recordId)
      assert.equal(actual.sourceIdentity, sourceIdentity(source), source.recordId)
      assert.equal(actual.discoveryMetadataKind, source.metadataKind ?? '', source.recordId)
    }
  }
})

test('D01 data: recorded analysis agrees with reverified captured bytes and all derived fields', () => {
  const { analysis, storedAnalysis } = snapshot()
  assert.ok(analysis.inputEvidence.length >= 7)
  for (const evidence of analysis.inputEvidence) {
    assert.ok(['host', 'extensions'].includes(evidence.root), evidence.path)
    assert.match(evidence.sha256, hash, evidence.path)
    const root = evidence.root === 'host' ? hostRoot : extensionsRoot
    assert.equal(sha256(fs.readFileSync(inside(root, evidence.path))), evidence.sha256, evidence.path)
  }
  assert.deepEqual(analysis.captureIssues, [], 'D01_CAPTURE_ISSUES')
  const storedRecords = new Map(storedAnalysis.records.map(row => [row.recordId, row]))
  const recordDifferences = analysis.records.flatMap(row => {
    const stored = storedRecords.get(row.recordId)
    return !stored ? [`${row.recordId}:MISSING`] : Object.keys(row).filter(key => canonical(row[key]) !== canonical(stored[key])).map(key => `${row.recordId}.${key}`)
  })
  const sectionDifferences = Object.keys(analysis).filter(key => key !== 'records' && canonical(analysis[key]) !== canonical(storedAnalysis[key]))
  assert.equal(sectionDifferences.length + recordDifferences.length, 0,
    `D01_ANALYSIS_STALE_OR_TAMPERED: sections=${sectionDifferences.join(',') || 'none'}; records=${recordDifferences.join(',') || 'none'}`)
  assert.deepEqual(storedAnalysis.counts, analysis.counts)
  for (const row of analysis.records) assert.ok(classifications.has(row.classification), row.recordId)
})

test('D01 data: declarations and mixed exclusions stay separate from behavior evidence', () => {
  const { analysis } = snapshot()
  for (const enabled of Object.values(analysis.rules)) assert.equal(enabled, true)
  assert.deepEqual(analysis.counts.classifications, countBy(analysis.records, 'classification'))
  assert.equal(analysis.counts.behaviorVerified, analysis.records.filter(row => row.behavior === 'PASS').length)
  assert.equal(analysis.counts.closedRecords, analysis.records.filter(row => row.closure === 'CLOSED').length)
  for (const row of analysis.records) {
    assert.equal(row.metadataKindUsedAsBehaviorEvidence, false, row.recordId)
    const allowed = row.contributions.filter(item => item.disposition === 'REQUIRES_OFM_MAPPING')
    const denied = row.contributions.filter(item => item.disposition === 'EXCLUDED_FAMILY_IDENTITY')
    assert.equal(row.contributions.length, allowed.length + denied.length, row.recordId)
    const expected = allowed.length ? 'DECLARED_CONTRIBUTIONS_CONFIRMED'
      : denied.length || row.familyIdentity ? 'EXCLUDED_FAMILY_IDENTITY' : 'UNRESOLVED'
    assert.equal(row.classification, expected, row.recordId)
    assert.deepEqual(row.contributionKinds, [...new Set(allowed.map(item => item.kind))].sort(), row.recordId)
    for (const item of denied) assert.ok(item.excludedIdentity, `${row.recordId}/${item.id}`)
    for (const item of allowed) assert.equal(item.excludedIdentity, null, `${row.recordId}/${item.id}`)
  }
})

test('D01 data: all task proposals match the current analysis without becoming formal tasks', () => {
  const { analysis, proposals, storedProposals, formalTasks } = snapshot()
  assert.ok(proposals.tasks.length >= 747, 'D01_FROZEN_PROPOSALS_REMOVED')
  assert.equal(proposals.counts.tasks, proposals.tasks.length)
  assert.equal(proposals.analysisDigest, digest(analysis))
  assert.equal(storedProposals.analysisDigest, digest(analysis),
    `D01_PROPOSALS_ANALYSIS_STALE: stored=${storedProposals.analysisDigest}; current=${digest(analysis)}`)
  assert.equal(digest(storedProposals), digest(proposals), 'D01_PROPOSALS_STALE_OR_TAMPERED')
  assert.equal(proposals.acceptance, 'NOT_RUN')
  assert.deepEqual(proposals.counts.types, countBy(proposals.tasks, 'type'))
  const recordIds = new Set(idsOf(analysis.records)), proposalIds = new Set(proposals.tasks.map(row => row.id))
  const formalIds = new Set(formalTasks.map(row => row.id))
  assert.equal(proposalIds.size, proposals.tasks.length)
  assert.equal(formalIds.size, formalTasks.length)
  assert.ok(formalIds.has('D01'))
  for (const row of proposals.tasks) {
    assert.equal(row.status, 'PROPOSED_NOT_STARTED', row.id)
    assert.ok(row.recordIds.length > 0 && row.recordIds.every(id => recordIds.has(id)), row.id)
    assert.ok(row.dependsOn.length > 0 && row.dependsOn.every(id => formalIds.has(id) || proposalIds.has(id)), row.id)
    assert.ok(row.exclusiveDomains.length > 0 && row.exclusiveDomains.every(domain => domain.startsWith('extensions:')), row.id)
    assert.ok(row.requiredEvidence.length > 0 && row.requiredEvidence.every(value => typeof value === 'string' && value.length > 0), row.id)
    assert.equal(row.dependsOn.includes(row.id), false, row.id)
  }
})

test('D01 data: every record has collection work and every declared source has mapping work', () => {
  const { analysis, proposals } = snapshot()
  const tasks = new Map(proposals.tasks.map(row => [row.id, row]))
  for (const row of analysis.records) {
    const collection = tasks.get(`D01-COLLECT-${row.recordId}`)
    assert.ok(collection, row.recordId)
    assert.deepEqual(collection.recordIds, [row.recordId])
    assert.deepEqual(collection.source, { repository: row.repository, package: row.package, exactVersion: row.versionHint, npmFailureIsNotDisposition: true })
    assert.equal(collection.type, row.classification === 'EXCLUDED_FAMILY_IDENTITY' || row.frozenExclusionIdentityUnresolved ? 'EXCLUSION_IDENTITY_REVIEW' : 'SOURCE_COLLECTION')
    if (row.classification !== 'DECLARED_CONTRIBUTIONS_CONFIRMED') continue
    const spec = proposals.tasks.find(task => task.type === 'CAPABILITY_FREEZE' && task.recordIds.includes(row.recordId))
    const mapping = proposals.tasks.find(task => ['INDEPENDENT_IMPLEMENTATION', 'EXISTING_TASK_DELTA_REVIEW'].includes(task.type) && task.recordIds.includes(row.recordId))
    assert.ok(spec && mapping, row.recordId)
    assert.equal(spec.sourceIdentity, row.sourceIdentity, row.recordId)
    assert.equal(mapping.sourceIdentity, row.sourceIdentity, row.recordId)
    assert.ok(spec.dependsOn.includes(collection.id), row.recordId)
    assert.ok(mapping.dependsOn.includes(spec.id), row.recordId)
    for (const kind of row.contributionKinds) assert.ok(spec.contributionKinds.includes(kind), `${row.recordId}/${kind}`)
  }
  const finalRescan = tasks.get('D01-RESCAN-ALL-SOURCES')
  assert.ok(finalRescan)
  assert.equal(finalRescan.type, 'FINAL_DISCOVERY_CLOSURE')
  assert.deepEqual(finalRescan.recordIds, idsOf(analysis.records))
  assert.deepEqual(finalRescan.dependsOn, proposals.tasks.filter(row => row.id !== finalRescan.id).map(row => row.id))
})

test('D01 closure: no unresolved classification or uninspected excluded contribution remains', () => {
  const { analysis } = snapshot()
  const unresolved = analysis.records.filter(row => row.classification === 'UNRESOLVED')
  const uninspected = analysis.records.filter(row => row.frozenExclusionIdentityUnresolved || row.unresolved.includes('DEDICATED_FAMILY_IDENTITY_ONLY_CONTRIBUTIONS_NOT_INSPECTED'))
  assert.equal(unresolved.length + uninspected.length, 0,
    `D01_CLASSIFICATION_NOT_CLOSED: unresolved=${unresolved.length}; excludedContributionsNotInspected=${uninspected.length}; sample=${sample([...unresolved, ...uninspected])}`)
})

test('D01 closure: repository version commit correspondence and dependency closure are verified', () => {
  const { inputs, analysis } = snapshot()
  const byId = new Map(inputs.discovery.map(row => [row.recordId, row]))
  const unverifiedCommit = analysis.records.filter(row => {
    const frozen = byId.get(row.recordId)
    return !commit.test(frozen.sourceCommit ?? '') || frozen.sourceCommitStatus !== 'LOCKED'
      || row.sourceIdentityStatus === 'REPOSITORY_VERSION_ONLY_COMMIT_CORRESPONDENCE_REQUIRED'
      || row.unresolved.includes('SOURCE_COMMIT_CORRESPONDENCE_REQUIRED')
  })
  const dependencies = analysis.records.filter(row => row.unresolved.includes('DEPENDENCY_CLOSURE_REQUIRED'))
  const unverifiedRegistryCorrespondence = analysis.records.flatMap(row => row.sourceCorrespondence.filter(item => item.commitCorrespondence !== 'VERIFIED').map(item => ({ recordId: row.recordId, ...item })))
  assert.equal(unverifiedCommit.length + dependencies.length + unverifiedRegistryCorrespondence.length, 0,
    `D01_SOURCE_CORRESPONDENCE_NOT_CLOSED: recordsWithoutVerifiedCommit=${unverifiedCommit.length}; dependencyClosuresMissing=${dependencies.length}; registryCommitCorrespondencesUnverified=${unverifiedRegistryCorrespondence.length}; sample=${sample(unverifiedCommit)}`)
})

test('D01 closure: every proposal has an explicitly registered formal task and exclusive domain', () => {
  const { proposals, formalTasks } = snapshot()
  const formal = new Map(formalTasks.map(row => [row.id, row]))
  const unregistered = proposals.tasks.filter(row => !formal.has(row.id))
  assert.equal(unregistered.length, 0,
    `D01_PROPOSALS_NOT_REGISTERED: ${unregistered.length}/${proposals.tasks.length} remain PROPOSED_NOT_STARTED; D01 is an umbrella task, not registration of its proposals; sample=${sample(unregistered)}`)
  for (const proposal of proposals.tasks) {
    const task = formal.get(proposal.id)
    assert.deepEqual(task.dependsOn, proposal.dependsOn, proposal.id)
    assert.deepEqual(task.exclusiveDomains, proposal.exclusiveDomains, proposal.id)
    assert.ok(Array.isArray(task.plannedCommands) && task.plannedCommands.length > 0, proposal.id)
  }
})

test('D01 closure: every allowed or unresolved record has verified real behavior coverage', () => {
  const { analysis } = snapshot()
  const required = analysis.records.filter(row => row.classification !== 'EXCLUDED_FAMILY_IDENTITY')
  assert.ok(required.length > 0)
  const missing = required.filter(row => row.behavior !== 'PASS' || row.coverageStatus !== 'VERIFIED')
  // These fields come from source recomputation. A manifest declaration,
  // metadata.kind, fixture result or caller-supplied PASS cannot satisfy them.
  assert.equal(missing.length, 0,
    `D01_REAL_BEHAVIOR_NOT_VERIFIED: ${missing.length}/${required.length}; behaviorVerified=${analysis.counts.behaviorVerified}; declarations and fixtures are not real host/upstream evidence; sample=${sample(missing)}`)
})

test('D01 closure: all records and the final candidate are closed with no remaining evidence gap', () => {
  const { analysis } = snapshot()
  const missing = analysis.records.filter(row => row.closure !== 'CLOSED' || row.unresolved.length > 0)
  assert.equal(missing.length, 0,
    `D01_DISCOVERY_NOT_CLOSED: ${missing.length}/${analysis.records.length}; closedRecords=${analysis.counts.closedRecords}; finalCandidate=${analysis.acceptance.finalCandidate}; sample=${sample(missing)}`)
  assert.equal(analysis.counts.closedRecords, analysis.records.length)
  assert.equal(analysis.acceptance.D01, 'PASS')
  assert.equal(analysis.acceptance.finalCandidate, 'PASS')
})
