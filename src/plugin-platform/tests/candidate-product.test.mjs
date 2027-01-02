// governance: not-registered Imports buildPackage and verifyArtifact from sibling ofm-extensions/scripts/artifact-lib/index.mjs for worker/vault fixtures.
// Real native artifact, vault, worker and HTTP; synthetic provider only.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { minimalManifest } from '../../../packages/plugin-sdk/src/vectors.mjs'
import { createExtensionRuntime } from '../../extensions.js'
import { CANDIDATE_CAPABILITIES, prepareCandidateDirectory, openCandidateHost } from '../candidate.mjs'
import { buildPackage, verifyArtifact } from '../../../../ofm-extensions/scripts/artifact-lib/index.mjs'

async function fixture(t, { expired = false, recovery, direct, operation, read, enabled = true, authenticate = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-product-candidate-')), cleanups = [], calls = []
  t.after(async () => { try { for (const close of cleanups.reverse()) await close() } finally { fs.rmSync(root, { recursive: true, force: true }) } })
  const values = {
    chat: { choices: [{ index: 0, message: { content: 'chat-ok' }, finish_reason: 'stop' }] },
    responses: { object: 'response', status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'responses-ok' }] }] },
    messages: { type: 'message', content: [{ type: 'text', text: 'messages-ok' }], stop_reason: 'end_turn' },
    decision: { answers: [{ id: 'q1', type: 'boolean', value: true }] },
  }
  const server = http.createServer(async (req, res) => {
    for await (const _ of req) {}
    calls.push({ url: req.url, authorization: req.headers.authorization })
    res.setHeader('content-type', 'application/json')
    if (recovery && calls.length <= recovery.rejects) { res.writeHead(401); res.end('{"error":"synthetic-auth-expired","private":"must-not-enter-events"}'); return }
    res.end(JSON.stringify(values[req.url.split('/')[1]]))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  cleanups.push(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve) }))
  const origin = `http://127.0.0.1:${server.address().port}`, id = 'fixture-product'
  const sourceDirectory = path.join(root, id); fs.mkdirSync(sourceDirectory)
  const manifest = structuredClone(minimalManifest)
  manifest.id = id; manifest.permissions = { network: [origin], secrets: [], storage: false }
  manifest.contributes.providers = [{ id, name: 'Synthetic product provider', operationKinds: ['chat', 'responses', 'messages', ...(operation?.kinds ?? [])], authMethods: [{ id: 'key', label: 'Synthetic key', kind: 'api-key', inputSchema: {}, resumable: false }] }]
  const workerReadMethods = Object.entries(read?.worker ?? {}).map(([method, cases]) => `${JSON.stringify(method)}(input){const value=${JSON.stringify(cases)}[input.testCase];return ${JSON.stringify(method)}==='usage.read'&&input.testCase==='valid'?{...value,accountRef:input.accountRef}:value}`).join(',')
  fs.writeFileSync(path.join(sourceDirectory, 'main.mjs'), `export function createPlugin(){return {providers:{'${id}':{'request.prepare'(input){return {requestId:input.requestId,transport:'http',url:${JSON.stringify(origin)}+'/'+input.kind+'/'+input.input.segment,method:'POST',body:input.input,credentialRef:input.extensions.ofmCredentialRef,responseProtocol:({chat:'openai-chat',responses:'openai-responses',messages:'anthropic-messages'})[input.kind]}},${workerReadMethods}}}}}`)
  fs.writeFileSync(path.join(sourceDirectory, 'ofm-plugin.json'), JSON.stringify(manifest))
  fs.writeFileSync(path.join(sourceDirectory, 'LICENSE'), 'MIT synthetic fixture only\n')
  fs.writeFileSync(path.join(sourceDirectory, 'NOTICE'), 'Synthetic mechanism; no live upstream claims\n')
  fs.writeFileSync(path.join(sourceDirectory, 'ofm-build.json'), JSON.stringify({ schemaVersion: 1, files: ['main.mjs', 'ofm-plugin.json', 'ofm-build.json', 'LICENSE', 'NOTICE'], licenseFiles: ['LICENSE'], noticeFiles: ['NOTICE'] }))
  const built = buildPackage({ sourceDirectory, artifactsRoot: path.join(root, 'artifacts') }), checked = verifyArtifact(built.path)
  const binding = [{ target: 'header', name: 'authorization', secret: 'access', prefix: 'Bearer ' }]
  let authority, preflights = 0, refreshes = 0, recoveries = 0, initializedEnabled
  const options = { id, purpose: 'product', environment: {}, snapshot: { contract: 'ofm-native-mechanism/1', packages: [{ root: path.join(built.path, 'files'), manifest: checked.runtime.manifest, files: checked.runtime.files, artifactDigest: checked.descriptor.digest, runtimeContentSha256: checked.descriptor.runtimeContentSha256, enabled }] },
    initialize({ isPackageEnabled }) { initializedEnabled = isPackageEnabled(id) }, bindAuthAuthority(value) { authority = value }, trustedProviders: [{ packageId: id, providerId: id, artifactDigest: checked.descriptor.digest, credentialBindings: binding,
    requestProfiles: Object.fromEntries(['chat', 'responses', 'messages', ...(operation?.kinds ?? [])].map(kind => [kind, { origin, path: `/${kind}/{segment}`, method: 'POST', pathParams: { segment: { pattern: '^[A-Za-z0-9_-]{1,256}$' } }, credentialBindings: binding, ...(recovery ? { recoveryStatuses: [401] } : {}) }])),
    adapter: { begin: async () => ({ state: 'completed', credential: { secrets: { access: 'synthetic-old-key' }, expiresAt: Date.now() + (expired ? -1000 : 3600000) } }), step: async () => ({ state: 'waiting' }), refresh: async () => { refreshes++; return { secrets: { access: 'synthetic-fresh-key' }, expiresAt: Date.now() + 3600000 } } },
    services: { ...(recovery ? { async onRequestFailure({ request, status, diagnostic }, context) { recoveries++; assert.equal(status, 401); assert.equal(diagnostic.private, 'must-not-enter-events'); await authority.refresh(request.accountRef, { expectedRevision: context.expectedRevision, signal: context.signal }); return { retry: true, input: { ...request.input, segment: 'recovered' } } } } : {}), services: { ...(direct ? { execute: (request, context) => direct.stream(request, context) } : {}), ...(read?.host ? { read: { methods: Object.fromEntries(Object.entries(read.host).map(([method, cases]) => [method, async params => { const value = structuredClone(cases[params.testCase]); if (method === 'usage.read' && params.testCase === 'valid') value.accountRef = params.accountRef; return value }])) } } : {}), async beforeRequest({ accountRef }, context) { preflights++; if (expired && context.expectedRevision === 1) await authority.refresh(accountRef, { expectedRevision: context.expectedRevision, signal: context.signal }) } } },
  }] }
  if (operation) {
    options.permissionGrants = { [id]: ['operations', 'resources'] }
    options.trustedOperations = [{ packageId: id, providerId: id, artifactDigest: checked.descriptor.digest, kinds: operation.kinds, adapter: operation.adapter(origin) }]
  }
  const directory = path.join(root, 'candidate'); prepareCandidateDirectory(directory, options)
  const extensions = createExtensionRuntime({ dataDir: directory, hostVersion: '2.8.4', nativeHost: CANDIDATE_CAPABILITIES, nativeSnapshot: options.snapshot })
  cleanups.push(() => extensions.dispose())
  const candidate = await openCandidateHost({ directory, options, extensions, ready: extensions.init(), hostVersion: '2.8.4' })
  cleanups.push(() => candidate.close())
  const rpc = (method, params = {}) => candidate.dispatch({ method, packageId: id, providerId: id, params })
  const login = authenticate ? await rpc('auth.begin', { methodId: 'key' }) : undefined
  const execute = async (kind = 'chat', segment = 'safe') => {
    const stream = await rpc('request.execute', { request: { requestId: `request-${kind}`, accountRef: login.accountRef, kind, input: { segment }, sessionId: 'session', turnId: 'turn' } })
    const events = []; for await (const event of stream) events.push(event)
    return events
  }
  return { calls, rpc, execute, get initializedEnabled() { return initializedEnabled }, get preflights() { return preflights }, get refreshes() { return refreshes }, get recoveries() { return recoveries }, accountRef: login?.accountRef }
}

test('disabled packages expose their persisted state to host initialization', async t => {
  const h = await fixture(t, { enabled: false, authenticate: false })
  assert.equal(h.initializedEnabled, false)
})

test('declared HTTP recovery renews and reprepares once before any event is visible', async t => {
  const recovery = { rejects: 1 }, h = await fixture(t, { recovery })
  const events = await h.execute()
  assert.equal(events.at(-1).type, 'finish'); assert.equal(events.filter(row => row.type === 'start').length, 1)
  assert.equal(events.find(row => row.type === 'text').payload.text, 'chat-ok')
  assert.deepEqual(events.map(row => row.sequence), events.map((_row, index) => index))
  assert.deepEqual(h.calls.map(row => row.url), ['/chat/safe', '/chat/recovered'])
  assert.deepEqual(h.calls.map(row => row.authorization), ['Bearer synthetic-old-key', 'Bearer synthetic-fresh-key'])
  assert.equal(h.recoveries, 1); assert.equal(h.refreshes, 1)
  recovery.rejects = Infinity
  const failed = await h.execute()
  assert.equal(failed.length, 1); assert.equal(failed[0].type, 'error'); assert.equal(failed[0].sequence, 0)
  assert.equal(h.calls.length, 4); assert.equal(h.recoveries, 2)
  assert.equal(JSON.stringify(failed).includes('must-not-enter-events'), false)
})

test('non-chat operations consume the scoped production service context and exact private profiles', async t => {
  const operation = { kinds: ['decision'], adapter: origin => ({ async create(request, context) {
    assert.equal(context.providerId, 'fixture-product'); assert.match(context.artifactDigest, /^[a-f0-9]{64}$/)
    assert.equal(context.expectedRevision, 2)
    await assert.rejects(async () => context.transport.requestJson({ requestId: request.requestId, transport: 'http', method: 'POST', url: origin + '/undeclared/safe', credentialRef: context.credentialRef }), { code: 'CANDIDATE_ENDPOINT_PROFILE_MISMATCH' })
    const output = await context.transport.requestJson({ requestId: request.requestId, transport: 'http', method: 'POST', url: origin + '/decision/safe', body: request.input, credentialRef: context.credentialRef })
    return { state: 'succeeded', output }
  } }) }
  const h = await fixture(t, { expired: true, operation })
  const events = await h.execute('decision')
  assert.equal(events.at(-1).type, 'finish', JSON.stringify(events))
  assert.deepEqual(events.at(-1).result.output.answers, [{ id: 'q1', type: 'boolean', value: true }])
  assert.equal(h.refreshes, 1)
  assert.deepEqual(h.calls, [{ url: '/decision/safe', authorization: 'Bearer synthetic-fresh-key' }])
})

test('trusted non-HTTP execute enforces request sequence and private error projection', async t => {
  const direct = { async *stream(request) { yield { requestId: request.requestId, sequence: 0, type: 'error', error: { code: 'CLI_REFUSED', message: 'private-cli-output', stage: 'request', retryable: false } } } }
  const h = await fixture(t, { direct })
  const events = await h.execute(); assert.equal(events[0].error.message, 'CLI_REFUSED'); assert.equal(h.calls.length, 0)
  direct.stream = async function* (request) { yield { requestId: request.requestId, sequence: 7, type: 'finish', reason: 'stop' } }
  await assert.rejects(h.execute(), { code: 'CANDIDATE_EXECUTE_BINDING_MISMATCH' })
})

test('trusted refresh runs before expired readiness checks and prepares with the new credential reference', async t => {
  const h = await fixture(t, { expired: true })
  const events = await h.execute()
  assert.equal(events.find(event => event.type === 'text').payload.text, 'chat-ok')
  assert.equal(events.at(-1).type, 'finish')
  assert.equal(h.preflights, 1); assert.equal(h.refreshes, 1)
  assert.equal(h.calls[0].authorization, 'Bearer synthetic-fresh-key')
  const [account] = await h.rpc('accounts.list'); assert.equal(account.revision, 2)
  await h.rpc('accounts.update', { accountRef: h.accountRef, patch: { expectedRevision: account.revision, enabled: false } })
  await assert.rejects(h.execute(), { code: 'CANDIDATE_ACCOUNT_UNAVAILABLE' })
  assert.equal(h.preflights, 1); assert.equal(h.calls.length, 1)
})

test('chat Responses and Messages execute through the artifact worker and exact single-segment profiles', async t => {
  const h = await fixture(t)
  for (const kind of ['chat', 'responses', 'messages']) {
    const events = await h.execute(kind)
    assert.equal(events.find(event => event.type === 'text').payload.text, `${kind}-ok`)
    assert.equal(events.at(-1).type, 'finish')
  }
  assert.deepEqual(h.calls.map(row => row.url), ['/chat/safe', '/responses/safe', '/messages/safe'])
  for (const segment of ['%2Flogin', '../login', 'safe/extra']) await assert.rejects(h.execute('chat', segment), { code: 'CANDIDATE_ENDPOINT_PROFILE_MISMATCH' })
  assert.equal(h.calls.length, 3)
})

test('multiple providers in one package share local signer names with scoped identities on the real host', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-candidate-signers-'))
  const calls = [], servers = []
  t.after(async () => {
    for (const server of servers) await new Promise(resolve => { server.closeAllConnections(); server.close(resolve) })
    fs.rmSync(root, { recursive: true, force: true })
  })
  const server = http.createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    calls.push({ url: req.url, signature: req.headers['x-signature'], signerProvider: req.headers['x-signer-provider'] })
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end([
      `data: ${JSON.stringify({ id: 'signed-chat', object: 'chat.completion.chunk', created: 1, model: 'synthetic', choices: [{ index: 0, delta: { role: 'assistant', content: 'signed-ok' } }] })}\n\n`,
      `data: ${JSON.stringify({ id: 'signed-chat', object: 'chat.completion.chunk', created: 1, model: 'synthetic', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 } })}\n\n`,
      'data: [DONE]\n\n',
    ].join(''))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  servers.push(server)
  const origin = `http://127.0.0.1:${server.address().port}`
  const packageId = 'fixture-multi-signer'
  const providerIds = ['provider-a', 'provider-b']
  const sourceDirectory = path.join(root, packageId)
  fs.mkdirSync(sourceDirectory)
  const manifest = structuredClone(minimalManifest)
  manifest.id = packageId
  manifest.permissions = { network: [origin], secrets: [], storage: false }
  manifest.contributes.providers = providerIds.map(providerId => ({
    id: providerId, name: `Synthetic ${providerId}`, operationKinds: ['chat'],
    authMethods: [{ id: 'key', label: 'Synthetic key', kind: 'api-key', inputSchema: {}, resumable: false }],
  }))
  const pluginSource = [
    'export function createPlugin() {',
    '  return { providers: {',
    ...providerIds.map(providerId => `    ${JSON.stringify(providerId)}: { 'request.prepare'(input) { return Object.assign({ transport: 'sse', url: ${JSON.stringify(`${origin}/v1/chat/completions`)}, method: 'POST', responseProtocol: 'openai-chat' }, { requestId: input.requestId, headers: {}, body: input.input, credentialRef: input.extensions.ofmCredentialRef }) } },`),
    '  } }',
    '}',
  ].join('\n')
  new Function(pluginSource.replace('export function', 'function'))
  fs.writeFileSync(path.join(sourceDirectory, 'main.mjs'), `${pluginSource}\n`)
  fs.writeFileSync(path.join(sourceDirectory, 'ofm-plugin.json'), JSON.stringify(manifest))
  fs.writeFileSync(path.join(sourceDirectory, 'LICENSE'), 'MIT synthetic fixture only\n')
  fs.writeFileSync(path.join(sourceDirectory, 'NOTICE'), 'Synthetic mechanism; no live upstream claims\n')
  fs.writeFileSync(path.join(sourceDirectory, 'ofm-build.json'), JSON.stringify({ schemaVersion: 1, files: ['main.mjs', 'ofm-plugin.json', 'ofm-build.json', 'LICENSE', 'NOTICE'], licenseFiles: ['LICENSE'], noticeFiles: ['NOTICE'] }))
  const built = buildPackage({ sourceDirectory, artifactsRoot: path.join(root, 'artifacts') }), checked = verifyArtifact(built.path)
  const binding = [{ target: 'header', name: 'authorization', secret: 'access', prefix: 'Bearer ' }]
  const signers = {
    'shared-sign': (draft, context) => ({
      ...draft,
      headers: {
        ...draft.headers,
        'x-signature': `${context.providerId}:${context.credential?.secrets?.access ?? 'none'}`,
        'x-signer-provider': context.providerId,
      },
    }),
  }
  const buildOptions = () => ({
    id: packageId, purpose: 'product', environment: {},
    snapshot: { contract: 'ofm-native-mechanism/1', packages: [{ root: path.join(built.path, 'files'), manifest: checked.runtime.manifest, files: checked.runtime.files, artifactDigest: checked.descriptor.digest, runtimeContentSha256: checked.descriptor.runtimeContentSha256, enabled: true }] },
    trustedProviders: providerIds.map(providerId => ({
      packageId, providerId, artifactDigest: checked.descriptor.digest, credentialBindings: binding, signers,
      requestProfiles: { [`${providerId}.chat`]: { origin, path: '/v1/chat/completions', method: 'POST', signerId: 'shared-sign', credentialBindings: binding } },
      adapter: { begin: async () => ({ state: 'completed', credential: { secrets: { access: `secret-${providerId}` }, expiresAt: Date.now() + 3600000 } }), step: async () => ({ state: 'waiting' }), refresh: async () => ({ secrets: { access: `secret-${providerId}` }, expiresAt: Date.now() + 3600000 }) },
    })),
  })
  const directory = path.join(root, 'candidate')
  const options = buildOptions()
  prepareCandidateDirectory(directory, options)
  const extensions = createExtensionRuntime({ dataDir: directory, hostVersion: '2.8.4', nativeHost: CANDIDATE_CAPABILITIES, nativeSnapshot: options.snapshot })
  t.after(() => extensions.dispose())
  const candidate = await openCandidateHost({ directory, options, extensions, ready: extensions.init(), hostVersion: '2.8.4' })
  try {
    for (const providerId of providerIds) {
      const login = await candidate.dispatch({ method: 'auth.begin', packageId, providerId, params: { methodId: 'key' } })
      const stream = await candidate.dispatch({
        method: 'request.execute', packageId, providerId,
        params: { request: { requestId: `req-${providerId}`, accountRef: login.accountRef, kind: 'chat', modelId: 'synthetic', input: { messages: [{ role: 'user', content: 'hi' }] } } },
      })
      const events = []
      for await (const event of stream) events.push(event)
      assert.equal(events.at(-1).type, 'finish', JSON.stringify(events))
      assert.ok(events.some(event => event.type === 'text' && event.payload.text === 'signed-ok'))
    }
    assert.deepEqual(calls.map(row => [row.url, row.signature, row.signerProvider]), providerIds.map(providerId => ['/v1/chat/completions', `${providerId}:secret-${providerId}`, providerId]))
  } finally { await candidate.close() }

  const duplicateRoot = path.join(root, 'duplicate-signer')
  const duplicateOptions = buildOptions()
  duplicateOptions.signers = { [`ofm:${packageId}:${providerIds[0]}:shared-sign`]: draft => draft }
  prepareCandidateDirectory(duplicateRoot, duplicateOptions)
  const duplicateExtensions = createExtensionRuntime({ dataDir: duplicateRoot, hostVersion: '2.8.4', nativeHost: CANDIDATE_CAPABILITIES, nativeSnapshot: duplicateOptions.snapshot })
  try {
    await assert.rejects(
      openCandidateHost({ directory: duplicateRoot, options: duplicateOptions, extensions: duplicateExtensions, ready: duplicateExtensions.init(), hostVersion: '2.8.4' }),
      { code: 'CANDIDATE_SIGNER_IDENTITY_MISMATCH' },
    )
  } finally { duplicateExtensions.dispose() }
})

for (const branch of ['host', 'worker']) test(`${branch} read services validate model contracts and account ownership`, async context => {
  const id = 'fixture-product'
  const model = { id: 'sample-model', providerId: id, operationKinds: ['chat'], contextWindow: null, maxOutput: null, source: { version: '1.0.0', source: 'https://example.invalid/catalog', verifiedAt: null } }
  const otherAccount = { packageId: id, providerId: id, accountId: 'different-account' }
  const modelCases = {
    valid: [model],
    nonArray: { id: 'sample-model' },
    malformed: [{ id: 'sample-model', providerId: id, operationKinds: [] }],
    wrongProvider: [{ ...model, providerId: 'other-provider' }],
    wrongAccount: [{ ...model, accountRef: otherAccount }],
    malformedAccount: [{ ...model, accountRef: { packageId: id, providerId: id } }],
  }
  const usage = { accountRef: { packageId: id, providerId: id, accountId: 'placeholder-account' }, fetchedAt: null, state: 'unknown', windows: [], plan: null, credits: null, calls: null }
  const usageCases = {
    valid: usage,
    wrongAccount: { ...usage, accountRef: otherAccount },
    malformedAccount: { ...usage, accountRef: { packageId: id, providerId: id } },
    missingFields: { accountRef: usage.accountRef, state: 'unknown' },
  }
  const modelErrors = { nonArray: 'CANDIDATE_INVALID_MODELS', malformed: 'CONTRACT_INVALID', wrongProvider: 'CANDIDATE_ACCOUNT_SCOPE_DENIED', wrongAccount: 'CANDIDATE_ACCOUNT_SCOPE_DENIED', malformedAccount: 'CONTRACT_INVALID' }
  const usageErrors = { wrongAccount: 'CANDIDATE_ACCOUNT_SCOPE_DENIED', malformedAccount: 'CONTRACT_INVALID', missingFields: 'CONTRACT_INVALID' }
  const read = { [branch]: { 'models.list': modelCases, 'models.refresh': modelCases, 'usage.read': usageCases } }
  const harness = await fixture(context, { read })
  for (const method of ['models.list', 'models.refresh']) {
    assert.deepEqual(await harness.rpc(method, { accountRef: harness.accountRef, testCase: 'valid' }), [model])
    for (const [testCase, code] of Object.entries(modelErrors)) {
      await assert.rejects(harness.rpc(method, { accountRef: harness.accountRef, testCase }), { code }, `${branch} ${method} ${testCase}`)
    }
  }
  assert.deepEqual(await harness.rpc('usage.read', { accountRef: harness.accountRef, testCase: 'valid' }), { ...usage, accountRef: harness.accountRef })
  for (const [testCase, code] of Object.entries(usageErrors)) {
    await assert.rejects(harness.rpc('usage.read', { accountRef: harness.accountRef, testCase }), { code }, `${branch} usage.read ${testCase}`)
  }
})
