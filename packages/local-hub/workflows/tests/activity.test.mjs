import test from 'node:test'
import assert from 'node:assert/strict'
import { createWorkflowStore } from '../store.mjs'
import { createWorkflowExecutors, toolHint } from '../executors.mjs'
import { createWorkflowEngine } from '../engine.mjs'

function fakeContext(chat) {
  const values = new Map()
  return {
    clock: () => Date.now(),
    store: {
      read: async (area, name, fallback) => structuredClone(values.get(`${area}/${name}`) ?? fallback),
      write: async (area, name, value) => { values.set(`${area}/${name}`, structuredClone(value)) },
    },
    shared: new Map(),
    providers: {
      runtime: {
        chat,
        models: async () => [{ id: 'test/agent-model', contextWindow: 32000, efforts: [] }],
      },
      tools: { list: async () => [], call: async () => ({ isError: false, result: null }) },
    },
  }
}

function harness(chat) {
  const ctx = fakeContext(chat)
  const store = createWorkflowStore(ctx)
  const executors = createWorkflowExecutors(ctx, { chat })
  const engine = createWorkflowEngine({ store, executors })
  const workflow = (id, graph) => ({ id, name: id, revision: 1, graph })
  return { store, executors, engine, workflow }
}

const settings = { timeoutMs: 10000, maxConcurrency: 4, errorPolicy: 'fail' }
const trigger = { id: 'n-start', type: 'trigger', name: 'Start', position: { x: 0, y: 0 }, config: { inputs: [] } }
const output = { id: 'n-out', type: 'output', name: 'Output', position: { x: 500, y: 0 }, config: { value: '{{ input }}' } }

async function waitFor(store, runId, predicate, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const run = await store.getRun(runId)
    if (predicate(run)) return run
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error(`run ${runId} did not reach expected state`)
}

test('toolHint keeps one safe bounded label and never reads secrets', () => {
  assert.equal(
    toolHint('read_file', { path: 'C:\\secret\\folder\\notes.md', headers: { authorization: 'Bearer SECRET_TOKEN' } }),
    'notes.md',
  )
  assert.equal(
    toolHint('apply_patch', { input: '*** Begin Patch\n*** Update File: src/app.ts\n@@' }),
    'app.ts',
  )
  assert.equal(
    toolHint('web_fetch', { url: 'https://example.com/path/page?token=SECRET_TOKEN#frag' }),
    'https://example.com/path/page',
  )
  assert.equal(
    toolHint('calculator', JSON.stringify({ expression: '6 * 7', env: { TOKEN: 'SECRET_TOKEN' } })),
    '6 * 7',
  )
  const long = toolHint('run', { description: 'x'.repeat(200), headers: { authorization: 'Bearer SECRET_TOKEN' } })
  assert.equal(long.length, 80)
  assert.equal(long.includes('SECRET_TOKEN'), false)
})

test('agent runs emit live model, tool and usage activity and persist bounded telemetry', async () => {
  const calls = []
  const chat = async request => {
    calls.push(request)
    if (calls.length === 1) {
      return {
        text: '',
        toolCalls: [{
          id: 'call_1', name: 'calculator',
          arguments: JSON.stringify({ expression: '6 * 7', headers: { authorization: 'Bearer SECRET_TOKEN' } }),
        }],
        usage: { prompt_tokens: 11, completion_tokens: 3, total_tokens: 14, reasoning_tokens: 1, cache_read_input_tokens: 4 },
      }
    }
    return {
      text: '6 * 7 = 42',
      usage: { prompt_tokens: 9, completion_tokens: 2, total_tokens: 11, reasoning_tokens: 0, cache_read_input_tokens: 2 },
    }
  }
  const { engine, store, workflow } = harness(chat)
  const graph = {
    nodes: [
      trigger,
      { id: 'n-agent', type: 'agent', name: 'Math agent', position: { x: 200, y: 0 }, config: { model: 'test/agent-model', prompt: 'Multiply 6 by 7', tools: ['calculator'], maxSteps: 4 } },
      output,
    ],
    edges: [
      { id: 'e1', source: 'n-start', sourcePort: 'out', target: 'n-agent', targetPort: 'in' },
      { id: 'e2', source: 'n-agent', sourcePort: 'out', target: 'n-out', targetPort: 'in' },
    ],
    variables: [], settings,
  }
  const run = await engine.startRun({ workflow: workflow('wf-activity', graph), input: {} })
  const events = []
  engine.subscribe(run.id, event => events.push(event))
  const done = await waitFor(store, run.id, row => ['succeeded', 'failed'].includes(row.status))
  assert.equal(done.status, 'succeeded')
  assert.equal(done.output.text, '6 * 7 = 42')

  const started = events.find(event => event.type === 'node.started' && event.nodeId === 'n-agent')
  assert.ok(started, 'node.started event missing')
  assert.equal(started.model, 'test/agent-model')

  const activities = events.filter(event => event.type === 'node.activity' && event.nodeId === 'n-agent')
  const kinds = activities.map(event => event.activity?.kind)
  for (const kind of ['model', 'tool_start', 'tool_end', 'usage', 'done']) {
    assert.ok(kinds.includes(kind), `missing ${kind} activity event`)
  }
  const toolStart = activities.find(event => event.activity?.kind === 'tool_start')
  assert.equal(toolStart.activity.tool, 'calculator')
  assert.equal(toolStart.activity.hint, '6 * 7')
  assert.equal(toolStart.activity.step, 1)
  assert.equal(toolStart.tools.length, 1)
  assert.equal(toolStart.tools[0].status, 'running')

  const toolEnd = activities.find(event => event.activity?.kind === 'tool_end')
  assert.equal(toolEnd.activity.tool, 'calculator')
  assert.equal(toolEnd.tools.find(tool => tool.name === 'calculator').status, 'done')

  const firstUsage = activities.find(event => event.activity?.kind === 'usage')
  assert.deepEqual(firstUsage.usage, {
    prompt_tokens: 11, completion_tokens: 3, total_tokens: 14, reasoning_tokens: 1, cache_read_input_tokens: 4,
  })
  assert.ok(activities.some(event => event.activity?.kind === 'usage' && event.usage?.total_tokens === 25))

  const node = done.nodes['n-agent']
  assert.equal(node.status, 'succeeded')
  assert.equal(node.model, 'test/agent-model')
  assert.equal(node.steps, 2)
  assert.equal(node.activity.kind, 'done')
  assert.equal(node.tools.length, 1)
  assert.equal(node.tools[0].name, 'calculator')
  assert.equal(node.tools[0].status, 'done')
  assert.equal(node.tools[0].hint, '6 * 7')
  assert.deepEqual(node.usage, {
    prompt_tokens: 20, completion_tokens: 5, total_tokens: 25, reasoning_tokens: 1, cache_read_input_tokens: 6,
  })
  assert.equal(done.tokens.total_tokens, 25)
  assert.ok(done.nodes['n-out'].status === 'succeeded')

  const leaked = JSON.stringify({ node, run: done, tools: node.tools, activity: node.activity, events: activities })
  assert.equal(leaked.includes('SECRET_TOKEN'), false, 'authorization value leaked into telemetry')
  assert.equal(leaked.includes('authorization'), false, 'header key leaked into telemetry')
})

test('failed nodes publish a final failed activity and stay bounded', async () => {
  const chat = async () => { throw new Error('provider unavailable') }
  const { engine, store, workflow } = harness(chat)
  const graph = {
    nodes: [
      trigger,
      { id: 'n-llm', type: 'llm', name: 'Model', position: { x: 200, y: 0 }, config: { model: 'test/model', prompt: 'Hello' } },
      output,
    ],
    edges: [
      { id: 'e1', source: 'n-start', sourcePort: 'out', target: 'n-llm', targetPort: 'in' },
      { id: 'e2', source: 'n-llm', sourcePort: 'out', target: 'n-out', targetPort: 'in' },
    ],
    variables: [], settings,
  }
  const run = await engine.startRun({ workflow: workflow('wf-activity-fail', graph), input: {} })
  const events = []
  engine.subscribe(run.id, event => events.push(event))
  const done = await waitFor(store, run.id, row => ['succeeded', 'failed'].includes(row.status))
  assert.equal(done.status, 'failed')
  const node = done.nodes['n-llm']
  assert.equal(node.status, 'failed')
  assert.equal(node.model, 'test/model')
  assert.equal(node.activity.kind, 'failed')
  const failedActivity = events.find(event => event.type === 'node.activity' && event.nodeId === 'n-llm' && event.activity?.kind === 'failed')
  assert.ok(failedActivity, 'failed activity event missing')
  const finished = events.find(event => event.type === 'node.finished' && event.nodeId === 'n-llm')
  assert.equal(finished.status, 'failed')
})
