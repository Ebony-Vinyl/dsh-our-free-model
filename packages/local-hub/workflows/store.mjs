import { randomUUID } from 'node:crypto'
import { LocalHubError, fail } from '../contracts.mjs'
import { MAX_RUNS, MAX_WORKFLOWS, WORKFLOW_SCHEMA } from './constants.mjs'
import { normalizeGraph, validateGraph, autoLayout } from './schema.mjs'

export const WORKFLOW_ID = /^wf-[a-f0-9-]{8,40}$/
export const RUN_ID = /^run-[a-f0-9-]{8,40}$/
export const TERMINAL = new Set(['succeeded', 'failed', 'cancelled'])

const clone = value => value === undefined ? undefined : structuredClone(value)
const nowIso = clock => new Date(clock()).toISOString()
const randomId = prefix => `${prefix}-${randomUUID().slice(0, 18)}`

export function createWorkflowStore(ctx, { clock = () => Date.now() } = {}) {
  let initialized, closed = false, queue = Promise.resolve()
  let doc = { version: 1, workflows: [] }
  let runsDoc = { version: 1, runs: [] }
  const activeRuns = new Map()

  async function load() {
    if (initialized) return
    initialized = (async () => {
      const stored = await ctx.store.read('workflows', 'workflows.json', { version: 1, workflows: [] })
      if (!stored || stored.version !== 1 || !Array.isArray(stored.workflows)) fail('LH_STORAGE_FAILED', 500)
      doc = { version: 1, workflows: stored.workflows }
      const storedRuns = await ctx.store.read('workflows', 'runs.json', { version: 1, runs: [] })
      if (!storedRuns || storedRuns.version !== 1 || !Array.isArray(storedRuns.runs)) fail('LH_STORAGE_FAILED', 500)
      const stamp = nowIso(clock)
      runsDoc = {
        version: 1,
        runs: storedRuns.runs.map(run => {
          if (TERMINAL.has(run?.status)) return run
          return {
            ...run,
            status: 'failed',
            errorCode: 'LH_INTERRUPTED',
            errorMessage: 'The local service stopped before this run completed.',
            completedAt: run.completedAt ?? stamp,
            nodes: Object.fromEntries(Object.entries(run.nodes ?? {}).map(([id, node]) => [id, ['pending', 'running', 'waiting'].includes(node?.status)
              ? { ...node, status: 'failed', error: 'Interrupted by restart', completedAt: stamp }
              : node])),
          }
        }),
      }
    })()
    return initialized
  }

  function serialize(action) {
    const operation = queue.then(async () => {
      await load()
      if (closed) fail('LH_CLOSED', 503)
      return action()
    })
    queue = operation.catch(() => {})
    return operation
  }

  const persistWorkflows = () => ctx.store.write('workflows', 'workflows.json', doc)
  const persistRuns = () => ctx.store.write('workflows', 'runs.json', runsDoc)

  function summary(workflow) {
    const last = runsDoc.runs.find(run => run.workflowId === workflow.id)
    return {
      id: workflow.id,
      name: workflow.name,
      description: workflow.description,
      revision: workflow.revision,
      nodeCount: workflow.graph.nodes.length,
      edgeCount: workflow.graph.edges.length,
      taskCount: Array.isArray(workflow.graph.tasks) ? workflow.graph.tasks.length : 0,
      taskDone: Array.isArray(workflow.graph.tasks) ? workflow.graph.tasks.filter(task => task.status === 'done').length : 0,
      taskPendingAcceptance: Array.isArray(workflow.graph.tasks) ? workflow.graph.tasks.filter(task => task.status === 'pending_acceptance').length : 0,
      createdAt: workflow.createdAt,
      updatedAt: workflow.updatedAt,
      lastRun: last ? { id: last.id, status: last.status, startedAt: last.startedAt, completedAt: last.completedAt ?? null } : null,
    }
  }

  function validateName(value) {
    if (typeof value !== 'string' || !value.trim() || value.trim().length > 120 || /[\u0000-\u001f]/.test(value)) fail('LH_INVALID_INPUT', 400)
    return value.trim()
  }

  function validateDescription(value) {
    if (value === undefined) return ''
    if (typeof value !== 'string' || value.length > 2000 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(value)) fail('LH_INVALID_INPUT', 400)
    return value
  }

  async function listWorkflows() {
    await load()
    return doc.workflows.map(summary)
  }

  async function getWorkflow(id) {
    await load()
    const workflow = doc.workflows.find(row => row.id === id)
    if (!workflow) fail('LH_NOT_FOUND', 404)
    return clone(workflow)
  }

  async function createWorkflow({ name, description, graph, templateId }) {
    return serialize(async () => {
      if (doc.workflows.length >= MAX_WORKFLOWS) fail('LH_BODY_TOO_LARGE', 413)
      const validated = validateGraph(graph ?? { nodes: [], edges: [] })
      if (!validated.graph) fail('LH_INVALID_INPUT', 400)
      const stamp = nowIso(clock)
      const workflow = {
        schema: WORKFLOW_SCHEMA,
        id: randomId('wf'),
        name: validateName(name ?? 'Untitled workflow'),
        description: validateDescription(description ?? ''),
        revision: 1,
        graph: validated.graph,
        createdAt: stamp,
        updatedAt: stamp,
      }
      if (templateId !== undefined) workflow.templateId = String(templateId).slice(0, 60)
      doc.workflows.push(workflow)
      await persistWorkflows()
      return clone(workflow)
    })
  }

  async function updateWorkflow(id, expectedRevision, patch = {}) {
    return serialize(async () => {
      const index = doc.workflows.findIndex(row => row.id === id)
      if (index < 0) fail('LH_NOT_FOUND', 404)
      const current = doc.workflows[index]
      if (!Number.isSafeInteger(expectedRevision) || expectedRevision !== current.revision) {
        throw new LocalHubError('LH_BUSY', 409, undefined, { reason: 'REVISION_CONFLICT' })
      }
      const next = { ...current }
      if (patch.name !== undefined) next.name = validateName(patch.name)
      if (patch.description !== undefined) next.description = validateDescription(patch.description)
      if (patch.graph !== undefined) {
        const validated = validateGraph(patch.graph)
        if (!validated.graph) fail('LH_INVALID_INPUT', 400, { reason: 'GRAPH_INVALID' })
        next.graph = validated.graph
      }
      next.revision = current.revision + 1
      next.updatedAt = nowIso(clock)
      doc.workflows[index] = next
      await persistWorkflows()
      return clone(next)
    })
  }

  async function duplicateWorkflow(id) {
    return serialize(async () => {
      const source = doc.workflows.find(row => row.id === id)
      if (!source) fail('LH_NOT_FOUND', 404)
      if (doc.workflows.length >= MAX_WORKFLOWS) fail('LH_BODY_TOO_LARGE', 413)
      const stamp = nowIso(clock)
      const copy = {
        ...clone(source), id: randomId('wf'), name: `${source.name} copy`.slice(0, 120),
        revision: 1, createdAt: stamp, updatedAt: stamp,
      }
      delete copy.templateId
      doc.workflows.push(copy)
      await persistWorkflows()
      return clone(copy)
    })
  }

  async function removeWorkflow(id) {
    return serialize(async () => {
      const index = doc.workflows.findIndex(row => row.id === id)
      if (index < 0) fail('LH_NOT_FOUND', 404)
      for (const run of activeRuns.values()) {
        if (run.workflowId === id && !TERMINAL.has(run.status)) fail('LH_BUSY', 409, undefined, { reason: 'RUN_ACTIVE' })
      }
      doc.workflows.splice(index, 1)
      await persistWorkflows()
      return { deleted: true }
    })
  }

  function boundRun(run) {
    const value = clone(run)
    for (const node of Object.values(value.nodes ?? {})) {
      if (node.output !== undefined) {
        const encoded = JSON.stringify(node.output)
        if (encoded.length > 32 * 1024) node.output = { truncated: true, preview: encoded.slice(0, 32000) }
      }
      if (Array.isArray(node.logs) && node.logs.length > 60) node.logs = node.logs.slice(-60)
      if (Array.isArray(node.events) && node.events.length > 80) node.events = node.events.slice(-80)
    }
    if (Array.isArray(value.events) && value.events.length > 200) value.events = value.events.slice(-200)
    if (value.output !== undefined) {
      const encoded = JSON.stringify(value.output)
      if (encoded.length > 64 * 1024) value.output = { truncated: true, preview: encoded.slice(0, 64000) }
    }
    return value
  }

  function trimRuns() {
    while (runsDoc.runs.length > MAX_RUNS) {
      const index = runsDoc.runs.findIndex(run => TERMINAL.has(run.status))
      if (index < 0) break
      runsDoc.runs.splice(index, 1)
    }
  }

  async function createRun(run) {
    await load()
    runsDoc.runs.unshift(boundRun(run))
    trimRuns()
    activeRuns.set(run.id, run)
    await persistRuns()
    return clone(run)
  }

  async function saveRun(run) {
    await load()
    activeRuns.set(run.id, run)
    const index = runsDoc.runs.findIndex(row => row.id === run.id)
    const value = boundRun(run)
    if (index < 0) runsDoc.runs.unshift(value)
    else runsDoc.runs[index] = value
    trimRuns()
    await persistRuns()
    if (TERMINAL.has(run.status)) activeRuns.delete(run.id)
    return value
  }

  async function getRun(id) {
    await load()
    const active = activeRuns.get(id)
    if (active) return clone(active)
    const stored = runsDoc.runs.find(row => row.id === id)
    if (!stored) fail('LH_NOT_FOUND', 404)
    return clone(stored)
  }

  async function listRuns({ workflowId, limit = 30 } = {}) {
    await load()
    const safeLimit = Number.isSafeInteger(limit) ? Math.min(100, Math.max(1, limit)) : 30
    const rows = []
    const seen = new Set()
    for (const run of activeRuns.values()) {
      if (workflowId && run.workflowId !== workflowId) continue
      rows.push(clone(run)); seen.add(run.id)
    }
    for (const run of runsDoc.runs) {
      if (seen.has(run.id) || workflowId && run.workflowId !== workflowId) continue
      rows.push(clone(run))
    }
    rows.sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)))
    return rows.slice(0, safeLimit)
  }

  return {
    load, listWorkflows, getWorkflow, createWorkflow, updateWorkflow, duplicateWorkflow, removeWorkflow,
    createRun, saveRun, getRun, listRuns,
    async flush() { await queue; if (initialized) await initialized },
    async close() { if (closed) return; closed = true; await queue; await (initialized ?? Promise.resolve()).catch(() => {}) },
    autoLayout,
  }
}
