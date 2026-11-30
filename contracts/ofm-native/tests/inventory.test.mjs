import test from 'node:test'
import './sources.test.mjs'
import './source-audit.test.mjs'
import './snapshot-diff.test.mjs'
import './discovery.test.mjs'
import './dependency-audit.test.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { canonical, digest, inside, sha256 } from '../common.mjs'
import { checkScopeSync, loadPlan, scopeDocument, unresolvedInventory, validateDag, validatePlan, validateDiscoveryDisposition, validatePlatformDisposition } from '../inventory.mjs'
import { assertIdentityAllowed, excludedIdentity, filterContributions } from '../policy.mjs'
import { checkEvidenceSet, generateCases, validateEvidenceRecord } from '../evidence.mjs'
import { listChecks, parseArgs, selectChecks } from '../selection.mjs'
import { runChecks, runNodeTests } from '../runner.mjs'

const hostRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')
const extensionsRoot = path.resolve(hostRoot, '../ofm-extensions')
const plan = loadPlan(hostRoot)
const defaults = { hostRoot, extensionsRoot }
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-f00-'))
function removeTemporary(directory) {
  const resolved = fs.realpathSync(directory)
  assert.equal(path.dirname(resolved).toLowerCase(), fs.realpathSync(os.tmpdir()).toLowerCase())
  assert.match(path.basename(resolved), /^ofm-(?:f00|outside)-/)
  fs.rmSync(resolved, { recursive: true, force: true })
}
test.after(() => removeTemporary(temporary))

test('frozen sources, every mapping, variant, task and reference digest agree', () => {
  const result = validatePlan(plan)
  assert.equal(result.counts.admitted, 137)
  assert.equal(result.counts.builtinPackages, 20)
  assert.equal(result.references.length, 6)
})
test('two repositories share exactly one scope snapshot and digest', () => {
  assert.equal(checkScopeSync(hostRoot, extensionsRoot, plan), digest(scopeDocument(plan)))
})
test('a disposition plus unrelated evidence cannot close a platform or duplicate discovery record', () => {
  const platform = { ...plan.maps['platform-matrix.json'].rows[0], decision: 'FROZEN_NOT_APPLICABLE', sourceEvidence: [{ path: 'unrelated.json', sha256: 'a'.repeat(64) }] }
  assert.throws(() => validatePlatformDisposition(platform, ['raccoon']), /no frozen support evidence/)
  const discovery = { ...plan.maps['discovery-map.json'][0], decision: 'DUPLICATE', sourceCommit: 'a'.repeat(40), taskId: null, sourceEvidence: platform.sourceEvidence }
  assert.throws(() => validateDiscoveryDisposition(discovery, plan, { packages: [] }), /target reference/)
  discovery.duplicateOf = { packageId: 'raccoon', taskId: 'C030' }
  assert.throws(() => validateDiscoveryDisposition(discovery, plan, { packages: [] }), /source package\/version\/commit/)
})
test('empty, cyclic, duplicate and dangling task graphs fail', () => {
  for (const tasks of [[], [{ id: 'a', dependsOn: ['a'] }], [{ id: 'a', dependsOn: ['b'] }], [{ id: 'a', dependsOn: [] }, { id: 'a', dependsOn: [] }]]) assert.throws(() => validateDag(tasks))
})
test('removing a provider variant cannot satisfy the source map', () => {
  const changed = structuredClone(plan)
  changed.maps['registry-map.json'].find(row => row.targetPackageId === 'autoclaw').providerIds.pop()
  assert.throws(() => validatePlan(changed), /variants/)
})
test('newly discovered task is enumerated, never truncated to 171', () => {
  const changed = structuredClone(plan)
  changed.maps['task-map.json'].push({ id: 'C057', selector: 'provider --package added-provider', dependsOn: ['F01'] })
  const checks = listChecks(changed, hostRoot, extensionsRoot)
  assert.equal(selectChecks(checks, { scope: 'provider', packageId: 'added-provider' })[0].taskId, 'C057')
})
test('unfrozen data stays in inventory blockers', () => {
  const emptyExtensions = path.join(temporary, 'empty-extensions')
  fs.mkdirSync(emptyExtensions)
  const issues = unresolvedInventory(plan, emptyExtensions)
  assert.equal(issues.filter(row => row.code === 'CAPABILITIES_NOT_FROZEN').length, plan.maps['registry-map.json'].filter(row => row.decision === 'IMPLEMENT').length)
  assert.equal(issues.filter(row => row.code === 'PLATFORM_NOT_FROZEN').length, 24)
  assert.ok(issues.some(row => row.identity === 'DISC-0001'))
})

for (const identity of ['WorkBuddy', 'WorkBuddy AI', 'workbuddy-ai', 'CodeBuddy', 'Huawei/MaaS', 'huaweicloud', 'huawei-maas', 'ModelArts', 'CodeArts', 'OfficeAce', 'AgentArts', '@magpie-community/opencode-workbuddy-auth', 'officeace-auth', 'magpie-wpt', 'github:fenyan5312/magpie-wpt', 'magpie-xiaoyiwork-auth', 'xiaoyiwork', 'https://github.com/xuediner-source/magpie-xiaoyiwork-auth.git']) {
  test(`denied identity ${identity} cannot return through any activation path`, () => {
    for (const action of ['catalog', 'search', 'install', 'enable', 'import', 'migrate', 'package']) assert.throws(() => assertIdentityAllowed(identity, action), /EXCLUDED_IDENTITY/)
    for (const action of ['disable', 'export', 'delete']) assert.doesNotThrow(() => assertIdentityAllowed(identity, action))
  })
}
test('migration chain and Unicode alias do not bypass exclusions', () => {
  assert.ok(excludedIdentity('legacy-name', { migrations: { 'legacy-name': ['other-name'], 'other-name': ['officeace-auth'] } }))
  assert.ok(excludedIdentity('ＷｏｒｋＢｕｄｄｙ'))
  assert.equal(excludedIdentity('a', { migrations: { a: ['b'], b: ['a'] } }), null)
})
test('mixed packages keep admitted functionality and similar names', () => {
  const result = filterContributions([{ id: 'hub-autoclaw', description: 'Import from WorkBuddy' }, { id: 'hub-codearts' }, { id: 'page-free-tokens' }])
  assert.deepEqual(result.allowed.map(row => row.id), ['hub-autoclaw', 'page-free-tokens'])
  assert.deepEqual(result.excluded.map(row => row.id), ['hub-codearts'])
  assert.equal(excludedIdentity('tencent-cloud'), null)
  assert.equal(filterContributions([{ id: 'hub-autoclaw', sourcePackage: 'mixed-workbuddy-and-autoclaw' }]).allowed.length, 1)
  assert.ok(excludedIdentity({ providerIds: ['workbuddy'] }))
  assert.ok(excludedIdentity('wbkit'))
})

test('selectors list actual files, dependencies, network, accounts and expected evidence', () => {
  const checks = listChecks(plan, hostRoot, extensionsRoot)
  assert.equal(checks.length, plan.maps['task-map.json'].length)
  assert.equal(checks.find(row => row.taskId === 'F00').scriptExists, true)
  const raccoon = selectChecks(checks, { scope: 'provider', packageId: 'raccoon' })[0]
  assert.equal(raccoon.scriptExists, fs.existsSync(path.join(extensionsRoot, raccoon.script)))
  assert.equal(raccoon.accounts, true)
  assert.equal(raccoon.status, raccoon.scriptExists ? 'IMPLEMENTED_CHECK' : 'NOT_IMPLEMENTED')
})
test('invalid/empty/ambiguous CLI selections fail', () => {
  for (const args of [[], ['--scope'], ['--made-up'], ['--scope', 'inventory', '--scope', 'contracts'], ['--all', '--package', 'raccoon'], ['--sync-scope', '--fixtures'], ['--list', '--scope', 'inventory']]) assert.throws(() => parseArgs(args, defaults))
  const checks = listChecks(plan, hostRoot, extensionsRoot)
  for (const selection of [{ scope: 'missing' }, { scope: 'provider', packageId: 'unknown' }, { scope: 'provider', packageId: '../raccoon' }, { scope: 'native-presets', kind: 'unknown' }]) assert.throws(() => selectChecks(checks, selection))
})
test('path traversal and outside symlink targets are rejected', () => {
  for (const file of ['../escape', 'a/../../escape', 'C:/escape', '/escape', 'a\\escape', 'a//b']) assert.throws(() => inside(temporary, file))
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-outside-'))
  try {
    fs.symlinkSync(outside, path.join(temporary, 'link'), 'junction')
    assert.throws(() => inside(temporary, 'link/evidence.json'), /symlink/)
  } finally { removeTemporary(outside) }
})

function matrix() {
  return { schemaVersion: 1, status: 'FROZEN', packageId: 'test-fixture', taskId: 'FIXTURE', source: { package: 'fixture-source', version: '1.0.0', commit: 'a'.repeat(40), sha256: 'b'.repeat(64) }, freshness: { id: 'fixture-hour-v1', maxAgeMs: 3600000, abaWindowMs: 900000 }, cases: [{ provider: 'fixture', region: 'global', authMethod: 'api-key', accountType: 'fixture-tier', model: 'fixture-model', operation: 'chat', capability: 'nonce', endpoint: 'POST /chat', entrypoint: 'standalone', platform: { os: 'windows', arch: 'x64' }, requirementId: 'R09', oracle: { kind: 'exact-json', expected: { nonce: 'fixture' } } }] }
}
function evidenceFixture() {
  const expected = generateCases(matrix())[0]
  const attachment = path.join(temporary, 'fixture-trace.json')
  fs.writeFileSync(attachment, '{"fixture":true}\n')
  const now = Date.now()
  const candidate = { candidateDigest: 'c'.repeat(64), scopeSha256: 'd'.repeat(64), referenceVersion: 'fixture-reference', referenceBinarySha256: 'e'.repeat(64) }
  const leg = (name, start) => ({ status: 'PASS', traceId: `fixture-${name}`, startedAt: new Date(now - 6000 + start).toISOString(), finishedAt: new Date(now - 5000 + start).toISOString() })
  const record = Object.fromEntries(['caseId', 'taskId', 'requirementId', 'sourcePackage', 'sourceVersion', 'sourceSha256', 'capabilityMatrixDigest', 'provider', 'region', 'authMethod', 'model', 'operation', 'capability', 'entrypoint'].map(key => [key, expected[key]]))
  Object.assign(record, candidate, { accountFingerprint: 'fixture-account-hash', environmentId: 'fixture-env', a1: leg('a1', 0), ofm: leg('ofm', 2000), a2: leg('a2', 4000), realUpstream: true, mocked: false, status: 'PASS', oracle: { ...expected.oracle, actual: expected.oracle.expected, passed: true }, recordedAt: new Date(now).toISOString(), evidence: [{ path: 'fixture-trace.json', sha256: sha256(fs.readFileSync(attachment)) }], freshnessPolicyId: expected.freshness.id })
  return { expected, candidate, record, now }
}
test('case identities include source, variant, auth, endpoint, operation and platform', () => {
  const first = matrix(), second = matrix()
  second.cases[0].endpoint = 'POST /image'
  assert.notEqual(generateCases(first)[0].caseId, generateCases(second)[0].caseId)
  for (const change of [m => m.cases = [], m => m.cases[0].model = 'TO_SPECIFY', m => m.source.version = '*', m => m.freshness.abaWindowMs = 900001, m => m.cases.push(m.cases[0]), m => m.cases[0].oracle.kind = 'unsupported']) {
    const invalid = matrix(); change(invalid); assert.throws(() => generateCases(invalid))
  }
  for (const version of ['1.x', '^1.0.0', 'latest', 'main', '<version>', 'n/a']) {
    const invalid = matrix(); invalid.source.version = version
    assert.throws(() => generateCases(invalid))
  }
  for (const change of [m => m.cases[0].provider = 'huawei-maas', m => m.cases[0].operation = 'anything']) {
    const invalid = matrix(); change(invalid); assert.throws(() => generateCases(invalid))
  }
})
test('evidence validator mechanism accepts a complete, linked fixture object only inside fixture tests', () => {
  const fixture = evidenceFixture()
  assert.equal(validateEvidenceRecord(fixture.record, fixture.expected, fixture.candidate, temporary, { now: fixture.now }), true)
})
test('missing, duplicate, unexpected and required NOT_RUN evidence cannot pass', () => {
  const f = evidenceFixture()
  assert.equal(checkEvidenceSet([f.expected], [], f.candidate, temporary).results[0].status, 'NOT_RUN')
  assert.throws(() => checkEvidenceSet([f.expected], [f.record, f.record], f.candidate, temporary), /duplicate/)
  assert.throws(() => checkEvidenceSet([f.expected], [{ ...f.record, caseId: 'other' }], f.candidate, temporary), /unexpected/)
})
test('forged oracle, stale/wrong candidate, repeated traces, invalid files and mock evidence fail', () => {
  for (const change of [r => r.mocked = true, r => r.realUpstream = false, r => r.status = 'NOT_RUN', r => r.status = 'N/A', r => r.candidateDigest = 'f'.repeat(64), r => r.a2.traceId = r.a1.traceId, r => r.a1.finishedAt = r.a1.startedAt.replace('T', 'X'), r => r.oracle.actual = null, r => r.oracle.actual = { nonce: 'wrong' }, r => r.evidence[0].sha256 = '0'.repeat(64), r => r.evidence[0].path = '../outside', r => r.recordedAt = '2000-01-01T00:00:00Z', r => delete r.freshnessPolicyId]) {
    const f = evidenceFixture(); change(f.record)
    assert.throws(() => validateEvidenceRecord(f.record, f.expected, f.candidate, temporary, { now: f.now }))
  }
  const old = evidenceFixture()
  for (const [i, key] of ['a1', 'ofm', 'a2'].entries()) Object.assign(old.record[key], { startedAt: `2000-01-01T00:00:0${i * 2}Z`, finishedAt: `2000-01-01T00:00:0${i * 2 + 1}Z` })
  assert.throws(() => validateEvidenceRecord(old.record, old.expected, old.candidate, temporary, { now: old.now }), /stale/)
})

test('native identities, source variants, excluded models and integration dependencies cannot disappear', () => {
  for (const change of [
    p => p.maps['native-presets.json'].find(row => row.id === 'bedrock').regions = [],
    p => p.maps['partners-map.json'].find(row => row.id === 'kimi').regions = [],
    p => p.maps['builtin-20.json'].packages[0].sourcePackage = 'wrong-package',
    p => p.maps['native-accounts.json'][0].id = 'huawei-maas',
    p => p.maps['models-catalog-map.json'].find(row => row.id === 'huawei-maas').decision = 'IMPLEMENT',
    p => p.maps['task-map.json'].find(row => row.id === 'F16').dependsOn = p.maps['task-map.json'].find(row => row.id === 'F16').dependsOn.filter(id => id !== 'N01'),
  ]) { const invalid = structuredClone(plan); change(invalid); assert.throws(() => validatePlan(invalid)) }
  const invalid = structuredClone(plan)
  invalid.maps['platform-matrix.json'].rows.forEach(row => row.decision = 'NA')
  Object.assign(invalid.maps['discovery-map.json'][0], { decision: 'EXCLUDED_FAMILY_IDENTITY', sourceCommitStatus: 'LOCKED' })
  const issues = unresolvedInventory(invalid, extensionsRoot)
  assert.equal(issues.filter(row => row.code === 'PLATFORM_NOT_FROZEN').length, 24)
  assert.ok(issues.some(row => row.identity === 'DISC-0001'))
})

test('runner rejects missing, empty, skipped, failed and hung suites and accepts a real nonempty suite', async () => {
  const variants = [
    ['empty', '', 'EMPTY_TEST_SET'],
    ['skip', "import test from 'node:test'; test.skip('required',()=>{})", 'REQUIRED_TEST_NOT_RUN'],
    ['fail', "import test from 'node:test'; test('failure',()=>{throw Error('fixture')})", 'TEST_FAILURE'],
    ['ok', "import test from 'node:test'; test('mechanism',()=>{})", null],
    ['hang', 'setInterval(()=>{},1000)', 'TEST_TIMEOUT'],
  ]
  for (const [id, source, reason] of variants) {
    const script = `${id}.test.mjs`
    fs.writeFileSync(path.join(temporary, script), source)
    const result = await runNodeTests({ taskId: id, cwd: temporary, script, scriptExists: true, runner: 'node:test', args: ['--test', '--test-reporter=tap', script] }, temporary, { timeoutMs: id === 'hang' ? 250 : 10000 })
    assert.equal(result.reason, reason, JSON.stringify(result))
    assert.equal(result.status, reason ? 'FAIL' : 'FIXTURE_PASS')
  }
  const missing = await runNodeTests({ taskId: 'missing', scriptExists: false }, temporary)
  assert.equal(missing.status, 'NOT_RUN')
})
test('runner supports explicit cancellation', async () => {
  const script = 'cancel.test.mjs'
  fs.writeFileSync(path.join(temporary, script), 'setInterval(()=>{},1000)')
  const controller = new AbortController()
  const promise = runNodeTests({ taskId: 'cancel', cwd: temporary, script, scriptExists: true, runner: 'node:test', args: ['--test', '--test-reporter=tap', script] }, temporary, { signal: controller.signal })
  controller.abort()
  assert.equal((await promise).reason, 'CANCELLED')
})
test('runner reclaims detached ignored unrefed descendants on successful completion', async () => {
  const script = 'descendants.test.mjs'
  fs.writeFileSync(path.join(temporary, script), "import test from 'node:test';import fs from 'node:fs';import {spawn} from 'node:child_process';test('descendant',()=>{const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{detached:true,stdio:'ignore',windowsHide:true});fs.writeFileSync('descendant.pid',String(child.pid));child.unref()})")
  const result = await runNodeTests({ taskId: 'descendants', cwd: temporary, script, scriptExists: true, runner: 'node:test', args: ['--test', '--test-reporter=tap', script] }, temporary, { timeoutMs: 15000 })
  assert.equal(result.status, 'FIXTURE_PASS', JSON.stringify(result))
  const pid = Number(fs.readFileSync(path.join(temporary, 'descendant.pid')))
  let alive = false
  try { process.kill(pid, 0); alive = true } catch {}
  if (alive) { try { process.kill(pid) } catch {} }
  assert.equal(alive, false, 'test runner left a detached process alive')
})
test('a fixture contract without real production execution never becomes a provider PASS', async () => {
  const root = path.join(temporary, 'fake-extensions')
  fs.mkdirSync(path.join(root, 'catalog/ofm-market-01'), { recursive: true })
  fs.mkdirSync(path.join(root, 'packages/raccoon/tests'), { recursive: true })
  fs.copyFileSync(path.join(extensionsRoot, 'catalog/ofm-market-01/scope.json'), path.join(root, 'catalog/ofm-market-01/scope.json'))
  fs.writeFileSync(path.join(root, 'packages/raccoon/tests/contract.test.mjs'), "import test from 'node:test';test('fixture only',()=>{})")
  const report = await runChecks({ hostRoot, extensionsRoot: root, scope: 'provider', packageId: 'raccoon', reportDir: path.join(temporary, 'reports'), fixturesOnly: false })
  assert.equal(report.status, 'FAIL')
  assert.ok(report.blockers.some(row => row.code === 'REQUIRED_EVIDENCE_NOT_RUN' || row.code === 'REAL_BEHAVIOR_RUNNER_NOT_IMPLEMENTED'))
})
import './capability-audit.test.mjs'
