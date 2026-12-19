import test from 'node:test'
import assert from 'node:assert/strict'
import { createWorkflowStore } from '../store.mjs'
import { createWorkflowExecutors } from '../executors.mjs'
import { createWorkflowEngine } from '../engine.mjs'

function fakeContext({ chat } = {}) {
  const values = new Map()
  const ctx = {
    clock: () => Date.now(),
    store: {
      read: async (area, name, fallback) => structuredClone(values.get(`${area}/${name}`) ?? fallback),
      write: async (area, name, value) => { values.set(`${area}/${name}`, structuredClone(value)) },
    },
    shared: new Map(),
    providers: {
      runtime: {
        chat: chat ?? (async request => {
          const last = request.messages.at(-1)?.content ?? ''
          return { text: `reply:${String(last).slice(0, 120)}`, usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } }
        }),
        models: async () => [{ id: 'test/model', contextWindow: 32000, efforts: [] }],
      },
      tools: { list: async () => [], call: async () => ({ isError: false, result: null }) },
    },
  }
  return ctx
}

const trigger = (extra = {}) => ({ id: 'n-start', type: 'trigger', name: 'Start', position: { x: 0, y: 0 }, config: { inputs: [] }, ...extra })
const output = { id: 'n-out', type: 'output', name: 'Output', position: { x: 500, y: 0 }, config: { value: '{{ input }}' } }
const settings = { timeoutMs: 10000, maxConcurrency: 4, errorPolicy: 'fail' }
const graph = (nodes, edges) => ({ nodes, edges, variables: [], settings })

async function waitFor(store, runId, predicate, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const run = await store.getRun(runId)
    if (predicate(run)) return run
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error(`run ${runId} did not reach expected state`)
}

async function harness(options = {}) {
  const ctx = fakeContext(options)
  const store = createWorkflowStore(ctx)
  const executors = createWorkflowExecutors(ctx, { chat: options.chat, services: options.services })
  const engine = createWorkflowEngine({ store, executors })
  const workflow = (id, definition) => ({ id, name: id, revision: 1, graph: definition })
  return { ctx, store, executors, engine, workflow }
}

test('parallel branches merge their outputs into a downstream node', async () => {
  const { engine, store, workflow } = await harness()
  const definition = graph([
    trigger(),
    { id: 'n-fork', type: 'parallel', name: 'Fork', position: { x: 100, y: 0 }, config: {} },
    { id: 'n-a', type: 'llm', name: 'A', position: { x: 200, y: -80 }, config: { model: 'test/model', prompt: 'A {{ input.value }}' }, outputKey: 'a' },
    { id: 'n-b', type: 'llm', name: 'B', position: { x: 200, y: 80 }, config: { model: 'test/model', prompt: 'B {{ input.value }}' }, outputKey: 'b' },
    { id: 'n-join', type: 'prompt', name: 'Join', position: { x: 320, y: 0 }, config: { template: '{{ input.a.text }} | {{ input.b.text }}' }, outputKey: 'join' },
    { id: 'n-out', type: 'output', name: 'Output', position: { x: 440, y: 0 }, config: { value: '{{ input.text }}' } },
  ], [
    { id: 'e1', source: 'n-start', sourcePort: 'out', target: 'n-fork', targetPort: 'in' },
    { id: 'e2', source: 'n-fork', sourcePort: 'out', target: 'n-a', targetPort: 'in' },
    { id: 'e3', source: 'n-fork', sourcePort: 'out', target: 'n-b', targetPort: 'in' },
    { id: 'e4', source: 'n-a', sourcePort: 'out', target: 'n-join', targetPort: 'in' },
    { id: 'e5', source: 'n-b', sourcePort: 'out', target: 'n-join', targetPort: 'in' },
    { id: 'e6', source: 'n-join', sourcePort: 'out', target: 'n-out', targetPort: 'in' },
  ])
  const run = await engine.startRun({ workflow: workflow('wf-fork', definition), input: { value: 'x' } })
  const done = await waitFor(store, run.id, row => ['succeeded', 'failed'].includes(row.status))
  assert.equal(done.status, 'succeeded')
  assert.match(done.output, /reply:A x \| reply:B x/)
})

test('condition routes only the active branch', async () => {
  const { engine, store, workflow } = await harness()
  const definition = graph([
    { ...trigger(), config: { inputs: [{ key: 'flag', type: 'boolean', default: false }] } },
    { id: 'n-if', type: 'condition', name: 'If', position: { x: 100, y: 0 }, config: { expression: 'input.flag == true' } },
    { id: 'n-yes', type: 'prompt', name: 'Yes', position: { x: 220, y: -60 }, config: { template: 'YES' } },
    { id: 'n-no', type: 'prompt', name: 'No', position: { x: 220, y: 60 }, config: { template: 'NO' } },
    { id: 'n-out', type: 'output', name: 'Output', position: { x: 360, y: 0 }, config: { value: '{{ input.text }}' } },
  ], [
    { id: 'e1', source: 'n-start', sourcePort: 'out', target: 'n-if', targetPort: 'in' },
    { id: 'e2', source: 'n-if', sourcePort: 'true', target: 'n-yes', targetPort: 'in' },
    { id: 'e3', source: 'n-if', sourcePort: 'false', target: 'n-no', targetPort: 'in' },
    { id: 'e4', source: 'n-yes', sourcePort: 'out', target: 'n-out', targetPort: 'in' },
    { id: 'e5', source: 'n-no', sourcePort: 'out', target: 'n-out', targetPort: 'in' },
  ])
  const wf = workflow('wf-branch', definition)
  const yes = await waitFor(store, (await engine.startRun({ workflow: wf, input: { flag: true } })).id, row => ['succeeded', 'failed'].includes(row.status))
  const no = await waitFor(store, (await engine.startRun({ workflow: wf, input: { flag: false } })).id, row => ['succeeded', 'failed'].includes(row.status))
  assert.equal(yes.status, 'succeeded'); assert.equal(yes.output, 'YES')
  assert.equal(yes.nodes['n-no'].status, 'skipped')
  assert.equal(no.status, 'succeeded'); assert.equal(no.output, 'NO')
  assert.equal(no.nodes['n-yes'].status, 'skipped')
})

test('approval node waits, resumes after approval and propagates rejection branch', async () => {
  const { engine, store, workflow } = await harness()
  const definition = graph([
    trigger(),
    { id: 'n-approve', type: 'approval', name: 'Approve', position: { x: 100, y: 0 }, config: { message: 'Ship it?' } },
    { id: 'n-yes', type: 'prompt', name: 'Yes', position: { x: 220, y: -60 }, config: { template: 'approved' } },
    { id: 'n-no', type: 'prompt', name: 'No', position: { x: 220, y: 60 }, config: { template: 'rejected' } },
    { id: 'n-out', type: 'output', name: 'Output', position: { x: 360, y: 0 }, config: { value: '{{ input.text }}' } },
  ], [
    { id: 'e1', source: 'n-start', sourcePort: 'out', target: 'n-approve', targetPort: 'in' },
    { id: 'e2', source: 'n-approve', sourcePort: 'approved', target: 'n-yes', targetPort: 'in' },
    { id: 'e3', source: 'n-approve', sourcePort: 'rejected', target: 'n-no', targetPort: 'in' },
    { id: 'e4', source: 'n-yes', sourcePort: 'out', target: 'n-out', targetPort: 'in' },
    { id: 'e5', source: 'n-no', sourcePort: 'out', target: 'n-out', targetPort: 'in' },
  ])
  const wf = workflow('wf-approve', definition)
  const first = await engine.startRun({ workflow: wf, input: {} })
  await waitFor(store, first.id, row => row.status === 'waiting')
  await engine.approve(first.id, true, 'looks good')
  const approved = await waitFor(store, first.id, row => ['succeeded', 'failed'].includes(row.status))
  assert.equal(approved.status, 'succeeded'); assert.equal(approved.output, 'approved')

  const second = await engine.startRun({ workflow: wf, input: {} })
  await waitFor(store, second.id, row => row.status === 'waiting')
  await engine.approve(second.id, false, 'not yet')
  const rejected = await waitFor(store, second.id, row => ['succeeded', 'failed'].includes(row.status))
  assert.equal(rejected.status, 'succeeded'); assert.equal(rejected.output, 'rejected')
})

test('cancelling a waiting run finishes it as cancelled', async () => {
  const { engine, store, workflow } = await harness()
  const definition = graph([
    trigger(),
    { id: 'n-approve', type: 'approval', name: 'Approve', position: { x: 100, y: 0 }, config: { message: 'Wait' } },
    { id: 'n-out', type: 'output', name: 'Output', position: { x: 220, y: 0 }, config: { value: '{{ input }}' } },
  ], [
    { id: 'e1', source: 'n-start', sourcePort: 'out', target: 'n-approve', targetPort: 'in' },
    { id: 'e2', source: 'n-approve', sourcePort: 'approved', target: 'n-out', targetPort: 'in' },
    { id: 'e3', source: 'n-approve', sourcePort: 'rejected', target: 'n-out', targetPort: 'in' },
  ])
  const run = await engine.startRun({ workflow: workflow('wf-cancel', definition), input: {} })
  await waitFor(store, run.id, row => row.status === 'waiting')
  await engine.cancel(run.id)
  const done = await waitFor(store, run.id, row => ['cancelled', 'failed', 'succeeded'].includes(row.status))
  assert.equal(done.status, 'cancelled')
})

test('loop node executes inline steps and respects item splitting', async () => {
  const { engine, store, workflow } = await harness()
  const definition = graph([
    { ...trigger(), config: { inputs: [{ key: 'items', type: 'json', default: ['a', 'b', 'c'] }] } },
    { id: 'n-loop', type: 'loop', name: 'Loop', position: { x: 100, y: 0 }, config: {
      items: '{{ input.items }}', itemVar: 'item', maxIterations: 10,
      steps: [
        { type: 'prompt', config: { template: 'item={{ item }}' } },
        { type: 'llm', config: { model: 'test/model', prompt: '{{ input.text }}', maxTokens: 100 } },
      ],
    }, outputKey: 'loop' },
    { id: 'n-out', type: 'output', name: 'Output', position: { x: 300, y: 0 }, config: { value: '{{ input.count }}' } },
  ], [
    { id: 'e1', source: 'n-start', sourcePort: 'out', target: 'n-loop', targetPort: 'in' },
    { id: 'e2', source: 'n-loop', sourcePort: 'out', target: 'n-out', targetPort: 'in' },
  ])
  const run = await engine.startRun({ workflow: workflow('wf-loop', definition), input: {} })
  const done = await waitFor(store, run.id, row => ['succeeded', 'failed'].includes(row.status))
  assert.equal(done.status, 'succeeded')
  assert.equal(done.output, 3)
  assert.equal(done.nodes['n-loop'].output.items.length, 3)
  assert.match(done.nodes['n-loop'].output.items[2].text, /reply:item=c/)
})

test('code node runs in sandbox and failure policy stops dependent nodes', async () => {
  const { engine, store, workflow } = await harness()
  const definition = graph([
    trigger(),
    { id: 'n-code', type: 'code', name: 'Code', position: { x: 100, y: 0 }, config: { code: 'return { n: input.n * 2 }' } },
    { id: 'n-out', type: 'output', name: 'Output', position: { x: 240, y: 0 }, config: { value: '{{ input.result.n }}' } },
  ], [
    { id: 'e1', source: 'n-start', sourcePort: 'out', target: 'n-code', targetPort: 'in' },
    { id: 'e2', source: 'n-code', sourcePort: 'out', target: 'n-out', targetPort: 'in' },
  ])
  const run = await engine.startRun({ workflow: workflow('wf-code', definition), input: { n: 21 } })
  const done = await waitFor(store, run.id, row => ['succeeded', 'failed'].includes(row.status))
  assert.equal(done.status, 'succeeded')
  assert.equal(done.output, 42)

  const failing = graph([
    trigger(),
    { id: 'n-code', type: 'code', name: 'Code', position: { x: 100, y: 0 }, config: { code: 'throw new Error("boom")' } },
    { id: 'n-out', type: 'output', name: 'Output', position: { x: 240, y: 0 }, config: { value: 'never' } },
  ], [
    { id: 'e1', source: 'n-start', sourcePort: 'out', target: 'n-code', targetPort: 'in' },
    { id: 'e2', source: 'n-code', sourcePort: 'out', target: 'n-out', targetPort: 'in' },
  ])
  const failedRun = await engine.startRun({ workflow: workflow('wf-code-fail', failing), input: {} })
  const failed = await waitFor(store, failedRun.id, row => ['succeeded', 'failed'].includes(row.status))
  assert.equal(failed.status, 'failed')
  assert.equal(failed.nodes['n-code'].status, 'failed')
  assert.equal(failed.nodes['n-out'].status, 'skipped')
})

test('retry creates a new run with the same input', async () => {
  const { engine, store, workflow } = await harness()
  const definition = graph([
    trigger(),
    { id: 'n-code', type: 'code', name: 'Code', position: { x: 100, y: 0 }, config: { code: 'if (input.fail) throw new Error("boom"); return "ok"' } },
    { id: 'n-out', type: 'output', name: 'Output', position: { x: 240, y: 0 }, config: { value: '{{ input.result }}' } },
  ], [
    { id: 'e1', source: 'n-start', sourcePort: 'out', target: 'n-code', targetPort: 'in' },
    { id: 'e2', source: 'n-code', sourcePort: 'out', target: 'n-out', targetPort: 'in' },
  ])
  const wf = workflow('wf-retry', definition)
  await store.createWorkflow({ name: 'wf-retry', graph: definition })
  const created = (await store.listWorkflows())[0]
  const stored = await store.getWorkflow(created.id)
  const first = await engine.startRun({ workflow: stored, input: { fail: true } })
  const failed = await waitFor(store, first.id, row => ['succeeded', 'failed'].includes(row.status))
  assert.equal(failed.status, 'failed')
  const retried = await engine.retry(first.id)
  assert.notEqual(retried.id, first.id)
  const again = await waitFor(store, retried.id, row => ['succeeded', 'failed'].includes(row.status))
  assert.equal(again.status, 'failed')
  assert.deepEqual(again.input, { fail: true })
})
