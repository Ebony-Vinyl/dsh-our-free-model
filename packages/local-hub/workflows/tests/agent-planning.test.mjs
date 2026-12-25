import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { publicJson } from '../../contracts.mjs'
import { createAgentMcpMount } from '../../mcp/mount.mjs'
import { createWorkbenchLibrary } from '../../../standalone/library.mjs'
import { buildCliPlanPrompt, parseWorkflowPlanText } from '../ai.mjs'
import { createWorkflowsModule } from '../index.mjs'

function fakeResponse() {
  const chunks = []
  return {
    chunks, headersSent: false, writableEnded: false, destroyed: false,
    writeHead(status, headers) { this.status = status; this.headers = headers; this.headersSent = true },
    write(chunk) { chunks.push(String(chunk)); return true },
    end(chunk) { if (chunk !== undefined) chunks.push(String(chunk)); this.writableEnded = true; this.headersSent = true },
    destroy() { this.destroyed = true }, once() {},
  }
}

function fakeContext() {
  const values = new Map()
  const calls = []
  const ctx = {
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
        chat: async request => { calls.push(request); return { text: 'ok' } },
        models: async () => [
          { id: 'test/model', contextWindow: 32000, efforts: [] },
          { id: 'test/strong', contextWindow: 128000, efforts: ['high', 'max'] },
        ],
      },
      tools: { list: async () => [], call: async () => ({ isError: false, result: null }) },
    },
  }
  return { ctx, values, calls }
}

async function callRoute(module, method, path, body = {}) {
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
    const response = fakeResponse()
    const value = await route.handle({ params, body, query: new URLSearchParams(), res: response, signal: new AbortController().signal })
    return response.writableEnded ? response : publicJson(value ?? {})
  }
  throw new Error(`no route ${method} ${path}`)
}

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
  name: 'CLI release plan',
  description: 'Plan, implement and verify a release',
  explanation: 'Three tasks with a clean dependency chain.',
  document: '# Release\n\n## Acceptance\n- Tests pass',
  tasks: [
    { id: 't-plan', title: 'Plan release', difficulty: 'medium', difficultyScore: 45, difficultyReason: 'Clear scope', status: 'todo', dependsOn: [], acceptance: 'Plan reviewed', nodeIds: ['n-start'], estimateMinutes: 20 },
    { id: 't-build', title: 'Implement release', difficulty: 'hard', difficultyScore: 78, difficultyReason: 'Complex change', status: 'todo', dependsOn: ['t-plan'], acceptance: 'Tests pass', nodeIds: ['n-llm'], estimateMinutes: 60 },
    { id: 't-verify', title: 'Verify release', difficulty: 'hard', difficultyScore: 70, difficultyReason: 'Needs review', status: 'todo', dependsOn: ['t-build'], acceptance: 'Approved', nodeIds: ['n-out'], estimateMinutes: 30 },
  ],
  graph: graphPayload,
}

test('CLI plan prompt and output parser share the workflow validation contract', () => {
  const prompt = buildCliPlanPrompt({ prompt: 'Ship the release', document: '# Spec\n\nOne item', mode: 'create' })
  assert.match(prompt, /Do NOT run shell commands/)
  assert.match(prompt, /Source document \(Markdown\):\n# Spec/)
  assert.match(prompt, /Required top-level keys: name, description, explanation, document, tasks, graph/)

  const plan = parseWorkflowPlanText(`\`\`\`json\n${JSON.stringify(planPayload)}\n\`\`\``, { prompt: 'Ship the release', document: '# Spec' })
  assert.equal(plan.name, 'CLI release plan')
  assert.equal(plan.graph.tasks.length, 3)
  assert.equal(plan.graph.tasks[2].dependsOn[0], 't-build')
  assert.ok(plan.graph.tasks.every(task => task.position.x >= 0))

  const cyclic = structuredClone(planPayload)
  cyclic.tasks[0].dependsOn = ['t-verify']
  assert.throws(() => parseWorkflowPlanText(JSON.stringify(cyclic), { prompt: 'Cycle' }), error => error.code === 'LH_OPERATION_FAILED' && error.details?.reason === 'WORKFLOW_TASK_CYCLE')
  assert.throws(() => parseWorkflowPlanText('not json', { prompt: 'Bad' }), error => error.details?.reason === 'AI_PLAN_INVALID')
})

test('CLI plan route runs through the workbench port, repairs one invalid response and maps failures', async () => {
  const { ctx } = fakeContext()
  const calls = []
  let response = 'not json yet'
  ctx.agents = { workbench: { plan: async input => {
    calls.push(input)
    if (calls.length === 2) return { output: JSON.stringify(planPayload), cli: 'Codex CLI', model: 'test/strong' }
    return { output: response, cli: 'Codex CLI', model: 'test/strong' }
  } } }
  const module = createWorkflowsModule(ctx)
  const result = await callRoute(module, 'POST', '/workflow-ai/cli-plan', {
    clientId: 'codex', prompt: 'Ship the release', document: '# Spec\n\nOne item', model: 'test/strong',
  })
  assert.equal(result.plan.name, 'CLI release plan')
  assert.equal(result.model, 'test/strong')
  assert.equal(result.cli, 'Codex CLI')
  assert.equal(calls.length, 2)
  assert.match(calls[0].prompt, /Source document \(Markdown\):\n# Spec/)
  assert.equal(calls[0].id, 'codex')
  assert.equal(calls[0].timeoutMs, 240000)
  assert.match(calls[1].prompt, /Validation error: AI_PLAN_INVALID/)

  ctx.agents.workbench.plan = async () => { throw Object.assign(new Error('busy'), { statusCode: 409 }) }
  await assert.rejects(
    () => callRoute(module, 'POST', '/workflow-ai/cli-plan', { clientId: 'claude', prompt: 'Ship it' }),
    error => error.code === 'LH_NOT_READY' && error.status === 409 && error.details?.reason === 'CLI_CLIENT_NOT_READY',
  )
  await assert.rejects(
    () => callRoute(module, 'POST', '/workflow-ai/cli-plan', { clientId: 'other', prompt: 'Ship it' }),
    error => error.code === 'LH_INVALID_INPUT',
  )
  await module.close()
})

test('one-click agent MCP config preserves existing agent resources and materializes workflow MCP', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-workflow-mcp-'))
  const client = { id: 'codex', installed: true, mode: 'gateway', model: 'test/model', cwd: root, executable: process.execPath, running: false, launching: false }
  const workbenchLibrary = createWorkbenchLibrary({ dataDir: root, workbench: { clients: () => [client] } })
  const { ctx } = fakeContext()
  ctx.dataDir = root
  let mount
  try {
    mount = createAgentMcpMount(ctx, { origin: async () => 'http://127.0.0.1:18900' })
    ctx.mcp = mount
    ctx.agents = {
      workbench: { clients: () => [client], plan: async () => ({ output: JSON.stringify(planPayload), cli: 'Codex CLI', model: 'test/model' }) },
      library: {
        list: () => workbenchLibrary.list(),
        planAgentResources: input => workbenchLibrary.planAgentResources(input),
        applyAgentResources: input => workbenchLibrary.applyAgentResources(input),
        rollbackAgentResources: input => workbenchLibrary.rollbackAgentResources(input),
      },
    }
    await mount.activate({ agentId: 'workbench-codex', services: ['mouth'] })
    const bindingPath = await mount.describeBinding({ agentId: 'workbench-codex' })
    const mouthPlan = workbenchLibrary.planAgentResources({ clientId: 'codex', resources: [{
      kind: 'mcp', name: 'ofm-mouth', content: JSON.stringify({ mcpServers: { 'ofm-mouth': { command: process.execPath, args: ['bridge.mjs', '--service', 'mouth', '--binding', bindingPath] } } }),
    }] })
    workbenchLibrary.applyAgentResources({ clientId: 'codex', plan: mouthPlan })

    const module = createWorkflowsModule(ctx)
    const enabled = await callRoute(module, 'POST', '/workflow-ai/agent-mcp', { clientId: 'codex', enabled: true })
    assert.equal(enabled.enabled, true)
    assert.equal(enabled.clients.find(row => row.clientId === 'codex')?.configured, true)

    const listed = workbenchLibrary.list().resources.filter(row => row.clientId === 'codex')
    assert.deepEqual(listed.map(row => row.name).sort(), ['ofm-mouth', 'ofm-workflows', 'ofm-workflows-instructions'])
    const fragment = fs.readFileSync(path.join(root, 'clients', 'codex', 'ofm-mcp.toml'), 'utf8')
    assert.match(fragment, /ofm-mouth/)
    assert.match(fragment, /ofm-workflows/)
    assert.match(fragment, /--service", "workflows"/)
    const binding = JSON.parse(fs.readFileSync(bindingPath, 'utf8'))
    assert.ok(binding.services.mouth)
    assert.ok(binding.services.workflows)
    assert.equal((await callRoute(module, 'GET', '/workflow-ai/agent-mcp')).clients.find(row => row.clientId === 'codex')?.configured, true)

    const disabled = await callRoute(module, 'POST', '/workflow-ai/agent-mcp', { clientId: 'codex', enabled: false })
    assert.equal(disabled.enabled, false)
    assert.equal(disabled.clients.find(row => row.clientId === 'codex')?.configured, false)
    assert.deepEqual(workbenchLibrary.list().resources.filter(row => row.clientId === 'codex').map(row => row.name), ['ofm-mouth'])
    const after = JSON.parse(fs.readFileSync(bindingPath, 'utf8'))
    assert.ok(after.services.mouth)
    assert.equal(after.services.workflows, undefined)
    assert.doesNotMatch(fs.readFileSync(path.join(root, 'clients', 'codex', 'ofm-mcp.toml'), 'utf8'), /ofm-workflows/)

    assert.ok(ctx.shared.get('workflows'))
    await module.close()
    assert.equal(ctx.shared.get('workflows'), undefined)
  } finally {
    await mount?.close()
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('disabling workflow MCP leaves client resources and binding unchanged on remove failure, and restores the service on apply failure', async () => {
  const { ctx } = fakeContext()
  const client = { id: 'codex', installed: true, running: false, launching: false }
  let resources = [
    { kind: 'mcp', name: 'ofm-mouth', content: '{}', clientId: 'codex', enabled: true },
    { kind: 'mcp', name: 'ofm-workflows', content: '{}', clientId: 'codex', enabled: true },
    { kind: 'prompt', name: 'ofm-workflows-instructions', content: 'instructions', clientId: 'codex', enabled: true },
  ]
  let failRemove = true
  let failApply = false
  let removeCalls = 0
  let ensureCalls = 0
  let applied = 0
  let bindingHasWorkflows = true
  const library = {
    list: () => ({ resources: structuredClone(resources) }),
    planAgentResources: async ({ clientId, resources: next }) => ({ clientId, resources: structuredClone(next) }),
    applyAgentResources: async ({ clientId, plan }) => {
      applied += 1
      if (failApply) throw new Error('apply failed')
      resources = [
        ...resources.filter(row => row.clientId !== clientId),
        ...plan.resources.map(row => ({ ...row, clientId, enabled: true })),
      ]
    },
  }
  const mcp = {
    describeBinding: async () => path.resolve('workflow-binding.json'),
    removeService: async ({ service }) => {
      removeCalls += 1
      if (failRemove) throw new Error('remove failed')
      if (service === 'workflows' && bindingHasWorkflows) {
        bindingHasWorkflows = false
        return { instanceId: 'test-instance', changed: true, removed: true }
      }
      return { instanceId: 'test-instance', changed: false, removed: false }
    },
    ensureService: async ({ service }) => {
      ensureCalls += 1
      if (service === 'workflows' && !bindingHasWorkflows) {
        bindingHasWorkflows = true
        return { instanceId: 'test-instance', changed: true, added: true }
      }
      return { instanceId: 'test-instance', changed: false, added: false }
    },
  }
  ctx.agents = { workbench: { clients: () => [client] }, library }
  ctx.mcp = mcp
  const module = createWorkflowsModule(ctx)

  await assert.rejects(
    () => callRoute(module, 'POST', '/workflow-ai/agent-mcp', { clientId: 'codex', enabled: false }),
    error => error.code === 'LH_OPERATION_FAILED',
  )
  assert.equal(removeCalls, 1)
  assert.equal(applied, 0)
  assert.equal(bindingHasWorkflows, true)
  assert.deepEqual(resources.map(row => row.name).sort(), ['ofm-mouth', 'ofm-workflows', 'ofm-workflows-instructions'])

  failRemove = false
  failApply = true
  await assert.rejects(
    () => callRoute(module, 'POST', '/workflow-ai/agent-mcp', { clientId: 'codex', enabled: false }),
    error => error.code === 'LH_OPERATION_FAILED',
  )
  assert.equal(ensureCalls, 1)
  assert.equal(bindingHasWorkflows, true)
  assert.deepEqual(resources.map(row => row.name).sort(), ['ofm-mouth', 'ofm-workflows', 'ofm-workflows-instructions'])

  failApply = false
  await callRoute(module, 'POST', '/workflow-ai/agent-mcp', { clientId: 'codex', enabled: false })
  assert.equal(bindingHasWorkflows, false)
  assert.deepEqual(resources.map(row => row.name).sort(), ['ofm-mouth'])
  await module.close()
})

function mcpScenario({ binding = true, libraryEnabled = true } = {}) {
  const { ctx } = fakeContext()
  const client = { id: 'codex', installed: true, running: false, launching: false }
  const mouth = { kind: 'mcp', name: 'ofm-mouth', content: '{}', clientId: 'codex', enabled: true }
  const workflows = [
    { kind: 'mcp', name: 'ofm-workflows', content: '{}', clientId: 'codex', enabled: true },
    { kind: 'prompt', name: 'ofm-workflows-instructions', content: 'instructions', clientId: 'codex', enabled: true },
  ]
  let resources = libraryEnabled ? [mouth, ...workflows] : [mouth]
  const state = { binding, failApply: false, failRemove: false, failEnsure: false, removeCalls: 0, ensureCalls: 0, applyCalls: 0 }
  const library = {
    list: () => ({ resources: structuredClone(resources) }),
    planAgentResources: async ({ clientId, resources: next }) => ({ clientId, resources: structuredClone(next) }),
    applyAgentResources: async ({ clientId, plan }) => {
      state.applyCalls += 1
      if (state.failApply) throw new Error('apply failed')
      resources = [
        ...resources.filter(row => row.clientId !== clientId),
        ...plan.resources.map(row => ({ ...row, clientId, enabled: true })),
      ]
    },
  }
  const mcp = {
    describeBinding: async () => path.resolve('workflow-binding.json'),
    removeService: async ({ service }) => {
      state.removeCalls += 1
      if (state.failRemove) throw new Error('remove failed')
      if (service !== 'workflows' || !state.binding) return null
      state.binding = false
      return { instanceId: 'test-instance', changed: true, removed: true }
    },
    ensureService: async ({ service }) => {
      state.ensureCalls += 1
      if (state.failEnsure) throw new Error('ensure failed')
      if (service !== 'workflows' || state.binding) return { instanceId: 'test-instance', changed: false, added: false }
      state.binding = true
      return { instanceId: 'test-instance', changed: true, added: true }
    },
  }
  ctx.agents = { workbench: { clients: () => [client] }, library }
  ctx.mcp = mcp
  const module = createWorkflowsModule(ctx)
  return { ctx, module, state, resources: () => resources }
}

test('workflow MCP rollback uses real binding receipts and propagates rollback failures', async () => {
  {
    const scenario = mcpScenario({ binding: false, libraryEnabled: true })
    scenario.state.failApply = true
    await assert.rejects(
      callRoute(scenario.module, 'POST', '/workflow-ai/agent-mcp', { clientId: 'codex', enabled: false }),
      error => error.code === 'LH_OPERATION_FAILED' && error.details?.reason === 'AGENT_MCP_FAILED',
    )
    assert.equal(scenario.state.removeCalls, 1)
    assert.equal(scenario.state.ensureCalls, 0)
    assert.equal(scenario.state.binding, false)
    assert.deepEqual(scenario.resources().map(row => row.name).sort(), ['ofm-mouth', 'ofm-workflows', 'ofm-workflows-instructions'])
    await scenario.module.close()
  }
  {
    const scenario = mcpScenario({ binding: true, libraryEnabled: false })
    scenario.state.failApply = true
    await assert.rejects(
      callRoute(scenario.module, 'POST', '/workflow-ai/agent-mcp', { clientId: 'codex', enabled: true }),
      error => error.code === 'LH_OPERATION_FAILED' && error.details?.reason === 'AGENT_MCP_FAILED',
    )
    assert.equal(scenario.state.ensureCalls, 1)
    assert.equal(scenario.state.removeCalls, 0)
    assert.equal(scenario.state.binding, true)
    assert.deepEqual(scenario.resources().map(row => row.name), ['ofm-mouth'])
    await scenario.module.close()
  }
  {
    const scenario = mcpScenario({ binding: false, libraryEnabled: false })
    scenario.state.failApply = true
    scenario.state.failRemove = true
    await assert.rejects(
      callRoute(scenario.module, 'POST', '/workflow-ai/agent-mcp', { clientId: 'codex', enabled: true }),
      error => error.code === 'LH_OPERATION_FAILED' && error.details?.reason === 'AGENT_MCP_ROLLBACK_FAILED',
    )
    assert.equal(scenario.state.ensureCalls, 1)
    assert.equal(scenario.state.removeCalls, 1)
    await scenario.module.close()
  }
  {
    const scenario = mcpScenario({ binding: true, libraryEnabled: true })
    scenario.state.failApply = true
    scenario.state.failEnsure = true
    await assert.rejects(
      callRoute(scenario.module, 'POST', '/workflow-ai/agent-mcp', { clientId: 'codex', enabled: false }),
      error => error.code === 'LH_OPERATION_FAILED' && error.details?.reason === 'AGENT_MCP_ROLLBACK_FAILED',
    )
    assert.equal(scenario.state.removeCalls, 1)
    assert.equal(scenario.state.ensureCalls, 1)
    await scenario.module.close()
  }
})
