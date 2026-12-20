import { randomUUID } from 'node:crypto'
import { LocalHubError } from '../contracts.mjs'
import {
  DEFAULT_CONCURRENCY, DEFAULT_RUN_TIMEOUT_MS, MAX_ACTIVE_RUNS, MAX_STORED_OUTPUT_BYTES, boundedJson,
} from './constants.mjs'
import { compileExpression } from './expression.mjs'
import { reachableFromTriggers } from './schema.mjs'
import { TERMINAL } from './store.mjs'

const clone = value => value === undefined ? undefined : structuredClone(value)
const iso = (clock, at) => new Date(at ?? clock()).toISOString()
const safeText = value => typeof value === 'string' ? value : value instanceof Error ? value.message : ''
const USAGE_KEYS = [
  'prompt_tokens', 'completion_tokens', 'total_tokens', 'input_tokens', 'output_tokens',
  'reasoning_tokens', 'reasoning_output_tokens', 'cache_read_input_tokens', 'cache_write_input_tokens', 'cached_input_tokens',
]
const ACTIVITY_KINDS = new Set(['model', 'thinking', 'responding', 'tool_start', 'tool_end', 'usage', 'done', 'failed', 'interrupted'])
const USAGE_NODE_TYPES = new Set(['llm', 'agent', 'knowledge', 'code_review'])

function clipText(value, limit = 80) {
  if (typeof value !== 'string') return ''
  const text = value.replace(/\s+/g, ' ').trim()
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text
}

function sanitizeUsage(usage) {
  if (!usage || typeof usage !== 'object') return undefined
  const next = {}
  for (const key of USAGE_KEYS) {
    const value = usage[key]
    if (Number.isSafeInteger(value) && value >= 0) next[key] = value
  }
  return Object.keys(next).length ? next : undefined
}

function addUsage(total, usage) {
  const next = { ...(total ?? {}) }
  let changed = false
  for (const key of USAGE_KEYS) {
    const value = usage?.[key]
    if (Number.isSafeInteger(value) && value >= 0) {
      next[key] = (next[key] ?? 0) + value
      changed = true
    }
  }
  return changed || Object.keys(next).length ? next : undefined
}

function normalizeInput(input) {
  if (input === undefined || input === null) return {}
  if (typeof input !== 'object' || Array.isArray(input)) throw new LocalHubError('LH_INVALID_INPUT', 400, undefined, { reason: 'RUN_INPUT_INVALID' })
  const encoded = JSON.stringify(input, (key, value) => {
    if (key === '__proto__' || key === 'prototype' || key === 'constructor') {
      throw new LocalHubError('LH_INVALID_INPUT', 400, undefined, { reason: 'RUN_INPUT_INVALID' })
    }
    return value
  })
  if (Buffer.byteLength(encoded) > 64 * 1024) throw new LocalHubError('LH_BODY_TOO_LARGE', 413)
  return JSON.parse(encoded)
}

function validateRunInput(workflow, input) {
  const fields = new Map()
  for (const node of workflow.graph.nodes ?? []) {
    if (node?.type !== 'trigger' || !Array.isArray(node.config?.inputs)) continue
    for (const field of node.config.inputs) {
      if (!field || typeof field.key !== 'string') continue
      const existing = fields.get(field.key)
      if (!existing) fields.set(field.key, { ...field })
      else if (field.required === true) existing.required = true
    }
  }
  const missing = value => value === undefined || value === null || (typeof value === 'string' && value.trim() === '')
  for (const field of fields.values()) {
    const provided = Object.hasOwn(input, field.key)
    const value = provided ? input[field.key] : field.default
    if (missing(value)) {
      if (field.required === true) throw new LocalHubError('LH_INVALID_INPUT', 400, undefined, { reason: 'RUN_INPUT_REQUIRED' })
      continue
    }
    if (!provided) continue
    const type = field.type ?? 'string'
    const valid = type === 'json' ? true
      : type === 'number' ? typeof value === 'number' && Number.isFinite(value)
        : type === 'boolean' ? typeof value === 'boolean'
          : typeof value === 'string'
    if (!valid) throw new LocalHubError('LH_INVALID_INPUT', 400, undefined, { reason: 'RUN_INPUT_TYPE' })
  }
}

function mergeIncoming(activeIncoming, workflowNodes, fallback) {
  if (!activeIncoming.length) return fallback
  if (activeIncoming.length === 1) return activeIncoming[0].value
  const result = {}
  const used = new Map()
  for (const row of activeIncoming) {
    const source = workflowNodes.get(row.edge.source)
    const base = source?.outputKey ?? source?.id ?? row.edge.source
    const count = (used.get(base) ?? 0) + 1
    used.set(base, count)
    result[count === 1 ? base : `${base}_${count}`] = row.value
  }
  return result
}

function toErrorCode(error, signal) {
  if (signal?.aborted) return 'LH_CANCELLED'
  if (error instanceof LocalHubError) return error.code
  return 'LH_OPERATION_FAILED'
}

export function createWorkflowEngine({
  store, executors, events, clock = () => Date.now(), maxConcurrency = DEFAULT_CONCURRENCY,
  maxActiveRuns = MAX_ACTIVE_RUNS, publish = () => {},
}) {
  const active = new Map()
  const activeLimit = Number.isSafeInteger(maxActiveRuns) && maxActiveRuns > 0 ? maxActiveRuns : MAX_ACTIVE_RUNS
  const activeRunCount = () => [...active.values()].filter(entry => !TERMINAL.has(entry.run.status)).length
  let closed = false

  function emit(entry, event) {
    const payload = { ...event, runId: entry.run.id, at: iso(clock) }
    entry.lastEvents.push(payload)
    if (entry.lastEvents.length > 300) entry.lastEvents.splice(0, entry.lastEvents.length - 300)
    for (const listener of entry.listeners) {
      try { listener(payload) } catch { /* A dead SSE client must not fail the run. */ }
    }
    if (['run.created', 'run.completed', 'run.waiting', 'run.failed', 'run.cancelled', 'node.finished'].includes(event.type)) {
      try { publish({ runId: entry.run.id, workflowId: entry.run.workflowId, status: entry.run.status }) } catch {}
    }
  }

  function emitClose(entry) {
    for (const listener of entry.listeners) { try { listener({ type: 'stream.closed', runId: entry.run.id }) } catch {} }
    entry.listeners.clear()
  }

  function recordPersistFailure(entry, error) {
    if (!entry.persistError) entry.persistError = error
  }

  function persistErrorCode(error) {
    return typeof error?.code === 'string' && /^LH_[A-Z0-9_]+$/.test(error.code) ? error.code : 'LH_OPERATION_FAILED'
  }

  function markPersistFailure(entry, error) {
    recordPersistFailure(entry, error)
    entry.run.status = 'failed'
    entry.run.errorCode = persistErrorCode(error)
    entry.run.errorMessage = safeText(error).slice(0, 500) || 'Workflow state could not be saved.'
    entry.run.completedAt = entry.run.completedAt ?? iso(clock)
    entry.run.durationMs = Number.isFinite(entry.run.durationMs)
      ? entry.run.durationMs : Math.max(0, clock() - entry.startedAtMs)
    for (const record of Object.values(entry.run.nodes ?? {})) {
      if (['pending', 'running', 'waiting'].includes(record.status)) {
        record.status = 'skipped'
        record.completedAt = record.completedAt ?? iso(clock)
      }
    }
  }

  function enqueuePersist(entry) {
    const operation = entry.persistQueue.then(async () => {
      const saved = await store.saveRun(entry.run)
      if (!saved || saved.id !== entry.run.id) {
        throw new LocalHubError('LH_BODY_TOO_LARGE', 413, undefined, { reason: 'RUN_NOT_PERSISTED' })
      }
      return saved
    })
    entry.persistQueue = operation.then(() => undefined, error => {
      recordPersistFailure(entry, error)
      return undefined
    })
    return operation
  }

  function schedulePersist(entry) {
    if (entry.persistTimer || closed || entry.finished || entry.persistError) return
    entry.persistTimer = setTimeout(() => {
      entry.persistTimer = null
      if (closed || entry.finished || entry.persistError) return
      void enqueuePersist(entry).catch(error => {
        recordPersistFailure(entry, error)
        entry.controller.abort()
      })
    }, 100)
    entry.persistTimer.unref?.()
  }

  async function persistNow(entry) {
    if (entry.persistTimer) { clearTimeout(entry.persistTimer); entry.persistTimer = null }
    try {
      await enqueuePersist(entry)
      return true
    } catch (error) {
      recordPersistFailure(entry, error)
      return false
    }
  }

  async function settleTerminal(entry) {
    if (entry.terminalSettled) return
    entry.terminalSettled = true
    const saved = await persistNow(entry)
    if (!saved) markPersistFailure(entry, entry.persistError)
    else if (entry.persistError && entry.run.status !== 'failed') markPersistFailure(entry, entry.persistError)
    const type = entry.run.status === 'succeeded' ? 'run.completed'
      : entry.run.status === 'cancelled' ? 'run.cancelled' : 'run.failed'
    emit(entry, { type, status: entry.run.status, errorCode: entry.run.errorCode ?? null })
    active.delete(entry.run.id)
    emitClose(entry)
    entry.done?.()
  }

  function deltaEmitter(entry, nodeId) {
    let buffer = '', timer = null
    const flush = () => {
      timer = null
      if (!buffer) return
      const delta = buffer
      buffer = ''
      emit(entry, { type: 'node.delta', nodeId, delta })
      const node = entry.run.nodes[nodeId]
      if (node) node.stream = ((node.stream ?? '') + delta).slice(-16000)
    }
    return {
      push(delta) {
        if (typeof delta !== 'string' || !delta) return
        buffer += delta
        if (buffer.length > 16000) buffer = buffer.slice(-16000)
        if (!timer) timer = setTimeout(flush, 50)
      },
      flush() { if (timer) clearTimeout(timer); flush() },
    }
  }

  function completeNode(entry, node, output, durationMs, runtime) {
    const record = entry.run.nodes[node.id]
    record.status = 'succeeded'
    record.completedAt = iso(clock)
    record.durationMs = durationMs
    record.output = runtime.boundOutput(output)
    if (output && typeof output === 'object') {
      // Passthrough nodes (output/prompt/...) can repeat an upstream node's
      // usage object. Only producers, or nodes that already accumulated live
      // usage events, contribute their own usage to the record.
      if (output.usage && typeof output.usage === 'object' && (USAGE_NODE_TYPES.has(node.type) || record.usage)) {
        const normalized = sanitizeUsage(output.usage)
        if (normalized) record.usage = normalized
      }
      if (Number.isSafeInteger(output.steps) && output.steps > 0) {
        record.steps = Math.max(record.steps ?? 0, output.steps)
      }
      if (output.logs && Array.isArray(output.logs)) record.logs = [...(record.logs ?? []), ...output.logs.slice(0, 20)]
    }
    record.activity = { kind: 'done', at: iso(clock) }
    const key = node.outputKey ?? node.id
    entry.nodeOutputs[node.id] = output
    if (key !== node.id) entry.nodeOutputs[key] = output
    const steps = runtime.working.get(node.id)
    if (steps) { for (const log of steps.logs) record.logs.push(log); runtime.working.delete(node.id) }
  }

  function resolveOutgoing(entry, node, output, runtime, activeFlag = true) {
    const outgoing = entry.outgoing.get(node.id) ?? []
    const branch = output && typeof output === 'object' && typeof output.branch === 'string' ? output.branch : null
    for (const edge of outgoing) {
      if (entry.edgeState.has(edge.id)) continue
      let active = activeFlag
      if (active && ['condition', 'switch', 'approval'].includes(node.type)) active = branch !== null && edge.sourcePort === branch
      if (active && edge.condition) {
        try {
          active = compileExpression(edge.condition).condition({
            ...entry.vars, input: output, vars: entry.vars, node: entry.nodeOutputs,
          })
        } catch {
          active = false
          entry.run.nodes[node.id]?.logs.push({ at: iso(clock), code: 'WORKFLOW_EDGE_CONDITION_FAILED' })
        }
      }
      runtime.resolveEdge(edge, active, output)
    }
  }

  async function executeRun(entry, workflow) {
    const controller = entry.controller
    const nodes = workflow.graph.nodes
    const edges = workflow.graph.edges
    const nodeMap = new Map(nodes.map(node => [node.id, node]))
    const outgoing = new Map(nodes.map(node => [node.id, []]))
    const incoming = new Map(nodes.map(node => [node.id, []]))
    for (const edge of edges) {
      outgoing.get(edge.source).push(edge)
      incoming.get(edge.target).push(edge)
    }
    const reachable = reachableFromTriggers(workflow.graph)
    const defaults = Object.fromEntries((workflow.graph.variables ?? []).filter(row => row.default !== undefined).map(row => [row.name, row.default]))
    for (const node of nodes) {
      if (node.type !== 'trigger') continue
      for (const field of node.config.inputs ?? []) if (field?.key && field.default !== undefined && defaults[field.key] === undefined) defaults[field.key] = field.default
    }
    entry.vars = { ...defaults, ...entry.run.input }
    entry.nodeOutputs = {}
    entry.outgoing = outgoing
    entry.incoming = incoming
    entry.edgeState = new Map()
    entry.activeIncoming = new Map(nodes.map(node => [node.id, []]))
    entry.pending = new Map()
    const started = new Set()
    const running = new Map()
    let failed = false, failureError = null, timedOut = false, finishedCount = 0

    for (const node of nodes) {
      const incomingEdges = incoming.get(node.id)
      entry.pending.set(node.id, incomingEdges.length)
      if (!reachable.has(node.id)) {
        entry.run.nodes[node.id].status = 'skipped'
        entry.run.nodes[node.id].completedAt = iso(clock)
        started.add(node.id)
      }
    }
    for (const node of nodes) {
      if (reachable.has(node.id)) continue
      for (const edge of outgoing.get(node.id) ?? []) {
        if (entry.edgeState.has(edge.id)) continue
        entry.edgeState.set(edge.id, 'inactive')
        entry.pending.set(edge.target, entry.pending.get(edge.target) - 1)
      }
    }

    const runtime = {
      resolveEdge(edge, active, value) {
        if (entry.edgeState.has(edge.id)) return
        entry.edgeState.set(edge.id, active ? 'active' : 'inactive')
        if (active) entry.activeIncoming.get(edge.target).push({ edge, value })
        entry.pending.set(edge.target, entry.pending.get(edge.target) - 1)
        pump()
      },
      boundOutput(value) {
        return boundedJson(value, MAX_STORED_OUTPUT_BYTES)
      },
      working: new Map(),
    }

    const stop = () => {
      if (entry.finished) return
      entry.finished = true
      clearTimeout(timeoutTimer)
      if (entry.persistTimer) clearTimeout(entry.persistTimer)
    }

    let timeoutTimer
    const timeoutMs = workflow.graph.settings?.timeoutMs ?? DEFAULT_RUN_TIMEOUT_MS
    timeoutTimer = setTimeout(() => { timedOut = true; controller.abort() }, timeoutMs)
    timeoutTimer.unref?.()
    entry.stop = stop

    const combinedSignal = AbortSignal.any([controller.signal, ...(entry.ctxSignal ? [entry.ctxSignal] : [])])

    function handleSkip(node) {
      if (started.has(node.id)) return
      started.add(node.id)
      entry.run.nodes[node.id].status = 'skipped'
      entry.run.nodes[node.id].completedAt = iso(clock)
      finishedCount++
      emit(entry, { type: 'node.skipped', nodeId: node.id })
      resolveOutgoing(entry, node, undefined, runtime, false)
    }

    function emitNodeActivity(entry, nodeId) {
      const record = entry.run.nodes[nodeId]
      if (!record) return
      emit(entry, {
        type: 'node.activity',
        nodeId,
        activity: record.activity ? { ...record.activity } : undefined,
        tools: Array.isArray(record.tools) ? record.tools.map(tool => ({ ...tool })) : [],
        usage: record.usage ? { ...record.usage } : undefined,
        model: record.model ?? '',
        steps: record.steps ?? 0,
      })
    }

    function handleFailure(node, error, deltaTimer) {
      deltaTimer.flush()
      const record = entry.run.nodes[node.id]
      const code = toErrorCode(error, combinedSignal)
      if (entry.failController.signal.aborted && !combinedSignal.aborted) {
        record.status = 'cancelled'
        record.error = 'Stopped after another node failed'
      } else if (code === 'LH_CANCELLED' && combinedSignal.aborted) {
        record.status = 'cancelled'
        record.error = timedOut ? 'Run timed out' : 'Cancelled'
      } else {
        record.status = 'failed'
        const reason = typeof error?.reason === 'string' && /^[A-Z][A-Z0-9_:.-]{0,120}$/.test(error.reason)
          ? error.reason
          : typeof error?.details?.reason === 'string' && /^[A-Z][A-Z0-9_:.-]{0,120}$/.test(error.details.reason)
            ? error.details.reason
            : ''
        record.error = reason || code
        const detail = typeof error?.detail === 'string' && error.detail.trim() ? error.detail.trim().slice(0, 500) : ''
        record.errorMessage = reason === 'CODE_TIMEOUT'
          ? 'Code execution timed out.'
          : reason === 'WORKFLOW_CODE_FAILED' ? (detail || 'Code execution failed.') : (safeText(error).slice(0, 500) || code)
        if (!failed) { failed = true; failureError = error }
      }
      record.completedAt = iso(clock)
      record.activity = { kind: record.status === 'failed' ? 'failed' : record.status === 'cancelled' ? 'interrupted' : 'done', at: iso(clock) }
      emitNodeActivity(entry, node.id)
      emit(entry, { type: 'node.finished', nodeId: node.id, status: record.status, errorCode: record.status === 'failed' ? record.error || code : code })
      resolveOutgoing(entry, node, undefined, runtime, false)
      if (workflow.graph.settings?.errorPolicy !== 'continue' && record.status === 'failed') entry.failController.abort()
    }

    async function runNode(node) {
      started.add(node.id)
      const record = entry.run.nodes[node.id]
      const defaultModel = workflow.graph.settings?.defaultModel ?? ''
      record.model = node.config?.model || defaultModel || ''
      record.tools = Array.isArray(record.tools) ? record.tools : []
      record.status = 'running'
      record.startedAt = iso(clock)
      emit(entry, { type: 'node.started', nodeId: node.id, model: record.model })
      schedulePersist(entry)
      const startedAt = clock()
      const delta = deltaEmitter(entry, node.id)
      const runningTools = new Map()
      const onActivity = event => {
        if (!event || typeof event !== 'object') return
        const kind = typeof event.kind === 'string' && ACTIVITY_KINDS.has(event.kind) ? event.kind : ''
        if (!kind) return
        const at = iso(clock)
        const step = Number.isSafeInteger(event.step) && event.step > 0 ? event.step : undefined
        if (step) record.steps = Math.max(record.steps ?? 0, step)
        if (kind === 'usage') {
          if (event.usage && typeof event.usage === 'object') {
            const next = addUsage(record.usage, event.usage)
            if (next) record.usage = next
          } else if (event.totalUsage && typeof event.totalUsage === 'object') {
            const normalized = sanitizeUsage(event.totalUsage)
            if (normalized) record.usage = normalized
          }
          emit(entry, {
            type: 'node.activity', nodeId: node.id,
            activity: { kind: 'usage', usage: record.usage ? { ...record.usage } : undefined, ...(step ? { step } : {}), at },
            tools: record.tools.map(tool => ({ ...tool })),
            usage: record.usage ? { ...record.usage } : undefined,
            model: record.model ?? '',
            steps: record.steps ?? 0,
          })
          if (!entry.finished) schedulePersist(entry)
          return
        }
        if (kind === 'model') {
          const model = clipText(event.model, 160)
          if (model) record.model = model
          record.activity = { kind: 'model', ...(model ? { model } : {}), ...(step ? { step } : {}), at }
        } else if (kind === 'thinking' || kind === 'responding') {
          record.activity = { kind, ...(step ? { step } : {}), at }
        } else if (kind === 'tool_start' || kind === 'tool_end') {
          const name = clipText(event.tool, 80)
          const hint = clipText(event.hint, 80)
          const key = typeof event.callId === 'string' && event.callId ? event.callId : `${step ?? 0}:${name}`
          if (kind === 'tool_start') {
            if (name) {
              const tool = { name, ...(hint ? { hint } : {}), status: 'running', at }
              record.tools.push(tool)
              if (record.tools.length > 8) record.tools.splice(0, record.tools.length - 8)
              runningTools.set(key, tool)
            }
            record.activity = { kind: 'tool_start', ...(name ? { tool: name } : {}), ...(hint ? { hint } : {}), ...(step ? { step } : {}), at }
          } else {
            let tool = runningTools.get(key)
            if (!tool) tool = [...record.tools].reverse().find(row => row.status === 'running' && (!name || row.name === name))
            if (tool) tool.status = event.isError === true ? 'error' : 'done'
            else if (name) {
              record.tools.push({ name, ...(hint ? { hint } : {}), status: event.isError === true ? 'error' : 'done', at })
              if (record.tools.length > 8) record.tools.splice(0, record.tools.length - 8)
            }
            runningTools.delete(key)
            record.activity = { kind: 'tool_end', ...(name ? { tool: name } : {}), ...(hint ? { hint } : {}), ...(step ? { step } : {}), at }
          }
        } else {
          record.activity = { kind, ...(step ? { step } : {}), at }
        }
        emitNodeActivity(entry, node.id)
        if (!entry.finished) schedulePersist(entry)
      }
      const triggerDefaults = node.type === 'trigger'
        ? Object.fromEntries((node.config.inputs ?? []).filter(field => field?.key && field.default !== undefined).map(field => [field.key, field.default]))
        : {}
      const input = node.type === 'trigger'
        ? { ...triggerDefaults, ...entry.run.input }
        : mergeIncoming(entry.activeIncoming.get(node.id), nodeMap, entry.run.input)
      const signal = AbortSignal.any([combinedSignal, entry.failController.signal])
      const waitApproval = details => new Promise((resolve, reject) => {
        if (signal.aborted) { reject(new LocalHubError('LH_CANCELLED', 499)); return }
        record.status = 'waiting'
        record.approval = {
          message: details.message, requestedAt: iso(clock), decision: null,
          ...(details.noteRequired === true ? { noteRequired: true } : {}),
        }
        entry.run.status = 'waiting'
        const abort = () => { entry.approval = null; reject(new LocalHubError('LH_CANCELLED', 499)) }
        signal.addEventListener('abort', abort, { once: true })
        entry.approval = {
          nodeId: node.id,
          noteRequired: details.noteRequired === true,
          resolve: decision => {
            signal.removeEventListener('abort', abort)
            entry.approval = null
            record.status = 'running'
            record.approval = { ...record.approval, decision: decision.approved === true ? 'approved' : 'rejected', decidedAt: iso(clock), note: decision.note ?? '' }
            entry.run.status = 'running'
            resolve(decision)
          },
        }
        emit(entry, {
          type: 'run.waiting', nodeId: node.id, message: details.message,
          ...(details.noteRequired === true ? { noteRequired: true } : {}),
        })
        void persistNow(entry).then(saved => { if (!saved) entry.controller.abort() })
      })
      try {
        const output = await executors.execute(node, input, {
          vars: entry.vars, node: entry.nodeOutputs,
          defaultModel: workflow.graph.settings?.defaultModel ?? '',
        }, {
          signal, runId: entry.run.id, onDelta: value => delta.push(value), waitApproval, onActivity,
        })
        signal.throwIfAborted()
        delta.flush()
        completeNode(entry, node, output, clock() - startedAt, runtime)
        emitNodeActivity(entry, node.id)
        emit(entry, { type: 'node.finished', nodeId: node.id, status: 'succeeded', output: entry.run.nodes[node.id].output })
        resolveOutgoing(entry, node, output, runtime, true)
        schedulePersist(entry)
      } catch (error) {
        handleFailure(node, error, delta)
        schedulePersist(entry)
      } finally {
        running.delete(node.id)
        finishedCount++
        pump()
      }
    }

    let finishing = false
    function finish() {
      if (finishing || entry.finished) return
      finishing = true
      stop()
      const outputNodes = nodes.filter(node => node.type === 'output')
      let output
      if (outputNodes.length === 1) output = entry.nodeOutputs[outputNodes[0].id]
      else if (outputNodes.length > 1) output = Object.fromEntries(outputNodes.map(node => [node.outputKey ?? node.id, entry.nodeOutputs[node.id]]))
      else {
        const last = [...nodes].reverse().find(node => entry.run.nodes[node.id].status === 'succeeded')
        output = last ? entry.nodeOutputs[last.id] : undefined
      }
      entry.run.output = runtime.boundOutput(output)
      const tokens = {}
      for (const record of Object.values(entry.run.nodes)) {
        for (const [key, value] of Object.entries(record.usage ?? {})) {
          if (USAGE_KEYS.includes(key) && Number.isSafeInteger(value) && value >= 0) tokens[key] = (tokens[key] ?? 0) + value
        }
      }
      if (Object.keys(tokens).length) entry.run.tokens = tokens
      const cancelled = controller.signal.aborted && !timedOut
      if (entry.persistError) {
        markPersistFailure(entry, entry.persistError)
      } else if (timedOut) {
        entry.run.status = 'failed'; entry.run.errorCode = 'LH_INTERRUPTED'; entry.run.errorMessage = 'Workflow run timed out.'
      } else if (cancelled) {
        entry.run.status = 'cancelled'; entry.run.errorCode = 'LH_CANCELLED'
      } else if (failed) {
        const code = toErrorCode(failureError, undefined)
        const failureReason = typeof failureError?.reason === 'string' ? failureError.reason : ''
        entry.run.status = 'failed'; entry.run.errorCode = failureReason === 'CODE_TIMEOUT' ? 'LH_OPERATION_FAILED'
          : code === 'LH_CANCELLED' ? 'LH_INTERRUPTED' : code
        const failureDetail = typeof failureError?.detail === 'string' && failureError.detail.trim()
          ? failureError.detail.trim().slice(0, 500) : ''
        entry.run.errorMessage = failureError?.reason === 'CODE_TIMEOUT'
          ? 'A code node timed out.'
          : failureError?.reason === 'WORKFLOW_CODE_FAILED'
            ? (failureDetail || 'Code execution failed.')
            : (safeText(failureError).slice(0, 500) || 'A workflow node failed.')
      } else {
        entry.run.status = 'succeeded'
      }
      entry.run.completedAt = iso(clock)
      entry.run.durationMs = Math.max(0, clock() - entry.startedAtMs)
      for (const record of Object.values(entry.run.nodes)) {
        if (['pending', 'running', 'waiting'].includes(record.status)) { record.status = 'skipped'; record.completedAt = iso(clock) }
      }
      void settleTerminal(entry)
    }

    let pumping = false
    function pump() {
      if (finishing || pumping) return
      pumping = true
      try {
        let progressed = true
        while (progressed) {
          progressed = false
          for (const node of nodes) {
            if (started.has(node.id) || !reachable.has(node.id)) continue
            if (entry.pending.get(node.id) !== 0) continue
            const activeIncoming = entry.activeIncoming.get(node.id)
            if (node.type !== 'trigger' && activeIncoming.length === 0) {
              handleSkip(node); progressed = true; continue
            }
            if (node.type === 'trigger' && activeIncoming.length > 0) continue
            const limit = workflow.graph.settings?.maxConcurrency ?? maxConcurrency
            if (running.size >= limit) continue
            const operation = runNode(node)
            running.set(node.id, operation)
            progressed = true
          }
        }
        const pendingNodes = nodes.filter(node => !started.has(node.id) && reachable.has(node.id))
        if (running.size === 0 && pendingNodes.length === 0) finish()
        else if (running.size === 0 && pendingNodes.length > 0) finish()
      } finally { pumping = false }
    }

    entry.failController = new AbortController()
    controller.signal.addEventListener('abort', () => schedulePersist(entry), { once: true })
    let resolveDone
    entry.done = resolveDone = undefined
    const donePromise = new Promise(resolve => { entry.done = resolve })
    entry.run.status = 'running'
    emit(entry, { type: 'run.started' })
    if (!await persistNow(entry)) {
      stop()
      markPersistFailure(entry, entry.persistError)
      await settleTerminal(entry)
      return
    }
    pump()
    await donePromise
  }

  async function startRun({ workflow, input }) {
    if (closed) throw new LocalHubError('LH_CLOSED', 503)
    const safeInput = normalizeInput(input)
    if (!workflow?.graph) throw new LocalHubError('LH_INVALID_INPUT', 400)
    validateRunInput(workflow, safeInput)
    if (activeRunCount() >= activeLimit) {
      throw new LocalHubError('LH_BUSY', 409, undefined, { reason: 'ACTIVE_RUN_LIMIT' })
    }
    const runId = `run-${randomUUID().slice(0, 18)}`
    const started = iso(clock)
    const run = {
      id: runId, workflowId: workflow.id, workflowName: workflow.name, workflowRevision: workflow.revision,
      status: 'queued', input: safeInput, nodes: Object.fromEntries(workflow.graph.nodes.map(node => [node.id, {
        nodeId: node.id, name: node.name, type: node.type, status: 'pending', logs: [],
      }])),
      events: [], startedAt: started, completedAt: null, durationMs: null,
    }
    const entry = {
      run, controller: new AbortController(), failController: new AbortController(),
      ctxSignal: undefined, approval: null, listeners: new Set(), lastEvents: [], nodeOutputs: {},
      vars: {}, startedAtMs: clock(), finished: false, done: null, persistTimer: null, persistError: null,
      terminalSettled: false, persistQueue: Promise.resolve(),
    }
    active.set(runId, entry)
    try {
      await store.createRun(run)
    } catch (error) {
      active.delete(runId)
      entry.finished = true
      throw error
    }
    emit(entry, { type: 'run.created' })
    entry.execution = executeRun(entry, workflow).catch(error => {
      entry.stop?.()
      entry.run.status = 'failed'
      entry.run.errorCode = toErrorCode(error, entry.controller.signal)
      entry.run.errorMessage = safeText(error).slice(0, 500) || 'Workflow execution failed.'
      entry.run.completedAt = entry.run.completedAt ?? iso(clock)
      entry.run.durationMs = Number.isFinite(entry.run.durationMs)
        ? entry.run.durationMs : Math.max(0, clock() - entry.startedAtMs)
      entry.finished = true
      for (const record of Object.values(entry.run.nodes ?? {})) {
        if (['pending', 'running', 'waiting'].includes(record.status)) {
          record.status = 'skipped'
          record.completedAt = record.completedAt ?? iso(clock)
        }
      }
      return settleTerminal(entry)
    })
    return clone(run)
  }

  async function cancel(id) {
    const entry = active.get(id)
    if (!entry) {
      const run = await store.getRun(id)
      if (!TERMINAL.has(run.status)) throw new LocalHubError('LH_BUSY', 409)
      return run
    }
    if (TERMINAL.has(entry.run.status)) return clone(entry.run)
    entry.cancelRequested = true
    entry.controller.abort()
    entry.approval = null
    return clone(entry.run)
  }

  async function approve(id, approved, note) {
    const entry = active.get(id)
    if (!entry) {
      const run = await store.getRun(id)
      if (run.status === 'waiting') throw new LocalHubError('LH_INTERRUPTED', 409)
      throw new LocalHubError('LH_INVALID_TRANSITION', 409)
    }
    if (!entry.approval) throw new LocalHubError('LH_INVALID_TRANSITION', 409)
    const noteText = typeof note === 'string' ? note.slice(0, 2000) : ''
    if (entry.approval.noteRequired === true && !noteText.trim()) {
      throw new LocalHubError('LH_INVALID_INPUT', 400, undefined, { reason: 'APPROVAL_NOTE_REQUIRED' })
    }
    entry.approval.resolve({ approved: approved === true, note: noteText })
    schedulePersist(entry)
    return clone(entry.run)
  }

  async function retry(id) {
    const old = await store.getRun(id)
    if (!TERMINAL.has(old.status)) throw new LocalHubError('LH_BUSY', 409)
    const workflow = await store.getWorkflow(old.workflowId)
    return startRun({ workflow, input: old.input })
  }

  function subscribe(id, listener) {
    const entry = active.get(id)
    if (!entry) return () => {}
    entry.listeners.add(listener)
    return () => entry.listeners.delete(listener)
  }

  function state(id) {
    return active.get(id) ?? null
  }

  return {
    startRun, cancel, approve, retry, subscribe, state,
    active: activeRunCount,
    async close() {
      if (closed) return
      closed = true
      for (const entry of active.values()) {
        entry.controller.abort()
        entry.approval = null
        if (entry.persistTimer) clearTimeout(entry.persistTimer)
      }
      await Promise.allSettled([...active.values()].map(entry => entry.execution ?? Promise.resolve()))
    },
  }
}
