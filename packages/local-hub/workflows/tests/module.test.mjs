import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { API_PREFIX, createHubApi } from '../../api.mjs'
import { privateJson, publicJson } from '../../contracts.mjs'
import { createWorkflowsModule } from '../index.mjs'

function fakeResponse() {
  const chunks = []
  return {
    chunks, headersSent: false, writableEnded: false, destroyed: false,
    writeHead(status, headers) { this.status = status; this.headers = headers; this.headersSent = true },
    write(chunk) { chunks.push(String(chunk)); return true },
    end(chunk) { if (chunk !== undefined) chunks.push(String(chunk)); this.writableEnded = true; this.headersSent = true },
    destroy() { this.destroyed = true },
    once() {},
    removeListener() {},
  }
}

function fakeContext({ chat, models } = {}) {
  const values = new Map()
  const events = []
  const ctx = {
    clock: () => Date.now(),
    signal: new AbortController().signal,
    store: {
      read: async (area, name, fallback) => structuredClone(values.get(`${area}/${name}`) ?? fallback),
      write: async (area, name, value) => { values.set(`${area}/${name}`, structuredClone(value)) },
    },
    events: { publish: (type, data) => events.push({ type, data }) },
    shared: new Map(),
    providers: {
      runtime: {
        chat: chat ?? (async request => ({ text: `echo:${request.messages.at(-1)?.content ?? ''}`.slice(0, 200), usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 } })),
        models: models ?? (async () => [{ id: 'test/model', contextWindow: 32000, efforts: [] }]),
      },
      tools: { list: async () => [], call: async () => ({ isError: false, result: null }) },
    },
  }
  ctx.shared.set('memory', {
    context: async ({ query }) => ({ text: `recalled:${query}`, memories: [{ id: 'm1', text: `recalled:${query}`, kind: 'fact', score: 1 }], truncated: false }),
    save: async input => ({ memory: { id: 'm1', ...input } }),
  })
  return { ctx, values, events }
}

async function callRoute(module, method, path, body, extra = {}) {
  const segments = path.split('/').filter(Boolean)
  for (const route of module.routes) {
    if (route.method !== method) continue
    const expected = route.path.split('/').filter(Boolean)
    if (expected.length !== segments.length) continue
    const params = {}
    let match = true
    for (let index = 0; index < expected.length; index++) {
      if (expected[index].startsWith(':')) params[expected[index].slice(1)] = decodeURIComponent(segments[index])
      else if (expected[index] !== segments[index]) { match = false; break }
    }
    if (!match) continue
    const response = extra.res ?? fakeResponse()
    const value = await route.handle({ params, body, query: new URLSearchParams(extra.query ?? ''), res: response, signal: extra.signal ?? new AbortController().signal })
    return response.writableEnded ? response : (route.privateResponse === true
      ? privateJson(value ?? {}, { maxBytes: 16 * 1024 * 1024 })
      : publicJson(value ?? {}))
  }
  throw new Error(`no route ${method} ${path}`)
}

async function callApi(api, method, path, body) {
  const req = new EventEmitter()
  req.method = method
  req.url = API_PREFIX + path
  req.headers = { 'content-type': 'application/json', host: '127.0.0.1:1' }
  const res = fakeResponse()
  const pending = api(req, res, { authenticated: true, privileged: true })
  if (method !== 'GET' && method !== 'HEAD') {
    setImmediate(() => {
      req.emit('data', Buffer.from(JSON.stringify(body ?? {})))
      req.emit('end')
    })
  }
  await pending
  assert.equal(res.status, 200, res.chunks.join(''))
  return JSON.parse(res.chunks.join(''))
}

async function waitFor(fn, predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await fn()
    if (predicate(value)) return value
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error('timed out waiting for condition')
}

test('workflow module exposes templates, creates/updates/runs a workflow and returns public DTOs', async () => {
  const { ctx } = fakeContext()
  const module = createWorkflowsModule(ctx)
  const listed = await callRoute(module, 'GET', '/workflows')
  assert.equal(listed.workflows.length, 0)
  assert.ok(listed.templates.length >= 6)
  assert.ok(listed.templates.some(row => row.id === 'deep-research'))

  const created = await callRoute(module, 'POST', '/workflows', { templateId: 'memory-brief', name: 'Memory brief' })
  const workflow = created.workflow
  assert.match(workflow.id, /^wf-/)
  assert.equal(workflow.name, 'Memory brief')
  const fetched = await callRoute(module, 'GET', `/workflows/${workflow.id}`)
  assert.equal(fetched.workflow.id, workflow.id)

  // Fill missing models in the template before running.
  const graph = structuredClone(fetched.workflow.graph)
  for (const node of graph.nodes) if (node.type === 'llm' || node.type === 'agent') node.config.model = 'test/model'
  const saved = await callRoute(module, 'PUT', `/workflows/${workflow.id}`, { expectedRevision: 1, graph })
  assert.equal(saved.workflow.revision, 2)

  await assert.rejects(
    callRoute(module, 'PUT', `/workflows/${workflow.id}`, { expectedRevision: 1, name: 'stale' }),
    error => error.code === 'LH_BUSY',
  )

  const run = (await callRoute(module, 'POST', `/workflows/${workflow.id}/run`, { input: { topic: 'OFM workflows' } })).run
  const finished = await waitFor(async () => (await callRoute(module, 'GET', `/workflow-runs/${run.id}`)).run, row => ['succeeded', 'failed'].includes(row.status))
  assert.equal(finished.status, 'succeeded', JSON.stringify(finished.nodes))
  assert.equal(typeof finished.output, 'string')
  const runs = await callRoute(module, 'GET', '/workflow-runs', undefined, { query: `workflowId=${workflow.id}` })
  assert.equal(runs.runs.length, 1)
  const terminalEvents = await callRoute(module, 'GET', `/workflow-runs/${run.id}/events`, undefined, { res: fakeResponse() })
  assert.match(terminalEvents.chunks.join(''), /event: snapshot/)
  assert.match(terminalEvents.chunks.join(''), /event: stream\.closed/)
  await module.close()
})

test('workflow module refuses to run without a model and exposes validation', async () => {
  const { ctx } = fakeContext()
  const module = createWorkflowsModule(ctx)
  const created = await callRoute(module, 'POST', '/workflows', { templateId: 'deep-research' })
  const workflowId = created.workflow.id
  const validation = await callRoute(module, 'POST', '/workflows/validate', { graph: created.workflow.graph, forRun: true })
  assert.equal(validation.ok, false)
  assert.ok(validation.errors.some(row => row.code === 'WORKFLOW_MODEL_REQUIRED'))
  await assert.rejects(callRoute(module, 'POST', `/workflows/${workflowId}/run`, { input: { topic: 'x' } }), error => error.code === 'LH_INVALID_INPUT')
  await module.close()
})

test('workflow HTTP private DTOs accept long paths, URLs and headers without duplicate runs', async () => {
  const { ctx } = fakeContext()
  const module = createWorkflowsModule(ctx)
  const api = createHubApi({
    ctx, registry: { routes: () => module.routes, capabilities: () => [] },
    status: async () => ({ state: 'ready' }),
  })
  const code = `// ${'x'.repeat(17000)}\nreturn input`
  const graph = {
    nodes: [
      { id: 'n-start', type: 'trigger', name: 'Start', position: { x: 0, y: 0 }, config: { inputs: [] } },
      { id: 'n-code', type: 'code', name: 'Transform', position: { x: 100, y: 0 }, config: { code, input: '{{ input }}' } },
      { id: 'n-out', type: 'output', name: 'Output', position: { x: 200, y: 0 }, config: { value: '{{ input }}' } },
    ],
    edges: [
      { id: 'e1', source: 'n-start', sourcePort: 'out', target: 'n-code', targetPort: 'in' },
      { id: 'e2', source: 'n-code', sourcePort: 'out', target: 'n-out', targetPort: 'in' },
    ],
    variables: [], settings: {},
    document: 'C:\\Users\\private\\design.md\nhttp://localhost:8787/private',
    tasks: [],
  }
  const created = await callApi(api, 'POST', '/workflows', {
    name: 'Private content', description: 'C:\\private\\workflow', graph,
  })
  assert.match(created.workflow.id, /^wf-/)
  const fetched = await callApi(api, 'GET', `/workflows/${created.workflow.id}`)
  assert.equal(fetched.workflow.graph.document, graph.document)
  const started = await callApi(api, 'POST', `/workflows/${created.workflow.id}/run`, {
    input: { headers: { authorization: 'synthetic-secret' }, url: 'http://localhost:8787/private' },
  })
  assert.match(started.run.id, /^run-/)
  const runs = await callApi(api, 'GET', `/workflow-runs?workflowId=${created.workflow.id}`)
  assert.equal(runs.runs.length, 1, 'a successful response must not be paired with a duplicate run')
  await module.close()
})

test('workflow module AI generation parses model JSON into a validated plan graph', async () => {
  const { ctx } = fakeContext({
    chat: async () => ({
      text: JSON.stringify({
        name: 'Two step',
        description: 'Generated workflow',
        explanation: 'Start, model, output.',
        graph: {
          nodes: [
            { id: 'n-start', type: 'trigger', name: 'Start', position: { x: 0, y: 0 }, config: { inputs: [{ key: 'prompt', type: 'string', default: 'hello' }] } },
            { id: 'n-llm', type: 'llm', name: 'Model', position: { x: 0, y: 0 }, config: { model: 'test/model', prompt: '{{ input.prompt }}' } },
            { id: 'n-out', type: 'output', name: 'Output', position: { x: 0, y: 0 }, config: { value: '{{ input.text }}' } },
          ],
          edges: [
            { id: 'e1', source: 'n-start', sourcePort: 'out', target: 'n-llm', targetPort: 'in' },
            { id: 'e2', source: 'n-llm', sourcePort: 'out', target: 'n-out', targetPort: 'in' },
          ],
          variables: [], settings: {},
        },
      }),
    }),
  })
  const module = createWorkflowsModule(ctx)
  const result = await callRoute(module, 'POST', '/workflow-ai/generate', { prompt: 'make a simple workflow' })
  assert.equal(result.plan.name, 'Two step')
  assert.equal(result.plan.graph.nodes.length, 3)
  assert.equal(result.plan.validation.ok, true)
  assert.ok(result.plan.graph.nodes.some(node => node.position.x > 0), 'zero positions should be auto-laid-out')
  assert.equal(result.model, 'test/model')
  await module.close()
})

test('workflow memory distillation and knowledge nodes pass host signals outside validated input', async () => {
  const { ctx } = fakeContext()
  const seen = {}
  ctx.shared.set('memory', {
    distill: async (input, options) => {
      seen.distill = { input, signal: options?.signal }
      return { memories: [{ id: 'm1', text: 'distilled' }], saved: 1 }
    },
  })
  ctx.shared.set('retrieval', {
    search: async () => [],
    answer: async (input, signal) => {
      seen.answer = { input, signal }
      return {
        answer: 'Grounded answer [1].', citations: [], results: [{ documentId: 'doc-1', text: 'grounded' }],
        usage: { total_tokens: 7 },
      }
    },
  })
  const graph = {
    nodes: [
      { id: 'n-start', type: 'trigger', name: 'Start', position: { x: 0, y: 0 }, config: {} },
      { id: 'n-memory', type: 'memory', name: 'Distill', position: { x: 100, y: 0 }, config: { mode: 'distill', text: 'material to distill', model: 'test/model' } },
      { id: 'n-knowledge', type: 'knowledge', name: 'Answer', position: { x: 200, y: 0 }, config: { mode: 'answer', query: 'what happened?', model: 'test/model' } },
      { id: 'n-out', type: 'output', name: 'Output', position: { x: 300, y: 0 }, config: { value: '{{ input.answer }}' } },
    ],
    edges: [
      { id: 'e1', source: 'n-start', sourcePort: 'out', target: 'n-memory', targetPort: 'in' },
      { id: 'e2', source: 'n-memory', sourcePort: 'out', target: 'n-knowledge', targetPort: 'in' },
      { id: 'e3', source: 'n-knowledge', sourcePort: 'out', target: 'n-out', targetPort: 'in' },
    ],
    variables: [], settings: {},
  }
  const module = createWorkflowsModule(ctx)
  const workflow = (await callRoute(module, 'POST', '/workflows', { name: 'Host options', graph })).workflow
  const run = (await callRoute(module, 'POST', `/workflows/${workflow.id}/run`, { input: {} })).run
  const finished = await waitFor(async () => (await callRoute(module, 'GET', `/workflow-runs/${run.id}`)).run,
    row => ['succeeded', 'failed'].includes(row.status))
  assert.equal(finished.status, 'succeeded', JSON.stringify(finished.nodes))
  assert.equal(Object.hasOwn(seen.distill.input, 'signal'), false)
  assert.equal(seen.distill.input.save, true)
  assert.equal(seen.distill.signal instanceof AbortSignal, true)
  assert.equal(Object.hasOwn(seen.answer.input, 'signal'), false)
  assert.deepEqual(seen.answer.input, { query: 'what happened?', topK: 6, model: 'test/model' })
  assert.equal(seen.answer.signal instanceof AbortSignal, true)
  assert.equal(finished.output, 'Grounded answer [1].')
  assert.equal(finished.nodes['n-knowledge'].usage.total_tokens, 7)
  assert.equal(finished.tokens.total_tokens, 7)
  await module.close()
})

test('SSE route streams node and run completion events for an active run', async () => {
  const { ctx } = fakeContext()
  const module = createWorkflowsModule(ctx)
  const graph = {
    nodes: [
      { id: 'n-start', type: 'trigger', name: 'Start', position: { x: 0, y: 0 }, config: {} },
      { id: 'n-approve', type: 'approval', name: 'Approve', position: { x: 100, y: 0 }, config: { message: 'Go?' } },
      { id: 'n-out', type: 'output', name: 'Output', position: { x: 200, y: 0 }, config: { value: '{{ input }}' } },
    ],
    edges: [
      { id: 'e1', source: 'n-start', sourcePort: 'out', target: 'n-approve', targetPort: 'in' },
      { id: 'e2', source: 'n-approve', sourcePort: 'approved', target: 'n-out', targetPort: 'in' },
      { id: 'e3', source: 'n-approve', sourcePort: 'rejected', target: 'n-out', targetPort: 'in' },
    ],
    variables: [], settings: {},
  }
  const workflow = (await callRoute(module, 'POST', '/workflows', { name: 'Approve flow', graph })).workflow
  const run = (await callRoute(module, 'POST', `/workflows/${workflow.id}/run`, { input: {} })).run
  await waitFor(async () => (await callRoute(module, 'GET', `/workflow-runs/${run.id}`)).run, row => row.status === 'waiting')
  const res = fakeResponse()
  const stream = callRoute(module, 'GET', `/workflow-runs/${run.id}/events`, undefined, { res })
  await new Promise(resolve => setTimeout(resolve, 20))
  await callRoute(module, 'POST', `/workflow-runs/${run.id}/approve`, { approved: true, note: 'ok' })
  await stream
  await waitFor(async () => res, response => response.writableEnded)
  const text = res.chunks.join('')
  assert.match(text, /event: snapshot/)
  assert.match(text, /event: node\.finished/)
  assert.match(text, /event: run\.completed/)
  await module.close()
})

test('workflow routes preserve safe reason details for template, graph, config and active-run errors', async () => {
  const { ctx } = fakeContext()
  const module = createWorkflowsModule(ctx)
  await assert.rejects(
    callRoute(module, 'POST', '/workflows', { name: 'Missing template', templateId: 'does-not-exist' }),
    error => error.code === 'LH_INVALID_INPUT' && error.details?.reason === 'TEMPLATE_UNKNOWN',
  )

  const duplicateGraph = {
    nodes: [
      { id: 'dup', type: 'trigger', name: 'Start', position: { x: 0, y: 0 }, config: {} },
      { id: 'dup', type: 'output', name: 'Output', position: { x: 100, y: 0 }, config: {} },
    ],
    edges: [],
  }
  await assert.rejects(
    callRoute(module, 'POST', '/workflows', { name: 'Duplicate graph', graph: duplicateGraph }),
    error => error.code === 'LH_INVALID_INPUT' && error.details?.reason === 'WORKFLOW_DUPLICATE_NODE',
  )

  const invalidConfigGraph = {
    nodes: [
      { id: 'n-start', type: 'trigger', name: 'Start', position: { x: 0, y: 0 }, config: {} },
      { id: 'n-llm', type: 'llm', name: 'LLM', position: { x: 100, y: 0 }, config: { model: 123, prompt: 'x' } },
      { id: 'n-out', type: 'output', name: 'Output', position: { x: 200, y: 0 }, config: {} },
    ],
    edges: [
      { id: 'e1', source: 'n-start', sourcePort: 'out', target: 'n-llm', targetPort: 'in' },
      { id: 'e2', source: 'n-llm', sourcePort: 'out', target: 'n-out', targetPort: 'in' },
    ],
  }
  const invalid = (await callRoute(module, 'POST', '/workflows', { name: 'Invalid config', graph: invalidConfigGraph })).workflow
  await assert.rejects(
    callRoute(module, 'POST', `/workflows/${invalid.id}/run`, { input: {} }),
    error => error.code === 'LH_INVALID_INPUT' && error.details?.reason === 'WORKFLOW_CONFIG:llm.model',
  )
  await assert.rejects(
    module.host.store.updateWorkflow(invalid.id, invalid.revision, { graph: duplicateGraph }),
    error => error.code === 'LH_INVALID_INPUT' && error.details?.reason === 'GRAPH_INVALID',
  )

  const approvalGraph = {
    nodes: [
      { id: 'n-start', type: 'trigger', name: 'Start', position: { x: 0, y: 0 }, config: {} },
      { id: 'n-approve', type: 'approval', name: 'Approve', position: { x: 100, y: 0 }, config: { message: 'Go?' } },
      { id: 'n-out', type: 'output', name: 'Output', position: { x: 200, y: 0 }, config: {} },
    ],
    edges: [
      { id: 'e1', source: 'n-start', sourcePort: 'out', target: 'n-approve', targetPort: 'in' },
      { id: 'e2', source: 'n-approve', sourcePort: 'approved', target: 'n-out', targetPort: 'in' },
      { id: 'e3', source: 'n-approve', sourcePort: 'rejected', target: 'n-out', targetPort: 'in' },
    ],
  }
  const active = (await callRoute(module, 'POST', '/workflows', { name: 'Active run', graph: approvalGraph })).workflow
  const run = (await callRoute(module, 'POST', `/workflows/${active.id}/run`, { input: {} })).run
  await waitFor(async () => (await callRoute(module, 'GET', `/workflow-runs/${run.id}`)).run, row => row.status === 'waiting')
  await assert.rejects(
    callRoute(module, 'DELETE', `/workflows/${active.id}`),
    error => error.code === 'LH_BUSY' && error.details?.reason === 'RUN_ACTIVE',
  )
  await module.close()
})
