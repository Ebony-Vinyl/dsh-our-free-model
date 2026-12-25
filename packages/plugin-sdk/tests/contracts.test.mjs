import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import {
  normalizeManifestV3, classifyManifest, negotiateManifest, toLegacyViewV3, validateContract,
  validateSchema, accountKey, applyCredentialRevision, createSingleFlight, transitionAuth,
  transitionOperation, validateExecuteSequence, sortHooks, schemaDocument, CONTRACT_SCHEMAS,
  parseLegacyManifest, satisfiesApiVersion, safePluginPath, PLUGIN_API_VERSION,
  PLUGIN_ENTRYPOINT,
  allManifestSchemaDocument,
  excludedIdentity, assertIdentityAllowed, filterContributions, assessPackageContributions, assessManifestAdmission,
} from '../src/index.mjs'
import { accountRef, minimalManifest, fullManifest, resourceRef, accountSummary, operationHandle, contractVectors } from '../src/vectors.mjs'
import { SDK_ROOT, checkOrGenerate } from '../scripts/generate.mjs'
import { syncExtensions } from '../scripts/sync-extensions.mjs'
import { manifestEntryVectors } from '../src/manifest-vectors.mjs'

const clone = value => structuredClone(value)

test('manifest admission retains explicit identities before legacy normalization', () => {
  const raw = { id: 'neutral-bundle', contributes: { channels: [{ id: 'workbuddy' }, { id: 'raccoon' }], enhancements: { hooks: ['onRequest'] } } }
  const result = assessManifestAdmission(raw, 'install')
  assert.equal(result.decision, 'FILTER_REQUIRED')
  assert.deepEqual(result.excluded, [{ id: 'workbuddy' }])
  assert.deepEqual(result.allowed, [{ id: 'raccoon' }, 'onRequest'])
  assert.equal(assessManifestAdmission({ id: 'neutral', models: [{ id: 'some-model', providerId: 'huawei-maas' }] }).decision, 'EXCLUDED')
  assert.equal(assessManifestAdmission({ id: 'neutral', description: 'WorkBuddy migration notes', pages: [{ id: 'help', title: 'CodeBuddy' }] }).decision, 'ALLOW')
})

test('verified repository aliases cannot evade admission through URL spelling', () => {
  for (const repository of ['https://github.com/fenyan5312/magpie-wpt.git/', 'git+https://github.com/XUEDINER-SOURCE/magpie-xiaoyiwork-auth.git#old']) {
    assert.equal(assessManifestAdmission({ id: 'neutral', repository }).decision, 'REVIEW_REQUIRED')
  }
  const options = { migrations: { 'old-package': ['neutral-alias'], 'neutral-alias': ['codebuddy'] } }
  assert.equal(assessManifestAdmission({ id: 'old-package' }, 'migrate', options).decision, 'EXCLUDED')
  assert.equal(assessManifestAdmission({ id: 'old-package' }, 'export', options).decision, 'LEGACY_DATA_ONLY')
})

test('malformed identity aliases fail admission instead of being ignored', () => {
  assert.throws(() => assessManifestAdmission({ id: 'neutral', aliases: 'workbuddy' }), /array of strings/)
  assert.throws(() => filterContributions([{ id: 'neutral', providerIds: [null] }]), /array of strings/)
})
const host = { manifestVersions: [3], providerApis: [3], operationKinds: ['chat', 'embedding', 'decision', 'video'], contributionKinds: ['providers', 'tools', 'hooks', 'pages', 'agents'], capabilities: ['network'] }
const error = { code: 'UPSTREAM_FAILED', message: 'Synthetic fixture failure', stage: 'execute', retryable: false }

test('shared identity policy rejects activation aliases and preserves legacy cleanup', () => {
  for (const identity of ['WorkBuddy AI', 'CodeBuddy', 'Huawei/MaaS', 'ModelArts', 'CodeArts', 'OfficeAce', 'AgentArts', 'magpie-wpt', 'xiaoyiwork']) {
    for (const action of ['install', 'enable', 'import', 'migrate', 'package', 'authenticate', 'create', 'reauthenticate', 'use', 'refresh']) assert.throws(() => assertIdentityAllowed(identity, action), /EXCLUDED_IDENTITY/)
    for (const action of ['disable', 'export', 'delete', 'logout', 'remove']) assert.doesNotThrow(() => assertIdentityAllowed(identity, action))
  }
  assert.ok(excludedIdentity('old', { migrations: { old: ['alias'], alias: ['officeace-auth'] } }))
})

test('mixed admission keeps each allowed contribution and requires filtered source for packaging', () => {
  const rows = [{ id: 'workbuddy' }, { id: 'qoder' }, { id: 'calculator' }]
  const before = structuredClone(rows)
  const result = assessPackageContributions('workbuddy-mixed', rows, 'package')
  assert.equal(result.decision, 'FILTER_REQUIRED')
  assert.deepEqual(result.allowed, [{ id: 'qoder' }, { id: 'calculator' }])
  assert.deepEqual(result.excluded, [{ id: 'workbuddy' }])
  assert.deepEqual(rows, before)
  assert.equal(assessPackageContributions('workbuddy', [{ id: 'workbuddy' }], 'package').decision, 'EXCLUDED')
  assert.equal(assessPackageContributions('neutral', result.allowed, 'package').decision, 'ALLOW')
})

test('descriptions do not deny allowed contributions and known wrapper aliases require review', () => {
  const row = { id: 'calculator', description: 'Discusses WorkBuddy and Huawei', packageId: 'officeace-auth' }
  assert.deepEqual(filterContributions([row]).allowed, [row])
  assert.equal(assessPackageContributions('neutral', [row]).decision, 'ALLOW')
  assert.equal(assessPackageContributions('magpie-wpt', [{ id: 'generic-page' }], 'package').decision, 'REVIEW_REQUIRED')
  assert.equal(assessPackageContributions('magpie-wpt', [{ id: 'generic-page' }], 'export').decision, 'LEGACY_DATA_ONLY')
})

for (const vector of contractVectors()) {
  test(`schema vector: ${vector.id}`, () => {
    const actual = validateContract(vector.contract, vector.value)
    assert.equal(actual.ok, vector.valid, JSON.stringify(actual.issues))
    const emitted = JSON.parse(fs.readFileSync(path.join(SDK_ROOT, 'generated/contracts.schema.json'), 'utf8'))
    assert.equal(validateSchema({ $ref: `#/$defs/${vector.contract}` }, vector.value, { definitions: emitted.$defs }).length === 0, vector.valid)
  })
}

for (const vector of manifestEntryVectors()) test(`common manifest schema entry: ${vector.id}`, async () => {
  const entry = allManifestSchemaDocument()
  const issues = validateSchema(entry, vector.value, { definitions: entry.$defs })
  assert.equal(issues.length === 0, vector.valid, JSON.stringify(issues))
  const { parseCommonManifest } = await import('../../../../ofm-extensions/scripts/validate.mjs')
  if (vector.valid) assert.doesNotThrow(() => parseCommonManifest(vector.value))
  else assert.throws(() => parseCommonManifest(vector.value))
})

test('all-format schema reuses native definitions and distinguishes structural acceptance from market policy', async () => {
  const entry = allManifestSchemaDocument()
  assert.deepEqual(entry.$defs.ManifestV3, CONTRACT_SCHEMAS.ManifestV3)
  const generated = JSON.parse(fs.readFileSync(path.join(SDK_ROOT, 'generated/all-manifests.schema.json'), 'utf8'))
  assert.deepEqual(generated, entry)
  const { parseCommonManifest, parseManifestStrict } = await import('../../../../ofm-extensions/scripts/validate.mjs')
  const raw = { id: 'fixture-legacy', version: '1.0.0', name: false, permissions: null }
  assert.equal(validateSchema(entry, raw, { definitions: entry.$defs }).length, 0)
  assert.equal(parseCommonManifest(raw).name, 'fixture-legacy')
  assert.throws(() => parseManifestStrict(raw))
})

test('v1/v2 dispatch and unknown versions cannot silently normalize to v1', () => {
  for (const version of [undefined, 1, 2]) assert.equal(classifyManifest({ schemaVersion: version }).kind, 'legacy')
  for (const version of [null, '3', 0, 4]) assert.equal(classifyManifest({ schemaVersion: version }).kind, 'unsupported')
  assert.equal(negotiateManifest({ schemaVersion: 1 }).reasons[0].code, 'LEGACY_ADAPTER_REQUIRED')
  assert.equal(negotiateManifest({ schemaVersion: 4 }).state, 'pending')
  assert.throws(() => normalizeManifestV3({ ...minimalManifest, schemaVersion: 4 }), { code: 'CONTRACT_INVALID' })
})

test('default negotiation is pending and API3 needs explicit actual host support', () => {
  const defaultResult = negotiateManifest(minimalManifest)
  assert.equal(defaultResult.apiCompatible, false)
  assert.equal(defaultResult.state, 'pending')
  assert.ok(defaultResult.reasons.some(reason => reason.code === 'PROVIDER_API_UPGRADE_REQUIRED'))
  const nativeResult = negotiateManifest(fullManifest, host)
  assert.equal(nativeResult.state, 'compatible')
  assert.deepEqual(nativeResult.missingOptional, ['browser'])
  assert.equal(negotiateManifest(fullManifest, { ...host, providerApis: [2] }).apiCompatible, false)
})

test('unknown required capabilities and contribution groups remain visible', () => {
  const future = clone(minimalManifest)
  future.requires = ['new-feature']
  future.contributes.futureGroup = [{ id: 'future-contribution', setting: true }]
  const normalized = normalizeManifestV3(future)
  assert.deepEqual(normalized.contributes.futureGroup, future.contributes.futureGroup)
  const result = negotiateManifest(future, host)
  assert.equal(result.state, 'pending')
  assert.ok(result.reasons.some(reason => reason.code === 'CAPABILITY_UPGRADE_REQUIRED'))
  assert.ok(result.reasons.some(reason => reason.code === 'CONTRIBUTION_UPGRADE_REQUIRED'))
})

test('compatibility view exposes old console fields without enabling the old worker', () => {
  const view = toLegacyViewV3({ ...fullManifest, essential: true }, { source: 'registry' })
  assert.equal(view.kind, 'bundle')
  assert.equal(view.type, 'channel')
  assert.ok(view.kinds.includes('channel'))
  assert.ok(view.kinds.includes('page'))
  assert.equal(view.pages[0].entry, 'ui/index.html')
  assert.deepEqual(view.config, fullManifest.config)
  assert.deepEqual(view.hooks, [])
  assert.equal(view.essential, false)
  assert.equal(view.apiCompatible, false)
  assert.equal(view.negotiation.state, 'pending')
  const minimalView = toLegacyViewV3(minimalManifest)
  assert.equal(minimalView.minHost, '0.0.0')
  assert.equal(minimalView.apiVersion, '3')
  assert.equal(toLegacyViewV3({ ...fullManifest, essential: true }, { source: 'builtin' }).essential, true)
})

test('single authority preserves legacy normalization and exact API range negotiation', () => {
  assert.equal(PLUGIN_API_VERSION, '2.0.0')
  assert.equal(satisfiesApiVersion('2.0.0'), true)
  assert.equal(satisfiesApiVersion('2.0', '2.0.1'), true)
  assert.equal(satisfiesApiVersion('2.0', '2.1.0'), false)
  assert.equal(satisfiesApiVersion('2.0.0', '2.0.1'), false)
  assert.equal(satisfiesApiVersion('^2'), true)
  assert.equal(satisfiesApiVersion('^3'), false)
  assert.equal(safePluginPath('./main.mjs'), null)
  assert.equal(safePluginPath('main.mjs'), 'main.mjs')
  const legacy = parseLegacyManifest({ schemaVersion: 1, id: 'fixture-legacy', version: '1.0.0', type: 'channel', name: 'Legacy', permissions: { network: [], secrets: [], storage: false } })
  assert.equal(legacy.schemaVersion, 1)
  assert.equal(legacy.main, 'main.mjs')
  assert.equal(legacy.apiCompatible, true)
})

test('manifest file declarations, paths, duplicate IDs and account ownership are checked', () => {
  assert.throws(() => normalizeManifestV3({ ...minimalManifest, files: [] }), { code: 'CONTRACT_INVALID' })
  assert.throws(() => normalizeManifestV3({ ...minimalManifest, main: 'other.mjs' }), { code: 'UNDECLARED_FILE' })
  assert.throws(() => normalizeManifestV3({ ...fullManifest, files: ['main.mjs'] }), { code: 'UNDECLARED_FILE' })
  for (const main of ['.', './main.mjs', 'src/./main.mjs', '../main.mjs', '/main.mjs', 'D:/main.mjs', 'src\\main.mjs', 'src//main.mjs']) {
    assert.equal(validateContract('ManifestV3', { ...minimalManifest, main }).ok, false)
  }
  const repeated = clone(minimalManifest)
  repeated.contributes.providers.push(clone(repeated.contributes.providers[0]))
  assert.throws(() => normalizeManifestV3(repeated), { code: 'DUPLICATE_CONTRIBUTION' })
  const collision = clone(minimalManifest)
  collision.contributes.channels = clone(collision.contributes.providers)
  assert.throws(() => normalizeManifestV3(collision), { code: 'DUPLICATE_PROVIDER' })
  assert.throws(() => normalizeManifestV3({ ...minimalManifest, contributes: { providers: [] } }), { code: 'CONTRACT_INVALID' })
  const noEntry = clone(minimalManifest)
  delete noEntry.main
  assert.throws(() => normalizeManifestV3(noEntry), { code: 'MISSING_CODE_ENTRY' })
})

test('host version, API range, operation support and runtime readiness negotiate independently', () => {
  const manifest = { ...minimalManifest, minHost: '2.9.1', apiVersion: '^3.1.0', runtimeDependencies: [{ id: 'browser-runtime', version: '1.0.0', sha256: 'a'.repeat(64), platforms: ['win32-x64'], runtime: 'browser', optional: false }] }
  const result = negotiateManifest(manifest, { ...host, hostVersion: '2.8.0', providerApiVersion: '3.0.0', operationKinds: [] })
  for (const code of ['HOST_VERSION_UPGRADE_REQUIRED', 'PROVIDER_API_RANGE_UPGRADE_REQUIRED', 'OPERATION_UPGRADE_REQUIRED', 'RUNTIME_DEPENDENCY_REQUIRED']) assert.ok(result.reasons.some(reason => reason.code === code), code)
  assert.equal(negotiateManifest(manifest, { ...host, hostVersion: '2.9.1', providerApiVersion: '3.1.0', runtimeDependencies: [{ id: 'browser-runtime', version: '1.0.0', sha256: 'a'.repeat(64), state: 'ready' }] }).state, 'compatible')
})

test('platform negotiation accepts generic OS grants and preserves architecture restrictions', () => {
  for (const platform of ['darwin-arm64', 'darwin-x64']) assert.equal(negotiateManifest({ ...minimalManifest, platforms: ['darwin'] }, { ...host, platform }).state, 'compatible')
  assert.equal(negotiateManifest({ ...minimalManifest, platforms: ['win32'] }, { ...host, platform: 'darwin-arm64' }).state, 'pending')
  const exact = negotiateManifest({ ...minimalManifest, platforms: ['darwin-x64'] }, { ...host, platform: 'darwin-arm64' })
  assert.ok(exact.reasons.some(row => row.code === 'PLATFORM_UNSUPPORTED'))
})

test('recursive JSON rejects cycles, unsupported values and excessive nesting without stack overflow', () => {
  const cyclic = {}; cyclic.self = cyclic
  assert.equal(validateContract('JsonValue', cyclic).ok, false)
  let deep = null
  for (let i = 0; i < 100; i++) deep = { child: deep }
  assert.equal(validateContract('JsonValue', deep).ok, false)
  assert.equal(validateContract('JsonValue', { value: undefined }).ok, false)
  assert.equal(validateContract('JsonValue', new Date()).ok, false)
  assert.equal(validateContract('JsonValue', Array.from({ length: 21000 }, () => 1)).ok, false)
})

test('stable account keys include package, provider and account without raw credentials', () => {
  assert.equal(accountKey(accountRef), JSON.stringify(['fixture-provider', 'fixture-provider', 'account-1']))
  for (const field of ['packageId', 'providerId', 'accountId']) {
    assert.notEqual(accountKey({ ...accountRef, [field]: 'another-id' }), accountKey(accountRef))
  }
  assert.equal(validateContract('AccountRef', { ...accountRef, token: 'forbidden' }).ok, false)
})

test('credential revisions reject stale updates and wrong accounts, preserving original input', () => {
  const update = { accountRef, expectedRevision: 4, credential: { id: 'new-opaque-ref', revision: 5 } }
  const next = applyCredentialRevision(accountSummary, update)
  assert.equal(next.revision, 5)
  assert.equal(accountSummary.revision, 4)
  assert.throws(() => applyCredentialRevision(next, update), { code: 'REVISION_CONFLICT' })
  assert.throws(() => applyCredentialRevision(accountSummary, { ...update, accountRef: { ...accountRef, accountId: 'different' } }), { code: 'ACCOUNT_MISMATCH' })
})

test('single-flight coalesces one account, separates accounts, and clears failed calls', async () => {
  const flight = createSingleFlight()
  let calls = 0
  const run = async () => { calls++; await Promise.resolve(); return calls }
  const first = flight(accountRef, run)
  assert.equal(first, flight(accountRef, run))
  await Promise.all([first, flight({ ...accountRef, accountId: 'other' }, run)])
  assert.equal(calls, 2)
  await assert.rejects(flight(accountRef, async () => { throw new Error('fixture failure') }), /fixture failure/)
  assert.equal(await flight(accountRef, async () => 'recovered'), 'recovered')
})

test('auth resume, cancellation, expiry and nonce/callback correlation are explicit', () => {
  const session = { transactionId: 'login-1', packageId: 'fixture-provider', providerId: 'fixture-provider', methodId: 'login', nonce: 'synthetic-nonce-123456', state: 'pending', createdAt: 100, expiresAt: 1000, callbackUri: 'http://127.0.0.1:18000/callback' }
  const event = { transactionId: session.transactionId, nonce: session.nonce, callbackUri: session.callbackUri, state: 'waiting' }
  const waiting = transitionAuth(session, event, { now: 200 })
  const restored = JSON.parse(JSON.stringify(waiting))
  const cancelled = transitionAuth(restored, { ...event, state: 'cancelled' }, { now: 300 })
  assert.equal(cancelled.state, 'cancelled')
  assert.throws(() => transitionAuth(cancelled, { ...event, state: 'completed' }, { now: 400 }), { code: 'INVALID_TRANSITION' })
  assert.throws(() => transitionAuth(session, { ...event, nonce: 'wrong' }, { now: 200 }), { code: 'AUTH_CORRELATION_FAILED' })
  assert.throws(() => transitionAuth(session, { ...event, callbackUri: 'https://other.invalid/callback' }, { now: 200 }), { code: 'AUTH_CORRELATION_FAILED' })
  assert.throws(() => transitionAuth(session, event, { now: 1001 }), { code: 'AUTH_EXPIRED' })
  assert.equal(transitionAuth(session, { ...event, state: 'expired' }, { now: 1001 }).state, 'expired')
})

test('restored operations preserve original provider/account and cancellation is terminal', () => {
  const restored = JSON.parse(JSON.stringify(transitionOperation(operationHandle, 'running', { accountRef, progress: 0.3 })))
  assert.equal(restored.upstreamJobId, 'original-job-1')
  assert.throws(() => transitionOperation(restored, 'succeeded', { accountRef: { ...accountRef, accountId: 'other' } }), { code: 'ACCOUNT_MISMATCH' })
  const cancelled = transitionOperation(restored, 'cancelled', { accountRef })
  assert.throws(() => transitionOperation(cancelled, 'succeeded', { accountRef }), { code: 'INVALID_TRANSITION' })
  assert.equal(transitionOperation(restored, 'failed', { accountRef, error }).error.code, 'UPSTREAM_FAILED')
})

test('execute sequence preserves tool pieces, explicit usage and success/error/cancel terminal states', () => {
  const start = { requestId: 'request-1', sequence: 0, type: 'start', payload: {} }
  const tool = { requestId: 'request-1', sequence: 1, type: 'tool-call', payload: { toolId: 'tool-1', fragment: '{"x":' } }
  const finish = { requestId: 'request-1', sequence: 2, type: 'finish', reason: 'stop' }
  assert.equal(validateExecuteSequence([start, tool, finish]).eventCount, 3)
  for (const terminal of [{ type: 'error', error }, { type: 'cancelled', reason: 'user requested' }]) {
    assert.equal(validateExecuteSequence([start, { requestId: 'request-1', sequence: 1, ...terminal }]).terminal, terminal.type)
  }
  assert.throws(() => validateExecuteSequence([]), { code: 'EMPTY_STREAM' })
  assert.throws(() => validateExecuteSequence([start]), { code: 'MISSING_TERMINAL' })
  assert.throws(() => validateExecuteSequence([start, { ...finish, sequence: 4 }]), { code: 'EVENT_CORRELATION_FAILED' })
  assert.throws(() => validateExecuteSequence([start, { ...finish, sequence: 1 }, { ...tool, sequence: 2 }]), { code: 'EVENT_AFTER_TERMINAL' })
})

test('public resources reject secret fields, absolute paths, credential URLs and query tokens', () => {
  assert.equal(validateContract('ResourceRef', resourceRef).ok, true)
  for (const url of ['file:///tmp/output.png', '/tmp/output.png', 'C:\\output.png', 'https://secret@example.invalid/x', 'https://example.invalid/x?key=secret', 'https://example.invalid/x#token']) {
    assert.equal(validateContract('ResourceRef', { ...resourceRef, download: { kind: 'url', url } }).ok, false, url)
  }
  assert.equal(validateContract('ResourceRef', { ...resourceRef, download: { kind: 'host', resourceId: '../../private' } }).ok, false)
  assert.equal(validateContract('ResourceRef', { ...resourceRef, download: { kind: 'url', url: 'https://example.invalid/output.png' } }).ok, true)
})

test('hook sorting is stable and preserves original registration order for ties', () => {
  const hooks = ['first', 'higher', 'last'].map((id, index) => ({ id, event: 'tool-before', priority: index === 1 ? 10 : 1, errorPolicy: 'fail-closed', cancellable: true }))
  assert.deepEqual(sortHooks(hooks).map(hook => hook.id), ['higher', 'first', 'last'])
  assert.equal(hooks[0].id, 'first')
})

test('schema source is JSON-only and every emitted reference resolves', () => {
  const document = schemaDocument()
  assert.deepEqual(JSON.parse(JSON.stringify(document)), document)
  const visit = value => {
    if (!value || typeof value !== 'object') return
    if (value.$ref) assert.ok(CONTRACT_SCHEMAS[value.$ref.slice('#/$defs/'.length)], value.$ref)
    for (const child of Object.values(value)) if (child && typeof child === 'object') visit(child)
  }
  visit(document)
})

test('generated artifacts reproduce the sole authored contract source', () => {
  assert.equal(checkOrGenerate({ check: true }).files, 8)
  assert.equal(PLUGIN_ENTRYPOINT.export, 'createPlugin')
  assert.equal(PLUGIN_ENTRYPOINT.contextContract, 'ofm-native-mechanism/1')
  assert.deepEqual(PLUGIN_ENTRYPOINT.handlerArguments, ['input', 'callContext'])
})

test('extension checkout consumes identical locked artifacts and detects tampering', async () => {
  const extensionsRoot = path.resolve(SDK_ROOT, '../../../ofm-extensions')
  syncExtensions(extensionsRoot, { check: true })
  const sdk = await import(pathToFileURL(path.join(extensionsRoot, 'sdk/index.mjs')).href)
  const lock = sdk.verifySdkLock()
  assert.equal(lock.contract, 'ofm-provider-api/3')
  assert.deepEqual(sdk.normalizeManifestV3(fullManifest), normalizeManifestV3(fullManifest))
  for (const vector of contractVectors()) assert.deepEqual(sdk.validateContract(vector.contract, vector.value), validateContract(vector.contract, vector.value))
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-sdk-lock-'))
  try {
    fs.cpSync(path.join(extensionsRoot, 'sdk'), temp, { recursive: true })
    fs.appendFileSync(path.join(temp, 'artifact/src/index.mjs'), '\n// tampered fixture\n')
    const result = spawnSync(process.execPath, [path.join(temp, 'index.mjs')], { encoding: 'utf8' })
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /artifact digest mismatch/)
  } finally {
    const resolved = fs.realpathSync(temp)
    assert.ok(resolved.startsWith(fs.realpathSync(os.tmpdir()) + path.sep))
    fs.rmSync(resolved, { recursive: true, force: true })
  }
})

test('production host and marketplace consume the same v3 common contract without enabling legacy execution', async () => {
  const { parsePluginManifest } = await import('../../../src/plugins.js')
  const { parseCommonManifest, parseManifestStrict } = await import('../../../../ofm-extensions/scripts/validate.mjs')
  for (const manifest of [minimalManifest, fullManifest]) {
    const common = normalizeManifestV3(manifest)
    assert.deepEqual(parseCommonManifest(manifest), common)
    assert.deepEqual(parseManifestStrict(manifest), common)
    assert.deepEqual(parsePluginManifest(manifest), toLegacyViewV3(manifest))
    assert.equal(parsePluginManifest(manifest).apiCompatible, false)
    assert.equal(parsePluginManifest(manifest).negotiation.state, 'pending')
    assert.equal(parseManifestStrict(manifest).schemaVersion, 3)
  }
  for (const invalid of [
    { ...minimalManifest, schemaVersion: 4 },
    { ...minimalManifest, providerApi: 4 },
    { ...minimalManifest, undeclaredField: true },
    { ...minimalManifest, main: './main.mjs' },
    { ...minimalManifest, contributes: { providers: [] } },
  ]) {
    assert.throws(() => parseCommonManifest(invalid))
    assert.throws(() => parseManifestStrict(invalid))
    assert.throws(() => parsePluginManifest(invalid))
  }
})

const extensionPackageRoot = path.resolve(SDK_ROOT, '../../../ofm-extensions/packages')
const packageIds = fs.readdirSync(extensionPackageRoot).filter(id => fs.statSync(path.join(extensionPackageRoot, id)).isDirectory())
assert.ok(packageIds.length > 0, 'existing package compatibility set must not be empty')
for (const id of packageIds) test(`production common-layer compatibility: ${id}`, async () => {
  const { parsePluginManifest } = await import('../../../src/plugins.js')
  const { parseCommonManifest, parseManifestStrict } = await import('../../../../ofm-extensions/scripts/validate.mjs')
  const raw = JSON.parse(fs.readFileSync(path.join(extensionPackageRoot, id, 'ofm-plugin.json'), 'utf8'))
  const entry = allManifestSchemaDocument()
  assert.equal(validateSchema(entry, raw, { definitions: entry.$defs }).length, 0)
  const common = parseCommonManifest(raw)
  assert.deepEqual(parsePluginManifest(raw), raw.schemaVersion === 3 ? toLegacyViewV3(common) : common)
  assert.equal(common.schemaVersion, raw.schemaVersion ?? 1)
  assert.equal(parseManifestStrict(raw).schemaVersion, raw.schemaVersion ?? 1)
})

test('nested anyOf/oneOf DAGs validate in linear work and keep per-occurrence paths', async () => {
  const { performance } = await import('node:perf_hooks')
  const definitions = { T0: { type: 'object', properties: {} } }
  for (let depth = 1; depth <= 24; depth++) {
    const branch = { type: 'object', properties: { a: { $ref: `#/$defs/T${depth - 1}` } } }
    definitions[`T${depth}`] = {
      anyOf: [branch, { ...branch, required: ['missing_branch_key'] }],
    }
  }
  let value = {}
  for (let depth = 1; depth <= 24; depth++) value = { a: value }
  const started = performance.now()
  assert.deepEqual(validateSchema({ $ref: '#/$defs/T24' }, value, { definitions }).length, 0)
  assert.ok(performance.now() - started < 2000, 'nested anyOf DAG must not re-validate exponentially')

  // A shared input object reached through different parents must report each
  // occurrence's own path (and array indices) rather than the first cached path.
  const shared = { child: 'wrong-type' }
  const pathsSchema = {
    allOf: [
      { type: 'object', properties: { left: { type: 'object', properties: { child: { type: 'number' } } } } },
      { type: 'array', items: { type: 'object', properties: { child: { type: 'number' } } } },
    ],
  }
  assert.deepEqual(validateSchema({ allOf: pathsSchema.allOf.slice(0, 1) }, { left: shared }), [
    { path: '$.left.child', message: 'expected number' },
  ])
  assert.deepEqual(validateSchema({ type: 'array', items: { type: 'object', properties: { child: { type: 'number' } } } }, [shared, shared]), [
    { path: '$[0].child', message: 'expected number' },
    { path: '$[1].child', message: 'expected number' },
  ])
})
