import { LocalHubError, assertKeys, fail } from '../contracts.mjs'
import { buildCliPlanPrompt, buildCliPlanRepairPrompt, generateWorkflowPlan, parseWorkflowPlanText, planWorkflowTasks, recommendWorkflowModel } from './ai.mjs'
import { createWorkflowEngine } from './engine.mjs'
import { createWorkflowExecutors } from './executors.mjs'
import { WORKFLOWS_MCP_INSTRUCTION, WORKFLOWS_MCP_SERVER, workflowsMcpResources } from './mcp-resources.mjs'
import { textToMarkdown } from './markdown.mjs'
import { normalizeGraph, validateGraph } from './schema.mjs'
import { createWorkflowStore } from './store.mjs'
import { WORKFLOW_TEMPLATES, instantiateTemplate, templateById, templateSummaries } from './templates.mjs'

const BLANK_GRAPH = {
  nodes: [
    { id: 'n-start', type: 'trigger', name: 'Start', position: { x: 80, y: 100 }, config: { inputs: [{ key: 'prompt', label: 'Prompt', type: 'text', required: true, default: '' }] } },
    { id: 'n-output', type: 'output', name: 'Output', position: { x: 430, y: 100 }, config: { value: '{{ input }}' } },
  ],
  edges: [{ id: 'e1', source: 'n-start', sourcePort: 'out', target: 'n-output', targetPort: 'in' }],
  variables: [],
  settings: { timeoutMs: 30 * 60 * 1000, maxConcurrency: 4, errorPolicy: 'fail' },
  document: '',
  tasks: [],
}

const LARGE_BODY = 512 * 1024
const AGENT_CLIENTS = new Set(['codex', 'claude', 'gemini'])

const reasonOf = error => {
  const message = typeof error?.message === 'string' ? error.message : ''
  return /^[A-Z][A-Z0-9_:.-]{0,120}$/.test(message) ? message : 'WORKFLOW_INVALID'
}

function schemaError(error) {
  if (error instanceof LocalHubError) return error
  return new LocalHubError('LH_INVALID_INPUT', 400, undefined, { reason: reasonOf(error) })
}

function validateInput(input) {
  assertKeys(input, ['input'])
  if (input.input !== undefined && (input.input === null || typeof input.input !== 'object' || Array.isArray(input.input))) fail('LH_INVALID_INPUT', 400)
  return input.input ?? {}
}

function validateAiInput(input) {
  assertKeys(input, ['prompt', 'mode', 'model', 'current', 'document', 'preserveModels'])
  if (input.prompt !== undefined && (typeof input.prompt !== 'string' || input.prompt.length > 8000)) fail('LH_INVALID_INPUT', 400)
  if (input.document !== undefined && (typeof input.document !== 'string' || input.document.length > 256 * 1024 || input.document.includes('\u0000'))) fail('LH_INVALID_INPUT', 400)
  if (typeof input.prompt === 'string' && input.prompt.includes('\u0000')) fail('LH_INVALID_INPUT', 400)
  if ((!input.prompt || !input.prompt.trim()) && (!input.document || !input.document.trim())) fail('LH_INVALID_INPUT', 400)
  if (input.mode !== undefined && !['create', 'edit'].includes(input.mode)) fail('LH_INVALID_INPUT', 400)
  if (input.model !== undefined && (typeof input.model !== 'string' || input.model.length > 200)) fail('LH_INVALID_INPUT', 400)
  if (input.preserveModels !== undefined && typeof input.preserveModels !== 'boolean') fail('LH_INVALID_INPUT', 400)
  if (input.current !== undefined) {
    if (!input.current || typeof input.current !== 'object' || Array.isArray(input.current)) fail('LH_INVALID_INPUT', 400)
    if (input.current.graph !== undefined) {
      const validation = validateGraph(input.current.graph)
      if (!validation.graph) fail('LH_INVALID_INPUT', 400)
    }
  }
  return input
}

function validateTaskAiInput(input) {
  assertKeys(input, ['prompt', 'document', 'tasks', 'graph', 'model', 'mode'])
  if (input.prompt !== undefined && (typeof input.prompt !== 'string' || input.prompt.length > 8000 || input.prompt.includes('\u0000'))) fail('LH_INVALID_INPUT', 400)
  if (input.document !== undefined && (typeof input.document !== 'string' || input.document.length > 256 * 1024 || input.document.includes('\u0000'))) fail('LH_INVALID_INPUT', 400)
  if (input.model !== undefined && (typeof input.model !== 'string' || input.model.length > 200)) fail('LH_INVALID_INPUT', 400)
  if (input.mode !== undefined && !['generate', 'assess', 'dependencies'].includes(input.mode)) fail('LH_INVALID_INPUT', 400)
  if (input.tasks !== undefined && (!Array.isArray(input.tasks) || input.tasks.length > 80)) fail('LH_INVALID_INPUT', 400)
  let graph
  if (input.graph !== undefined) {
    const validation = validateGraph(input.graph)
    if (!validation.graph) fail('LH_INVALID_INPUT', 400)
    graph = validation.graph
  }
  return { ...input, graph }
}

function validateRecommendInput(input) {
  assertKeys(input, ['prompt', 'document', 'tasks', 'graph', 'model', 'preferred'])
  if (input.prompt !== undefined && (typeof input.prompt !== 'string' || input.prompt.length > 8000 || input.prompt.includes('\u0000'))) fail('LH_INVALID_INPUT', 400)
  if (input.document !== undefined && (typeof input.document !== 'string' || input.document.length > 256 * 1024 || input.document.includes('\u0000'))) fail('LH_INVALID_INPUT', 400)
  if (input.model !== undefined && (typeof input.model !== 'string' || input.model.length > 200)) fail('LH_INVALID_INPUT', 400)
  if (input.preferred !== undefined && (typeof input.preferred !== 'string' || input.preferred.length > 200 || input.preferred.includes('\u0000'))) fail('LH_INVALID_INPUT', 400)
  if (input.tasks !== undefined && (!Array.isArray(input.tasks) || input.tasks.length > 80)) fail('LH_INVALID_INPUT', 400)
  let graph
  if (input.graph !== undefined) {
    const validation = validateGraph(input.graph)
    if (!validation.graph) fail('LH_INVALID_INPUT', 400)
    graph = validation.graph
  }
  return { ...input, graph }
}

function validateCliPlanInput(input) {
  assertKeys(input, ['clientId', 'model', 'prompt', 'document', 'mode', 'current', 'preserveModels'])
  if (typeof input.clientId !== 'string' || !AGENT_CLIENTS.has(input.clientId)) fail('LH_INVALID_INPUT', 400)
  if (input.model !== undefined && (typeof input.model !== 'string' || input.model.length > 200 || input.model.includes('\u0000'))) fail('LH_INVALID_INPUT', 400)
  if (input.prompt !== undefined && (typeof input.prompt !== 'string' || input.prompt.length > 8000 || input.prompt.includes('\u0000'))) fail('LH_INVALID_INPUT', 400)
  if (input.document !== undefined && (typeof input.document !== 'string' || input.document.length > 256 * 1024 || input.document.includes('\u0000'))) fail('LH_INVALID_INPUT', 400)
  if ((!input.prompt || !input.prompt.trim()) && (!input.document || !input.document.trim())) throw new LocalHubError('LH_INVALID_INPUT', 400, undefined, { reason: 'AI_PROMPT_INVALID' })
  if (input.mode !== undefined && !['create', 'edit'].includes(input.mode)) fail('LH_INVALID_INPUT', 400)
  if (input.preserveModels !== undefined && typeof input.preserveModels !== 'boolean') fail('LH_INVALID_INPUT', 400)
  if (input.current !== undefined) {
    if (!input.current || typeof input.current !== 'object' || Array.isArray(input.current)) fail('LH_INVALID_INPUT', 400)
    if (input.current.graph !== undefined) {
      const validation = validateGraph(input.current.graph)
      if (!validation.graph) fail('LH_INVALID_INPUT', 400)
    }
  }
  return input
}

function validateAgentMcpInput(input) {
  assertKeys(input, ['clientId', 'enabled'])
  if (typeof input.clientId !== 'string' || !AGENT_CLIENTS.has(input.clientId)) fail('LH_INVALID_INPUT', 400)
  if (typeof input.enabled !== 'boolean') fail('LH_INVALID_INPUT', 400)
  return input
}

export function createWorkflowsModule(ctx, options = {}) {
  const store = createWorkflowStore(ctx, { clock: options.clock })
  const executors = createWorkflowExecutors(ctx, options)
  const engine = createWorkflowEngine({
    store, executors, clock: options.clock,
    maxConcurrency: options.maxConcurrency, maxActiveRuns: options.maxActiveRuns,
    publish: payload => { try { ctx.events?.publish?.('workflow.updated', payload) } catch {} },
  })
  let closed = false
  const guard = fn => async input => {
    if (closed) fail('LH_CLOSED', 503)
    try { return await fn(input) } catch (error) { throw schemaError(error) }
  }

  function publishCreated(workflow, source = 'ui') {
    try {
      ctx.events?.publish?.('workflow.created', { workflowId: workflow.id, view: 'tasks', source })
    } catch { /* Event delivery is best-effort and must not fail workflow creation. */ }
  }

  async function cliPlanRoute({ body, signal }) {
    const input = validateCliPlanInput(body)
    const runPlan = ctx.agents?.workbench?.plan
    if (typeof runPlan !== 'function') throw new LocalHubError('LH_NOT_READY', 503, undefined, { reason: 'CLI_PLAN_UNAVAILABLE' })
    const mode = input.mode ?? (input.current ? 'edit' : 'create')
    const preserveModels = input.preserveModels === true
    const prompt = buildCliPlanPrompt({ prompt: input.prompt, document: input.document, current: input.current, mode, preserveModels })
    const invoke = async text => {
      try {
        return await runPlan({ id: input.clientId, prompt: text, ...(input.model ? { model: input.model } : {}), signal, timeoutMs: 240000 })
      } catch (error) {
        if (error instanceof LocalHubError) throw error
        if (signal?.aborted || error?.statusCode === 499) throw new LocalHubError('LH_CANCELLED', 499)
        if (error?.statusCode === 504) throw new LocalHubError('LH_OPERATION_FAILED', 504, undefined, { reason: 'CLI_PLAN_TIMEOUT' })
        if (error?.statusCode === 409 || error?.statusCode === 404) throw new LocalHubError('LH_NOT_READY', 409, undefined, { reason: 'CLI_CLIENT_NOT_READY' })
        if (error?.statusCode === 503) throw new LocalHubError('LH_NOT_READY', 503, undefined, { reason: 'CLI_PLAN_UNAVAILABLE' })
        throw new LocalHubError('LH_OPERATION_FAILED', 502, undefined, { reason: 'CLI_PLAN_FAILED' })
      }
    }
    let result = await invoke(prompt)
    let plan
    try {
      plan = parseWorkflowPlanText(result.output, { prompt: input.prompt, document: input.document, current: input.current, preserveModels })
    } catch (firstError) {
      const reason = firstError?.details?.reason && /^[A-Z][A-Z0-9_:.-]{0,120}$/.test(firstError.details.reason) ? firstError.details.reason : 'AI_PLAN_INVALID'
      const repairPrompt = buildCliPlanRepairPrompt({ previousPrompt: prompt, previousOutput: String(result.output ?? ''), reason })
      let repaired
      try { repaired = await invoke(repairPrompt) } catch { throw firstError }
      try {
        plan = parseWorkflowPlanText(repaired.output, { prompt: input.prompt, document: input.document, current: input.current, preserveModels })
      } catch { throw firstError }
      result = repaired
    }
    return { plan, model: result.model, cli: typeof result.cli === 'string' ? result.cli.slice(0, 120) : '' }
  }

  function agentMcpStatus() {
    const clients = ctx.agents?.workbench?.clients?.() ?? []
    const resources = ctx.agents?.library?.list?.()?.resources ?? []
    return {
      clients: clients.filter(row => AGENT_CLIENTS.has(row.id)).map(row => ({
        clientId: row.id,
        installed: row.installed === true,
        running: row.running === true,
        configured: resources.some(item => item.clientId === row.id && item.kind === 'mcp' && item.name === WORKFLOWS_MCP_SERVER && item.enabled === true),
      })),
    }
  }

  async function setAgentMcp({ body }) {
    const { clientId, enabled } = validateAgentMcpInput(body)
    const workbench = ctx.agents?.workbench
    const library = ctx.agents?.library
    const mcp = ctx.mcp
    if (typeof workbench?.clients !== 'function' || typeof library?.list !== 'function'
      || typeof library?.planAgentResources !== 'function' || typeof library?.applyAgentResources !== 'function'
      || typeof mcp?.ensureService !== 'function' || typeof mcp?.removeService !== 'function' || typeof mcp?.describeBinding !== 'function') {
      throw new LocalHubError('LH_NOT_READY', 503, undefined, { reason: 'AGENT_MCP_UNAVAILABLE' })
    }
    const client = workbench.clients().find(row => row.id === clientId)
    if (!client || client.installed !== true) throw new LocalHubError('LH_NOT_READY', 409, undefined, { reason: 'CLIENT_NOT_READY' })
    if (client.running || client.launching) throw new LocalHubError('LH_BUSY', 409, undefined, { reason: 'CLIENT_RUNNING' })
    const agentId = `workbench-${clientId}`
    const existing = (library.list()?.resources ?? []).filter(row => row.clientId === clientId)
    const keep = existing
      .filter(row => !(row.kind === 'mcp' && row.name === WORKFLOWS_MCP_SERVER) && !(row.kind === 'prompt' && row.name === WORKFLOWS_MCP_INSTRUCTION))
      .map(row => ({ kind: row.kind, name: row.name, content: row.content }))
    const rollbackFailed = () => new LocalHubError('LH_OPERATION_FAILED', 502, undefined, { reason: 'AGENT_MCP_ROLLBACK_FAILED' })
    let addedService = false
    let removedService = false
    try {
      if (enabled) {
        const receipt = await mcp.ensureService({ agentId, service: 'workflows' })
        addedService = receipt?.added === true
        const bindingPath = await mcp.describeBinding({ agentId })
        const plan = await library.planAgentResources({ clientId, resources: [...keep, ...workflowsMcpResources({ bindingPath })] })
        await library.applyAgentResources({ clientId, plan })
      } else {
        const plan = await library.planAgentResources({ clientId, resources: keep })
        const receipt = await mcp.removeService({ agentId, service: 'workflows' })
        removedService = receipt?.removed === true
        try {
          await library.applyAgentResources({ clientId, plan })
        } catch (error) {
          if (removedService) {
            try { await mcp.ensureService({ agentId, service: 'workflows' }) }
            catch { throw rollbackFailed() }
          }
          throw error
        }
      }
    } catch (error) {
      if (enabled && addedService) {
        try { await mcp.removeService({ agentId, service: 'workflows' }) }
        catch { throw rollbackFailed() }
      }
      if (error instanceof LocalHubError) throw error
      if (error?.statusCode === 409) throw new LocalHubError('LH_BUSY', 409, undefined, { reason: 'CLIENT_RUNNING' })
      throw new LocalHubError('LH_OPERATION_FAILED', 502, undefined, { reason: 'AGENT_MCP_FAILED' })
    }
    return { ...agentMcpStatus(), clientId, enabled }
  }

  async function create({ body }) {
    assertKeys(body, ['name', 'description', 'graph', 'templateId'])
    let graph, name = body.name, description = body.description
    if (body.templateId !== undefined) {
      const template = instantiateTemplate(String(body.templateId), name)
      if (!template) fail('LH_INVALID_INPUT', 400, { reason: 'TEMPLATE_UNKNOWN' })
      graph = template.graph
      name ??= template.name
      description ??= template.description
    } else {
      graph = body.graph ?? structuredClone(BLANK_GRAPH)
    }
    const validation = validateGraph(graph)
    if (!validation.graph) fail('LH_INVALID_INPUT', 400, { reason: validation.errors[0]?.code ?? 'GRAPH_INVALID' })
    const workflow = await store.createWorkflow({ name: name ?? 'Untitled workflow', description, graph: validation.graph, templateId: body.templateId })
    publishCreated(workflow, 'ui')
    return { workflow }
  }

  async function update({ params, body }) {
    assertKeys(body, ['expectedRevision', 'name', 'description', 'graph'])
    if (!Number.isSafeInteger(body.expectedRevision)) fail('LH_INVALID_INPUT', 400)
    const patch = {}
    if (body.name !== undefined) patch.name = body.name
    if (body.description !== undefined) patch.description = body.description
    if (body.graph !== undefined) {
      const validation = validateGraph(body.graph)
      if (!validation.graph) fail('LH_INVALID_INPUT', 400, { reason: validation.errors[0]?.code ?? 'GRAPH_INVALID' })
      patch.graph = validation.graph
    }
    return { workflow: await store.updateWorkflow(params.id, body.expectedRevision, patch) }
  }

  async function runWorkflow({ params, body }) {
    const workflow = await store.getWorkflow(params.id)
    const validation = validateGraph(workflow.graph, { forRun: true })
    if (!validation.ok) fail('LH_INVALID_INPUT', 400, { reason: validation.errors[0]?.code ?? 'GRAPH_INVALID' })
    const run = await engine.startRun({ workflow, input: validateInput(body) })
    return { run }
  }

  async function eventsRoute({ params, res, signal }) {
    let run
    try { run = await store.getRun(params.id) } catch { fail('LH_NOT_FOUND', 404) }
    const write = (event, data) => {
      if (res.destroyed || res.writableEnded) return
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
    }
    const terminalStatus = status => ['succeeded', 'failed', 'cancelled'].includes(status)
    const terminalEvent = type => ['run.completed', 'run.failed', 'run.cancelled'].includes(type)
    const headers = {
      'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store',
      'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'x-accel-buffering': 'no',
    }
    // A finished run needs only its stored snapshot.
    if (terminalStatus(run.status) || !engine.state(run.id)) {
      res.writeHead(200, headers)
      write('snapshot', run)
      write('stream.closed', { runId: run.id })
      res.end()
      return
    }

    // Subscribe before writing the snapshot. Events emitted while the snapshot
    // is being assembled are buffered, so a run that finishes immediately
    // cannot race past the subscription and leave this SSE response open
    // forever with only keep-alive comments.
    let closed = false
    let streaming = false
    let heartbeat
    const buffered = []
    let unsubscribe = () => {}
    const close = () => {
      if (closed) return
      closed = true
      if (heartbeat) clearInterval(heartbeat)
      unsubscribe()
      res.removeListener('close', onClose)
      signal?.removeEventListener('abort', onClose)
    }
    const onClose = () => close()
    const finish = () => {
      if (closed) return
      if (!res.writableEnded) {
        write('stream.closed', { runId: run.id })
        res.end()
      }
      close()
    }
    const onEvent = event => {
      if (closed || res.destroyed || res.writableEnded) return
      if (!streaming) { buffered.push(event); return }
      write(event.type, event)
      if (terminalEvent(event.type)) finish()
    }
    unsubscribe = engine.subscribe(run.id, onEvent)
    res.once('close', onClose)
    signal?.addEventListener('abort', onClose, { once: true })
    try {
      res.writeHead(200, headers)
    } catch (error) {
      close()
      throw error
    }
    write('snapshot', run)
    streaming = true
    for (const event of buffered.splice(0)) onEvent(event)
    if (closed) return
    // The run can also finish between the pre-check and subscribe(). Terminal
    // events emitted before subscribe() are not replayed, so reconcile once
    // after subscribing.
    const latest = await store.getRun(params.id).catch(() => null)
    if (closed || res.destroyed || res.writableEnded) {
      close()
      return
    }
    if (!latest || terminalStatus(latest.status) || !engine.state(run.id)) {
      finish()
      return
    }
    heartbeat = setInterval(() => { if (!res.destroyed && !res.writableEnded) res.write(': keep-alive\n\n') }, 15000)
    heartbeat.unref?.()
  }

  const routes = [
    { method: 'GET', path: '/workflows', handle: guard(async () => ({ workflows: await store.listWorkflows(), templates: templateSummaries() })) },
    { method: 'GET', path: '/workflow-templates', handle: guard(async () => ({ templates: WORKFLOW_TEMPLATES })) },
    { method: 'GET', path: '/workflow-models', handle: guard(async () => ({ models: await executors.models() })) },
    { method: 'GET', path: '/workflow-tools', handle: guard(async () => {
      const catalog = await executors.tools()
      return { tools: [...catalog.values()].map(row => ({
        name: row.name, description: row.description ?? '',
        inputSchema: row.inputSchema ?? { type: 'object', properties: {} },
      })).slice(0, 256) }
    }) },
    { method: 'POST', path: '/workflows', bodyKeys: ['name', 'description', 'graph', 'templateId'], maxBodyBytes: LARGE_BODY, handle: guard(create) },
    { method: 'POST', path: '/workflows/validate', bodyKeys: ['graph', 'forRun'], maxBodyBytes: LARGE_BODY, handle: guard(async ({ body }) => {
      if (!body || typeof body !== 'object' || !body.graph) fail('LH_INVALID_INPUT', 400)
      const result = validateGraph(body.graph, { forRun: body.forRun === true })
      return { ok: result.ok, errors: result.errors, warnings: result.warnings }
    }) },
    { method: 'POST', path: '/workflows/markdown/convert', bodyKeys: ['text'], maxBodyBytes: LARGE_BODY, handle: guard(async ({ body }) => {
      if (!body || typeof body.text !== 'string') fail('LH_INVALID_INPUT', 400)
      return textToMarkdown(body.text)
    }) },
    { method: 'POST', path: '/workflow-ai/cli-plan', bodyKeys: ['clientId', 'model', 'prompt', 'document', 'mode', 'current', 'preserveModels'], maxBodyBytes: LARGE_BODY, handle: guard(cliPlanRoute) },
    { method: 'GET', path: '/workflow-ai/agent-mcp', handle: guard(async () => agentMcpStatus()) },
    { method: 'POST', path: '/workflow-ai/agent-mcp', bodyKeys: ['clientId', 'enabled'], handle: guard(setAgentMcp) },
    { method: 'POST', path: '/workflow-ai/generate', bodyKeys: ['prompt', 'mode', 'model', 'current', 'document', 'preserveModels'], maxBodyBytes: LARGE_BODY, handle: guard(async ({ body, signal }) => {
      const input = validateAiInput(body)
      const current = input.current
      const plan = await generateWorkflowPlan({
        chat: executors.chat, models: executors.models, prompt: input.prompt,
        document: input.document, current, mode: input.mode ?? (current ? 'edit' : 'create'),
        model: input.model, preserveModels: input.preserveModels === true, signal,
      })
      return plan
    }) },
    { method: 'POST', path: '/workflow-ai/tasks', bodyKeys: ['prompt', 'document', 'tasks', 'graph', 'model', 'mode'], maxBodyBytes: LARGE_BODY, handle: guard(async ({ body, signal }) => {
      const input = validateTaskAiInput(body)
      return planWorkflowTasks({
        chat: executors.chat, models: executors.models, prompt: input.prompt,
        document: input.document, tasks: input.tasks, graph: input.graph,
        model: input.model, mode: input.mode ?? 'generate', signal,
      })
    }) },
    { method: 'POST', path: '/workflow-ai/recommend-model', bodyKeys: ['prompt', 'document', 'tasks', 'graph', 'model', 'preferred'], maxBodyBytes: LARGE_BODY, handle: guard(async ({ body, signal }) => {
      const input = validateRecommendInput(body)
      return recommendWorkflowModel({
        chat: executors.chat, models: executors.models, prompt: input.prompt,
        document: input.document, tasks: input.tasks, graph: input.graph,
        model: input.model, preferred: input.preferred, signal,
      })
    }) },
    { method: 'GET', path: '/workflows/:id', handle: guard(async ({ params }) => ({ workflow: await store.getWorkflow(params.id) })) },
    { method: 'PUT', path: '/workflows/:id', bodyKeys: ['expectedRevision', 'name', 'description', 'graph'], maxBodyBytes: LARGE_BODY, handle: guard(update) },
    { method: 'DELETE', path: '/workflows/:id', bodyKeys: [], handle: guard(async ({ params }) => store.removeWorkflow(params.id)) },
    { method: 'POST', path: '/workflows/:id/duplicate', bodyKeys: [], handle: guard(async ({ params }) => ({ workflow: await store.duplicateWorkflow(params.id) })) },
    { method: 'POST', path: '/workflows/:id/run', bodyKeys: ['input'], handle: guard(runWorkflow) },
    { method: 'GET', path: '/workflow-runs', handle: guard(async ({ query }) => {
      const workflowId = query?.get?.('workflowId') ?? undefined
      const limit = Number(query?.get?.('limit') ?? 30)
      return { runs: await store.listRuns({ workflowId, limit: Number.isFinite(limit) ? Math.trunc(limit) : 30 }) }
    }) },
    { method: 'GET', path: '/workflow-runs/:id', handle: guard(async ({ params }) => ({ run: await store.getRun(params.id) })) },
    { method: 'GET', path: '/workflow-runs/:id/events', handle: eventsRoute },
    { method: 'POST', path: '/workflow-runs/:id/cancel', bodyKeys: [], handle: guard(async ({ params }) => ({ run: await engine.cancel(params.id) })) },
    { method: 'POST', path: '/workflow-runs/:id/approve', bodyKeys: ['approved', 'note'], handle: guard(async ({ params, body }) => {
      if (body.approved !== true && body.approved !== false) fail('LH_INVALID_INPUT', 400)
      return { run: await engine.approve(params.id, body.approved, body.note) }
    }) },
    { method: 'POST', path: '/workflow-runs/:id/retry', bodyKeys: [], handle: guard(async ({ params }) => ({ run: await engine.retry(params.id) })) },
  ]

  const workflowHost = {
    store, engine, executors,
    plan: input => generateWorkflowPlan({ chat: executors.chat, models: executors.models, ...input }),
    async createWorkflow(input) {
      const workflow = await store.createWorkflow(input)
      publishCreated(workflow, 'mcp')
      return workflow
    },
    publishSaved(workflow) {
      try { ctx.events?.publish?.('workflow.updated', { workflowId: workflow.id, revision: workflow.revision, view: 'tasks', source: 'mcp' }) } catch {}
    },
  }
  if (ctx.shared && typeof ctx.shared.set === 'function') ctx.shared.set('workflows', workflowHost)

  return {
    id: 'workflows', routes: routes.map(route => ({ ...route, privateResponse: true })), engines: [],
    capabilities: [
      { id: 'workflows.run', state: 'experimental', evidence: { level: 'TESTED' } },
      { id: 'workflows.ai', state: 'experimental', evidence: { level: 'TESTED' } },
      { id: 'workflows.mcp', state: 'experimental', evidence: { level: 'TESTED' } },
    ],
    snapshot: async () => {
      if (closed) return { state: 'closed', workflows: 0, activeRuns: 0 }
      const workflows = await store.listWorkflows()
      return { state: 'ready', workflows: workflows.length, activeRuns: engine.active(), templates: templateById ? templateSummaries().length : 0 }
    },
    host: { store, engine, executors },
    async close() {
      if (closed) return
      closed = true
      if (ctx.shared && typeof ctx.shared.delete === 'function') {
        try { if (ctx.shared.get('workflows') === workflowHost) ctx.shared.delete('workflows') } catch { /* optional */ }
      }
      await engine.close(); await store.close()
    },
  }
}
