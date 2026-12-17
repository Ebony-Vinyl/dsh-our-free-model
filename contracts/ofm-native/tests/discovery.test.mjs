import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { analyzeDiscovery, captureDiscoveryMetadata, compareIdentity, declaredContributions, filterDeclaredContributions, normalizeRepository, proposeDiscoveryTasks, sourceIdentity } from '../discovery.mjs'
import { digest, sha256 } from '../common.mjs'

const record = (id, overrides = {}) => ({ recordId: id, package: 'same-name', repo: 'owner/original', versionHint: '1.0.0', metadataKind: '', ...overrides })
const evidence = { root: 'fixture', path: 'manifest.json', sha256: 'a'.repeat(64) }
const manifest = (overrides = {}) => ({ name: 'same-name', version: '1.0.0', repository: 'git+https://github.com/owner/original.git', magpie: { page: { file: './page/index.html' } }, ...overrides })

test('repository normalization preserves identity and rejects nonrepository URLs', () => {
  for (const value of ['owner/Original', 'github:owner/Original', 'git@github.com:owner/Original.git', 'git+https://github.com/owner/Original.git', { url: 'https://github.com/owner/Original/' }]) {
    assert.equal(normalizeRepository(value), 'github.com/owner/original')
  }
  for (const value of ['https://github.com/owner/original/tree/main', 'https://github.com/owner/original?x=1', 'https://token@github.com/owner/original', 'https://gitlab.com/owner/original', null]) assert.equal(normalizeRepository(value), null)
})

test('same package and version at another repository cannot become covered or contribute', () => {
  const discovery = [record('DISC-A')]
  const candidate = { sourcePackage: 'same-name', repository: 'fork/fork', version: '1.0.0', taskId: 'C001' }
  assert.equal(compareIdentity(discovery[0], candidate), 'SAME_NAME_DIFFERENT_REPOSITORY')
  const analysis = analyzeDiscovery({ discovery, candidates: [candidate], manifests: [{ manifest: manifest({ repository: 'fork/fork' }), evidence }] })
  assert.equal(analysis.records[0].classification, 'UNRESOLVED')
  assert.equal(analysis.records[0].registryCoverage, 'NOT_EXACT')
  assert.equal(analysis.records[0].contributions.length, 0)
})

test('same repository at another version stays version drift, retaining original record', () => {
  const source = record('DISC-A'), other = { sourcePackage: source.package, repository: source.repo, version: '1.0.1', taskId: 'C001' }
  const result = analyzeDiscovery({ discovery: [source], candidates: [other], manifests: [{ manifest: manifest({ version: '1.0.1' }), evidence }] })
  assert.equal(result.records[0].sourceCorrespondence[0].status, 'VERSION_DRIFT')
  assert.equal(result.records[0].classification, 'UNRESOLVED')
  assert.equal(result.records[0].versionHint, '1.0.0')
})

test('mixed provider contributions filter each identity and keep allowed contribution', () => {
  const mixed = manifest({ name: 'magpie-workbuddy-mixed', magpie: { providers: [{ id: 'workbuddy' }, { id: 'modelarts' }, { id: 'qoder' }, { id: 'future-name', aliases: ['codebuddy'] }] } })
  const source = record('DISC-A', { package: mixed.name })
  const result = analyzeDiscovery({ discovery: [source], manifests: [{ manifest: mixed, evidence }] })
  assert.equal(result.records[0].classification, 'DECLARED_CONTRIBUTIONS_CONFIRMED')
  const rows = result.records[0].contributions
  assert.deepEqual(rows.filter(row => row.disposition === 'REQUIRES_OFM_MAPPING').map(row => row.id), ['qoder'])
  assert.equal(rows.filter(row => row.disposition === 'EXCLUDED_FAMILY_IDENTITY').length, 3)
  assert.equal(result.counts.behaviorVerified, 0)
})

test('description mentions never exclude a generic contribution', () => {
  const rows = filterDeclaredContributions(declaredContributions(manifest({ description: 'Integrates WorkBuddy and CodeBuddy and Qoder' }), evidence), record('DISC-A'))
  assert.equal(rows.length, 1)
  assert.equal(rows[0].disposition, 'REQUIRES_OFM_MAPPING')
})

test('alias source fact requires the exact record and repository-version identity', () => {
  const source = record('DISC-A', { package: 'alias-package', decision: 'EXCLUDED_FAMILY_IDENTITY' })
  const fact = { recordId: source.recordId, sourceIdentity: sourceIdentity(source), kind: 'provider', id: 'alias-provider', providerId: 'alias-provider', aliases: ['huawei-cloud'], evidence }
  const result = analyzeDiscovery({ discovery: [source, { ...source, recordId: 'DISC-B', repo: 'fork/source' }], sourceFacts: [fact] })
  assert.equal(result.records[0].classification, 'EXCLUDED_FAMILY_IDENTITY')
  assert.equal(result.records[0].frozenExclusionIdentityUnresolved, false)
  assert.equal(result.records[1].classification, 'UNRESOLVED')
  assert.equal(result.records[1].frozenExclusionIdentityUnresolved, true)
})

test('404, missing metadata and discovery kinds do not prove contributions or invalidity', () => {
  const discovery = [record('DISC-A', { metadataKind: 'provider' }), record('DISC-B', { repo: 'another/source', metadataKind: 'hooks' }), record('DISC-C', { versionHint: '' })]
  const result = analyzeDiscovery({ discovery, metadata: [{ sourceKey: 'DISC-A', sourcePackage: 'same-name', status: 'NOT_LOCKED', reason: 'HTTP_404' }] })
  assert.equal(result.records.length, 3)
  assert.ok(result.records.every(row => row.classification === 'UNRESOLVED' && row.behavior === 'NOT_RUN' && row.contributions.length === 0))
  assert.deepEqual(result.records[0].metadataObservations, ['METADATA_UNAVAILABLE:HTTP_404'])
  assert.ok(result.records[2].unresolved.includes('EXACT_VERSION_REQUIRED'))
})

test('exact registry provider mapping needs repository and version correspondence', () => {
  const registry = [{ sourcePackage: 'same-name', taskId: 'C001', decision: 'IMPLEMENT', kind: 'provider', providerIds: ['qoder', 'huawei-maas'] }]
  const candidate = { sourcePackage: 'same-name', repository: 'owner/original', version: '1.0.0', taskId: 'C001', evidence }
  const result = analyzeDiscovery({ discovery: [record('DISC-A')], registry, candidates: [candidate] })
  assert.equal(result.records[0].registryCoverage, 'EXACT_SOURCE_IDENTITY_MATCH')
  assert.deepEqual(result.records[0].matchedRegistryTaskIds, ['C001'])
  assert.equal(result.records[0].contributions.filter(row => row.disposition === 'REQUIRES_OFM_MAPPING').length, 1)
  assert.equal(result.records[0].behavior, 'NOT_RUN')
})

test('duplicates retain record IDs; same-name repos and versions stay separate', () => {
  const discovery = [record('DISC-A'), record('DISC-B'), record('DISC-C', { repo: 'fork/source' }), record('DISC-D', { versionHint: '2.0.0' })]
  const result = analyzeDiscovery({ discovery, manifests: [{ manifest: manifest(), evidence }] })
  assert.deepEqual(result.records.map(row => row.recordId), discovery.map(row => row.recordId))
  assert.deepEqual(result.records[0].duplicateRecordIds, ['DISC-B'])
  assert.deepEqual(result.records[1].duplicateRecordIds, ['DISC-A'])
  assert.deepEqual(result.records[2].duplicateRecordIds, [])
  assert.equal(result.counts.exactDuplicateGroups, 1)
  assert.notEqual(sourceIdentity(discovery[0]), sourceIdentity(discovery[2]))
  assert.notEqual(sourceIdentity(discovery[0]), sourceIdentity(discovery[3]))
  assert.throws(() => analyzeDiscovery({ discovery: [discovery[0], discovery[0]] }), /DUPLICATE_OR_MISSING_RECORD_ID/)
})

test('proposed task domains are exclusive and IDs stable with full record coverage', () => {
  const discovery = [record('DISC-A'), record('DISC-B', { repo: 'fork/source' }), record('DISC-C', { package: 'magpie-officeace' })]
  const analysis = analyzeDiscovery({ discovery, manifests: [{ manifest: manifest(), evidence }] })
  const proposal = proposeDiscoveryTasks(analysis)
  assert.deepEqual(proposal, proposeDiscoveryTasks(analysis))
  const domains = proposal.tasks.flatMap(row => row.exclusiveDomains)
  assert.equal(domains.length, new Set(domains).size)
  const ids = new Set(proposal.tasks.map(row => row.id))
  for (const task of proposal.tasks) for (const dep of task.dependsOn) assert.ok(ids.has(dep) || ['F00', 'F01', 'F07', 'F12'].includes(dep), dep)
  assert.ok(ids.has('D01-COLLECT-DISC-A') && ids.has('D01-COLLECT-DISC-B'))
  assert.equal(proposal.tasks.find(row => row.id === 'D01-COLLECT-DISC-C').type, 'EXCLUSION_IDENTITY_REVIEW')
  assert.deepEqual(proposal.tasks.find(row => row.id === 'D01-RESCAN-ALL-SOURCES').recordIds, discovery.map(row => row.recordId))
  assert.equal(analysis.acceptance.D01, 'NOT_PASS')
})

test('source correspondence records each component evidence and does not imply commit closure', () => {
  const discoveryEvidence = { root: 'host', path: 'control/inventories/discovery-map.json', sha256: 'b'.repeat(64) }
  const result = analyzeDiscovery({ discovery: [record('DISC-A')], inputEvidence: [discoveryEvidence],
    candidates: [{ sourcePackage: 'same-name', repository: 'owner/original', version: '1.0.0', taskId: 'C001', evidence }] })
  const row = result.records[0], components = row.sourceCorrespondence[0].components
  assert.equal(components.repository.expectedEvidence.pointer, '/0/repo')
  assert.equal(components.repository.actualEvidence.sha256, evidence.sha256)
  assert.equal(components.version.actualEvidence.pointer, '/version')
  assert.equal(components.commit.status, 'UNRESOLVED')
  assert.equal(row.sourceCorrespondence[0].commitCorrespondence, 'NOT_VERIFIED')
  assert.equal(row.coverageStatus, 'NOT_VERIFIED')
  assert.equal(row.closure, 'NOT_CLOSED')
})

test('capture limits downloads, hashes exact JSON and reuses evidence on restart', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-discovery-test-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const catalog = path.join(root, 'catalog/ofm-market-01'); fs.mkdirSync(catalog, { recursive: true })
  const raw = { ...manifest(), dist: { integrity: `sha512-${Buffer.alloc(64).toString('base64')}` } }
  const bytes = Buffer.from(JSON.stringify(raw)), makeLock = id => ({ sourceKey: id, sourcePackage: raw.name, status: 'METADATA_LOCKED', version: raw.version, metadataDigest: digest(raw), integrity: raw.dist.integrity })
  fs.writeFileSync(path.join(catalog, 'discovery-metadata.lock.json'), JSON.stringify({ packages: [makeLock('DISC-A'), { ...makeLock('DISC-B'), sourcePackage: 'other-name' }] }))
  let calls = 0
  const fetcher = async () => { calls++; return new Response(bytes, { status: 200 }) }
  const first = await captureDiscoveryMetadata(root, root, { fetcher, maxRequests: 1 })
  assert.equal(first.requests, 1); assert.equal(first.captured, 1); assert.equal(first.unresolved, 1)
  const index = JSON.parse(fs.readFileSync(path.join(catalog, 'discovery-source-captures/index.json')))
  const result = index.results.find(row => row.status === 'CAPTURED')
  assert.equal(result.sha256, sha256(bytes))
  assert.deepEqual(fs.readFileSync(path.join(catalog, 'discovery-source-captures', result.file)), bytes)
  const second = await captureDiscoveryMetadata(root, root, { fetcher, maxRequests: 1 })
  assert.equal(second.requests, 1); assert.equal(second.captured, 1)
  assert.equal(calls, 2)
  const rejected = JSON.parse(fs.readFileSync(path.join(catalog, 'discovery-source-captures/index.json'))).results.find(row => row.sourceKey === 'DISC-B')
  assert.equal(rejected.status, 'NOT_CAPTURED'); assert.equal(rejected.reason, 'RAW_METADATA_LOCK_MISMATCH')
})

test('capture cancels oversized responses and writes no raw file', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-discovery-test-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const catalog = path.join(root, 'catalog/ofm-market-01'); fs.mkdirSync(catalog, { recursive: true })
  fs.writeFileSync(path.join(catalog, 'discovery-metadata.lock.json'), JSON.stringify({ packages: [{ sourceKey: 'DISC-A', sourcePackage: 'fixture', status: 'METADATA_LOCKED', version: '1.0.0' }] }))
  const result = await captureDiscoveryMetadata(root, root, { maxRequests: 1, maxResponseBytes: 5, fetcher: async () => new Response('oversized response') })
  assert.equal(result.captured, 0)
  const files = fs.readdirSync(path.join(catalog, 'discovery-source-captures'))
  assert.deepEqual(files, ['index.json'])
})
