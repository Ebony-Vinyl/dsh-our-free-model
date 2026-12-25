import test from 'node:test'
import { menuVectors } from '../../../packages/plugin-sdk/tests/model-menu-vectors.mjs'
import { normalizeModels } from '../adapters/models.mjs'
import assert from 'node:assert/strict'
import { createNativeProductModels } from '../product-models.mjs'
import { subscriptionCatalog } from '../../subscription-adapter.js'
import { STATS_INITIAL } from '../../store.js'
import { createUsageReadModel } from '../usage-read-model.mjs'

function setup({ state = 'ready', enabled = true, models } = {}) {
  const scope = { packageId: 'sample', providerId: 'sample' }, accountRef = { ...scope, accountId: 'account' }
  let changed
  const requests = [], modelRequests = []
  const candidate = {
    onChanged(listener) { changed = listener; return () => { changed = undefined } },
    async dispatch(input, context) {
      if (input.method === 'accounts.list') return [{ accountRef, enabled, state, order: 0, modelAllowlist: [] }]
      if (input.method === 'models.list') {
        modelRequests.push(input.params.accountRef)
        return models ?? [{ id: 'test/model', providerId: 'sample', contextWindow: null, maxOutput: null, operationKinds: ['chat'] }]
      }
      if (input.method === 'request.execute') {
        requests.push({ ...input.params.request, signal: context.signal })
        return (async function* () {
          const events = [
            { type: 'text', payload: { text: 'real wire shape', index: 0 } },
            { type: 'reasoning', payload: { text: 'thought', index: 0 } },
            { type: 'tool-call', payload: { index: 0, toolId: 'call-1', name: 'search', fragment: '{"q":' } },
            { type: 'tool-call', payload: { index: 0, fragment: '"test"}' } },
            { type: 'usage', usage: { accountRef: input.params.request.accountRef, fetchedAt: Date.now(), state: 'known', plan: null, credits: null, calls: null, windows: [{ id: 'input_tokens', unit: 'tokens', state: 'known', used: 5, limit: null, remaining: null, resetsAt: null }, { id: 'output_tokens', unit: 'tokens', state: 'known', used: 3, limit: null, remaining: null, resetsAt: null }] } },
            { type: 'finish', reason: 'tool_calls' },
          ]
          for (const [sequence, event] of events.entries()) yield { ...event, requestId: input.params.request.requestId, sequence }
        })()
      }
      throw new Error(input.method)
    },
  }
  const runtime = createNativeProductModels({ candidate, snapshot: { packages: [{ manifest: { id: 'sample', contributes: { providers: [{ id: 'sample' }] } } }] } })
  return { runtime, requests, modelRequests, candidate, accountRef, setState(value) { state = value }, disable() { enabled = false; changed?.() } }
}

function statsRecorder() {
  let value = structuredClone(STATS_INITIAL)
  const stats = { get: () => value, edit(fn) { value = fn(structuredClone(value)) ?? value } }
  return { stats, read: () => value }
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

test('catalog notifications track picker rows, not refreshes or account identity', async t => {
  const scope = { packageId: 'sample', providerId: 'sample' }
  let scopes = [], accountId = 'first', contextWindow = 2048
  const notices = [], scans = [], dispatched = []
  const candidate = {
    async dispatch({ method, params }) {
      if (method === 'accounts.list') return [{ accountRef: { ...scope, accountId }, enabled: true, state: 'ready', order: 0 }]
      if (method === 'models.list') return [{ id: 'same', name: 'Same', contextWindow, operationKinds: ['chat'] }]
      if (method === 'request.execute') {
        dispatched.push(params.request.accountRef.accountId)
        return (async function* () { yield { type: 'finish', reason: 'stop' } })()
      }
      throw new Error(method)
    },
  }
  const runtime = createNativeProductModels({
    candidate, scopesOf: () => scopes,
    onRefreshed: ({ catalogChanged }) => scans.push(catalogChanged),
    onChanged: () => notices.push(runtime.catalog().map(row => row.contextWindow)),
  })
  t.after(() => runtime.close())
  await runtime.refresh()
  await runtime.refresh()
  assert.deepEqual(notices, [], 'empty initial and repeated scans do not change the picker')
  scopes = [scope]
  await runtime.refresh()
  await runtime.refresh()
  accountId = 'replacement'
  await runtime.refresh()
  assert.deepEqual(notices, [[2048]])
  await runtime.complete({ model: runtime.catalog()[0].id, messages: [] })
  assert.deepEqual(dispatched, ['replacement'], 'unchanged picker still gets current routing bindings')
  contextWindow = 8192
  await runtime.refresh()
  assert.deepEqual(notices, [[2048], [8192]], 'same model id, different advertised capacity')
  scopes = []
  await runtime.refresh()
  await runtime.refresh()
  assert.deepEqual(notices, [[2048], [8192], []], 'announce removal once')
  assert.deepEqual(scans, [false, false, true, false, false, true, true, false])
})

test('multi-account catalog keeps stable capacities and routes to the capable account', async () => {
  const scope = { packageId: 'trae', providerId: 'trae-cn' }
  const weak = { ...scope, accountId: 'weak-account' }
  const strong = { ...scope, accountId: 'strong-account' }
  let order = [weak, strong]
  const requests = []
  const candidate = {
    onChanged() { return () => {} },
    async dispatch(input) {
      if (input.method === 'accounts.list') return order.map((accountRef, index) => ({ accountRef, enabled: true, state: 'ready', order: index }))
      if (input.method === 'models.list') {
        const strongAccount = input.params.accountRef.accountId === strong.accountId
        return [{ id: 'deepseek-v4.1-flash-1214', name: 'DeepSeek', operationKinds: ['chat'],
          contextWindow: strongAccount ? 1_000_000 : 116_000, maxOutput: 32_000,
          extensions: { maxMode: true, effectiveMaxMode: strongAccount } }]
      }
      if (input.method === 'request.execute') {
        requests.push({ ...input.params.request, signal: undefined })
        return (async function* () { yield { type: 'finish', reason: 'stop', requestId: 'r', sequence: 0 } })()
      }
      throw new Error(input.method)
    },
  }
  const runtime = createNativeProductModels({ candidate, snapshot: { packages: [{ manifest: { id: 'trae', contributes: { providers: [{ id: 'trae-cn' }] } } }] } })
  await runtime.refresh()
  const first = runtime.catalog()[0]
  assert.equal(first.contextWindow, 1_000_000)
  assert.equal(first.maxOutput, 32_000)
  await runtime.complete({ model: first.id, messages: [] })
  assert.equal(requests.at(-1).accountRef.accountId, 'strong-account')
  order = [strong, weak]
  await runtime.refresh()
  assert.equal(runtime.catalog()[0].contextWindow, 1_000_000)
  await runtime.complete({ model: first.id, messages: [] })
  assert.equal(requests.at(-1).accountRef.accountId, 'strong-account')
  runtime.close()
})

test('multi-account catalog preserves reasoning metadata and routes effort and image requests', async () => {
  const scope = { packageId: 'trae', providerId: 'trae-cn' }
  const lowAccount = { ...scope, accountId: 'low-account' }
  const highAccount = { ...scope, accountId: 'high-account' }
  const requests = []
  const candidate = {
    onChanged() { return () => {} },
    async dispatch(input) {
      if (input.method === 'accounts.list') return [lowAccount, highAccount].map((accountRef, order) => ({ accountRef, enabled: true, state: 'ready', order }))
      if (input.method === 'models.list') {
        const low = input.params.accountRef.accountId === lowAccount.accountId
        return [{ id: 'deepseek-v4.1-flash-1214', name: 'DeepSeek', operationKinds: ['chat'],
          contextWindow: 200_000, maxOutput: 32_000,
          inputModalities: low ? ['text'] : ['text', 'image'],
          extensions: {
            maxMode: true, effectiveMaxMode: false,
            reasoning: low
              ? { support_thinking: true, options: ['low'], default_level: 'low' }
              : { support_thinking: true, options: ['high', 'max'], default_level: 'max' },
          } }]
      }
      if (input.method === 'request.execute') {
        requests.push({ ...input.params.request, signal: undefined })
        return (async function* () { yield { type: 'finish', reason: 'stop', requestId: 'r', sequence: 0 } })()
      }
      throw new Error(input.method)
    },
  }
  const runtime = createNativeProductModels({ candidate, snapshot: { packages: [{ manifest: { id: 'trae', contributes: { providers: [{ id: 'trae-cn' }] } } }] } })
  await runtime.refresh()
  const row = runtime.catalog()[0]
  assert.equal(row.reasoning, true)
  assert.deepEqual(row.efforts, ['low', 'high', 'max'])
  assert.equal(row.effortDefault, 'max')
  assert.equal(row.vision, true)
  const exposed = subscriptionCatalog(runtime)[0]
  assert.equal(exposed.reasoning, true)
  assert.deepEqual(exposed.efforts, ['low', 'high', 'max'])
  assert.equal(exposed.effortDefault, 'max')
  await runtime.complete({ model: row.id, messages: [], reasoningEffort: 'low' })
  assert.equal(requests.at(-1).accountRef.accountId, 'low-account')
  assert.equal(requests.at(-1).input.reasoning_effort, 'low')
  await runtime.complete({ model: row.id, messages: [], reasoningEffort: 'high' })
  assert.equal(requests.at(-1).accountRef.accountId, 'high-account')
  await runtime.complete({ model: row.id, messages: [{ role: 'user', content: [{ type: 'image', attachment: { attachmentId: 'img', mediaType: 'image/png', url: 'data:image/png;base64,AA==' } }] }] })
  assert.equal(requests.at(-1).accountRef.accountId, 'high-account')
  runtime.close()
})

test('effort menus are judged only from currently eligible accounts', async () => {
  const scope = { packageId: 'trae', providerId: 'trae-cn' }
  const menuAccount = { ...scope, accountId: 'menu-account' }
  const plainAccount = { ...scope, accountId: 'plain-account' }
  let accounts = [menuAccount, plainAccount]
  const requests = []
  const candidate = {
    onChanged() { return () => {} },
    async dispatch(input) {
      if (input.method === 'accounts.list') {
        return accounts.map(accountRef => ({ accountRef, enabled: true, state: 'ready', order: 0 }))
      }
      if (input.method === 'models.list') {
        const menu = input.params.accountRef.accountId === menuAccount.accountId
        return [{ id: 'shared-model', operationKinds: ['chat'], contextWindow: 200_000, maxOutput: 32_000,
          extensions: menu ? { reasoning: { support_thinking: true, options: ['low', 'high'] } } : { reasoning: true } }]
      }
      if (input.method === 'request.execute') {
        requests.push({ ...input.params.request, signal: undefined })
        return (async function* () { yield { type: 'finish', reason: 'stop', requestId: 'r', sequence: 0 } })()
      }
      throw new Error(input.method)
    },
  }
  const runtime = createNativeProductModels({ candidate, snapshot: { packages: [{ manifest: { id: 'trae', contributes: { providers: [{ id: 'trae-cn' }] } } }] } })
  await runtime.refresh()
  const row = runtime.catalog()[0]
  accounts = [plainAccount]
  await runtime.complete({ model: row.id, messages: [], reasoningEffort: 'balanced' })
  assert.equal(requests.at(-1).accountRef.accountId, 'plain-account')
  assert.equal(requests.at(-1).input.reasoning_effort, 'balanced')
  runtime.close()
})

test('multi-account catalog advertises capacities from one account instead of combining maxima', async () => {
  const scope = { packageId: 'trae', providerId: 'trae-cn' }
  const longContext = { ...scope, accountId: 'long-context' }
  const largeOutput = { ...scope, accountId: 'large-output' }
  let accounts = [longContext, largeOutput]
  const requests = []
  const candidate = {
    onChanged() { return () => {} },
    async dispatch(input) {
      if (input.method === 'accounts.list') return accounts.map((accountRef, order) => ({ accountRef, enabled: true, state: 'ready', order, modelAllowlist: [] }))
      if (input.method === 'models.list') {
        const long = input.params.accountRef.accountId === longContext.accountId
        return [{ id: 'shared-model', operationKinds: ['chat'], contextWindow: long ? 1_000_000 : 200_000, maxOutput: long ? 32_000 : 64_000,
          inputModalities: long ? ['text'] : ['text', 'image'],
          extensions: { reasoning: { support_thinking: true, options: long ? ['low'] : ['high'], default_level: long ? 'low' : 'high' } } }]
      }
      if (input.method === 'request.execute') {
        requests.push({ ...input.params.request, signal: undefined })
        return (async function* () { yield { type: 'finish', reason: 'stop', requestId: 'r', sequence: 0 } })()
      }
      throw new Error(input.method)
    },
  }
  const runtime = createNativeProductModels({ candidate, snapshot: { packages: [{ manifest: { id: 'trae', contributes: { providers: [{ id: 'trae-cn' }] } } }] } })
  await runtime.refresh()
  const row = runtime.catalog()[0]
  assert.equal(row.contextWindow, 1_000_000)
  assert.equal(row.maxOutput, 32_000)
  assert.equal(row.vision, true)
  assert.deepEqual(row.efforts, ['low', 'high'])
  assert.equal(row.effortDefault, 'low')
  await runtime.complete({ model: row.id, messages: [], maxTokens: 64_000 })
  assert.equal(requests.at(-1).accountRef.accountId, 'large-output')
  assert.equal(requests.at(-1).input.max_tokens, 64_000)
  accounts = [longContext, largeOutput]
  await runtime.refresh()
  assert.equal(runtime.catalog()[0].contextWindow, 1_000_000)
  assert.equal(runtime.catalog()[0].maxOutput, 32_000)
  runtime.close()
})

test('multi-account capability mismatch rejects instead of downgrading', async () => {
  const scope = { packageId: 'trae', providerId: 'trae-cn' }
  const low = { ...scope, accountId: 'low' }
  const high = { ...scope, accountId: 'high' }
  let highState = 'ready'
  const requests = []
  const candidate = {
    onChanged() { return () => {} },
    async dispatch(input) {
      if (input.method === 'accounts.list') return [
        { accountRef: low, enabled: true, state: 'ready', order: 0, modelAllowlist: [] },
        { accountRef: high, enabled: true, state: highState, order: 1, modelAllowlist: [] },
      ]
      if (input.method === 'models.list') {
        const capable = input.params.accountRef.accountId === high.accountId
        return [{ id: 'shared-model', operationKinds: ['chat'], contextWindow: 200_000, maxOutput: capable ? 64_000 : 32_000,
          inputModalities: capable ? ['text', 'image'] : ['text'],
          extensions: { reasoning: { support_thinking: true, options: capable ? ['high'] : ['low'], default_level: capable ? 'high' : 'low' } } }]
      }
      if (input.method === 'request.execute') {
        requests.push({ ...input.params.request, signal: undefined })
        return (async function* () { yield { type: 'finish', reason: 'stop', requestId: 'r', sequence: 0 } })()
      }
      throw new Error(input.method)
    },
  }
  const runtime = createNativeProductModels({ candidate, snapshot: { packages: [{ manifest: { id: 'trae', contributes: { providers: [{ id: 'trae-cn' }] } } }] } })
  await runtime.refresh()
  const row = runtime.catalog()[0]
  highState = 'disabled'
  await assert.rejects(runtime.complete({ model: row.id, messages: [], reasoningEffort: 'high' }), error => error.code === 'INVALID_INPUT' && error.statusCode === 400)
  await assert.rejects(runtime.complete({ model: row.id, messages: [{ role: 'user', content: [{ type: 'image', attachment: { attachmentId: 'img', mediaType: 'image/png', url: 'data:image/png;base64,AA==' } }] }] }), error => error.code === 'UNSUPPORTED_CONTENT' && error.statusCode === 400)
  await assert.rejects(runtime.complete({ model: row.id, messages: [], maxTokens: 64_000 }), error => error.code === 'INVALID_INPUT' && error.statusCode === 400)
  assert.equal(requests.length, 0)
  await runtime.complete({ model: row.id, messages: [], reasoningEffort: 'low' })
  assert.equal(requests.at(-1).accountRef.accountId, 'low')
  assert.equal(requests.at(-1).input.reasoning_effort, 'low')
  runtime.close()
})

test('message hooks recompute capability criteria before account selection', async () => {
  const scope = { packageId: 'trae', providerId: 'trae-cn' }
  const general = { ...scope, accountId: 'general' }
  const specialized = { ...scope, accountId: 'specialized' }
  const requests = []
  let mode = 'image'
  const candidate = {
    onChanged() { return () => {} },
    async dispatch(input) {
      if (input.method === 'accounts.list') return [general, specialized].map((accountRef, order) => ({ accountRef, enabled: true, state: 'ready', order, modelAllowlist: [] }))
      if (input.method === 'models.list') {
        const special = input.params.accountRef.accountId === specialized.accountId
        return [{ id: 'shared-model', upstreamId: special ? 'shared-special' : 'shared-general', operationKinds: ['chat'],
          contextWindow: special ? 200_000 : 1_000_000, maxOutput: 32_000,
          inputModalities: special ? ['text', 'image'] : ['text'],
          extensions: { reasoning: { support_thinking: true, options: special ? ['high'] : ['low'], default_level: special ? 'high' : 'low' } } }]
      }
      if (input.method === 'request.execute') {
        requests.push({ ...input.params.request, signal: undefined })
        return (async function* () { yield { type: 'finish', reason: 'stop', requestId: 'r', sequence: 0 } })()
      }
      throw new Error(input.method)
    },
  }
  candidate.applyHooks = async event => {
    if (event.type !== 'messages') return { event, cancelled: false }
    if (mode === 'image') return { event: { ...event, payload: { ...event.payload, messages: [
      ...event.payload.messages,
      { role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } }] },
    ] } }, cancelled: false }
    return { event: { ...event, payload: { ...event.payload, reasoning_effort: 'high' } }, cancelled: false }
  }
  const runtime = createNativeProductModels({ candidate, snapshot: { packages: [{ manifest: { id: 'trae', contributes: { providers: [{ id: 'trae-cn' }] } } }] } })
  await runtime.refresh()
  const row = runtime.catalog()[0]
  await runtime.complete({ model: row.id, messages: [{ role: 'user', content: 'hello' }] })
  assert.equal(requests.at(-1).accountRef.accountId, 'specialized')
  assert.equal(requests.at(-1).input.model, 'shared-special')
  assert.equal(requests.at(-1).modelId, 'shared-special')
  mode = 'effort'
  await runtime.complete({ model: row.id, messages: [{ role: 'user', content: 'hello' }] })
  assert.equal(requests.at(-1).accountRef.accountId, 'specialized')
  assert.equal(requests.at(-1).input.reasoning_effort, 'high')
  assert.equal(requests.at(-1).input.model, 'shared-special')
  runtime.close()
})

test('multi-account allowlists are evaluated for each entry, not the catalog representative', async () => {
  const scope = { packageId: 'trae', providerId: 'trae-cn' }
  const text = { ...scope, accountId: 'text-account' }
  const vision = { ...scope, accountId: 'vision-account' }
  const requests = []
  const candidate = {
    onChanged() { return () => {} },
    async dispatch(input) {
      if (input.method === 'accounts.list') return [
        { accountRef: text, enabled: true, state: 'ready', order: 0, modelAllowlist: ['text-upstream'] },
        { accountRef: vision, enabled: true, state: 'ready', order: 1, modelAllowlist: ['vision-upstream'] },
      ]
      if (input.method === 'models.list') {
        const special = input.params.accountRef.accountId === vision.accountId
        return [{ id: 'shared-model', upstreamId: special ? 'vision-upstream' : 'text-upstream', operationKinds: ['chat'],
          contextWindow: special ? 200_000 : 1_000_000, maxOutput: 32_000,
          inputModalities: special ? ['text', 'image'] : ['text'] }]
      }
      if (input.method === 'request.execute') {
        requests.push({ ...input.params.request, signal: undefined })
        return (async function* () { yield { type: 'finish', reason: 'stop', requestId: 'r', sequence: 0 } })()
      }
      throw new Error(input.method)
    },
  }
  const runtime = createNativeProductModels({ candidate, snapshot: { packages: [{ manifest: { id: 'trae', contributes: { providers: [{ id: 'trae-cn' }] } } }] } })
  await runtime.refresh()
  const row = runtime.catalog()[0]
  await runtime.complete({ model: row.id, messages: [{ role: 'user', content: [{ type: 'image', attachment: { attachmentId: 'img', mediaType: 'image/png', url: 'data:image/png;base64,AA==' } }] }] })
  assert.equal(requests.at(-1).accountRef.accountId, 'vision-account')
  assert.equal(requests.at(-1).modelId, 'vision-upstream')
  assert.equal(requests.at(-1).input.model, 'vision-upstream')
  await runtime.complete({ model: row.id, messages: [{ role: 'user', content: 'hello' }] })
  assert.equal(requests.at(-1).accountRef.accountId, 'text-account')
  assert.equal(requests.at(-1).modelId, 'text-upstream')
  assert.equal(requests.at(-1).input.model, 'text-upstream')
  runtime.close()
})

test('reasoning models without a declared effort menu keep passing the request effort', async () => {
  const scope = { packageId: 'sample', providerId: 'sample' }
  const accountRef = { ...scope, accountId: 'account' }
  const requests = []
  const candidate = {
    onChanged() { return () => {} },
    async dispatch(input) {
      if (input.method === 'accounts.list') return [{ accountRef, enabled: true, state: 'ready', order: 0, modelAllowlist: [] }]
      if (input.method === 'models.list') return [{ id: 'reasoning-model', operationKinds: ['chat'], extensions: { reasoning: true } }]
      if (input.method === 'request.execute') {
        requests.push({ ...input.params.request, signal: undefined })
        return (async function* () { yield { type: 'finish', reason: 'stop', requestId: 'r', sequence: 0 } })()
      }
      throw new Error(input.method)
    },
  }
  const runtime = createNativeProductModels({ candidate, snapshot: { packages: [{ manifest: { id: 'sample', contributes: { providers: [{ id: 'sample' }] } } }] } })
  await runtime.refresh()
  const row = runtime.catalog()[0]
  assert.equal(row.reasoning, true)
  assert.equal(row.efforts, undefined)
  await runtime.complete({ model: row.id, messages: [], reasoningEffort: 'balanced' })
  assert.equal(requests.at(-1).input.reasoning_effort, 'balanced')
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

test('expired native account reaches candidate model discovery and preparation refresh', async testContext => {
  const { runtime, candidate, modelRequests, accountRef, setState } = setup({ state: 'expired' })
  testContext.after(() => runtime.close())
  const original = candidate.dispatch, preparations = []
  candidate.dispatch = async (input, context) => {
    if (input.method === 'models.list') {
      preparations.push(input.params.accountRef)
      setState('ready')
    }
    return original(input, context)
  }
  await runtime.refresh()
  assert.deepEqual(modelRequests, [accountRef])
  assert.deepEqual(preparations, [accountRef])
  assert.equal((await candidate.dispatch({ method: 'accounts.list' }))[0].state, 'ready')
  assert.equal(runtime.catalog()[0]?.id, 'subscription:native:sample:sample:test%2Fmodel')
})

test('expired native account reaches candidate execution preparation from a stale binding', async testContext => {
  const { runtime, candidate, requests, accountRef, setState } = setup()
  testContext.after(() => runtime.close())
  await runtime.refresh()
  const model = runtime.catalog()[0].id, original = candidate.dispatch, preparations = []
  setState('expired')
  candidate.dispatch = async (input, context) => {
    if (input.method === 'request.execute') {
      preparations.push(input.params.request.accountRef)
      setState('ready')
    }
    return original(input, context)
  }
  const outcome = await runtime.complete({ model, messages: [] })
  assert.equal(outcome.text, 'real wire shape')
  assert.deepEqual(preparations, [accountRef])
  assert.deepEqual(requests.map(row => row.accountRef), [accountRef])
  assert.equal((await candidate.dispatch({ method: 'accounts.list' }))[0].state, 'ready')
})

test('disabled expired native account cannot discover models', async testContext => {
  const { runtime, modelRequests } = setup({ state: 'expired', enabled: false })
  testContext.after(() => runtime.close())
  await runtime.refresh()
  assert.deepEqual(runtime.catalog(), [])
  assert.deepEqual(modelRequests, [])
})

test('other native account states cannot discover or execute models', async testContext => {
  for (const state of ['disabled', 'logged-out', 'pending', 'error', 'refreshing', 'unknown', null, undefined]) {
    await testContext.test(String(state), async subtestContext => {
      const { runtime, requests, modelRequests, setState } = setup()
      subtestContext.after(() => runtime.close())
      await runtime.refresh()
      const model = runtime.catalog()[0].id
      setState(state)
      await assert.rejects(runtime.complete({ model, messages: [] }), { code: 'AUTH_REQUIRED' })
      assert.equal(requests.length, 0)
      await runtime.refresh()
      assert.deepEqual(runtime.catalog(), [])
      assert.equal(modelRequests.length, 1)
    })
  }
})

test('expired native accounts without credentials remain subject to candidate preparation refusal', async testContext => {
  for (const method of ['models.list', 'request.execute']) {
    await testContext.test(method, async subtestContext => {
      const { runtime, candidate, requests, accountRef, setState } = setup()
      subtestContext.after(() => runtime.close())
      await runtime.refresh()
      const model = runtime.catalog()[0].id, attempts = [], original = candidate.dispatch
      setState('expired')
      candidate.dispatch = async (input, context) => {
        if (input.method === 'accounts.list') return (await original(input, context)).map(row => ({ ...row, credential: null }))
        if (input.method === method) {
          attempts.push(input.params.accountRef ?? input.params.request.accountRef)
          throw Object.assign(new Error('Synthetic account has no credential'), { code: 'CANDIDATE_ACCOUNT_UNAVAILABLE' })
        }
        return original(input, context)
      }
      if (method === 'models.list') {
        await runtime.refresh()
        assert.deepEqual(runtime.catalog(), [])
      } else {
        const chunks = []
        await assert.rejects(runtime.complete({ model, messages: [] }, chunk => chunks.push(chunk)), { code: 'CANDIDATE_ACCOUNT_UNAVAILABLE' })
        assert.deepEqual(chunks, [])
      }
      assert.deepEqual(attempts, [accountRef])
      assert.equal(requests.length, 0)
    })
  }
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

test('hook model remapping applies the same account eligibility and allowlist checks', async testContext => {
  for (const row of [
    { state: 'ready', allowed: true },
    { state: 'expired', allowed: true },
    { state: 'logged-out', allowed: false },
    { state: 'pending', allowed: false },
    { state: 'error', allowed: false },
    { state: 'unknown', allowed: false },
    { state: 'expired', enabled: false, allowed: false },
    { state: 'expired', modelAllowlist: ['first'], allowed: false },
  ]) {
    await testContext.test(JSON.stringify(row), async subtestContext => {
      const { runtime, candidate, requests, accountRef } = setup()
      subtestContext.after(() => runtime.close())
      const mappedRef = { ...accountRef, accountId: 'mapped-account' }, original = candidate.dispatch
      let mapped = { state: 'ready', enabled: true, modelAllowlist: ['second'] }
      candidate.dispatch = async (input, context) => {
        if (input.method === 'accounts.list') return [
          { accountRef, enabled: true, state: 'ready', order: 0, modelAllowlist: ['first'] },
          { accountRef: mappedRef, order: 1, ...mapped },
        ]
        if (input.method === 'models.list') return [{ id: 'first', operationKinds: ['chat'] }, { id: 'second', operationKinds: ['chat'] }]
        return original(input, context)
      }
      candidate.applyHooks = async event => ({ event: event.type === 'messages' ? { ...event, payload: { ...event.payload, model: 'second' } } : event, cancelled: false })
      await runtime.refresh()
      const model = runtime.catalog().find(value => value.id.endsWith(':first')).id
      const { allowed, ...current } = row
      mapped = { ...mapped, ...current }
      if (allowed) {
        await runtime.complete({ model, messages: [] })
        assert.deepEqual(requests.map(value => value.accountRef), [mappedRef])
        assert.equal(requests[0].modelId, 'second')
      } else {
        await assert.rejects(runtime.complete({ model, messages: [] }), { code: 'AUTH_REQUIRED' })
        assert.equal(requests.length, 0)
      }
    })
  }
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

test('Codex menu survives native binding, off maps to none and unsupported efforts stay local', async () => {
  const models = normalizeModels([...menuVectors, { slug: 'plain', reasoning: false }], { providerId: 'sample' })
  const { runtime, requests } = setup({ models })
  try {
    await runtime.refresh()
    const rows = subscriptionCatalog(runtime)
    const pick = name => rows.find(row => row.id.endsWith(':' + name))
    assert.equal(pick('fixture').maxContextWindow, 1048576)
    assert.equal(pick('fixture').effortDefault, 'low')
    assert.equal(pick('simple').reasoning, false)
    await runtime.complete({ model: pick('optional').id, messages: [], reasoningEffort: 'off' })
    assert.equal(requests.at(-1).input.reasoning_effort, 'none')
    await runtime.complete({ model: pick('plain').id, messages: [], reasoningEffort: 'high' })
    assert.ok(!Object.hasOwn(requests.at(-1).input, 'reasoning_effort'))
    await assert.rejects(runtime.complete({ model: pick('simple').id, messages: [], reasoningEffort: 'max' }), /does not support/)
    assert.equal(requests.length, 2)
  } finally { runtime.close() }
})

test('failed native product-model streams record controlled failure details', async testContext => {
  const secret = 'sk-secret-token-1234567890'
  const accountRef = { packageId: 'sample', providerId: 'sample', accountId: 'account' }
  const cases = [
    {
      name: 'known stream error event',
      execute: () => (async function* () {
        yield { type: 'error', error: { code: 'RATE_LIMIT', message: `provider rejected ${secret}`, retryable: true, details: { status: 429 } } }
      })(),
      expected: ['RATE_LIMIT', 429, 'The provider rate limit was reached.'],
      errorCode: 'RATE_LIMIT',
    },
    {
      name: 'unrecognized stream error event',
      execute: () => (async function* () {
        yield { type: 'error', error: { code: 'SAMPLE_QUOTA', message: `provider rejected ${secret}`, retryable: false, details: { status: 429 } } }
      })(),
      expected: ['UNKNOWN', 429, 'The request failed without a recognized classification.'],
      errorCode: 'SAMPLE_QUOTA',
    },
    {
      name: 'thrown dispatch error with status',
      execute: () => { throw Object.assign(new Error(`provider rejected ${secret}`), { code: 'SERVER', status: 503 }) },
      expected: ['SERVER', 503, 'The upstream service failed.'],
      errorCode: 'SERVER',
    },
  ]
  for (const row of cases) {
    await testContext.test(row.name, async subtestContext => {
      const { stats, read } = statsRecorder()
      const candidate = {
        onChanged() { return () => {} },
        async dispatch(input) {
          if (input.method === 'accounts.list') return [{ accountRef, enabled: true, state: 'ready', order: 0, modelAllowlist: [] }]
          if (input.method === 'models.list') return [{ id: 'sample-model', operationKinds: ['chat'] }]
          if (input.method === 'request.execute') return row.execute()
          throw new Error(input.method)
        },
      }
      const runtime = createNativeProductModels({ candidate, stats, snapshot: { packages: [{ manifest: { id: 'sample', contributes: { providers: [{ id: 'sample' }] } } }] } })
      subtestContext.after(() => runtime.close())
      await runtime.refresh()
      await assert.rejects(runtime.complete({ model: runtime.catalog()[0].id, messages: [] }), { code: row.errorCode })
      const state = read(), sample = state.samples[0]
      assert.equal(state.failedRequests, 1)
      assert.equal(sample.ok, false)
      assert.deepEqual([sample.code, sample.status, sample.detail], row.expected)
      assert.equal(Object.hasOwn(sample, 'aborted'), false)
      assert.doesNotMatch(JSON.stringify(state), new RegExp(secret))
    })
  }
})

test('successful native product-model streams record no failure metadata', async () => {
  const { candidate } = setup(), { stats, read } = statsRecorder()
  const runtime = createNativeProductModels({ candidate, stats, snapshot: { packages: [{ manifest: { id: 'sample', contributes: { providers: [{ id: 'sample' }] } } }] } })
  try {
    await runtime.refresh()
    await runtime.complete({ model: runtime.catalog()[0].id, messages: [] })
    const state = read(), sample = state.samples[0]
    assert.equal(state.failedRequests, 0)
    assert.equal(sample.ok, true)
    for (const key of ['code', 'status', 'detail', 'upstreamCode', 'aborted']) assert.equal(Object.hasOwn(sample, key), false)
  } finally { runtime.close() }
})

test('aborted native product-model streams record sanitized aborted failure metadata', async () => {
  const secret = 'sk-aborted-secret-1234567890'
  const controller = new AbortController(), accountRef = { packageId: 'sample', providerId: 'sample', accountId: 'account' }
  const { stats, read } = statsRecorder()
  let started
  const dispatched = new Promise(resolve => { started = resolve })
  const candidate = {
    onChanged() { return () => {} },
    async dispatch(input, context) {
      if (input.method === 'accounts.list') return [{ accountRef, enabled: true, state: 'ready', order: 0, modelAllowlist: [] }]
      if (input.method === 'models.list') return [{ id: 'sample-model', operationKinds: ['chat'] }]
      if (input.method === 'request.execute') {
        started()
        return (async function* () {
          await new Promise(resolve => {
            if (context.signal?.aborted) resolve()
            else context.signal?.addEventListener('abort', resolve, { once: true })
          })
          throw Object.assign(new Error(`aborted with ${secret}`), { code: 'CANCELLED' })
        })()
      }
      throw new Error(input.method)
    },
  }
  const runtime = createNativeProductModels({ candidate, stats, snapshot: { packages: [{ manifest: { id: 'sample', contributes: { providers: [{ id: 'sample' }] } } }] } })
  try {
    await runtime.refresh()
    const pending = runtime.complete({ model: runtime.catalog()[0].id, messages: [], signal: controller.signal })
    await dispatched
    controller.abort()
    await assert.rejects(pending, { code: 'CANCELLED' })
    const state = read(), sample = state.samples[0]
    assert.equal(sample.ok, false)
    assert.equal(sample.aborted, true)
    assert.equal(sample.code, 'ABORTED')
    assert.equal(sample.detail, 'The request was cancelled.')
    assert.equal(Object.hasOwn(sample, 'status'), false)
    assert.doesNotMatch(JSON.stringify(state), new RegExp(secret))
  } finally { runtime.close() }
})
