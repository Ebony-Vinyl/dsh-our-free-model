import test from 'node:test'
import assert from 'node:assert/strict'
import { capabilityTokens, compactCapabilityEvidence, inspectCapabilityPackage, jsonCapabilityDeclarations, manifestCapabilities, requiredCaseCandidates, scanCapabilitySource, verifyCapabilityReport } from '../capability-audit.mjs'
import { sha256 } from '../common.mjs'

const source = { sourceType: 'TEST_FIXTURE_NOT_REAL_UPSTREAM', commit: 'a'.repeat(40), archive: { root: 'fixture', path: 'fixture.tgz', sha256: 'b'.repeat(64) }, memberPrefix: 'root/fixture/' }
function fixture(overrides = {}, additions = {}) {
  const manifest = { name: 'capability-fixture', version: '1.2.3', license: 'MIT', main: './index.mjs', ...overrides }
  const files = new Map(Object.entries({ 'package.json': JSON.stringify(manifest), 'index.mjs': 'export default {}', ...additions }).map(([name, value]) => [name, Buffer.from(value)]))
  return { manifest, files, source }
}
const scan = text => scanCapabilitySource('index.mjs', Buffer.from(text), source)

test('manifest keeps mixed contributions, every entrypoint and option rather than collapsing package kind', () => {
  const input = fixture({ exports: { '.': './index.mjs', './server': './server.mjs' }, magpie: { agent: './agent.mjs', hooks: './hooks.mjs', middleware: './middleware.mjs', page: { file: 'page.html', service: { port: 3456 } }, panels: [{ file: 'panel.html', slot: 'settings' }], actions: [{ id: 'action-one', menu: 'provider' }], options: { mode: 'safe' }, permissions: [] } }, { 'server.mjs': 'export {}', 'agent.mjs': 'export {}', 'hooks.mjs': 'export {}', 'middleware.mjs': 'export {}', 'page.html': '<html/>', 'panel.html': '<html/>' })
  const result = manifestCapabilities(input.manifest, input.files, source)
  for (const kind of ['entrypoint', 'agent', 'hook', 'middleware', 'page', 'action', 'config', 'version']) assert.ok(result.capabilities.some(row => row.category === kind), kind)
  assert.equal(result.capabilities.filter(row => row.category === 'page').length, 2)
  assert.ok(result.capabilities.some(row => row.entrypoint?.target === 'server.mjs'))
  assert.ok(result.capabilities.every(row => row.behavior === 'NOT_RUN' && row.needsSemanticReview))
})

test('missing or traversing manifest paths remain declarations with unresolved linkage', () => {
  const input = fixture({ magpie: { agent: '../escape.mjs', page: { file: 'missing.html' } } })
  const rows = manifestCapabilities(input.manifest, input.files, source).capabilities
  assert.ok(rows.filter(row => ['agent', 'page'].includes(row.category)).every(row => row.entrypoint.resolution.startsWith('UNRESOLVED')))
  assert.equal(rows.find(row => row.category === 'agent').entrypoint.sha256, null)
})

test('explicit mixed provider identities are filtered per contribution and never by prose', () => {
  const input = fixture({ description: 'WorkBuddy and Qoder are discussed here', magpie: { providers: [{ id: 'qoder' }, { id: 'workbuddy' }, { id: 'huawei-cloud' }] } })
  const rows = manifestCapabilities(input.manifest, input.files, source).capabilities.filter(row => row.category === 'provider')
  assert.equal(rows.length, 3)
  assert.equal(rows.find(row => row.providerId === 'qoder').disposition, 'REQUIRES_ALLOWED_SOURCE_MAPPING')
  assert.equal(rows.find(row => row.providerId === 'workbuddy').disposition, 'EXCLUDED_FAMILY_IDENTITY')
  assert.equal(rows.find(row => row.providerId === 'huawei-cloud').disposition, 'EXCLUDED_FAMILY_IDENTITY')
})

test('comments, descriptions, quoted pseudo-code and test fixtures cannot become runtime declarations', () => {
  const result = scan(`// auth: { refresh(){} }\n/* async checkin(){} */\nconst prose = "provider: { models(){} }"; export const answer=42;`)
  assert.ok(!result.capabilities.some(row => ['auth', 'refresh', 'checkin', 'model', 'provider'].includes(row.category)))
  const inspected = inspectCapabilityPackage(fixture({}, { 'upstream.test.mjs': 'export const auth={refresh(){},checkin(){}}' }))
  assert.equal(inspected.upstreamTests.length, 1)
  assert.equal(inspected.families.find(row => row.category === 'auth').status, 'UNRESOLVED_NOT_OBSERVED_NOT_PROVEN_ABSENT')
})

test('public exports and returned auth, quota, models and hooks retain exact evidence ranges', () => {
  const text = `// 中文 prefix\nexport const Plugin=async()=>({ auth:{async refresh(a){return a},async usage(){return {}}, methods:[{type:'api'}]}, provider:{async models(){return {}}}, 'chat.headers':async()=>{} });\nexport {Plugin as PublicPlugin, OtherPlugin} from './other.mjs';`
  const result = scan(text)
  for (const name of ['Plugin', 'PublicPlugin', 'OtherPlugin']) assert.ok(result.observations.exports.some(row => row.name === name))
  for (const category of ['auth', 'refresh', 'quota', 'model', 'hook']) assert.ok(result.capabilities.some(row => row.category === category), category)
  const row = result.capabilities.find(row => row.name === 'refresh')
  assert.equal(row.evidence.member, 'root/fixture/index.mjs')
  assert.equal(row.evidence.memberSha256, sha256(Buffer.from(text)))
  const range = row.evidence.range
  assert.equal(range.unit, 'UTF16_CODE_UNITS')
  assert.equal(sha256(text.slice(range.start, range.end)), range.excerptSha256)
  assert.equal(range.startLine, 2)
})

test('CN, global and enterprise data/endpoint observations stay distinct; symbolic variants stay unresolved', () => {
  const result = scan(`const SITES=[{id:'cn',region:'cn',host:'https://cn.example.test',team:'standard'},{id:'global',region:'global',host:'https://global.example.test',team:'enterprise'}]; const p={provider:site.id,baseURL:baseFor(team)};`)
  const regions = result.observations.variants.filter(row => row.field === 'region')
  assert.deepEqual(regions.map(row => row.value), ['cn', 'global'])
  assert.notEqual(regions[0].objectScopeStart, regions[1].objectScopeStart)
  assert.equal(result.observations.endpoints.length, 2)
  assert.ok(result.observations.variants.some(row => row.field === 'provider' && row.kind.startsWith('UNRESOLVED') && row.expression === 'site.id'))
  assert.ok(result.observations.variants.some(row => row.field === 'baseURL' && row.expression === 'baseFor(team)'))
})

test('literal prefixes, concatenation, shadowed constants and calls never become fixed variants', () => {
  const result = scan(`const HOST='https://cn.example.test'+suffix; const ID='one'; function f(){const ID='two';} const data={provider:ID,host:HOST,region:'cn'+regionSuffix}; fetch('https://api.example.test/'+path);`)
  assert.ok(result.observations.variants.filter(row => ['provider', 'host', 'region'].includes(row.field)).every(row => row.kind.startsWith('UNRESOLVED')))
  assert.equal(result.observations.network[0].argument.kind, 'UNRESOLVED_COMPUTED_EXPRESSION')
  assert.ok(result.observations.network[0].argument.expression.includes('+path'))
})

test('auth, data, URL, network method and dynamic registration are separate unjoined observations', () => {
  const result = scan(`const plugin={auth:{methods:[{type:'oauth'}]}, provider:{id:'cn'},method:'POST'}; const api='https://api.example.test/v1/run?token=public-placeholder'; fetch(api,{method:'GET'}); registerTool(name, impl); await import('./'+kind+'.mjs');`)
  assert.ok(result.capabilities.some(row => row.category === 'auth' && row.name === 'method-type:oauth'))
  assert.ok(result.observations.data.some(row => row.field === 'method' && row.value === 'POST'))
  assert.equal(result.observations.endpoints[0].value, 'https://api.example.test/v1/run')
  assert.deepEqual(result.observations.endpoints[0].queryKeys, ['token'])
  assert.equal(result.observations.network[0].method, 'UNRESOLVED')
  assert.equal(result.observations.network[0].targetAndVariant, 'UNRESOLVED')
  assert.equal(result.observations.dynamic.length, 2)
  assert.ok(result.capabilities.some(row => row.category === 'dynamic'))
  const inspected = inspectCapabilityPackage(fixture({}, { 'index.mjs': "export const p={method:'POST'}" }))
  assert.equal(inspected.families.find(row => row.category === 'data').observationCount, 1)
  assert.equal(inspected.families.find(row => row.category === 'data').status, 'POSITIVE_DECLARATIONS_OR_CANDIDATES_REQUIRE_REVIEW')
})

test('source tool and hook tables retain concrete names without promoting nested schema fields', () => {
  const result = scan(`const tools={search_one:tool({description:'example',args:{query:{type:'string'}}}), read_file:tool({args:{path:{type:'string'}}})}; const hooks={'gateway.request':async input=>input};`)
  const tools = result.capabilities.filter(row => row.basis === 'SOURCE_TOOL_TABLE_MEMBER_CANDIDATE')
  assert.deepEqual(tools.map(row => row.name), ['search_one', 'read_file'])
  assert.ok(result.capabilities.some(row => row.category === 'hook' && row.name === 'gateway.request'))
  const assigned = scan("const tool={}; tool.list_tools={args:{},async execute(){}}; tool.call_tool={args:{},async execute(){}}; return { tool:{resources:tool('read',{},[],async ({x},ctx)=>x)}};")
  assert.deepEqual(assigned.capabilities.filter(row => row.basis === 'SOURCE_TOOL_PROPERTY_ASSIGNMENT_CANDIDATE').map(row => row.name), ['list_tools', 'call_tool'])
  assert.ok(!assigned.capabilities.some(row => row.basis === 'SOURCE_TOOL_TABLE_MEMBER_CANDIDATE' && row.name === 'async'))
})

test('JSON catalogs enumerate every model/endpoint without a hard-coded provider or model ceiling', () => {
  const models = Object.fromEntries(Array.from({ length: 140 }, (_, i) => [`family/model-${i}`, { kind: i < 34 ? 'image' : 'video', path: `/v1/media/${i}`, status: `/v1/media/${i}/status`, params: { prompt: { type: 'string', required: true }, variant: { type: 'string', enum: ['cn', 'global'] } } }]))
  const bytes = Buffer.from(JSON.stringify({ models }))
  const rows = jsonCapabilityDeclarations('catalog.json', bytes, source)
  assert.equal(rows.filter(row => row.category === 'model').length, 140)
  assert.equal(rows.filter(row => row.category === 'operation').length, 140)
  assert.equal(rows.filter(row => row.category === 'async').length, 140)
  assert.ok(rows.some(row => row.evidence.pointer === '/models/family~1model-139'))
  assert.ok(rows.every(row => row.needsSemanticReview && row.behavior === 'NOT_RUN'))
})

test('tool schemas retain exact names, pointers, fields and schema digests without claiming runtime namespace', () => {
  const bytes = Buffer.from(JSON.stringify({ _verified: 'upstream claim NOT our behavior', tools: { 'matrix/generate_image': { input_schema: { type: 'object', additionalProperties: false, required: ['prompt'], properties: { prompt: { type: 'string' }, count: { type: 'number', minimum: 1, maximum: 10 } } }, output_schema: null } } }))
  const row = jsonCapabilityDeclarations('tools.json', bytes, source)[0]
  assert.equal(row.name, 'matrix/generate_image')
  assert.equal(row.evidence.pointer, '/tools/matrix~1generate_image')
  assert.equal(row.inputSchema.additionalProperties, false)
  assert.deepEqual(row.inputSchema.required, ['prompt'])
  assert.equal(row.inputSchema.fields.count.maximum, 10)
  assert.equal(row.runtimeName, 'UNRESOLVED_REGISTERED_NAMESPACE')
  assert.equal(row.outputSchema, null)
})

test('non-object JSON entries and array identities retain unresolved declarations rather than disappearing', () => {
  const rows = jsonCapabilityDeclarations('mixed.json', Buffer.from(JSON.stringify({ models: [null, { kind: 'image', id: 'visible' }], tools: [false, { input_schema: {} }] })), source)
  assert.ok(rows.some(row => row.category === 'dynamic' && row.name === 'models:0'))
  assert.ok(rows.some(row => row.category === 'dynamic' && row.name === 'tools:0'))
  assert.ok(rows.some(row => row.category === 'model' && row.name === 'visible'))
  assert.ok(rows.some(row => row.category === 'tool' && row.name === 'UNRESOLVED_TOOL_INDEX:1'))
})

test('read-only model and quota candidates do not receive unconditional write, restart or migration cases', () => {
  const result = inspectCapabilityPackage(fixture({}, { 'index.mjs': 'export const plugin=()=>({provider:{async models(){return {}}},auth:{async usage(){return {}}}})' }))
  const ids = new Set(result.capabilities.filter(row => ['model', 'quota'].includes(row.category)).map(row => row.capabilityId))
  const cases = result.requiredCases.filter(row => ids.has(row.capabilityId))
  assert.ok(cases.some(row => row.kind === 'READ_FAILURE_CANCEL'))
  assert.ok(!cases.some(row => /MIGRATION|WRITE_RESTART|IDEMPOTENCY_RESTART/.test(row.kind)))
})

test('chat symbols cannot cover decision, media or MCP oracles and unknown tool mutation is conditional', () => {
  const identity = { sourcePackage: 'fixture', version: '1.0.0' }, make = (category, name, operationKind) => ({ capabilityId: `${category}-${name}`, category, name, operationKind, evidence: { file: 'index.mjs' } })
  const chat = requiredCaseCandidates(make('hook', 'chat.headers'), identity)
  assert.ok(!chat.some(row => /MCP|DECISION|MEDIA|ASYNC/.test(row.kind)))
  assert.ok(requiredCaseCandidates(make('operation', 'decision-model', 'decision'), identity).some(row => row.kind === 'DECISION_PROBABILITY_PARTIAL_REFUSAL'))
  assert.ok(requiredCaseCandidates(make('operation', 'video-model', 'video'), identity).some(row => row.kind === 'MEDIA_RESOURCE_DECODE'))
  assert.ok(requiredCaseCandidates(make('mcp', 'tools/call'), identity).some(row => row.kind === 'MCP_CLIENT_PROTOCOL'))
  const tool = requiredCaseCandidates(make('tool', 'unknown-side-effect'), identity).find(row => row.kind === 'TOOL_SIDE_EFFECT')
  assert.equal(tool.applicability, 'CONDITIONAL_UNRESOLVED')
})

test('refresh/checkin and explicit migrations get their own evidence-specific candidate cases', () => {
  const result = inspectCapabilityPackage(fixture({}, { 'index.mjs': 'export const p=()=>({auth:{async refresh(){},async checkin(){}},configVersion:2,migrateConfig(){}})' }))
  for (const kind of ['REFRESH_ROTATION_CONCURRENCY', 'CHECKIN_IDEMPOTENCY_RESTART', 'MIGRATION_EXPLICIT']) assert.ok(result.requiredCases.some(row => row.kind === kind))
  assert.ok(result.requiredCases.filter(row => row.kind === 'MIGRATION_EXPLICIT').every(row => row.applicability === 'CONDITIONAL_UNRESOLVED'))
})

test('version and dependency declarations produce concrete preflight cases but never static or behavior acceptance', () => {
  const result = inspectCapabilityPackage(fixture({ dependencies: { dependency: '^2.0.0' } }))
  assert.ok(result.requiredCases.some(row => row.kind === 'DECLARATION_IDENTITY'))
  assert.ok(result.requiredCases.some(row => row.kind === 'DEPENDENCY_PREFLIGHT'))
  assert.equal(result.capabilities.find(row => row.category === 'dependency').exactVersion, false)
  assert.equal(result.contractFreeze, 'PROPOSED_NEEDS_SEMANTIC_REVIEW')
  assert.equal(result.behavior, 'NOT_RUN')
  assert.ok(result.families.filter(row => !row.capabilityIds.length).every(row => row.status === 'UNRESOLVED_NOT_OBSERVED_NOT_PROVEN_ABSENT'))
})

test('unsafe member paths, manifest edits, unsupported languages and scan limits fail or remain unresolved', () => {
  const tampered = fixture(); tampered.manifest.version = '9.9.9'
  assert.throws(() => inspectCapabilityPackage(tampered), /MANIFEST_BYTES_MISMATCH/)
  const unsafe = fixture(); unsafe.files.set('../outside.mjs', Buffer.from('x'))
  assert.throws(() => inspectCapabilityPackage(unsafe), /UNSAFE_MEMBER/)
  assert.throws(() => inspectCapabilityPackage(fixture({ version: '1.0.0-01' })), /PACKAGE_IDENTITY_INVALID/)
  const result = inspectCapabilityPackage(fixture({}, { 'page.html': '<script>dynamic()</script>', 'helper.py': 'import os' }))
  assert.equal(result.observations.unsupported.length, 2)
  assert.equal(scanCapabilitySource('large.mjs', Buffer.alloc(2 * 1024 * 1024 + 1), source).observations.unsupported[0].reason, 'SOURCE_EXCEEDS_STATIC_SCAN_BYTE_LIMIT')
  assert.ok(capabilityTokens('/* no end').some(row => row.type === 'unsupported'))
})

test('frozen registry provider kind and missing observations never prove support or N/A', () => {
  const input = fixture(); input.mapping = { targetPackageId: 'fixture', taskId: 'C-fixture', kind: 'provider', providerIds: ['expected-only'] }
  const row = inspectCapabilityPackage(input)
  assert.equal(row.mappingRequirement.evidenceClass, 'FROZEN_TARGET_REQUIREMENT_NOT_SOURCE_BEHAVIOR_PROOF')
  assert.equal(row.families.find(row => row.category === 'provider').status, 'UNRESOLVED_NOT_OBSERVED_NOT_PROVEN_ABSENT')
  assert.ok(!row.capabilities.some(row => row.name === 'expected-only'))
})

test('offline report verification rejects removed domains, forged cases, behavior claims and source hashes', () => {
  const pkg = inspectCapabilityPackage(fixture()), actual = { schemaVersion: 1, packages: [pkg], discovery: [{ recordId: 'DISC-fixture' }], native: [{ domain: 'fixture-native' }], latestDifferences: { snapshots: [{ kind: 'fixture-snapshot' }] }, counts: { packages: 1, discovery: 1, native: 1 }, acceptance: 'NOT_RUN' }
  assert.equal(verifyCapabilityReport(structuredClone(actual), actual).status, 'SOURCE_DECLARATIONS_AND_CASE_CANDIDATES_RECOMPUTED')
  for (const edit of [r => r.discovery.pop(), r => r.packages[0].requiredCases.pop(), r => r.packages[0].behavior = 'PASS', r => r.packages[0].manifestSha256 = 'c'.repeat(64), r => r.packages[0].capabilities[0].needsSemanticReview = false]) {
    const altered = structuredClone(actual); edit(altered)
    assert.throws(() => verifyCapabilityReport(altered, actual), /RECOMPUTATION_MISMATCH/)
  }
  assert.throws(() => verifyCapabilityReport({}, { ...actual, latestDifferences: { snapshots: [] } }), /EMPTY_DOMAIN/)
})

test('evidence interning preserves exact archive/member/hash/range chains and all candidates/cases', () => {
  const original = inspectCapabilityPackage(fixture({}, { 'index.mjs': 'export const p=()=>({auth:{async refresh(){}}})' }))
  const compacted = compactCapabilityEvidence([original]), row = compacted.packages[0]
  assert.equal(row.capabilities.length, original.capabilities.length)
  assert.equal(row.requiredCases.length, original.requiredCases.length)
  const cap = row.capabilities.find(c => c.category === 'refresh'), evidence = compacted.evidenceTable[cap.evidence.evidenceRef], chain = compacted.sourceTable[evidence.sourceRef]
  assert.equal(chain.archive.sha256, source.archive.sha256)
  assert.equal(evidence.member, 'root/fixture/index.mjs')
  assert.equal(evidence.memberSha256, original.capabilities.find(c => c.category === 'refresh').evidence.memberSha256)
  assert.deepEqual(evidence.range, original.capabilities.find(c => c.category === 'refresh').evidence.range)
  const scalar = fixture({ magpie: { provider: 'qoder' } })
  assert.equal(manifestCapabilities(scalar.manifest, scalar.files, source).capabilities.find(c => c.category === 'provider').evidence.pointer, '/magpie/provider')
  const types = scan('export type Model = string; export interface Config {}')
  assert.equal(types.capabilities.filter(c => c.category === 'entrypoint').length, 0)
  assert.ok(types.observations.exports.every(e => e.typeOnly))
})
