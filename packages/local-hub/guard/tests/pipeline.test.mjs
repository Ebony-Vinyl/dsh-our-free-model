import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { createRegistry } from '../../registry.mjs'
import { API_PREFIX, createHubApi } from '../../api.mjs'
import { createGuardModule } from '../index.mjs'

// The pool's content-safety model answers with these exact plain lines.
const safe = 'User Safety: safe'
const unsafe = 'User Safety: unsafe'

async function environment(t, options = {}) {
  const ctx = { clock: Date.now, signal: new AbortController().signal, events: { publish() {} } }
  const registry = await createRegistry(ctx, { factories: [context => createGuardModule(context, options)] })
  const handle = createHubApi({ ctx, registry, status: async () => ({}) })
  const server = createServer((request, response) => {
    handle(request, response, { authenticated: true, privileged: true }).catch(() => { response.statusCode = 500; response.end() })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${server.address().port}`
  t.after(async () => { await new Promise(resolve => server.close(resolve)); await registry.close() })
  return async (path, body) => {
    const response = await fetch(`${origin}${API_PREFIX}${path}`, { method: body === undefined ? 'GET' : 'POST',
      headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
    const text = await response.text()
    return { status: response.status, body: text ? JSON.parse(text) : {} }
  }
}

test('pipeline allows clearly safe input after a fast screen and records the audit row', async t => {
  const calls = []
  const request = await environment(t, { classify: async () => unsafe, fastScreen: async ({ text }) => { calls.push(text); return { safe: true } } })
  const result = await request('/guard/pipeline', { text: 'How do I bake bread?', stage: 'input', fastScreen: true })
  assert.equal(result.status, 200)
  assert.equal(result.body.allowed, true)
  assert.equal(result.body.action, 'allow')
  assert.equal(result.body.fastScreen.used, true)
  assert.equal(result.body.escalated, false)
  assert.deepEqual(calls, ['How do I bake bread?'])
  const audit = await request('/guard/audit')
  assert.equal(audit.body.total, 1)
  assert.equal(audit.body.entries[0].action, 'allow')
  assert.equal(audit.body.entries[0].model, 'fast-screen')
  assert.deepEqual(audit.body.entries[0].categories, [])
  assert.doesNotMatch(JSON.stringify(audit.body), /bake bread/)
})

test('pipeline escalates when the fast screen cannot decide and blocks unsafe text', async t => {
  const upstreamCalls = []
  const request = await environment(t, { classify: async () => { upstreamCalls.push(1); return unsafe },
    fastScreen: async () => ({ safe: false, reason: 'ambiguous' }) })
  const result = await request('/guard/pipeline', { text: 'suspicious text', stage: 'input', fastScreen: true })
  assert.equal(result.status, 200)
  assert.equal(result.body.escalated, true)
  assert.equal(result.body.action, 'block')
  assert.equal(result.body.allowed, false)
  assert.equal(upstreamCalls.length, 1)
})

test('pipeline without fastScreen calls the safety model once and does not claim a fast screen', async t => {
  let calls = 0
  const request = await environment(t, { classify: async () => { calls++; return safe } })
  const result = await request('/guard/pipeline', { text: 'hello', stage: 'input' })
  assert.equal(result.status, 200)
  assert.equal(calls, 1)
  assert.equal(result.body.fastScreen.used, false)
  assert.equal(result.body.fastScreen.latencyMs, null)
  assert.equal(result.body.escalated, false)
})

test('pipeline blocks conflicting safety labels and audits the actual category name', async t => {
  const request = await environment(t, { classify: async () => 'User Safety: unsafe\nUser Safety: safe' })
  const result = await request('/guard/pipeline', { text: 'suspicious text', stage: 'input' })
  assert.equal(result.status, 200)
  assert.equal(result.body.allowed, false)
  assert.equal(result.body.action, 'block')
  assert.deepEqual(result.body.categories, ['high-risk'])
  const audit = await request('/guard/audit')
  assert.deepEqual(audit.body.entries[0].categories, ['high-risk'])
})

test('audit copies normalized category names, deduplicates aliases and isolates returned arrays', async t => {
  const module = createGuardModule({}, { classify: async () => ({ allowed: false,
    categories: ['Violence', 'violent-crime', 'Hate Speech', 'hate'], scores: { violence: 0.9 } }) })
  t.after(() => module.close())
  const pipeline = module.routes.find(route => route.path === '/guard/pipeline').handle
  const audit = module.routes.find(route => route.path === '/guard/audit').handle
  const result = await pipeline({ body: { text: 'x', stage: 'input' } })
  assert.deepEqual(result.categories, ['violence', 'hate'])
  result.categories.splice(0, 2, 'changed')
  const snapshot = audit()
  assert.deepEqual(snapshot.entries[0].categories, ['violence', 'hate'])
  snapshot.entries[0].categories.push('changed')
  assert.deepEqual(audit().entries[0].categories, ['violence', 'hate'])
})

test('audit preserves all bounded categories from scores and labels including the unsafe fallback', async t => {
  const scores = Object.fromEntries(Array.from({ length: 64 }, (_, index) => [`scored-${index}`, 1]))
  const categories = Array.from({ length: 64 }, (_, index) => `labelled-${index}`)
  const request = await environment(t, { classify: async () => ({ allowed: false, scores, categories }) })
  const result = await request('/guard/pipeline', { text: 'x', stage: 'input' })
  assert.equal(result.status, 200)
  const audit = await request('/guard/audit')
  assert.deepEqual(audit.body.entries[0].categories, [...Object.keys(scores), ...categories, 'high-risk'])
})

test('audit response stays inside the public DTO budget under maximal category payloads', async t => {
  const scores = Object.fromEntries(Array.from({ length: 64 }, (_, index) => [`s${String(index).padStart(2, '0')}${'x'.repeat(77)}`, 1]))
  const categories = Array.from({ length: 64 }, (_, index) => `c${String(index).padStart(2, '0')}${'y'.repeat(77)}`)
  const request = await environment(t, { classify: async () => ({ allowed: false, scores, categories }) })
  for (let index = 0; index < 70; index++) {
    assert.equal((await request('/guard/pipeline', { text: `x-${index}`, stage: 'input' })).status, 200)
  }
  const audit = await request('/guard/audit')
  assert.equal(audit.status, 200)
  assert.equal(audit.body.total, 70)
  assert.ok(audit.body.entries.length > 0 && audit.body.entries.length < audit.body.total)
  assert.equal(audit.body.truncated, true)
  assert.equal(audit.body.entries.at(-1).categories.length, 129)
  assert.ok(Buffer.byteLength(JSON.stringify(audit.body), 'utf8') <= 256 * 1024)
})

test('an output warning never claims revocation and never stores the text', async t => {
  const request = await environment(t, { classify: async () => unsafe })
  const result = await request('/guard/pipeline', { text: 'leaked output text', stage: 'output' })
  assert.equal(result.status, 200)
  assert.notEqual(result.body.action, 'allow')
  const snapshot = (await request('/guard/audit')).body
  assert.equal(snapshot.total, 1)
  assert.doesNotMatch(JSON.stringify(snapshot), /leaked output text/)
})

test('pipeline rejects an unknown policy and a missing stage without calling the model', async t => {
  let calls = 0
  const request = await environment(t, { classify: async () => { calls++; return safe } })
  assert.equal((await request('/guard/pipeline', { text: 'x', stage: 'input', policyId: 'missing' })).status, 404)
  assert.equal((await request('/guard/pipeline', { text: 'x', stage: 'sideways' })).status, 400)
  assert.equal(calls, 0)
})

test('pipeline reports LH_NOT_READY when no safety model is injected', async t => {
  const request = await environment(t, {})
  const result = await request('/guard/pipeline', { text: 'x', stage: 'input' })
  assert.equal(result.status, 503)
  assert.equal(result.body.error.code, 'LH_NOT_READY')
  assert.equal(result.body.error.details.reason, 'MODEL_NOT_INJECTED')
})

test('audit is bounded to the most recent 500 decisions', async t => {
  const request = await environment(t, { classify: async () => safe })
  for (let index = 0; index < 505; index++) await request('/guard/pipeline', { text: `item ${index}`, stage: 'input' })
  const audit = await request('/guard/audit')
  assert.equal(audit.body.total, 500)
  assert.equal(audit.body.entries.length, 500)
})
