import { randomUUID } from 'node:crypto'
import { LocalHubError, fail } from '../contracts.mjs'
import {
  MAX_RUNS, MAX_RUN_STORE_BYTES, MAX_STORED_LOG_BYTES, MAX_STORED_OUTPUT_BYTES, MAX_WORKFLOWS, WORKFLOW_SCHEMA,
  boundedJson, boundedText, jsonByteLength,
} from './constants.mjs'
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

  const persistWorkflows = document => ctx.store.write('workflows', 'workflows.json', document)
  const persistRuns = document => ctx.store.write('workflows', 'runs.json', document)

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
      if (!validated.graph) fail('LH_INVALID_INPUT', 400, { reason: 'GRAPH_INVALID' })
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
      const nextDoc = { ...doc, workflows: [...doc.workflows, workflow] }
      await persistWorkflows(nextDoc)
      doc = nextDoc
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
      const nextDoc = { ...doc, workflows: doc.workflows.map((row, position) => position === index ? next : row) }
      await persistWorkflows(nextDoc)
      doc = nextDoc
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
      const nextDoc = { ...doc, workflows: [...doc.workflows, copy] }
      await persistWorkflows(nextDoc)
      doc = nextDoc
      return clone(copy)
    })
  }

  async function removeWorkflow(id) {
    return serialize(async () => {
      const index = doc.workflows.findIndex(row => row.id === id)
      if (index < 0) fail('LH_NOT_FOUND', 404)
      for (const run of activeRuns.values()) {
        if (run.workflowId === id && !TERMINAL.has(run.status)) fail('LH_BUSY', 409, { reason: 'RUN_ACTIVE' })
      }
      const nextDoc = { ...doc, workflows: doc.workflows.filter((_, position) => position !== index) }
      await persistWorkflows(nextDoc)
      doc = nextDoc
      return { deleted: true }
    })
  }

  function boundEntries(entries, limit) {
    const bounded = entries.slice(-limit).map(entry => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return boundedJson(entry, 2048)
      const copy = {}
      for (const [key, value] of Object.entries(entry)) {
        copy[key] = typeof value === 'string' ? boundedText(value, 1024) : value
      }
      return boundedJson(copy, 2048)
    })
    while (bounded.length && jsonByteLength(bounded) > MAX_STORED_LOG_BYTES) bounded.shift()
    return bounded
  }

  function boundRun(run) {
    const value = clone(run)
    for (const node of Object.values(value.nodes ?? {})) {
      if (node.output !== undefined) node.output = boundedJson(node.output, MAX_STORED_OUTPUT_BYTES)
      if (node.stream !== undefined) node.stream = boundedText(String(node.stream), MAX_STORED_OUTPUT_BYTES)
      if (Array.isArray(node.logs)) node.logs = boundEntries(node.logs, 60)
      if (Array.isArray(node.events)) node.events = boundEntries(node.events, 80)
    }
    if (Array.isArray(value.events)) value.events = boundEntries(value.events, 200)
    if (value.output !== undefined) value.output = boundedJson(value.output, MAX_STORED_OUTPUT_BYTES)
    return value
  }

  function trimRuns(document, protectedId = null) {
    while (document.runs.length > MAX_RUNS) {
      let index = -1
      for (let position = document.runs.length - 1; position >= 0; position -= 1) {
        if (document.runs[position].id !== protectedId && TERMINAL.has(document.runs[position].status)) {
          index = position
          break
        }
      }
      if (index < 0) break
      document.runs.splice(index, 1)
    }
  }

  function compactRun(run, outputsOnly) {
    let changed = false
    for (const node of Object.values(run.nodes ?? {})) {
      if (!outputsOnly) {
        if (Array.isArray(node.logs) && node.logs.length) { node.logs = []; changed = true }
        if (Array.isArray(node.events) && node.events.length) { node.events = []; changed = true }
        if (typeof node.stream === 'string' && node.stream) { delete node.stream; changed = true }
      } else if (node.output !== undefined) {
        node.output = { truncated: true, reason: 'STORAGE_BUDGET' }
        changed = true
      }
    }
    if (!outputsOnly) {
      if (Array.isArray(run.events) && run.events.length) { run.events = []; changed = true }
    } else if (run.output !== undefined) {
      run.output = { truncated: true, reason: 'STORAGE_BUDGET' }
      changed = true
    }
    return changed
  }

  function documentBytes(runs, sizes) {
    return jsonByteLength({ version: 1, runs: [] })
      + sizes.reduce((total, size) => total + size, 0)
      + Math.max(0, sizes.length - 1)
  }

  function fitRunsDocument(runs, protectedId = null) {
    const document = { version: 1, runs: runs.map(boundRun) }
    trimRuns(document, protectedId)
    const sizes = document.runs.map(jsonByteLength)
    let bytes = documentBytes(document.runs, sizes)
    while (bytes > MAX_RUN_STORE_BYTES) {
      let terminal = -1
      for (let index = document.runs.length - 1; index >= 0; index -= 1) {
        if (document.runs[index].id !== protectedId && TERMINAL.has(document.runs[index].status)) {
          terminal = index
          break
        }
      }
      if (terminal >= 0) {
        document.runs.splice(terminal, 1)
        const removed = sizes.splice(terminal, 1)[0]
        bytes -= removed + (sizes.length > 0 ? 1 : 0)
        continue
      }
      let changed = false
      for (let index = document.runs.length - 1; index >= 0 && !changed; index -= 1) {
        changed = compactRun(document.runs[index], false)
      }
      if (!changed) {
        for (let index = document.runs.length - 1; index >= 0 && !changed; index -= 1) {
          changed = compactRun(document.runs[index], true)
        }
      }
      if (!changed) fail('LH_BODY_TOO_LARGE', 413)
      document.runs.forEach((run, index) => { sizes[index] = jsonByteLength(run) })
      bytes = documentBytes(document.runs, sizes)
    }
    return document
  }

  async function createRun(run) {
    return serialize(async () => {
      const nextDoc = fitRunsDocument([run, ...runsDoc.runs], run.id)
      if (!nextDoc.runs.some(row => row.id === run.id)) fail('LH_BODY_TOO_LARGE', 413, { reason: 'RUN_NOT_PERSISTED' })
      await persistRuns(nextDoc)
      runsDoc = nextDoc
      if (!TERMINAL.has(run.status)) activeRuns.set(run.id, run)
      return clone(run)
    })
  }

  async function saveRun(run) {
    return serialize(async () => {
      const index = runsDoc.runs.findIndex(row => row.id === run.id)
      const runs = runsDoc.runs.slice()
      if (index < 0) runs.unshift(run)
      else runs[index] = run
      let persisted = false
      try {
        const nextDoc = fitRunsDocument(runs, run.id)
        const stored = nextDoc.runs.find(row => row.id === run.id) ?? null
        if (!stored) return null
        await persistRuns(nextDoc)
        runsDoc = nextDoc
        persisted = true
        activeRuns.set(run.id, run)
        if (TERMINAL.has(run.status)) activeRuns.delete(run.id)
        return stored
      } finally {
        if (!persisted) activeRuns.delete(run.id)
      }
    })
  }

  async function getRun(id) {
    await load()
    const active = activeRuns.get(id)
    if (active && !TERMINAL.has(active.status)) return boundRun(active)
    const stored = runsDoc.runs.find(row => row.id === id)
    if (!stored) fail('LH_NOT_FOUND', 404)
    return boundRun(stored)
  }

  async function listRuns({ workflowId, limit = 30 } = {}) {
    await load()
    const safeLimit = Number.isSafeInteger(limit) ? Math.min(100, Math.max(1, limit)) : 30
    const rows = []
    const seen = new Set()
    for (const run of activeRuns.values()) {
      if (TERMINAL.has(run.status)) continue
      if (workflowId && run.workflowId !== workflowId) continue
      rows.push(boundRun(run)); seen.add(run.id)
    }
    for (const run of runsDoc.runs) {
      if (seen.has(run.id) || workflowId && run.workflowId !== workflowId) continue
      rows.push(boundRun(run))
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
