import test from 'node:test'
import assert from 'node:assert/strict'
import { createNativeProductModels } from '../product-models.mjs'
import { subscriptionCatalog } from '../../subscription-adapter.js'
import { STATS_INITIAL } from '../../store.js'
import { createUsageReadModel } from '../usage-read-model.mjs'

function setup() {
  const scope = { packageId: 'sample', providerId: 'sample' }, accountRef = { ...scope, accountId: 'account' }
  let enabled = true, changed
  const requests = []
  const candidate = {
    onChanged(listener) { changed = listener; return () => { changed = undefined } },
    async dispatch(input, context) {
      if (input.method === 'accounts.list') return [{ accountRef, enabled, state: 'ready', order: 0, modelAllowlist: [] }]
      if (input.method === 'models.list') return [{ id: 'test/model', providerId: 'sample', contextWindow: null, maxOutput: null, operationKinds: ['chat'] }]
      if (input.method === 'request.execute') {
        requests.push({ ...input.params.request, signal: context.signal })
        return (async function* () {
          const events = [
            { type: 'text', payload: { text: 'real wire shape', index: 0 } },
            { type: 'reasoning', payload: { text: 'thought', index: 0 } },
            { type: 'tool-call', payload: { index: 0, toolId: 'call-1', name: 'search', fragment: '{"q":' } },
            { type: 'tool-call', payload: { index: 0, fragment: '"test"}' } },
            { type: 'usage', usage: { accountRef, fetchedAt: Date.now(), state: 'known', plan: null, credits: null, calls: null, windows: [{ id: 'input_tokens', unit: 'tokens', state: 'known', used: 5, limit: null, remaining: null, resetsAt: null }, { id: 'output_tokens', unit: 'tokens', state: 'known', used: 3, limit: null, remaining: null, resetsAt: null }] } },
            { type: 'finish', reason: 'tool_calls' },
          ]
          for (const [sequence, event] of events.entries()) yield { ...event, requestId: input.params.request.requestId, sequence }
        })()
      }
      throw new Error(input.method)
    },
  }
  const runtime = createNativeProductModels({ candidate, snapshot: { packages: [{ manifest: { id: 'sample', contributes: { providers: [{ id: 'sample' }] } } }] } })
  return { runtime, requests, candidate, disable() { enabled = false; changed?.() } }
}

test('native catalog enters existing picker without guessed model capacities', async () => {
  const { runtime } = setup()
  await runtime.refresh()
  const [row] = subscriptionCatalog(runtime)
  assert.equal(row.id, 'subscription:native:sample:sample:test%2Fmodel')
  assert.equal(row.nativeProvider, true)
  assert.equal(row.contextWindow, undefined)
  assert.equal(row.maxOutput, undefined)
  runtime.close()
})

test('completion passes scoped account, normalized messages, tools, cancellation and folds events', async () => {
  const { runtime, requests } = setup()
  await runtime.refresh()
  const chunks = [], controller = new AbortController()
  const outcome = await runtime.complete({ model: runtime.catalog()[0].id, messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }], tools: [{ name: 'search', parameters: { type: 'object' } }], signal: controller.signal }, chunk => chunks.push(chunk))
  assert.equal(requests[0].accountRef.accountId, 'account')
  assert.equal(requests[0].modelId, 'test/model')
  assert.equal(requests[0].input.messages[0].content, 'hello')
  assert.equal(requests[0].input.tools[0].function.name, 'search')
  assert.equal(requests[0].signal, controller.signal)
  assert.equal(outcome.text, 'real wire shape')
  assert.equal(outcome.reasoning, 'thought')
  assert.equal(outcome.toolCalls[0].arguments, '{"q":"test"}')
  assert.equal(outcome.usage.prompt_tokens, 5)
  assert.equal(chunks.at(-1).reason.kind, 'tool-calls')
  runtime.close()
})

test('disabled native account cannot dispatch from a stale picker entry', async () => {
  const { runtime, disable, requests } = setup()
  await runtime.refresh()
  const id = runtime.catalog()[0].id
  disable()
  await assert.rejects(runtime.complete({ model: id, messages: [] }), error => ['AUTH_REQUIRED', 'NOT_FOUND'].includes(error.code))
  assert.equal(requests.length, 0)
  runtime.close()
})

test('upstream error status and retryability reach the existing gateway completion seam', async () => {
  const accountRef = { packageId: 'sample', providerId: 'sample', accountId: 'account' }
  const candidate = { async dispatch({ method }) {
    if (method === 'accounts.list') return [{ accountRef, enabled: true, state: 'ready', order: 0 }]
    if (method === 'models.list') return [{ id: 'sample-model', operationKinds: ['chat'] }]
    return (async function* () { yield { type: 'error', error: { code: 'SAMPLE_QUOTA', message: 'SAMPLE_QUOTA', retryable: false, details: { status: 429 } } } })()
  } }
  const runtime = createNativeProductModels({ candidate, snapshot: { packages: [{ manifest: { id: 'sample', contributes: { providers: [{ id: 'sample' }] } } }] } })
  await runtime.refresh()
  await assert.rejects(runtime.complete({ model: runtime.catalog()[0].id, messages: [] }), error => error.code === 'SAMPLE_QUOTA' && error.statusCode === 429 && error.retryable === false)
  runtime.close()
})

test('host hooks surround actual completion and gateway input cannot claim local sticky memory', async () => {
  const { runtime, requests, candidate } = setup(), events = []
  candidate.applyHooks = async (event, context) => {
    events.push({ event: structuredClone(event), context })
    return { event: event.type === 'messages' ? { ...event, payload: { ...event.payload, messages: [{ role: 'system', content: 'owner enabled context' }, ...event.payload.messages] } } : event, cancelled: false }
  }
  await runtime.refresh()
  const model = runtime.catalog()[0].id
  await runtime.complete({ model, messages: [{ role: 'user', content: 'hello' }], sessionId: 'same-client-session', ofmHostContext: { origin: 'gateway-key' } })
  assert.equal(requests[0].input.messages[0].content, 'owner enabled context')
  assert.equal(events[0].context.origin, 'gateway-key')
  const completed = events.find(row => row.context.phase === 'response')
  assert.equal(completed.context.success, true)
  assert.equal(completed.event.payload.request.messages[0].content, 'hello')
  assert.equal(completed.event.payload.response.choices[0].message.content, 'real wire shape')
  await runtime.complete({ model, messages: [{ role: 'user', content: 'hello' }], sessionId: 'same-client-session', ofmHostContext: { origin: 'gateway-key' } })
  const starts = events.filter(row => row.context.phase === 'request')
  assert.notEqual(starts[0].context.sessionId, starts[1].context.sessionId)
  runtime.close()
})

test('hook model changes resolve only current allowed models and always release private request state', async () => {
  const { runtime, requests, candidate } = setup(), phases = []
  const original = candidate.dispatch
  candidate.dispatch = async (input, context) => input.method === 'models.list' ? [{ id: 'first', upstreamId: 'first', operationKinds: ['chat'] }, { id: 'second', upstreamId: 'second', operationKinds: ['chat'] }] : original(input, context)
  let target = 'second'
  candidate.applyHooks = async (event, context) => {
    phases.push(context.phase)
    return { event: event.type === 'messages' ? { ...event, payload: { ...event.payload, model: target } } : event, cancelled: false }
  }
  await runtime.refresh()
  await runtime.complete({ model: runtime.catalog()[0].id, messages: [] })
  assert.equal(requests[0].modelId, 'second'); assert.equal(requests[0].input.model, 'second')
  assert.ok(phases.includes('stream')); assert.equal(phases.at(-1), 'cleanup')
  target = 'unlisted'
  await assert.rejects(runtime.complete({ model: runtime.catalog()[0].id, messages: [] }), { code: 'NOT_FOUND' })
  assert.equal(requests.length, 1); assert.equal(phases.at(-1), 'cleanup')
  runtime.close()
})

test('native completions populate the existing usage ledger with exact account attribution', async () => {
  const { candidate } = setup(), state = structuredClone(STATS_INITIAL)
  let value = state
  const stats = { get: () => value, edit(fn) { value = fn(structuredClone(value)) ?? value } }
  const runtime = createNativeProductModels({ candidate, stats, snapshot: { packages: [{ manifest: { id: 'sample', contributes: { providers: [{ id: 'sample' }] } } }] } })
  await runtime.refresh(); await runtime.complete({ model: runtime.catalog()[0].id, messages: [] })
  const result = await createUsageReadModel({ stats, catalog: runtime.catalog }).query({ period: 'today' })
  assert.equal(result.totals.calls, 1); assert.equal(result.totals.tokens.input, 5); assert.equal(result.totals.tokens.output, 3)
  assert.equal(result.totals.unknownCostCalls, 1); assert.equal(result.totals.tokens.unknownCalls, 0)
  assert.deepEqual(result.providers[0].accounts[0].accountRef, { packageId: 'sample', providerId: 'sample', accountId: 'account' })
  assert.equal(value.logical.turns, 1)
  runtime.close()
})
