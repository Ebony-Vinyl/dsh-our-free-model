import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { PassThrough } from 'node:stream'
import { createAgentMcpMount } from '../mount.mjs'
import { readBinding, bindingRequest } from '../binding-client.mjs'
import { runBridge } from '../bridge.mjs'
import { createMcpClient } from '../../../../src/agent-runtime/adapters/mcp-client.mjs'
import { createWorkflowsModule } from '../../workflows/index.mjs'

const graphPayload = {
  nodes: [
    { id: 'n-start', type: 'trigger', name: 'Start', position: { x: 0, y: 0 }, config: {} },
    { id: 'n-llm', type: 'llm', name: 'Planner', position: { x: 0, y: 0 }, config: { model: '', prompt: '{{ input }}' } },
    { id: 'n-out', type: 'output', name: 'Output', position: { x: 0, y: 0 }, config: { value: '{{ input.text }}' } },
  ],
  edges: [
    { id: 'e1', source: 'n-start', sourcePort: 'out', target: 'n-llm', targetPort: 'in' },
    { id: 'e2', source: 'n-llm', sourcePort: 'out', target: 'n-out', targetPort: 'in' },
  ],
  variables: [], settings: {},
}

const planPayload = {
  name: 'MCP plan', description: 'Plan from an agent', explanation: 'Three tasks.',
  document: '# MCP plan\n\n## Acceptance\n- Ready',
  tasks: [
    { id: 't-plan', title: 'Plan', difficulty: 'medium', difficultyScore: 40, dependsOn: [], status: 'todo' },
    { id: 't-build', title: 'Build', difficulty: 'hard', difficultyScore: 75, dependsOn: ['t-plan'], status: 'todo' },
  ],
  graph: graphPayload,
}

function textValue(response) {
  assert.equal(response.isError, false, JSON.stringify(response))
  return JSON.parse(response.content.find(item => item.type === 'text').text)
}

function errorCode(response) {
  assert.equal(response.isError, true, JSON.stringify(response))
  const value = JSON.parse(response.content.find(item => item.type === 'text').text)
  return value.code
}

test('workflows MCP service exposes plan/list/get/save/set_task_status and works through the stdio bridge', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ofm-workflows-mcp-'))
  const values = new Map()
  const ctx = {
    dataDir: path.join(root, 'hub'),
    clock: () => Date.now(),
    signal: new AbortController().signal,
    store: {
      read: async (area, name, fallback) => structuredClone(values.get(`${area}/${name}`) ?? fallback),
      write: async (area, name, value) => { values.set(`${area}/${name}`, structuredClone(value)) },
    },
    events: { publish() {} },
    shared: new Map(),
    providers: {
      runtime: {
        chat: async () => ({ text: JSON.stringify(planPayload) }),
        models: async () => [{ id: 'test/model', contextWindow: 32000, efforts: [] }],
      },
      tools: { list: async () => [], call: async () => ({ isError: false, result: null }) },
    },
  }
  await fs.mkdir(ctx.dataDir, { recursive: true })
  let mount, server, workflowsModule
  t.after(async () => {
    await mount?.close()
    if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) }
    await workflowsModule?.close()
    assert.ok(path.dirname(root) === path.resolve(os.tmpdir()))
    await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })
  workflowsModule = createWorkflowsModule(ctx)
  let origin
  server = http.createServer((req, res) => { void mount.handle(req, res).then(handled => { if (!handled) { res.writeHead(404); res.end() } }) })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  origin = `http://127.0.0.1:${server.address().port}`
  mount = createAgentMcpMount(ctx, { origin: async () => origin })
  await mount.activate({ agentId: 'workbench-codex', services: ['workflows'] })
  const file = await mount.describeBinding({ agentId: 'workbench-codex' })
  const binding = await readBinding(file)
  const remote = createMcpClient({ endpoint: binding.services.workflows.address, headers: { authorization: `Bearer ${binding.services.workflows.capability}` }, request: bindingRequest, timeoutMs: 15000 })
  await remote.connect()
  const tools = await remote.listTools()
  assert.deepEqual(tools.map(row => row.name).sort(), ['ofm-workflows/get', 'ofm-workflows/list', 'ofm-workflows/plan', 'ofm-workflows/save', 'ofm-workflows/set_task_status'])

  const planned = textValue(await remote.callTool({ name: 'ofm-workflows/plan', input: { prompt: 'Plan a release' } }))
  assert.equal(planned.saved, true)
  assert.match(planned.workflowId, /^wf-/)
  assert.equal(planned.tasks.length, 2)
  assert.equal(planned.taskCounts.todo, 2)
  assert.equal(planned.graph.nodes.length, 3)
  assert.match(planned.document, /^# MCP plan/)
  assert.equal(planned.model, 'test/model')

  const listed = textValue(await remote.callTool({ name: 'ofm-workflows/list', input: {} }))
  assert.equal(listed.workflows.some(row => row.id === planned.workflowId && row.taskCount === 2), true)

  const moved = textValue(await remote.callTool({ name: 'ofm-workflows/set_task_status', input: {
    workflowId: planned.workflowId, expectedRevision: 1, taskId: 't-plan', status: 'in_progress',
  } }))
  assert.equal(moved.revision, 2)
  assert.equal(moved.task.status, 'in_progress')

  const fetched = textValue(await remote.callTool({ name: 'ofm-workflows/get', input: { workflowId: planned.workflowId } }))
  assert.equal(fetched.workflow.graph.tasks.find(task => task.id === 't-plan').status, 'in_progress')

  const updated = textValue(await remote.callTool({ name: 'ofm-workflows/save', input: {
    workflowId: planned.workflowId, expectedRevision: 2, graph: fetched.workflow.graph,
  } }))
  assert.equal(updated.summary.name, 'MCP plan')
  assert.equal(updated.summary.revision, 3)
  const saved = textValue(await remote.callTool({ name: 'ofm-workflows/save', input: {
    workflowId: planned.workflowId, expectedRevision: 3, name: 'MCP plan refined', graph: fetched.workflow.graph,
  } }))
  assert.equal(saved.summary.name, 'MCP plan refined')
  assert.equal(saved.summary.revision, 4)
  const missingName = await remote.callTool({ name: 'ofm-workflows/save', input: { graph: fetched.workflow.graph } })
  assert.equal(errorCode(missingName), 'WORKFLOW_INVALID')
  const invalidGraph = await remote.callTool({ name: 'ofm-workflows/save', input: {
    name: 'Invalid graph',
    graph: {
      nodes: [
        { id: 'dup', type: 'trigger', config: {} },
        { id: 'dup', type: 'output', config: {} },
      ],
      edges: [],
    },
  } })
  assert.equal(errorCode(invalidGraph), 'WORKFLOW_INVALID')

  const originalChat = ctx.providers.runtime.chat
  ctx.providers.runtime.chat = async () => ({ text: 'not a workflow plan' })
  const invalidPlan = await remote.callTool({ name: 'ofm-workflows/plan', input: { prompt: 'Return an invalid plan', save: false } })
  assert.equal(errorCode(invalidPlan), 'AI_PLAN_INVALID')
  ctx.providers.runtime.chat = originalChat
  await remote.close()

  const input = new PassThrough(), output = new PassThrough(), pending = new Map(); let sequence = 0, held = ''
  output.setEncoding('utf8')
  output.on('data', chunk => {
    held += chunk
    for (;;) {
      const end = held.indexOf('\n')
      if (end < 0) break
      const message = JSON.parse(held.slice(0, end))
      held = held.slice(end + 1)
      pending.get(message.id)?.(message)
      pending.delete(message.id)
    }
  })
  const running = runBridge({ service: 'workflows', bindingPath: file, input, output })
  const request = (method, params) => new Promise(resolve => { const id = ++sequence; pending.set(id, resolve); input.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n') })
  const init = await request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'workflow-bridge', version: '1.0.0' } })
  assert.ok(init.result)
  input.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')
  const bridged = await request('tools/call', { name: 'ofm-workflows/list', arguments: {} })
  assert.equal(textValue(bridged.result).workflows.length, 1)
  input.end()
  await running
})

test('mount ensureService and removeService return receipts for real binding changes', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ofm-workflows-receipt-'))
  const dataDir = path.join(root, 'hub')
  await fs.mkdir(dataDir, { recursive: true })
  const protect = async value => {
    await fs.mkdir(value, { recursive: true, mode: 0o700 })
    return fs.realpath(value)
  }
  const mount = createAgentMcpMount({ dataDir }, { origin: async () => 'http://127.0.0.1:18900', protect })
  t.after(async () => {
    await mount.close()
    await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })

  assert.equal(await mount.removeService({ agentId: 'claude', service: 'workflows' }), null)
  const added = await mount.ensureService({ agentId: 'claude', service: 'workflows' })
  assert.equal(added.changed, true)
  assert.equal(added.added, true)
  const existing = await mount.ensureService({ agentId: 'claude', service: 'workflows' })
  assert.equal(existing.changed, false)
  assert.equal(existing.added, false)
  const removed = await mount.removeService({ agentId: 'claude', service: 'workflows' })
  assert.equal(removed.changed, true)
  assert.equal(removed.removed, true)
  const absent = await mount.removeService({ agentId: 'claude', service: 'workflows' })
  assert.equal(absent.changed, false)
  assert.equal(absent.removed, false)
})
