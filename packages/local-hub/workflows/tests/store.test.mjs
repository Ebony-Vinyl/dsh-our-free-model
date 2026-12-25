import test from 'node:test'
import assert from 'node:assert/strict'
import { createWorkflowStore } from '../store.mjs'
import {
  MAX_RUNS, MAX_RUN_STORE_BYTES, MAX_STORED_LOG_BYTES, MAX_STORED_OUTPUT_BYTES,
} from '../constants.mjs'

function memoryContext() {
  const values = new Map()
  return {
    values,
    clock: () => Date.now(),
    store: {
      read: async (area, name, fallback) => structuredClone(values.get(`${area}/${name}`) ?? fallback),
      write: async (area, name, value) => { values.set(`${area}/${name}`, structuredClone(value)) },
    },
  }
}

const basicGraph = () => ({
  nodes: [
    { id: 'n-start', type: 'trigger', name: 'Start', position: { x: 0, y: 0 }, config: {} },
    { id: 'n-out', type: 'output', name: 'Output', position: { x: 200, y: 0 }, config: { value: '{{ input }}' } },
  ],
  edges: [{ id: 'e1', source: 'n-start', sourcePort: 'out', target: 'n-out', targetPort: 'in' }],
  variables: [], settings: {},
})

test('workflow store creates, updates with CAS, duplicates and removes', async () => {
  const ctx = memoryContext()
  const store = createWorkflowStore(ctx)
  const created = await store.createWorkflow({ name: 'Demo', description: 'a workflow', graph: basicGraph() })
  assert.match(created.id, /^wf-/)
  assert.equal(created.revision, 1)
  assert.equal((await store.listWorkflows()).length, 1)

  const updated = await store.updateWorkflow(created.id, 1, { name: 'Renamed' })
  assert.equal(updated.revision, 2)
  assert.equal(updated.name, 'Renamed')
  await assert.rejects(store.updateWorkflow(created.id, 1, { name: 'Stale' }), error => error.code === 'LH_BUSY' && error.status === 409)

  const copy = await store.duplicateWorkflow(created.id)
  assert.notEqual(copy.id, created.id)
  assert.equal(copy.revision, 1)
  assert.equal((await store.listWorkflows()).length, 2)
  assert.deepEqual(await store.removeWorkflow(copy.id), { deleted: true })
  await assert.rejects(store.removeWorkflow(copy.id), error => error.code === 'LH_NOT_FOUND')
  await store.close()
})

test('workflow writes do not leak into memory when persistence fails', async () => {
  const ctx = memoryContext()
  const store = createWorkflowStore(ctx)
  const created = await store.createWorkflow({ name: 'Stable', graph: basicGraph() })
  const originalWrite = ctx.store.write
  let fail = true
  ctx.store.write = async (...args) => {
    if (fail) throw new Error('disk full')
    return originalWrite(...args)
  }
  await assert.rejects(store.updateWorkflow(created.id, created.revision, { name: 'Ghost' }))
  assert.equal((await store.getWorkflow(created.id)).name, 'Stable')
  assert.equal((await store.getWorkflow(created.id)).revision, created.revision)
  await assert.rejects(store.createWorkflow({ name: 'Ghost two', graph: basicGraph() }))
  assert.equal((await store.listWorkflows()).length, 1)
  fail = false
  await store.close()
})

test('workflow store persists runs and marks in-flight runs interrupted after restart', async () => {
  const ctx = memoryContext()
  const first = createWorkflowStore(ctx)
  const workflow = await first.createWorkflow({ name: 'Persisted', graph: basicGraph() })
  const run = {
    id: 'run-12345678', workflowId: workflow.id, workflowName: workflow.name, workflowRevision: 1,
    status: 'running', input: { a: 1 }, output: undefined, startedAt: new Date().toISOString(),
    nodes: {
      'n-start': { nodeId: 'n-start', name: 'Start', type: 'trigger', status: 'succeeded', logs: [] },
      'n-out': { nodeId: 'n-out', name: 'Output', type: 'output', status: 'running', logs: [] },
    },
    events: [], completedAt: null, durationMs: null,
  }
  await first.createRun(run)
  await first.close()

  const second = createWorkflowStore(ctx)
  const loaded = await second.getRun(run.id)
  assert.equal(loaded.status, 'failed')
  assert.equal(loaded.errorCode, 'LH_INTERRUPTED')
  assert.equal(loaded.nodes['n-out'].status, 'failed')
  assert.equal((await second.getWorkflow(workflow.id)).revision, 1)
  await second.close()
})

test('run history keeps the newest bounded entries and active run reads are live', async () => {
  const ctx = memoryContext()
  const store = createWorkflowStore(ctx)
  const base = { workflowId: 'wf-x', workflowName: 'x', workflowRevision: 1, input: {}, nodes: {}, events: [], completedAt: null, durationMs: null }
  for (let index = 0; index < 105; index++) {
    const row = { ...base, id: `run-${String(index).padStart(8, '0')}`, status: 'queued', startedAt: new Date(index * 1000).toISOString() }
    await store.createRun(row)
    await store.saveRun({ ...row, status: 'succeeded', completedAt: new Date(index * 1000 + 500).toISOString() })
  }
  const history = await store.listRuns({ limit: 200 })
  assert.equal(history.length, 100)
  assert.equal(history[0].id, 'run-00000104')
  assert.equal(history.at(-1).id, 'run-00000005')
  const active = {
    ...base, id: 'run-active', status: 'running', startedAt: new Date().toISOString(),
    nodes: { 'n-live': { nodeId: 'n-live', status: 'pending', logs: [] } },
  }
  await store.createRun(active)
  active.nodes['n-live'].status = 'running'
  assert.equal((await store.getRun('run-active')).nodes['n-live'].status, 'running')
  active.status = 'succeeded'
  assert.equal((await store.getRun('run-active')).status, 'running')
  await store.close()
})

test('run persistence uses UTF-8 byte budgets and evicts oldest runs before the store limit', async () => {
  const ctx = memoryContext()
  const store = createWorkflowStore(ctx)
  const nodeIds = Array.from({ length: 20 }, (_, index) => `n-${index}`)
  for (let index = 0; index < 20; index += 1) {
    const row = {
      id: `run-${String(index).padStart(8, '0')}`,
      workflowId: 'wf-budget', workflowName: 'Budget', workflowRevision: 1, status: 'queued', input: {},
      nodes: Object.fromEntries(nodeIds.map(id => [id, { nodeId: id, name: id, type: 'prompt', status: 'pending', logs: [] }])),
      events: [], startedAt: new Date(index * 1000).toISOString(), completedAt: null, durationMs: null,
    }
    await store.createRun(row)
    for (const id of nodeIds) {
      row.nodes[id] = {
        ...row.nodes[id], status: 'succeeded', output: { text: '界'.repeat(9000) },
        logs: Array.from({ length: 12 }, (_, position) => ({
          level: 'log', text: '文'.repeat(1200), at: new Date(position).toISOString(),
        })),
      }
    }
    row.output = { text: '界'.repeat(9000) }
    row.status = 'succeeded'
    row.completedAt = row.startedAt
    await store.saveRun(row)
  }

  const persisted = ctx.values.get('workflows/runs.json')
  const bytes = Buffer.byteLength(JSON.stringify(persisted), 'utf8')
  assert.ok(bytes <= MAX_RUN_STORE_BYTES, `runs.json uses ${bytes} bytes`)
  assert.ok(MAX_RUN_STORE_BYTES < 8 * 1024 * 1024)
  assert.equal(persisted.runs[0].id, 'run-00000019')
  assert.equal(persisted.runs.length < 20, true)
  assert.equal(persisted.runs.some(run => run.id === 'run-00000000'), false)
  const newest = persisted.runs[0]
  for (const node of Object.values(newest.nodes)) {
    assert.ok(Buffer.byteLength(JSON.stringify(node.output), 'utf8') <= MAX_STORED_OUTPUT_BYTES)
    assert.ok(Buffer.byteLength(JSON.stringify(node.logs), 'utf8') <= MAX_STORED_LOG_BYTES)
    assert.ok(node.logs.length < 12)
  }
  assert.equal(newest.nodes['n-0'].output.truncated, true)
  assert.ok(Buffer.byteLength(JSON.stringify(newest.output), 'utf8') <= MAX_STORED_OUTPUT_BYTES)
  await store.close()
})

test('byte-budget compaction never evicts the protected terminal target or its active peers', async () => {
  const ctx = memoryContext()
  const store = createWorkflowStore(ctx)
  const makeRun = (id, status, offset) => ({
    id, workflowId: 'wf-protected', workflowName: 'Protected', workflowRevision: 1, status, input: {},
    nodes: Object.fromEntries(Array.from({ length: 100 }, (_, index) => [`n-${index}`, {
      nodeId: `n-${index}`, name: `N${index}`, type: 'prompt', status: 'pending', logs: [],
    }])),
    events: [], startedAt: new Date(offset * 1000).toISOString(), completedAt: null, durationMs: null,
  })
  for (let index = 0; index < 2; index += 1) {
    const run = makeRun(`run-000000000000000${index + 1}`, 'running', index)
    await store.createRun(run)
    for (const node of Object.values(run.nodes)) {
      node.status = 'succeeded'
      node.output = { text: '界'.repeat(8000) }
      node.stream = '界'.repeat(8000)
    }
    await store.saveRun(run)
  }
  const target = makeRun('run-0000000000000003', 'queued', 3)
  await store.createRun(target)
  for (const node of Object.values(target.nodes)) node.stream = '界'.repeat(8000)
  target.status = 'succeeded'
  target.completedAt = target.startedAt
  const saved = await store.saveRun(target)
  assert.ok(saved && saved.id === target.id)
  const document = ctx.values.get('workflows/runs.json')
  assert.ok(Buffer.byteLength(JSON.stringify(document), 'utf8') <= MAX_RUN_STORE_BYTES)
  assert.ok(document.runs.some(run => run.id === target.id))
  const fetched = await store.getRun(target.id)
  assert.equal(fetched.id, target.id)
  assert.equal(fetched.status, 'succeeded')
  await store.close()
})

test('run-count trimming never removes the protected target run', async () => {
  const ctx = memoryContext()
  const store = createWorkflowStore(ctx)
  const base = { workflowId: 'wf-trim', workflowName: 'Trim', workflowRevision: 1, input: {}, nodes: {}, events: [], completedAt: null, durationMs: null }
  for (let index = 0; index < MAX_RUNS; index += 1) {
    await store.createRun({
      ...base, id: `run-${String(index).padStart(16, '0')}`, status: 'running',
      startedAt: new Date(index * 1000).toISOString(),
    })
  }
  const target = { ...base, id: 'run-9999999999999999', status: 'queued', startedAt: new Date(MAX_RUNS * 1000).toISOString() }
  await store.createRun(target)
  target.status = 'succeeded'
  target.completedAt = target.startedAt
  const saved = await store.saveRun(target)
  assert.ok(saved && saved.id === target.id)
  const document = ctx.values.get('workflows/runs.json')
  assert.equal(document.runs.some(run => run.id === target.id), true)
  assert.equal(document.runs.length, MAX_RUNS + 1)
  await store.close()
})
