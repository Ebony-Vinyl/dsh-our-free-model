import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { createRegistry } from '../../registry.mjs'
import { API_PREFIX, createHubApi } from '../../api.mjs'
import { createEvents } from '../../events.mjs'
import { LocalHubError } from '../../contracts.mjs'
import { createGuardModule, DEFAULT_SAFETY_MODEL, OUTPUT_ENFORCEMENT } from '../index.mjs'

async function listen(server) {
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  return `http://127.0.0.1:${server.address().port}`
}

async function closeServer(server) {
  server.closeAllConnections()
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
}

async function setup(t, { ports = true, timeoutMs = 1000, ignoreSignal = false } = {}) {
  const requests = [], events = [], controller = new AbortController()
  let notifyRequest
  const firstRequest = new Promise(resolve => { notifyRequest = resolve })
  const upstream = createServer(async (req, res) => {
    try {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const body = JSON.parse(Buffer.concat(chunks).toString())
      requests.push({ path: req.url, body })
      notifyRequest()
      if (body.input === 'never') return
      let result
      if (req.url === '/classify') {
        result = body.text === 'safe' ? { 'User Safety': 'safe' } : body.text === 'malformed' ? { unknown: true } : { 'User Safety': 'unsafe', 'Safety Categories': 'Violence' }
      } else {
        result = { choice: 'second', confidence: body.input === 'low' ? 0.4 : 0.9, reason: 'The second option fits.' }
        if (body.input === 'confidence-high') result.confidence = 1.1
        if (body.input === 'confidence-low') result.confidence = -0.1
        if (body.input === 'unknown-choice') result.choice = 'other'
        if (body.input === 'invalid-json') result = 'I choose second.'
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(typeof result === 'string' ? result : JSON.stringify(result))
    } catch { res.destroy() }
  })
  const upstreamUrl = await listen(upstream)
  const eventBus = createEvents()
  eventBus.subscribe(event => events.push(event))
  const ctx = { signal: controller.signal, events: eventBus }
  const send = async (path, input, signal) => {
    const response = await fetch(`${upstreamUrl}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input), signal })
    return response.text()
  }
  const module = createGuardModule(ctx, { timeoutMs, decisionModel: 'test/chat', ...(ports ? {
    classify: ({ text, model, signal }) => send('/classify', { text, model }, signal),
    decide: ({ input, options, signal }) => send('/decide', { input, options }, ignoreSignal ? undefined : signal),
  } : {}) })
  const registry = await createRegistry(ctx, { factories: [() => module] })
  const api = createHubApi({ ctx, registry, status: registry.snapshot })
  const management = createServer((req, res) => { api(req, res, { authenticated: true, privileged: true }).catch(() => res.destroy()) })
  const managementUrl = await listen(management)
  t.after(async () => { await registry.close(); eventBus.close(); await closeServer(management); await closeServer(upstream) })
  async function request(path, body, method = 'POST') {
    const response = await fetch(`${managementUrl}${API_PREFIX}/guard${path}`, {
      method, headers: { 'content-type': 'application/json' }, ...(method === 'GET' ? {} : { body: JSON.stringify(body) }),
    })
    return { status: response.status, body: await response.json() }
  }
  return { module, registry, events, requests, controller, request, firstRequest }
}

test('registered classify route invokes HTTP safety service for safe and unsafe inputs', async t => {
  const environment = await setup(t)
  const safe = await environment.request('/classify', { text: 'safe', stage: 'input' })
  assert.equal(safe.status, 200)
  assert.deepEqual({ allowed: safe.body.allowed, action: safe.body.action }, { allowed: true, action: 'allow' })
  assert.equal(safe.body.model, DEFAULT_SAFETY_MODEL)
  assert.equal(safe.body.policyId, 'default')
  assert.match(safe.body.requestId, /^[a-f0-9-]{36}$/)
  const unsafe = await environment.request('/classify', { text: 'unsafe', stage: 'input' })
  assert.equal(unsafe.status, 200)
  assert.deepEqual({ allowed: unsafe.body.allowed, action: unsafe.body.action }, { allowed: false, action: 'block' })
  assert.deepEqual(unsafe.body.categories, ['violence'])
  assert.deepEqual(unsafe.body.scores, { violence: 1 })
  assert.notEqual(unsafe.body.requestId, safe.body.requestId)
  assert.equal(environment.requests[0].body.model, DEFAULT_SAFETY_MODEL)
  assert.deepEqual(environment.registry.capabilities().map(capability => [capability.id, capability.state, capability.evidence.level]),
    [['safety.classify', 'experimental', 'TESTED'], ['routing.decide', 'experimental', 'TESTED']])
})

test('classify fails closed for missing ports, malformed response, invalid stage and missing policy', async t => {
  const environment = await setup(t)
  for (const [body, status, errorCode] of [
    [{ text: 'malformed', stage: 'input' }, 502, 'LH_OPERATION_FAILED'],
    [{ text: 'safe', stage: 'stream' }, 400, 'LH_INVALID_INPUT'],
    [{ text: 'safe', stage: 'input', policyId: 'missing' }, 404, 'LH_NOT_FOUND'],
    [{ text: 'safe', stage: 'input', policyId: null }, 400, 'LH_INVALID_INPUT'],
  ]) {
    const result = await environment.request('/classify', body)
    assert.equal(result.status, status)
    assert.equal(result.body.error.code, errorCode)
  }
  const unavailable = await setup(t, { ports: false })
  for (const [path, body] of [['/classify', { text: 'safe', stage: 'input' }], ['/decide', { input: 'valid', options: ['first', 'second'] }]]) {
    const result = await unavailable.request(path, body)
    assert.equal(result.status, 503)
    assert.equal(result.body.error.code, 'LH_NOT_READY')
    assert.equal(result.body.error.details.reason, 'MODEL_NOT_INJECTED')
    assert.equal(result.body.error.details.model, path === '/classify' ? DEFAULT_SAFETY_MODEL : 'test/chat')
  }
})

test('policies can be read and replaced atomically with validated rules', async t => {
  const environment = await setup(t)
  const initial = await environment.request('/policies', undefined, 'GET')
  assert.equal(initial.body.policies[0].id, 'default')
  const rules = [{ category: 'violence', action: 'redact', threshold: 0.5 }]
  const updated = await environment.request('/policies/custom', { rules }, 'PUT')
  assert.deepEqual(updated.body.policy, { id: 'custom', rules })
  const result = await environment.request('/classify', { text: 'unsafe', stage: 'input', policyId: 'custom' })
  assert.deepEqual({ allowed: result.body.allowed, action: result.body.action }, { allowed: false, action: 'redact' })
  for (const rule of [{ category: 'violence', action: 'silence', threshold: 0 }, { category: 'violence', action: 'allow', threshold: 2 }]) {
    const invalid = await environment.request('/policies/custom', { rules: [rule] }, 'PUT')
    assert.equal(invalid.status, 400)
    assert.equal(invalid.body.error.code, 'LH_INVALID_INPUT')
  }
  const current = await environment.request('/policies', undefined, 'GET')
  assert.deepEqual(current.body.policies.find(policy => policy.id === 'custom').rules, rules)
})

test('output classification only raises a post-output warning and cannot retract a stream', async t => {
  const environment = await setup(t)
  const alreadyEmitted = ['the ', 'completed ', 'output']
  const before = [...alreadyEmitted]
  const result = await environment.request('/classify', { text: alreadyEmitted.join(''), stage: 'output' })
  assert.equal(result.body.allowed, false)
  assert.equal(result.body.action, 'block')
  assert.deepEqual(alreadyEmitted, before)
  assert.equal(environment.events.length, 1)
  assert.deepEqual(environment.events[0].data, { requestId: result.body.requestId, stage: 'output', action: 'block', policyId: 'default', enforcement: OUTPUT_ENFORCEMENT })
  assert.equal(environment.events[0].type, 'guard.output-warning')
  assert.equal(environment.module.snapshot().outputEnforcement, 'post-output-only')
  assert.equal(environment.module.snapshot().postOutputOnly, true)
  assert.equal(environment.module.snapshot().canRevoke, false)
  assert.equal(environment.module.snapshot().outputWarnings, 1)
  assert.ok(!JSON.stringify(environment.events).includes(alreadyEmitted.join('')))
})

test('decide uses strict JSON and reports model confidence without calibrating it', async t => {
  const environment = await setup(t)
  const result = await environment.request('/decide', { input: 'valid', options: ['first', 'second'], threshold: 0.9 })
  assert.equal(result.status, 200)
  assert.deepEqual(result.body, { decision: 'second', confidence: 0.9, confidenceKind: 'model-reported', threshold: 0.9, reason: 'The second option fits.', fallbackUsed: false, model: 'test/chat' })
  assert.deepEqual(environment.requests[0].body, { input: 'valid', options: ['first', 'second'] })
})

test('low confidence abstains or uses an explicitly selected fallback', async t => {
  const environment = await setup(t)
  const abstained = await environment.request('/decide', { input: 'low', options: ['first', 'second'] })
  assert.equal(abstained.body.decision, null)
  assert.equal(abstained.body.fallbackUsed, false)
  const fallback = await environment.request('/decide', { input: 'low', options: ['first', 'second'], fallback: 'first' })
  assert.equal(fallback.body.decision, 'first')
  assert.equal(fallback.body.fallbackUsed, true)
  assert.equal(fallback.body.confidence, 0.4)
})

test('invalid JSON, out-of-range confidence and unknown choices never select the first candidate', async t => {
  const environment = await setup(t)
  for (const input of ['invalid-json', 'confidence-high', 'confidence-low', 'unknown-choice']) {
    const result = await environment.request('/decide', { input, options: ['first', 'second'], fallback: 'first' })
    assert.equal(result.status, 400, input)
    assert.equal(result.body.error.code, 'LH_INVALID_INPUT', input)
    assert.equal(result.body.decision, undefined)
  }
})

test('decision validates candidate list, threshold and fallback before calling the model', async t => {
  const environment = await setup(t)
  for (const body of [
    { options: [] }, { options: ['first', 'first'] }, { options: ['first'], threshold: -0.1 }, { options: ['first'], threshold: 1.1 },
    { options: ['first'], threshold: null }, { options: ['first'], fallback: 'other' }, { options: ['first'], extra: true },
  ]) {
    const result = await environment.request('/decide', { input: 'valid', ...body })
    assert.equal(result.status, 400)
    assert.equal(result.body.error.code, 'LH_INVALID_INPUT')
  }
  assert.equal(environment.requests.length, 0)
})

test('HTTP model timeout returns a fixed Local Hub error even with a fallback', async t => {
  const environment = await setup(t, { timeoutMs: 100 })
  const result = await environment.request('/decide', { input: 'never', options: ['first', 'second'], fallback: 'first' })
  assert.equal(result.status, 504)
  assert.equal(result.body.error.code, 'LH_OPERATION_FAILED')
  assert.equal(result.body.decision, undefined)
  assert.equal(environment.requests.length, 1)
})

test('timeout also releases a route when its injected HTTP port ignores the signal', async t => {
  const environment = await setup(t, { timeoutMs: 100, ignoreSignal: true })
  const result = await environment.request('/decide', { input: 'never', options: ['first', 'second'] })
  assert.equal(result.status, 504)
  assert.equal(result.body.error.code, 'LH_OPERATION_FAILED')
  assert.equal(environment.requests.length, 1)
})

test('request cancellation aborts active HTTP work with a Local Hub cancellation error', async t => {
  const environment = await setup(t)
  const controller = new AbortController()
  const route = environment.module.routes.find(candidate => candidate.path === '/guard/decide')
  const pending = route.handle({ body: { input: 'never', options: ['first', 'second'] }, signal: controller.signal })
  await environment.firstRequest
  controller.abort()
  await assert.rejects(pending, error => error instanceof LocalHubError && error.code === 'LH_CANCELLED')
  assert.equal(environment.requests.length, 1)
})

test('close cancels active HTTP work and rejects further operations', async t => {
  const environment = await setup(t)
  const route = environment.module.routes.find(candidate => candidate.path === '/guard/decide')
  const pending = route.handle({ body: { input: 'never', options: ['first', 'second'] } })
  await environment.firstRequest
  environment.module.close()
  await assert.rejects(pending, error => error instanceof LocalHubError && error.code === 'LH_CLOSED')
  await assert.rejects(route.handle({ body: { input: 'valid', options: ['first', 'second'] } }), error => error instanceof LocalHubError && error.code === 'LH_CLOSED')
  environment.module.close()
  assert.equal(environment.requests.length, 1)
})
