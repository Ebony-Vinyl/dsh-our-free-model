import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { createRegistry } from '../../registry.mjs'
import { API_PREFIX, createHubApi } from '../../api.mjs'
import { LocalHubError } from '../../contracts.mjs'
import { createReviewModule, DEFAULT_REVIEW_MODEL, ESCALATION_REVIEW_MODEL } from '../index.mjs'
import { extractJudgeJson } from '../judge.mjs'

async function serve(context, handler) {
  const server = createServer((request, response) => {
    Promise.resolve(handler(request, response)).catch(() => {
      if (!response.headersSent) response.writeHead(500, { 'content-type': 'application/json' })
      response.end('{"error":"helper failure"}')
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  context.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve) }))
  return `http://127.0.0.1:${server.address().port}`
}

async function readRequest(request) {
  const chunks = []
  for await (const chunk of request) chunks.push(chunk)
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

async function modelService(context, { structuredJudge = false } = {}) {
  const calls = []
  const entered = Promise.withResolvers()
  const url = await serve(context, async (request, response) => {
    const body = await readRequest(request)
    calls.push({ path: request.url, ...body })
    entered.resolve()
    if (body.task === 'slow') await new Promise(resolve => setTimeout(resolve, 150))
    response.setHeader('content-type', 'application/json')
    if (request.url === '/generate') {
      const score = body.task === 'always-fail' ? 0.2 : body.modelId === ESCALATION_REVIEW_MODEL ? 0.9 : 0.65
      response.end(JSON.stringify({ answer: `[score=${score}] Improved answer for ${body.task}` }))
      return
    }
    if (body.task === 'invalid-json') { response.end('{"criteria":'); return }
    if (body.task === 'upstream-error') { response.writeHead(503); response.end('{}'); return }
    const marker = /^\[score=([0-9.]+)\]/.exec(body.answer)
    const score = marker ? Number(marker[1]) : 0.4
    const evaluation = { criteria: body.rubric.criteria.map(({ id }) => ({ id, score, reason: `Answer satisfies ${id} at ${score}` })), score, verdict: score >= 0.8 ? 'pass' : score >= 0.5 ? 'revise' : 'fail' }
    response.end(`\x60\x60\x60json\n${JSON.stringify(evaluation)}\n\x60\x60\x60`)
  })
  async function post(path, input, signal) {
    const response = await fetch(`${url}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input), signal })
    if (!response.ok) throw new LocalHubError('LH_OPERATION_FAILED', 502)
    return response
  }
  return { calls, entered: entered.promise, ports: {
    judge: async ({ signal, ...input }) => {
      const text = await (await post('/judge', input, signal)).text()
      return structuredJudge ? extractJudgeJson(text) : text
    },
    generate: async ({ signal, ...input }) => (await post('/generate', input, signal)).json(),
  } }
}

async function managementService(context, options = {}) {
  const controller = new AbortController()
  const ctx = { signal: controller.signal, clock: Date.now }
  const registry = await createRegistry(ctx, { factories: [hubContext => createReviewModule(hubContext, options)] })
  context.after(() => registry.close())
  const api = createHubApi({ ctx, registry, status: () => ({}) })
  const address = await serve(context, (request, response) => api(request, response, { authenticated: true, privileged: true }))
  return { controller, registry, module: registry.module('review'), async request(path, body) {
    const response = await fetch(`${address}${API_PREFIX}${path}`, body === undefined ? {} : {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    })
    return { status: response.status, body: await response.json() }
  } }
}

const runBody = (task = 'Explain the answer', answer = '[score=0.4] Initial answer') => ({ task, answer, rubricId: 'correctness' })

test('module registers both experimental capabilities and independent rubric copies', async context => {
  const hub = await managementService(context)
  assert.deepEqual(hub.registry.moduleIds(), ['review'])
  assert.deepEqual(hub.registry.capabilities(), ['review.judge', 'review.escalate'].map(id => ({ id, state: 'experimental', evidence: { level: 'TESTED' } })))
  const response = await hub.request('/review/rubrics')
  assert.equal(response.status, 200)
  assert.deepEqual(response.body.rubrics.map(({ id }) => id), ['correctness', 'code', 'writing'])
  response.body.rubrics[0].criteria[0].weight = 1
  assert.equal((await hub.request('/review/rubrics')).body.rubrics[0].criteria[0].weight, 0.5)
  assert.equal(hub.module.snapshot().ready, false)
})

test('run without an injected judge returns HTTP 503 and MODEL_NOT_INJECTED details', async context => {
  const hub = await managementService(context)
  const response = await hub.request('/review/run', runBody())
  assert.equal(response.status, 503)
  assert.equal(response.body.error.code, 'LH_NOT_READY')
  assert.equal(response.body.error.details.reason, 'MODEL_NOT_INJECTED')
  assert.equal(response.body.error.details.stage, 'judge')
  assert.deepEqual((await hub.request('/review/history')).body.entries, [])
})

test('run and improve cross real HTTP servers, pass strict prompts, and stop on pass', async context => {
  const upstream = await modelService(context, { structuredJudge: true })
  const hub = await managementService(context, upstream.ports)
  const initial = await hub.request('/review/run', runBody())
  assert.equal(initial.status, 200)
  assert.equal(initial.body.score, 0.4)
  assert.equal(initial.body.verdict, 'fail')
  assert.equal(initial.body.judgeModel, DEFAULT_REVIEW_MODEL)
  assert.ok(initial.body.criteria.every(criterion => criterion.reason && criterion.label && Number.isFinite(criterion.weight)))
  assert.ok(initial.body.issues.length)
  assert.ok(initial.body.elapsedMs >= 0)
  const improved = await hub.request('/review/improve', { reviewId: initial.body.id })
  assert.equal(improved.status, 200)
  assert.deepEqual(improved.body.rounds.map(({ score }) => score), [0.65, 0.9])
  assert.deepEqual(improved.body.rounds.map(({ round }) => round), [1, 2])
  assert.equal(improved.body.final.verdict, 'pass')
  assert.equal(improved.body.final.answer, improved.body.rounds.at(-1).answer)
  assert.equal(improved.body.escalated, true)
  assert.equal(improved.body.modelId, ESCALATION_REVIEW_MODEL)
  assert.deepEqual(upstream.calls.map(({ path }) => path), ['/judge', '/generate', '/judge', '/generate', '/judge'])
  assert.deepEqual(upstream.calls.map(({ modelId }) => modelId), [DEFAULT_REVIEW_MODEL, DEFAULT_REVIEW_MODEL, DEFAULT_REVIEW_MODEL, ESCALATION_REVIEW_MODEL, ESCALATION_REVIEW_MODEL])
  assert.match(upstream.calls[0].prompt, /strict JSON object/)
  assert.equal(upstream.calls[1].feedback.verdict, 'fail')
  assert.equal(upstream.calls[1].feedback.answerSummary, runBody().answer)
  assert.equal(upstream.calls[3].feedback.verdict, 'revise')
  const history = (await hub.request('/review/history')).body.entries
  assert.equal(history.length, 1)
  assert.equal(history[0].id, initial.body.id)
  assert.equal(history[0].score, 0.9)
  assert.equal(history[0].escalated, true)
})

test('improve clamps requested rounds to three and records the actual ultra switch', async context => {
  const upstream = await modelService(context)
  const hub = await managementService(context, upstream.ports)
  const initial = await hub.request('/review/run', runBody('always-fail'))
  const improved = await hub.request('/review/improve', { reviewId: initial.body.id, maxRounds: 99 })
  assert.equal(improved.status, 200)
  assert.equal(improved.body.rounds.length, 3)
  assert.equal(improved.body.final.score, 0.2)
  assert.equal(improved.body.final.verdict, 'fail')
  assert.equal(improved.body.escalated, true)
  assert.equal(improved.body.modelId, ESCALATION_REVIEW_MODEL)
  assert.deepEqual(upstream.calls.filter(({ path }) => path === '/generate').map(({ modelId }) => modelId), [DEFAULT_REVIEW_MODEL, ESCALATION_REVIEW_MODEL, ESCALATION_REVIEW_MODEL])
})

test('one-round failure and same-model ultra retries do not report an escalation', async context => {
  const upstream = await modelService(context)
  const hub = await managementService(context, upstream.ports)
  const initial = await hub.request('/review/run', runBody('always-fail'))
  const oneRound = await hub.request('/review/improve', { reviewId: initial.body.id, maxRounds: 1 })
  assert.equal(oneRound.status, 200)
  assert.equal(oneRound.body.rounds.length, 1)
  assert.equal(oneRound.body.modelId, DEFAULT_REVIEW_MODEL)
  assert.equal(oneRound.body.escalated, false)
  const ultraRetries = await hub.request('/review/improve', { reviewId: initial.body.id, modelId: ESCALATION_REVIEW_MODEL })
  assert.equal(ultraRetries.status, 200)
  assert.equal(ultraRetries.body.rounds.length, 3)
  assert.equal(ultraRetries.body.modelId, ESCALATION_REVIEW_MODEL)
  assert.equal(ultraRetries.body.escalated, false)
})

test('missing generation port returns HTTP 503 without pretending to improve', async context => {
  const upstream = await modelService(context)
  const hub = await managementService(context, { judge: upstream.ports.judge })
  const initial = await hub.request('/review/run', runBody())
  const response = await hub.request('/review/improve', { reviewId: initial.body.id })
  assert.equal(response.status, 503)
  assert.equal(response.body.error.code, 'LH_NOT_READY')
  assert.equal(response.body.error.details.reason, 'MODEL_NOT_INJECTED')
  assert.equal(response.body.error.details.stage, 'generate')
  assert.equal(upstream.calls.length, 1)
})

test('invalid judge JSON and upstream failures remain operation errors', async context => {
  const upstream = await modelService(context)
  const hub = await managementService(context, upstream.ports)
  for (const task of ['invalid-json', 'upstream-error']) {
    const response = await hub.request('/review/run', runBody(task))
    assert.equal(response.status, 502)
    assert.equal(response.body.error.code, 'LH_OPERATION_FAILED')
  }
  assert.deepEqual((await hub.request('/review/history')).body.entries, [])
})

async function fillHistory(hub, bodyAt) {
  // The two loopback servers share one event loop. On macOS a burst of 200
  // new connections overflows the default listen backlog (128) before accept.
  const batchSize = process.platform === 'darwin' ? 100 : 200
  const responses = []
  for (let start = 0; start < 200; start += batchSize) {
    responses.push(...await Promise.all(Array.from({ length: batchSize }, (_, i) =>
      hub.request('/review/run', bodyAt(start + i)))))
  }
  assert.equal(responses.length, 200)
  assert.ok(responses.every(response => response.status === 200))
}

test('history retains only 200 entries and the first 200 answer characters', async context => {
  const upstream = await modelService(context)
  const hub = await managementService(context, upstream.ports)
  const first = await hub.request('/review/run', runBody('first'))
  const answer = 'x'.repeat(250) + 'ANSWER_FULLTEXT_TAIL'
  await fillHistory(hub, index => runBody(`task-${index}`, answer))
  const history = (await hub.request('/review/history')).body.entries
  assert.equal(history.length, 200)
  assert.ok(history.every(entry => entry.answer === answer.slice(0, 200)))
  assert.ok(history.every(entry => entry.id !== first.body.id))
  assert.ok(!JSON.stringify(history).includes('ANSWER_FULLTEXT_TAIL'))
  assert.equal(hub.module.snapshot().historyCount, 200)
  assert.equal((await hub.request('/review/improve', { reviewId: first.body.id })).status, 404)
})

test('large Unicode history stays within the shared management response budget', async context => {
  const upstream = await modelService(context)
  const hub = await managementService(context, upstream.ports)
  await fillHistory(hub, index => runBody(`${'题'.repeat(200)}${index}`, '答'.repeat(250)))
  const response = await hub.request('/review/history')
  assert.equal(response.status, 200)
  assert.ok(response.body.entries.length > 0 && response.body.entries.length < 200)
  assert.ok(response.body.entries.every(entry => entry.answer === '答'.repeat(200)))
  assert.ok(Buffer.byteLength(JSON.stringify(response.body)) <= 240 * 1024)
  assert.equal(hub.module.snapshot().historyCount, 200)
})

test('invalid inputs and unknown review ids do not call the model service', async context => {
  const upstream = await modelService(context)
  const hub = await managementService(context, upstream.ports)
  for (const body of [{ ...runBody(), task: ' ' }, { ...runBody(), answer: '' }, { ...runBody(), rubricId: 'unknown' }, { ...runBody(), unexpected: true }, { ...runBody(), modelId: '../escape' }]) {
    const response = await hub.request('/review/run', body)
    assert.ok([400, 404].includes(response.status))
  }
  assert.equal((await hub.request('/review/improve', { reviewId: 'unknown' })).status, 404)
  assert.equal(upstream.calls.length, 0)
  const initial = await hub.request('/review/run', runBody())
  for (const maxRounds of [0, -1, 1.5, '3']) {
    assert.equal((await hub.request('/review/improve', { reviewId: initial.body.id, maxRounds })).status, 400)
  }
})

test('multibyte task and answer limits remain reachable through the HTTP body limit', async context => {
  const upstream = await modelService(context)
  const hub = await managementService(context, upstream.ports)
  const task = '题'.repeat(16000), answer = '答'.repeat(16000)
  const response = await hub.request('/review/run', runBody(task, answer))
  assert.equal(response.status, 200)
  assert.equal(response.body.task, task)
  assert.equal(response.body.answer, answer)
  assert.equal(response.body.criteria.length, 3)
})

test('model timeout produces a bounded HTTP 504 with no history entry', async context => {
  const upstream = await modelService(context)
  const hub = await managementService(context, { ...upstream.ports, timeoutMs: 15 })
  const response = await hub.request('/review/run', runBody('slow'))
  assert.equal(response.status, 504)
  assert.equal(response.body.error.code, 'LH_OPERATION_FAILED')
  assert.equal(response.body.error.details.reason, 'MODEL_TIMEOUT')
  assert.deepEqual((await hub.request('/review/history')).body.entries, [])
})

test('request cancellation stops in-flight calls and module close is idempotent', async context => {
  const upstream = await modelService(context)
  const module = createReviewModule({ signal: new AbortController().signal }, upstream.ports)
  context.after(() => module.close())
  const route = module.routes.find(candidate => candidate.path === '/review/run')
  const cancellation = new AbortController()
  const pending = route.handle({ body: runBody('slow'), signal: cancellation.signal })
  await upstream.entered
  cancellation.abort()
  await assert.rejects(pending, error => error.code === 'LH_CANCELLED')
  module.close()
  module.close()
  await assert.rejects(route.handle({ body: runBody() }), error => error.code === 'LH_CLOSED')
  assert.equal(module.snapshot().historyCount, 0)
})

test('module honors configured thresholds at the HTTP boundary', async context => {
  const upstream = await modelService(context)
  const hub = await managementService(context, { ...upstream.ports, thresholds: { pass: 0.9, revise: 0.6 } })
  const response = await hub.request('/review/run', runBody('Threshold task', '[score=0.8] Answer'))
  assert.equal(response.status, 200)
  assert.equal(response.body.score, 0.8)
  assert.equal(response.body.verdict, 'revise')
  assert.match(upstream.calls[0].prompt, /score >= 0\.9 is pass/)
})
