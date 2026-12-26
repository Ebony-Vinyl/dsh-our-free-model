import assert from 'node:assert/strict'
import test from 'node:test'
import { createNativeProductModels } from '../product-models.mjs'
import { STATS_INITIAL } from '../../store.js'

function recorder() {
  let value = structuredClone(STATS_INITIAL)
  return {
    stats: {
      get: () => value,
      edit(mutate) { value = mutate(structuredClone(value)) ?? value; return value },
      update(patch) { value = { ...value, ...structuredClone(patch) }; return value },
    },
    read: () => value,
  }
}

function fixture({ failFirst = true } = {}) {
  const scope = { packageId: 'sample', providerId: 'sample' }
  const a = { ...scope, accountId: 'a' }
  const b = { ...scope, accountId: 'b' }
  const attempts = []
  const candidate = {
    onChanged() { return () => {} },
    async dispatch(input) {
      if (input.method === 'accounts.list') return [
        { accountRef: a, enabled: true, state: 'ready', order: 0, priority: 0, weight: 1, usageCalls: 8 },
        { accountRef: b, enabled: true, state: 'ready', order: 1, priority: 0, weight: 1, usageCalls: 2 },
      ]
      if (input.method === 'models.list') return [{ id: 'same', name: 'Same', operationKinds: ['chat'], contextWindow: 1000, maxOutput: 1000 }]
      if (input.method === 'request.execute') {
        attempts.push(input.params.request.accountRef.accountId)
        if (failFirst && input.params.request.accountRef.accountId === 'a') {
          return (async function* () {
            throw Object.assign(new Error('limited'), { code: 'RATE_LIMITED', statusCode: 429, retryable: true })
          })()
        }
        return (async function* () {
          yield { type: 'text', payload: { text: 'served by b', index: 0 } }
          yield { type: 'finish', reason: 'stop' }
        })()
      }
      throw new Error(input.method)
    },
  }
  const runtime = createNativeProductModels({
    candidate, stats: recorder().stats,
    snapshot: { packages: [{ manifest: { id: 'sample', contributes: { providers: [{ id: 'sample' }] } } }] },
  })
  return { runtime, attempts }
}

test('a rate-limited account fails over before any output', async () => {
  const { runtime, attempts } = fixture()
  await runtime.refresh()
  const result = await runtime.complete({ model: runtime.catalog()[0].id, messages: [{ role: 'user', content: 'hi' }], sessionId: 'session-a' })
  assert.equal(result.text, 'served by b')
  assert.deepEqual(attempts, ['a', 'b'])
  runtime.close()
})

test('a second session keeps its own sticky account instead of inheriting the first session', async () => {
  const { runtime, attempts } = fixture({ failFirst: false })
  await runtime.refresh()
  const model = runtime.catalog()[0].id
  const first = await runtime.complete({ model, messages: [{ role: 'user', content: 'one' }], sessionId: 'one' })
  const second = await runtime.complete({ model, messages: [{ role: 'user', content: 'two' }], sessionId: 'two' })
  assert.equal(first.text, 'served by b')
  assert.equal(second.text, 'served by b')
  assert.deepEqual(attempts.length, 2)
  runtime.close()
})

test('the request-level policy can prefer the least-used account', async () => {
  const { runtime, attempts } = fixture({ failFirst: false })
  await runtime.refresh()
  await runtime.complete({
    model: runtime.catalog()[0].id, messages: [{ role: 'user', content: 'hi' }],
    sessionId: 'different-session', ofmRoutePolicy: 'usage',
  })
  assert.equal(attempts[0], 'b', 'b has usageCalls=2 versus a=8')
  runtime.close()
})
