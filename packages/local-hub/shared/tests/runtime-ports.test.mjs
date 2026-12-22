import test from 'node:test'
import assert from 'node:assert/strict'
import { createRuntimeHostPorts } from '../runtime-ports.mjs'

test('runtime host ports project models and normalize chat requests and streaming chunks', async () => {
  const calls = []
  const runtime = {
    publicModelRows: () => [
      { id: 'nvidia_nim/a', context_window: 131072, x_ofm_efforts: ['low', 'max', 7] },
      { id: 'local/b', contextWindow: 8192 },
      { id: '', context_window: 1 },
    ],
    complete: async (request, onChunk) => {
      calls.push(request)
      onChunk({ type: 'text-delta', text: 'Hel' })
      onChunk({ type: 'text-delta', text: '' })
      onChunk({ type: 'reasoning-delta', text: 'ignored' })
      return {
        text: 'Hello',
        reasoning: 'Because',
        toolCalls: [
          { id: 'call_1', name: 'read_file', arguments: '{"path":"a"}' },
          { id: '', name: 'lookup', arguments: { query: 'x' } },
          { name: '' },
        ],
        usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5, input_tokens: -1, ignored: 99 },
      }
    },
  }
  const ports = createRuntimeHostPorts({ runtime })
  assert.deepEqual(await ports.runtime.models(), [
    { id: 'nvidia_nim/a', contextWindow: 131072, efforts: ['low', 'max'] },
    { id: 'local/b', contextWindow: 8192, efforts: [] },
  ])
  const chunks = []
  const result = await ports.runtime.chat({
    model: 'nvidia_nim/a',
    messages: [{ role: 'user', content: 'Hi' }],
    tools: [{ type: 'function', function: { name: 'read_file' } }],
    temperature: 0.2,
    maxTokens: 512,
    reasoningEffort: 'max',
    toolChoice: 'auto',
  }, chunk => chunks.push(chunk))
  assert.deepEqual(chunks, [{ type: 'text-delta', text: 'Hel' }])
  assert.deepEqual(result, {
    text: 'Hello',
    reasoning: 'Because',
    toolCalls: [
      { id: 'call_1', name: 'read_file', arguments: '{"path":"a"}' },
      { id: '', name: 'lookup', arguments: '{"query":"x"}' },
    ],
    usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
  })
  assert.deepEqual(calls[0], {
    model: 'nvidia_nim/a',
    openAi: {
      messages: [{ role: 'user', content: 'Hi' }],
      tools: [{ type: 'function', function: { name: 'read_file' } }],
      temperature: 0.2,
      max_tokens: 512,
    },
    chat: true,
    maxTokens: 512,
    temperature: 0.2,
    reasoningEffort: 'max',
    toolChoice: 'auto',
    signal: undefined,
  })
})

test('runtime host ports validate chat input and map cancellation and upstream failure', async () => {
  assert.deepEqual(await createRuntimeHostPorts().runtime.models(), [])
  await assert.rejects(createRuntimeHostPorts().runtime.chat({ model: 'x', messages: [] }), { code: 'LH_NOT_READY', status: 503 })
  const invalid = createRuntimeHostPorts({ runtime: { complete: async () => ({}) } })
  await assert.rejects(invalid.runtime.chat({ messages: [] }), { code: 'LH_INVALID_INPUT', status: 400 })
  await assert.rejects(invalid.runtime.chat({ model: 'x', messages: [] }), { code: 'LH_INVALID_INPUT', status: 400 })
  const failed = createRuntimeHostPorts({ runtime: { complete: async () => ({ error: { code: 'UPSTREAM' } }) } })
  await assert.rejects(failed.runtime.chat({ model: 'x', messages: [{ role: 'user', content: 'x' }] }),
    { code: 'LH_OPERATION_FAILED', status: 502 })
  const partialFailure = createRuntimeHostPorts({ runtime: { complete: async () => ({
    text: 'partial answer', error: 'upstream ended early', failure: { code: 'TRANSPORT' },
  }) } })
  await assert.rejects(partialFailure.runtime.chat({ model: 'x', messages: [{ role: 'user', content: 'x' }] }),
    { code: 'LH_OPERATION_FAILED', status: 502 })
  const partialAbort = createRuntimeHostPorts({ runtime: { complete: async () => ({
    text: 'partial answer', error: 'request aborted', failure: { code: 'ABORTED' },
  }) } })
  await assert.rejects(partialAbort.runtime.chat({ model: 'x', messages: [{ role: 'user', content: 'x' }] }),
    { code: 'LH_CANCELLED', status: 499 })
  const controller = new AbortController()
  controller.abort()
  const cancelled = createRuntimeHostPorts({ runtime: { complete: async () => { throw new Error('should not run') } } })
  await assert.rejects(cancelled.runtime.chat({ model: 'x', messages: [{ role: 'user', content: 'x' }], signal: controller.signal }),
    { code: 'LH_CANCELLED', status: 499 })
})

test('runtime host ports discover and invoke candidate tools without exposing the host', async () => {
  const dispatched = []
  const candidate = {
    status: () => ({ packages: [
      { id: 'tools-search', state: 'enabled' },
      { id: 'tools-disabled', state: 'disabled' },
      { id: 'tools-empty', state: 'enabled' },
    ] }),
    dispatch: async (request, options) => {
      dispatched.push({ request, options })
      if (request.method === 'tools.list' && request.packageId === 'tools-search') {
        return [{ name: 'tools-search/web_search', descriptor: { description: 'Search', inputSchema: { type: 'object' } } }]
      }
      if (request.method === 'tools.list') return []
      if (request.method === 'tools.call' && request.packageId === 'tools-search' && request.params?.name === 'tools-search/web_search') {
        return { text: 'found' }
      }
      return { isError: true, error: { code: 'FIXTURE', message: 'failed' } }
    },
  }
  const ports = createRuntimeHostPorts({ candidateReady: Promise.resolve(candidate) })
  assert.deepEqual(await ports.tools.list(), [{
    name: 'tools-search/web_search',
    packageId: 'tools-search',
    description: 'Search',
    inputSchema: { type: 'object' },
  }])
  assert.deepEqual(await ports.tools.call({ name: 'tools-search/web_search', input: { q: 'ofm' } }),
    { isError: false, result: { text: 'found' } })
  assert.deepEqual(dispatched.find(row => row.request.method === 'tools.call').request, {
    method: 'tools.call',
    packageId: 'tools-search',
    params: { name: 'tools-search/web_search', input: { q: 'ofm' }, timeoutMs: 60000 },
  })
  assert.deepEqual(await ports.tools.call({ name: 'tools-search/fail' }),
    { isError: true, error: { code: 'FIXTURE', message: 'failed' } })
  assert.equal((await ports.tools.call({ name: 'invalid' })).error.code, 'TOOL_UNAVAILABLE')
})

test('runtime host ports degrade when the tool candidate is absent or rejects', async () => {
  const absent = createRuntimeHostPorts({ candidateReady: Promise.reject(new Error('not ready')) })
  assert.deepEqual(await absent.tools.list(), [])
  assert.equal((await absent.tools.call({ name: 'tools-search/web_search' })).error.code, 'TOOL_UNAVAILABLE')
  const broken = createRuntimeHostPorts({ candidate: { status: () => { throw new Error('broken') }, dispatch: async () => { throw new Error('broken') } } })
  assert.deepEqual(await broken.tools.list(), [])
  assert.equal((await broken.tools.call({ name: 'tools-search/web_search' })).error.code, 'TOOL_FAILED')
  const controller = new AbortController()
  controller.abort()
  const cancelled = createRuntimeHostPorts({ candidate: { dispatch: async () => { throw new Error('closed') } } })
  await assert.rejects(cancelled.tools.call({ name: 'tools-search/web_search', signal: controller.signal }), { code: 'LH_CANCELLED' })
})

test('workflow model metadata accepts both catalog and public listing rows', async () => {
  const model = { id: 'fixture', contextWindow: 200000, maxOutput: 4096, reasoning: true, efforts: ['none', 'high'], effortDefault: 'high' }
  const runtime = { publicModelRows: () => [model, {
    id: 'other', context_window: model.contextWindow, max_output_tokens: model.maxOutput, reasoning: true,
    x_ofm_efforts: model.efforts, x_ofm_effort_default: model.effortDefault,
  }] }
  assert.deepEqual(await createRuntimeHostPorts({ runtime }).runtime.models(), [model, { ...model, id: 'other' }])
})
