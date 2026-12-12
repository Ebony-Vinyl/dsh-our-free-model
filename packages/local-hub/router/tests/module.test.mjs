import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { API_PREFIX, createHubApi } from '../../api.mjs'
import { createRegistry } from '../../registry.mjs'
import { LocalHubError } from '../../contracts.mjs'
import { createRouterModule } from '../index.mjs'
import { classifyDifficultyLocally, estimatePromptTokens } from '../difficulty.mjs'

async function listen(server) {
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  return `http://127.0.0.1:${server.address().port}`
}

async function closeServer(server) {
  server.closeAllConnections()
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
}

async function setup(t, { classification = false, execution = false, timeoutMs = 1000, ignoreSignal = false } = {}) {
  const controller = new AbortController(), requests = []
  let notifyExecution
  const firstExecution = new Promise(resolve => { notifyExecution = resolve })
  const service = createServer(async (req, res) => {
    try {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const body = JSON.parse(Buffer.concat(chunks).toString())
      requests.push({ path: req.url, body })
      const prompt = body.prompt ?? body.messages?.[0]?.content
      if (req.url === '/execute') notifyExecution()
      if (prompt === 'hang') return
      if (prompt === 'service-error') { res.writeHead(500); res.end('Private HTTP failure'); return }
      let value
      if (req.url === '/classify') {
        value = prompt === 'invalid-response' ? { score: 2, band: 'hard', reasons: ['Invalid score.'] } : classifyDifficultyLocally(prompt)
      } else {
        const answer = `Processed by HTTP: ${prompt}`
        const input = estimatePromptTokens(prompt), output = estimatePromptTokens(answer)
        value = { answer, ...(prompt === 'no-usage' ? {} : { usage: { input_tokens: input, output_tokens: output, total_tokens: input + output } }) }
        if (prompt === 'invalid-response') value.answer = ''
        if (prompt === 'usage-extra') value.usage.internal = 'Private service metadata'
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(value))
    } catch { res.destroy() }
  })
  const serviceUrl = await listen(service)
  const send = async (path, input, signal) => {
    const response = await fetch(`${serviceUrl}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input), signal: ignoreSignal ? undefined : signal })
    if (!response.ok) throw new Error('HTTP service request failed')
    return response.json()
  }
  const ctx = { signal: controller.signal, clock: Date.now }
  const module = createRouterModule(ctx, { timeoutMs,
    ...(classification ? { classifyDifficulty: ({ prompt, signal }) => send('/classify', { prompt }, signal) } : {}),
    ...(execution ? { execute: ({ modelId, messages, signal }) => send('/execute', { modelId, messages }, signal) } : {}),
  })
  const registry = await createRegistry(ctx, { factories: [() => module] })
  const api = createHubApi({ ctx, registry, status: registry.snapshot })
  const management = createServer((req, res) => { void api(req, res, { privileged: true, authenticated: true }).catch(() => res.destroy()) })
  const managementUrl = await listen(management)
  t.after(async () => { await registry.close(); await closeServer(management); await closeServer(service) })
  async function request(path, body, method = 'POST') {
    const response = await fetch(`${managementUrl}${API_PREFIX}/router${path}`, { method,
      headers: { 'content-type': 'application/json' }, ...(method === 'GET' ? {} : { body: JSON.stringify(body) }) })
    return { status: response.status, body: await response.json() }
  }
  const handle = path => module.routes.find(route => route.path === `/router${path}`).handle
  return { module, registry, ctx, controller, requests, request, handle, firstExecution }
}

test('router registration publishes tested experimental capabilities and profiles', async t => {
  const environment = await setup(t)
  assert.deepEqual(environment.registry.moduleIds(), ['router'])
  assert.deepEqual(environment.registry.capabilities(), ['routing.route', 'routing.escalate'].map(id => ({ id, state: 'experimental', evidence: { level: 'TESTED' } })))
  const response = await environment.request('/profiles', undefined, 'GET')
  assert.equal(response.status, 200)
  assert.equal(response.body.profiles[0].defaultTier, 'balanced')
  assert.deepEqual(response.body.profiles[0].tiers.map(tier => tier.tier), ['cheap', 'balanced', 'strong'])
  assert.equal(environment.module.snapshot().classifier, 'local-heuristic')
  assert.equal(environment.module.snapshot().executionReady, false)
})

test('plan uses the local heuristic and never invokes an injected execute port', async t => {
  const environment = await setup(t, { execution: true })
  const response = await environment.request('/plan', { prompt: 'What is the capital of France?' })
  assert.equal(response.status, 200)
  assert.equal(response.body.tier, 'cheap')
  assert.match(response.body.planId, /^[a-f0-9-]{36}$/)
  assert.equal(response.body.intent, 'question')
  assert.ok(response.body.estimatedCost > 0)
  assert.ok(response.body.estimatedLatencyMs > 0)
  assert.equal(response.body.candidates.length, 3)
  assert.ok(response.body.candidates.every(candidate => Number.isFinite(candidate.score) && typeof candidate.reason === 'string' && candidate.reason.length > 0))
  assert.equal(environment.requests.length, 0)
})

test('tierHint and a numeric budget are explained in plans and every candidate', async t => {
  const environment = await setup(t)
  const response = await environment.request('/plan', { prompt: 'Hello', tierHint: 'strong', budget: 0.001 })
  assert.equal(response.status, 200)
  assert.equal(response.body.tier, 'balanced')
  assert.match(response.body.modelId, /bolt/)
  assert.match(response.body.explanation, /tier hint strong/)
  assert.match(response.body.explanation, /Budget 0\.001 USD/)
  assert.deepEqual(response.body.reasons.map(reason => reason.code), ['DIFFICULTY_RECOMMENDS', 'HINT_OVERRIDES', 'BUDGET_LOWERS_TIER'])
  assert.ok(response.body.candidates.every(candidate => /tier hint strong/.test(candidate.reason) && /from strong to balanced/.test(candidate.reason)))
})

test('execute without an injected model returns 503 and the fixed reason', async t => {
  const environment = await setup(t)
  const plan = await environment.request('/plan', { prompt: 'Hello' })
  const response = await environment.request('/execute', { planId: plan.body.planId })
  assert.equal(response.status, 503)
  assert.equal(response.body.error.code, 'LH_NOT_READY')
  assert.equal(response.body.error.details.reason, 'MODEL_NOT_INJECTED')
  const route = await environment.request('/route', { prompt: 'Hello', execute: true })
  assert.equal(route.status, 503)
  assert.equal(route.body.error.details.reason, 'MODEL_NOT_INJECTED')
  assert.equal(environment.requests.length, 0)
})

test('plan classifies once and execute reaches a real HTTP service with the selected model', async t => {
  const environment = await setup(t, { classification: true, execution: true })
  const prompt = 'First derive the recurrence, then prove the algorithm.'
  const planned = await environment.request('/plan', { prompt })
  assert.equal(planned.status, 200)
  assert.equal(planned.body.tier, 'strong')
  assert.deepEqual(environment.requests, [{ path: '/classify', body: { prompt } }])
  const executed = await environment.request('/execute', { planId: planned.body.planId })
  assert.equal(executed.status, 200)
  assert.equal(executed.body.answer, `Processed by HTTP: ${prompt}`)
  assert.equal(executed.body.modelId, planned.body.modelId)
  assert.equal(executed.body.planId, planned.body.planId)
  assert.ok(executed.body.elapsedMs >= 0)
  assert.ok(executed.body.usage.total_tokens > 0)
  assert.deepEqual(environment.requests[1], { path: '/execute', body: { modelId: planned.body.modelId, messages: [{ role: 'user', content: prompt }] } })
  const repeated = await environment.request('/execute', { planId: planned.body.planId })
  assert.deepEqual(repeated.body, executed.body)
  assert.equal(environment.requests.length, 2)
  const history = await environment.request('/history', undefined, 'GET')
  assert.equal(history.body.entries[0].outcome, 'succeeded')
  assert.equal(history.body.entries[0].reviewScore, null)
})

test('route execute:false and default route use zero model calls; execute:true combines plan and result', async t => {
  const environment = await setup(t, { classification: true, execution: true })
  for (const body of [{ prompt: 'Hello', execute: false }, { prompt: 'Hello' }]) {
    const response = await environment.request('/route', body)
    assert.equal(response.status, 200)
    assert.equal(response.body.tier, 'cheap')
    assert.equal(response.body.result, undefined)
  }
  assert.equal(environment.requests.length, 0)
  const response = await environment.request('/route', { prompt: 'Hello', execute: true })
  assert.equal(response.status, 200)
  assert.equal(response.body.result.planId, response.body.planId)
  assert.equal(response.body.result.answer, 'Processed by HTTP: Hello')
  assert.deepEqual(environment.requests.map(request => request.path), ['/classify', '/execute'])
})

test('classification failures and malformed scores fail with the classify stage', async t => {
  const environment = await setup(t, { classification: true, execution: true })
  for (const prompt of ['service-error', 'invalid-response']) {
    const response = await environment.request('/plan', { prompt })
    assert.equal(response.status, 502)
    assert.equal(response.body.error.code, 'LH_OPERATION_FAILED')
    assert.equal(response.body.error.details.stage, 'classify')
    assert.doesNotMatch(JSON.stringify(response.body), /Private HTTP failure/)
  }
  assert.equal(environment.module.snapshot().historyCount, 0)
  assert.deepEqual(environment.requests.map(request => request.path), ['/classify', '/classify'])
})

test('execution preserves unknown usage as null and removes private usage metadata', async t => {
  const environment = await setup(t, { execution: true })
  const unknown = await environment.request('/route', { prompt: 'no-usage', execute: true })
  assert.equal(unknown.status, 200)
  assert.equal(unknown.body.result.usage, null)
  const extra = await environment.request('/route', { prompt: 'usage-extra', execute: true })
  assert.equal(extra.status, 200)
  assert.equal(extra.body.result.usage.internal, undefined)
  assert.doesNotMatch(JSON.stringify(extra.body), /Private service metadata/)
})

test('execution rejects HTTP failures and empty answers without exposing upstream errors', async t => {
  const environment = await setup(t, { execution: true })
  for (const prompt of ['service-error', 'invalid-response']) {
    const planned = await environment.request('/plan', { prompt })
    const response = await environment.request('/execute', { planId: planned.body.planId })
    assert.equal(response.status, 502)
    assert.equal(response.body.error.code, 'LH_OPERATION_FAILED')
    assert.doesNotMatch(JSON.stringify(response.body), /Private HTTP failure/)
  }
  const history = await environment.request('/history', undefined, 'GET')
  assert.ok(history.body.entries.every(entry => entry.outcome === 'failed'))
})

test('invalid tierHint auto, numeric budgets, unknown keys and missing plans use Local Hub errors', async t => {
  const environment = await setup(t)
  for (const body of [{ prompt: '' }, { prompt: '  ' }, { prompt: 'Hello', tierHint: 'auto' },
    { prompt: 'Hello', tierHint: null }, { prompt: 'Hello', budget: 'low' }, { prompt: 'Hello', budget: -1 },
    { prompt: 'Hello', budget: null }, { prompt: 'Hello', unknown: true }]) {
    const response = await environment.request('/plan', body)
    assert.equal(response.status, 400)
    assert.equal(response.body.error.code, 'LH_INVALID_INPUT')
  }
  const invalidRoute = await environment.request('/route', { prompt: 'Hello', execute: 'yes' })
  assert.equal(invalidRoute.status, 400)
  const missing = await environment.request('/execute', { planId: 'missing-plan' })
  assert.equal(missing.status, 404)
  assert.equal(missing.body.error.code, 'LH_NOT_FOUND')
  assert.equal(missing.body.error.details.reason, 'PLAN_NOT_FOUND')
})

test('history has at most 200 prompt summaries and evicts old executable plans', async t => {
  const environment = await setup(t)
  let firstPlan, latestPlan
  for (let index = 0; index < 205; index++) {
    const plan = await environment.handle('/plan')({ body: { prompt: `${index}: ${'中'.repeat(300)}` } })
    firstPlan ??= plan
    latestPlan = plan
  }
  const response = await environment.request('/history', undefined, 'GET')
  assert.equal(response.status, 200)
  assert.equal(response.body.entries.length, 200)
  assert.equal(response.body.entries[0].id, latestPlan.planId)
  assert.ok(response.body.entries.every(entry => entry.prompt.length === 200))
  assert.ok(response.body.entries.every(entry => entry.difficulty.reasons[0].length <= 40))
  assert.ok(response.body.entries.every(entry => entry.id !== firstPlan.planId))
  assert.equal(environment.module.snapshot().historyCount, 200)
  const missing = await environment.request('/execute', { planId: firstPlan.planId })
  assert.equal(missing.status, 404)
  assert.doesNotMatch(JSON.stringify(environment.module.snapshot()), /中/)
  assert.equal(environment.requests.length, 0)
})

test('timeout terminates an HTTP execution even when the port ignores the signal', async t => {
  const environment = await setup(t, { execution: true, timeoutMs: 30, ignoreSignal: true })
  const response = await environment.request('/route', { prompt: 'hang', execute: true })
  assert.equal(response.status, 504)
  assert.equal(response.body.error.code, 'LH_OPERATION_FAILED')
  assert.equal(response.body.error.details.reason, 'MODEL_TIMEOUT')
  assert.equal(environment.module.snapshot().activeExecutions, 0)
})

test('classification timeouts return 502 and classify stage', async t => {
  const environment = await setup(t, { classification: true, timeoutMs: 30 })
  const response = await environment.request('/plan', { prompt: 'hang' })
  assert.equal(response.status, 502)
  assert.equal(response.body.error.code, 'LH_OPERATION_FAILED')
  assert.equal(response.body.error.details.reason, 'MODEL_TIMEOUT')
  assert.equal(response.body.error.details.stage, 'classify')
})

test('request cancellation and same-plan concurrency retain explicit outcomes', async t => {
  const environment = await setup(t, { execution: true })
  const planned = await environment.request('/plan', { prompt: 'hang' })
  const controller = new AbortController()
  const executing = environment.handle('/execute')({ body: { planId: planned.body.planId }, signal: controller.signal })
  await environment.firstExecution
  const busy = await environment.request('/execute', { planId: planned.body.planId })
  assert.equal(busy.status, 409)
  assert.equal(busy.body.error.code, 'LH_BUSY')
  controller.abort()
  await assert.rejects(executing, error => error instanceof LocalHubError && error.code === 'LH_CANCELLED')
  const history = await environment.request('/history', undefined, 'GET')
  assert.equal(history.body.entries[0].outcome, 'cancelled')
})

test('module close aborts active HTTP execution, clears memory and is idempotent', async t => {
  const environment = await setup(t, { execution: true })
  const planned = await environment.request('/plan', { prompt: 'hang' })
  const executing = environment.handle('/execute')({ body: { planId: planned.body.planId } })
  await environment.firstExecution
  environment.module.close()
  environment.module.close()
  await assert.rejects(executing, error => error instanceof LocalHubError && error.code === 'LH_CLOSED')
  assert.equal(environment.module.snapshot().closed, true)
  assert.equal(environment.module.snapshot().historyCount, 0)
  const response = await environment.request('/profiles', undefined, 'GET')
  assert.equal(response.status, 503)
  assert.equal(response.body.error.code, 'LH_CLOSED')
})

test('invalid factory options fail immediately with LocalHubError', () => {
  for (const options of [null, { execute: true }, { classifyDifficulty: 'model' }, { timeoutMs: 0 }]) {
    assert.throws(() => createRouterModule({}, options), error => error instanceof LocalHubError && error.code === 'LH_INVALID_INPUT')
  }
})
