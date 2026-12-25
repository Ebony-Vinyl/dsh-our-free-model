import { createService, objectSchema, toolError } from '../service.mjs'

const TASK_STATUSES = ['todo', 'in_progress', 'pending_acceptance', 'done', 'blocked']
const taskSummary = task => ({
  id: task.id,
  title: task.title,
  description: task.description,
  difficulty: task.difficulty,
  difficultyScore: task.difficultyScore,
  difficultyReason: task.difficultyReason,
  status: task.status,
  dependsOn: task.dependsOn,
  acceptance: task.acceptance,
  nodeIds: task.nodeIds,
  estimateMinutes: task.estimateMinutes,
})

const workflowSummary = workflow => ({
  workflowId: workflow.id,
  name: workflow.name,
  description: workflow.description,
  revision: workflow.revision,
  nodeCount: workflow.graph.nodes.length,
  edgeCount: workflow.graph.edges.length,
  taskCount: workflow.graph.tasks?.length ?? 0,
  updatedAt: workflow.updatedAt,
})

const jsonSafe = value => JSON.parse(JSON.stringify(value))

const PROJECTABLE = new Set([
  'NOT_READY', 'CANCELLED', 'INVALID_INPUT', 'TEXT_TOO_LARGE', 'UNSUPPORTED',
  'WORKFLOW_UNAVAILABLE', 'NOT_FOUND', 'CONFLICT', 'WORKFLOW_INVALID', 'AI_PLAN_INVALID',
  'AI_PROMPT_INVALID', 'AI_TASKS_INVALID', 'WORKFLOW_TASK_CYCLE', 'WORKFLOW_TASK_DEPENDENCY',
  'MODEL_NOT_CONFIGURED', 'MODEL_RUNTIME_UNAVAILABLE',
])

function publicGraph(graph) {
  return {
    nodes: graph.nodes,
    edges: graph.edges,
    variables: graph.variables,
    settings: graph.settings,
    tasks: graph.tasks,
    document: graph.document,
  }
}

function projectReason(value) {
  if (typeof value !== 'string' || !/^[A-Z][A-Z0-9_:.-]{0,120}$/.test(value)) return null
  if (PROJECTABLE.has(value)) return value
  if (value.startsWith('AI_TASK')) return 'AI_TASKS_INVALID'
  if (value.startsWith('AI_')) return 'AI_PLAN_INVALID'
  if (value.startsWith('WORKFLOW_')) return 'WORKFLOW_INVALID'
  return null
}

function mapError(error) {
  if (error?.code === 'LH_NOT_FOUND') return toolError('NOT_FOUND')
  if (error?.code === 'LH_BUSY') return toolError('CONFLICT')
  if (error?.code === 'LH_CANCELLED') return toolError('CANCELLED')
  const reason = projectReason(error?.details?.reason)
  if (error?.code === 'LH_NOT_READY') return toolError(reason ?? 'NOT_READY')
  if (error?.code === 'LH_INVALID_INPUT') return toolError(reason ?? 'WORKFLOW_INVALID')
  if (reason) return toolError(reason)
  if (error?.code === 'LH_BODY_TOO_LARGE') return toolError('TEXT_TOO_LARGE')
  if (PROJECTABLE.has(error?.code)) return toolError(error.code)
  if (typeof error?.code === 'string' && error.code.startsWith('LH_')) return toolError('WORKFLOW_UNAVAILABLE')
  return error
}

function callTool(action) {
  return async (input, context) => {
    try { return jsonSafe(await action(input, context)) }
    catch (error) { throw mapError(error) }
  }
}

/** Workflow planning/delegation tools exposed to workbench CLI agents over the
 * existing authenticated MCP mount. The workflow host is resolved lazily from
 * ctx.shared so this adapter never imports the workflows module directly. */
export function createWorkflowsServer(ctx, { instanceId, authenticate, allowedOrigins } = {}) {
  const host = () => {
    const value = ctx.shared instanceof Map ? ctx.shared.get('workflows') : null
    if (!value || typeof value.plan !== 'function' || !value.store) throw toolError('WORKFLOW_UNAVAILABLE')
    return value
  }
  const tools = [
    {
      id: 'plan',
      description: 'Generate an OFM workflow plan: executable node graph, Markdown document, task difficulty and an acyclic task dependency DAG. Saves the workflow by default so it appears in Workflow Studio -> Tasks.',
      permission: 'workflow.use',
      inputSchema: objectSchema({
        prompt: { type: 'string', maxLength: 8000 },
        document: { type: 'string', maxLength: 262144 },
        model: { type: 'string', maxLength: 200 },
        mode: { enum: ['create', 'edit'] },
        preserveModels: { type: 'boolean' },
        save: { type: 'boolean' },
      }),
      call: callTool(async (input, { signal }) => {
        const workflowHost = host()
        const result = await workflowHost.plan({
          prompt: input.prompt,
          document: input.document,
          model: input.model,
          mode: input.mode ?? 'create',
          preserveModels: input.preserveModels === true,
          signal,
        })
        let saved = null
        if (input.save !== false) {
          saved = await workflowHost.createWorkflow({
            name: result.plan.name,
            description: result.plan.description,
            graph: result.plan.graph,
            source: 'mcp',
          })
        }
        const graph = saved ? saved.graph : result.plan.graph
        const tasks = Array.isArray(graph.tasks) ? graph.tasks : []
        return {
          workflowId: saved?.id ?? null,
          revision: saved?.revision ?? null,
          saved: Boolean(saved),
          name: result.plan.name,
          description: result.plan.description,
          explanation: result.plan.explanation,
          model: result.model,
          document: graph.document ?? '',
          tasks: tasks.map(taskSummary),
          taskCounts: Object.fromEntries(TASK_STATUSES.map(status => [status, tasks.filter(task => task.status === status).length])),
          graph: publicGraph(graph),
          validation: result.plan.validation,
        }
      }),
    },
    {
      id: 'list',
      description: 'List saved OFM workflows with node, edge and task progress counts.',
      permission: 'workflow.use',
      idempotent: true,
      inputSchema: objectSchema(),
      call: callTool(async () => ({ workflows: await host().store.listWorkflows() })),
    },
    {
      id: 'get',
      description: 'Read one saved OFM workflow, including its graph, Markdown document and task dependency DAG.',
      permission: 'workflow.use',
      idempotent: true,
      inputSchema: objectSchema({ workflowId: { type: 'string', pattern: '^wf-[a-f0-9-]{8,40}$' } }, ['workflowId']),
      call: callTool(async ({ workflowId }) => {
        const workflow = await host().store.getWorkflow(workflowId)
        return { workflow, summary: workflowSummary(workflow) }
      }),
    },
    {
      id: 'save',
      description: 'Create a workflow or update an existing workflow with a corrected graph/document/tasks. Updating requires the current expectedRevision.',
      permission: 'workflow.use',
      inputSchema: objectSchema({
        workflowId: { type: 'string', pattern: '^wf-[a-f0-9-]{8,40}$' },
        expectedRevision: { type: 'integer', minimum: 1 },
        name: { type: 'string', minLength: 1, maxLength: 120 },
        description: { type: 'string', maxLength: 2000 },
        graph: { type: 'object' },
      }),
      call: callTool(async input => {
        const workflowHost = host()
        if (input.workflowId) {
          if (!Number.isSafeInteger(input.expectedRevision)) throw toolError('INVALID_INPUT')
          const workflow = await workflowHost.store.updateWorkflow(input.workflowId, input.expectedRevision, {
            name: input.name,
            ...(input.description !== undefined ? { description: input.description } : {}),
            ...(input.graph !== undefined ? { graph: input.graph } : {}),
          })
          workflowHost.publishSaved?.(workflow, 'mcp')
          return { workflow, summary: workflowSummary(workflow) }
        }
        if (!input.name || !input.graph) throw toolError('WORKFLOW_INVALID')
        const workflow = await workflowHost.createWorkflow({ name: input.name, description: input.description ?? '', graph: input.graph, source: 'mcp' })
        return { workflow, summary: workflowSummary(workflow) }
      }),
    },
    {
      id: 'set_task_status',
      description: 'Update the status of one task in a saved workflow: todo, in_progress, pending_acceptance, done or blocked.',
      permission: 'workflow.use',
      inputSchema: objectSchema({
        workflowId: { type: 'string', pattern: '^wf-[a-f0-9-]{8,40}$' },
        expectedRevision: { type: 'integer', minimum: 1 },
        taskId: { type: 'string', minLength: 1, maxLength: 80 },
        status: { enum: TASK_STATUSES },
      }, ['workflowId', 'expectedRevision', 'taskId', 'status']),
      call: callTool(async ({ workflowId, expectedRevision, taskId, status }) => {
        const workflowHost = host()
        const workflow = await workflowHost.store.getWorkflow(workflowId)
        const tasks = Array.isArray(workflow.graph.tasks) ? workflow.graph.tasks : []
        if (!tasks.some(task => task.id === taskId)) throw toolError('NOT_FOUND')
        const updated = await workflowHost.store.updateWorkflow(workflowId, expectedRevision, {
          graph: { ...workflow.graph, tasks: tasks.map(task => task.id === taskId ? { ...task, status } : task) },
        })
        workflowHost.publishSaved?.(updated, 'mcp')
        const task = updated.graph.tasks.find(row => row.id === taskId)
        return { workflowId: updated.id, revision: updated.revision, task: taskSummary(task), summary: workflowSummary(updated) }
      }),
    },
  ]
  return createService({ id: 'ofm-workflows', tools, authenticate, allowedOrigins, timeoutMs: 240000 })
}
