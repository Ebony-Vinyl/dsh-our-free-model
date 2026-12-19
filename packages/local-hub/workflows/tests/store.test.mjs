import test from 'node:test'
import assert from 'node:assert/strict'
import { createWorkflowStore } from '../store.mjs'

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
  const base = { workflowId: 'wf-x', workflowName: 'x', workflowRevision: 1, input: {}, nodes: {}, events: [], startedAt: new Date().toISOString(), completedAt: null, durationMs: null }
  for (let index = 0; index < 105; index++) {
    await store.createRun({ ...base, id: `run-${String(index).padStart(8, '0')}`, status: 'succeeded' })
  }
  assert.equal((await store.listRuns({ limit: 200 })).length, 100)
  const active = { ...base, id: 'run-active', status: 'running' }
  await store.createRun(active)
  active.status = 'succeeded'
  assert.equal((await store.getRun('run-active')).status, 'succeeded')
  await store.close()
})
