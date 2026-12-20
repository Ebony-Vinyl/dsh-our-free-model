import {
  MAX_NODES, MAX_EDGES, MAX_TEXT, NODE_TYPES, DEFAULT_CONCURRENCY, MAX_CONCURRENCY,
  DEFAULT_RUN_TIMEOUT_MS, MAX_RUN_TIMEOUT_MS, WORKFLOW_SCHEMA, MAX_DOCUMENT_BYTES, MAX_OUTPUT_BYTES, nodePorts,
} from './constants.mjs'
import { compileExpression } from './expression.mjs'
import { normalizeTasks, validateTaskGraph } from './tasks.mjs'

const ID = /^[a-zA-Z][a-zA-Z0-9_-]{0,47}$/
const CASE_ID = /^[a-zA-Z][a-zA-Z0-9_-]{0,31}$/
const EDGE_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/
const VARIABLE = /^[a-zA-Z_$][A-Za-z0-9_$]{0,47}$/
const TRIGGER_TYPES = new Set(['string', 'text', 'number', 'boolean', 'json'])
const FORBIDDEN_KEYS = new Set(['__proto__', 'prototype', 'constructor'])
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const text = (value, max = MAX_TEXT) => typeof value === 'string' && value.length <= max && !value.includes('\u0000')
const jsonClone = value => {
  if (value === undefined) return undefined
  return JSON.parse(JSON.stringify(value, (key, item) => {
    if (FORBIDDEN_KEYS.has(key)) throw new Error('WORKFLOW_FORBIDDEN_KEY')
    return item
  }))
}

export const CONFIG_KEYS = Object.freeze({
  trigger: ['inputs'],
  prompt: ['template'],
  llm: ['model', 'system', 'prompt', 'temperature', 'maxTokens', 'reasoningEffort', 'json'],
  agent: ['model', 'system', 'prompt', 'tools', 'maxSteps', 'maxTokens', 'temperature'],
  knowledge: ['query', 'topK', 'mode', 'model'],
  memory: ['mode', 'query', 'text', 'kind', 'scope', 'project', 'tags', 'importance', 'topK', 'maxChars', 'model'],
  tool: ['tool', 'input', 'timeoutMs'],
  web_fetch: ['url'],
  code: ['code', 'input', 'timeoutMs'],
  parallel: [],
  condition: ['expression'],
  switch: ['expression', 'cases'],
  loop: ['items', 'itemVar', 'maxIterations', 'steps', 'until'],
  approval: ['message', 'noteRequired'],
  code_review: ['scope', 'base', 'mode', 'focus', 'model', 'workspaceId'],
  output: ['value'],
})

const DEFAULT_NAMES = {
  trigger: 'Start', prompt: 'Prompt', llm: 'LLM', agent: 'Agent', knowledge: 'Knowledge',
  memory: 'Memory', tool: 'Tool', web_fetch: 'Web fetch', code: 'Code', parallel: 'Parallel',
  condition: 'Condition', switch: 'Switch', loop: 'Loop', approval: 'Approval',
  code_review: 'Code review', output: 'Output',
}

function normalizeValue(value, depth = 0) {
  if (depth > 16) throw new Error('WORKFLOW_NESTING')
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('WORKFLOW_INVALID')
    return value
  }
  if (Array.isArray(value)) {
    if (value.length > 256) throw new Error('WORKFLOW_TOO_LARGE')
    return value.map(item => normalizeValue(item, depth + 1))
  }
  if (record(value)) {
    const result = {}
    for (const [key, item] of Object.entries(value)) {
      if (FORBIDDEN_KEYS.has(key)) throw new Error('WORKFLOW_FORBIDDEN_KEY')
      if (key.length > 100) throw new Error('WORKFLOW_INVALID')
      if (item === undefined) continue
      result[key] = normalizeValue(item, depth + 1)
    }
    return result
  }
  throw new Error('WORKFLOW_INVALID')
}

function normalizeConfig(type, input) {
  const allowed = CONFIG_KEYS[type] ?? []
  if (input === undefined) input = {}
  if (!record(input)) throw new Error('WORKFLOW_INVALID_CONFIG')
  const unknown = Object.keys(input).filter(key => !allowed.includes(key))
  if (unknown.length) throw new Error(`WORKFLOW_UNKNOWN_CONFIG:${unknown[0]}`)
  const config = {}
  for (const key of allowed) if (input[key] !== undefined) config[key] = normalizeValue(input[key])
  return config
}

function clampNumber(value, min, max, fallback) {
  return Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback
}

export function normalizeNode(input, index = 0) {
  if (!record(input) || typeof input.type !== 'string' || !Object.hasOwn(NODE_TYPES, input.type)) throw new Error('WORKFLOW_NODE_TYPE')
  const id = typeof input.id === 'string' && ID.test(input.id) ? input.id : `n${index + 1}`
  if (!ID.test(id)) throw new Error('WORKFLOW_NODE_ID')
  const name = text(input.name, 80) && input.name.trim() ? input.name.trim() : DEFAULT_NAMES[input.type] ?? input.type
  const position = record(input.position) ? {
    x: clampNumber(input.position.x, -100000, 100000, 0),
    y: clampNumber(input.position.y, -100000, 100000, 0),
  } : { x: 0, y: 0 }
  const node = { id, type: input.type, name, position, config: normalizeConfig(input.type, input.config) }
  if (input.outputKey !== undefined) {
    if (typeof input.outputKey !== 'string' || !VARIABLE.test(input.outputKey)) throw new Error('WORKFLOW_OUTPUT_KEY')
    node.outputKey = input.outputKey
  }
  return node
}

export function normalizeEdge(input, index = 0) {
  if (!record(input)) throw new Error('WORKFLOW_EDGE_INVALID')
  const id = typeof input.id === 'string' && EDGE_ID.test(input.id) ? input.id : `e${index + 1}`
  if (typeof input.source !== 'string' || typeof input.target !== 'string') throw new Error('WORKFLOW_EDGE_INVALID')
  const edge = {
    id,
    source: input.source,
    sourcePort: typeof input.sourcePort === 'string' && input.sourcePort ? input.sourcePort : 'out',
    target: input.target,
    targetPort: typeof input.targetPort === 'string' && input.targetPort ? input.targetPort : 'in',
  }
  if (input.label !== undefined) {
    if (!text(input.label, 80)) throw new Error('WORKFLOW_EDGE_INVALID')
    edge.label = input.label
  }
  if (input.condition !== undefined) {
    if (!text(input.condition, 2000)) throw new Error('WORKFLOW_EDGE_INVALID')
    edge.condition = input.condition
  }
  return edge
}

function normalizeVariable(input) {
  if (!record(input) || typeof input.name !== 'string' || !VARIABLE.test(input.name)) throw new Error('WORKFLOW_VARIABLE_INVALID')
  const type = ['string', 'number', 'boolean', 'json'].includes(input.type) ? input.type : 'string'
  return {
    name: input.name,
    type,
    ...(input.default === undefined ? {} : { default: normalizeValue(input.default) }),
    ...(typeof input.description === 'string' && text(input.description, 400) ? { description: input.description } : {}),
  }
}

export function normalizeSettings(input) {
  const source = record(input) ? input : {}
  const integer = (value, min, max, fallback) => Number.isFinite(value)
    ? Math.min(max, Math.max(min, Math.trunc(value)))
    : fallback
  return {
    timeoutMs: integer(source.timeoutMs, 1000, MAX_RUN_TIMEOUT_MS, DEFAULT_RUN_TIMEOUT_MS),
    maxConcurrency: integer(source.maxConcurrency, 1, MAX_CONCURRENCY, DEFAULT_CONCURRENCY),
    errorPolicy: source.errorPolicy === 'continue' ? 'continue' : 'fail',
    ...(typeof source.defaultModel === 'string' && source.defaultModel.trim() && text(source.defaultModel.trim(), 200)
      ? { defaultModel: source.defaultModel.trim() } : {}),
  }
}

export function normalizeDocument(input) {
  if (input === undefined) return ''
  if (typeof input !== 'string' || input.includes('\u0000')) throw new Error('WORKFLOW_DOCUMENT_INVALID')
  const document = input.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  if (Buffer.byteLength(document, 'utf8') > MAX_DOCUMENT_BYTES) throw new Error('WORKFLOW_DOCUMENT_TOO_LARGE')
  return document
}

export function normalizeViewport(input) {
  if (!record(input)) return undefined
  return {
    x: clampNumber(input.x, -1e6, 1e6, 0),
    y: clampNumber(input.y, -1e6, 1e6, 0),
    zoom: clampNumber(input.zoom, 0.2, 2.5, 1),
  }
}

export function normalizeGraph(input, { forRun = false } = {}) {
  if (!record(input) || !Array.isArray(input.nodes)) throw new Error('WORKFLOW_INVALID')
  if (input.nodes.length > MAX_NODES || input.nodes.length === 0) throw new Error('WORKFLOW_NODE_COUNT')
  const nodes = input.nodes.map(normalizeNode)
  if (new Set(nodes.map(node => node.id)).size !== nodes.length) throw new Error('WORKFLOW_DUPLICATE_NODE')
  const outputKeys = new Set(nodes.map(node => node.id))
  const explicitOutputKeys = new Set()
  for (const node of nodes) {
    if (!node.outputKey) continue
    if (node.outputKey !== node.id && outputKeys.has(node.outputKey)) throw new Error('WORKFLOW_OUTPUT_KEY')
    if (explicitOutputKeys.has(node.outputKey)) throw new Error('WORKFLOW_OUTPUT_KEY')
    explicitOutputKeys.add(node.outputKey)
    outputKeys.add(node.outputKey)
  }
  const rawEdges = Array.isArray(input.edges) ? input.edges : []
  if (rawEdges.length > MAX_EDGES) throw new Error('WORKFLOW_EDGE_COUNT')
  const edges = rawEdges.map(normalizeEdge)
  if (new Set(edges.map(edge => edge.id)).size !== edges.length) throw new Error('WORKFLOW_DUPLICATE_EDGE')
  const byId = new Map(nodes.map(node => [node.id, node]))
  for (const node of nodes) {
    if (node.type !== 'switch' || !Array.isArray(node.config.cases)) continue
    const ids = new Set()
    for (const row of node.config.cases) {
      if (!record(row) || typeof row.id !== 'string' || !CASE_ID.test(row.id) || ids.has(row.id)) throw new Error('WORKFLOW_SWITCH_CASES')
      ids.add(row.id)
    }
  }
  for (const edge of edges) {
    const source = byId.get(edge.source), target = byId.get(edge.target)
    if (!source || !target) throw new Error('WORKFLOW_EDGE_ENDPOINT')
    if (edge.source === edge.target) throw new Error('WORKFLOW_SELF_EDGE')
    const ports = nodePorts(source)
    if (!ports.outputs.includes(edge.sourcePort)) throw new Error('WORKFLOW_EDGE_PORT')
    if (!nodePorts(target).inputs.includes(edge.targetPort)) throw new Error('WORKFLOW_EDGE_PORT')
    if (edge.condition !== undefined) compileExpression(edge.condition)
  }
  const variables = Array.isArray(input.variables) ? input.variables.map(normalizeVariable) : []
  if (variables.length > 64 || new Set(variables.map(row => row.name)).size !== variables.length) throw new Error('WORKFLOW_VARIABLES')
  const graph = {
    nodes,
    edges,
    variables,
    settings: normalizeSettings(input.settings),
    document: normalizeDocument(input.document),
    tasks: normalizeTasks(input.tasks, nodes),
  }
  if (input.groups !== undefined) {
    if (!Array.isArray(input.groups) || input.groups.length > 40) throw new Error('WORKFLOW_GROUPS')
    graph.groups = input.groups.map(row => {
      if (!record(row) || typeof row.id !== 'string' || !EDGE_ID.test(row.id)) throw new Error('WORKFLOW_GROUPS')
      const label = text(row.label ?? '', 80) ? String(row.label ?? '') : ''
      return {
        id: row.id, label,
        x: clampNumber(row.x, -100000, 100000, 0), y: clampNumber(row.y, -100000, 100000, 0),
        width: clampNumber(row.width, 120, 4000, 480), height: clampNumber(row.height, 80, 3000, 300),
        ...(typeof row.color === 'string' && /^[a-z0-9-]{1,24}$/.test(row.color) ? { color: row.color } : {}),
      }
    })
    if (new Set(graph.groups.map(row => row.id)).size !== graph.groups.length) throw new Error('WORKFLOW_GROUPS')
  }
  const viewport = normalizeViewport(input.viewport)
  if (viewport) graph.viewport = viewport
  if (forRun) assertRunnable(graph)
  return graph
}

export function topologicalOrder(nodes, edges) {
  const indegree = new Map(nodes.map(node => [node.id, 0]))
  const outgoing = new Map(nodes.map(node => [node.id, []]))
  for (const edge of edges) {
    indegree.set(edge.target, (indegree.get(edge.target) ?? 0) + 1)
    outgoing.get(edge.source).push(edge.target)
  }
  const queue = nodes.filter(node => indegree.get(node.id) === 0).map(node => node.id)
  const order = []
  while (queue.length) {
    const id = queue.shift()
    order.push(id)
    for (const next of outgoing.get(id) ?? []) {
      const count = indegree.get(next) - 1
      indegree.set(next, count)
      if (count === 0) queue.push(next)
    }
  }
  if (order.length !== nodes.length) throw new Error('WORKFLOW_CYCLE')
  return order
}

export function reachableFromTriggers(graph) {
  const outgoing = new Map()
  for (const edge of graph.edges) {
    if (!outgoing.has(edge.source)) outgoing.set(edge.source, [])
    outgoing.get(edge.source).push(edge.target)
  }
  const seen = new Set()
  const queue = graph.nodes.filter(node => node.type === 'trigger').map(node => node.id)
  for (const id of queue) seen.add(id)
  while (queue.length) {
    const id = queue.shift()
    for (const next of outgoing.get(id) ?? []) if (!seen.has(next)) { seen.add(next); queue.push(next) }
  }
  return seen
}

function validateConfig(node) {
  const { config, type } = node
  const fail = reason => { throw new Error(`WORKFLOW_CONFIG:${reason}`) }
  if (type === 'trigger') {
    if (config.inputs !== undefined && (!Array.isArray(config.inputs) || config.inputs.length > 20)) fail('trigger.inputs')
    const keys = new Set()
    for (const row of config.inputs ?? []) {
      if (!record(row) || typeof row.key !== 'string' || !VARIABLE.test(row.key) || row.key.length > 48) fail('trigger.input')
      if (keys.has(row.key)) fail('trigger.input_duplicate')
      keys.add(row.key)
      if (row.label !== undefined && (typeof row.label !== 'string' || row.label.length > 120 || row.label.includes('\u0000'))) fail('trigger.input_label')
      if (row.type !== undefined && !TRIGGER_TYPES.has(row.type)) fail('trigger.input_type')
      if (row.required !== undefined && typeof row.required !== 'boolean') fail('trigger.input_required')
    }
    return
  }
  if (type === 'prompt') { if (!text(config.template ?? '', MAX_TEXT)) fail('prompt.template'); return }
  if (type === 'output') {
    const value = config.value
    if (value === undefined) return
    if (typeof value === 'string') { if (!text(value, MAX_TEXT)) fail('output.value'); return }
    if (value === null || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) return
    try {
      if (Buffer.byteLength(JSON.stringify(value), 'utf8') > MAX_OUTPUT_BYTES) fail('output.value')
    } catch {
      fail('output.value')
    }
    return
  }
  if (type === 'llm') {
    if (config.model !== undefined && !text(config.model, 200)) fail('llm.model')
    for (const key of ['system', 'prompt']) if (config[key] !== undefined && !text(config[key], MAX_TEXT)) fail(`llm.${key}`)
    if (config.temperature !== undefined && (!Number.isFinite(config.temperature) || config.temperature < 0 || config.temperature > 2)) fail('llm.temperature')
    if (config.maxTokens !== undefined && (!Number.isSafeInteger(config.maxTokens) || config.maxTokens < 1 || config.maxTokens > 32768)) fail('llm.maxTokens')
    if (config.json !== undefined && typeof config.json !== 'boolean') fail('llm.json')
    if (config.json === true) fail('llm.json_unsupported')
    return
  }
  if (type === 'agent') {
    if (config.model !== undefined && !text(config.model, 200)) fail('agent.model')
    for (const key of ['system', 'prompt']) if (config[key] !== undefined && !text(config[key], MAX_TEXT)) fail(`agent.${key}`)
    if (config.tools !== undefined && (!Array.isArray(config.tools) || config.tools.length > 32 || config.tools.some(item => !text(item, 100)))) fail('agent.tools')
    if (config.maxSteps !== undefined && (!Number.isSafeInteger(config.maxSteps) || config.maxSteps < 1 || config.maxSteps > 16)) fail('agent.maxSteps')
    if (config.temperature !== undefined && (!Number.isFinite(config.temperature) || config.temperature < 0 || config.temperature > 2)) fail('agent.temperature')
    if (config.maxTokens !== undefined && (!Number.isSafeInteger(config.maxTokens) || config.maxTokens < 1 || config.maxTokens > 32768)) fail('agent.maxTokens')
    return
  }
  if (type === 'knowledge') {
    if (!text(config.query ?? '', 8000)) fail('knowledge.query')
    if (config.topK !== undefined && (!Number.isSafeInteger(config.topK) || config.topK < 1 || config.topK > 20)) fail('knowledge.topK')
    if (config.mode !== undefined && !['search', 'answer'].includes(config.mode)) fail('knowledge.mode')
    if (config.model !== undefined && !text(config.model, 200)) fail('knowledge.model')
    return
  }
  if (type === 'memory') {
    if (!['recall', 'save', 'distill'].includes(config.mode)) fail('memory.mode')
    if (config.kind !== undefined && !['fact', 'preference', 'decision', 'procedure', 'note'].includes(config.kind)) fail('memory.kind')
    if (config.scope !== undefined && !['global', 'project'].includes(config.scope)) fail('memory.scope')
    if (config.scope === 'project' && (typeof config.project !== 'string' || !config.project.trim() || !text(config.project, 200))) fail('memory.project')
    if (config.tags !== undefined && (!Array.isArray(config.tags) || config.tags.length > 16 || config.tags.some(tag => !text(tag, 32)))) fail('memory.tags')
    if (config.importance !== undefined && (!Number.isFinite(config.importance) || config.importance < 0 || config.importance > 1)) fail('memory.importance')
    for (const key of ['query', 'text']) if (config[key] !== undefined && (typeof config[key] !== 'string' || config[key].length > MAX_TEXT || config[key].includes('\u0000'))) fail(`memory.${key}`)
    if (config.project !== undefined && !text(config.project, 200)) fail('memory.project')
    if (config.maxChars !== undefined && (!Number.isSafeInteger(config.maxChars) || config.maxChars < 256 || config.maxChars > 16000)) fail('memory.maxChars')
    if (config.topK !== undefined && (!Number.isSafeInteger(config.topK) || config.topK < 1 || config.topK > 50)) fail('memory.topK')
    if (config.model !== undefined && !text(config.model, 200)) fail('memory.model')
    return
  }
  if (type === 'tool') {
    if (!text(config.tool ?? '', 160)) fail('tool.tool')
    return
  }
  if (type === 'web_fetch') { if (!text(config.url ?? '', 4096)) fail('web_fetch.url'); return }
  if (type === 'code') {
    if (!text(config.code ?? '', MAX_TEXT)) fail('code.code')
    if (config.timeoutMs !== undefined && (!Number.isSafeInteger(config.timeoutMs) || config.timeoutMs < 100 || config.timeoutMs > 30000)) fail('code.timeoutMs')
    return
  }
  if (type === 'condition') {
    if (!text(config.expression ?? '', 4000) || !config.expression.trim()) fail('condition.expression')
    try { compileExpression(config.expression) } catch { fail('condition.expression') }
    return
  }
  if (type === 'switch') {
    if (!text(config.expression ?? '', 4000) || !config.expression.trim()) fail('switch.expression')
    try { compileExpression(config.expression) } catch { fail('switch.expression') }
    if (!Array.isArray(config.cases) || !config.cases.length || config.cases.length > 12) fail('switch.cases')
    const ids = new Set()
    for (const row of config.cases) {
      if (!record(row) || typeof row.id !== 'string' || !CASE_ID.test(row.id) || ids.has(row.id) || !text(row.expression ?? '', 4000)) fail('switch.case')
      try { compileExpression(row.expression) } catch { fail('switch.case') }
      ids.add(row.id)
    }
    return
  }
  if (type === 'loop') {
    if (Array.isArray(config.items)) {
      if (config.items.length > 256) fail('loop.items')
      try { if (Buffer.byteLength(JSON.stringify(config.items), 'utf8') > MAX_TEXT) fail('loop.items') } catch { fail('loop.items') }
    } else if (!text(config.items ?? '', 8000)) fail('loop.items')
    if (config.itemVar !== undefined && (typeof config.itemVar !== 'string' || !VARIABLE.test(config.itemVar))) fail('loop.itemVar')
    if (config.maxIterations !== undefined && (!Number.isSafeInteger(config.maxIterations) || config.maxIterations < 1 || config.maxIterations > 50)) fail('loop.maxIterations')
    if (config.until !== undefined) {
      if (!text(config.until, 4000) || !config.until.trim()) fail('loop.until')
      try { compileExpression(config.until) } catch { fail('loop.until') }
    }
    if (!Array.isArray(config.steps) || !config.steps.length || config.steps.length > 12) fail('loop.steps')
    for (const step of config.steps) {
      if (!record(step) || typeof step.type !== 'string' || !['prompt', 'llm', 'agent', 'knowledge', 'memory', 'tool', 'web_fetch', 'code'].includes(step.type)) fail('loop.step')
      validateConfig({ type: step.type, config: normalizeConfig(step.type, step.config) })
    }
    return
  }
  if (type === 'approval') {
    if (config.message !== undefined && !text(config.message, 2000)) fail('approval.message')
    if (config.noteRequired !== undefined && typeof config.noteRequired !== 'boolean') fail('approval.noteRequired')
    return
  }
  if (type === 'code_review') {
    if (config.scope !== undefined && !['all', 'committed', 'uncommitted'].includes(config.scope)) fail('code_review.scope')
    if (config.mode !== undefined && !['auto', 'coderabbit', 'ofm'].includes(config.mode)) fail('code_review.mode')
    if (config.model !== undefined && !text(config.model, 200)) fail('code_review.model')
    if (config.base !== undefined && !text(config.base, 200)) fail('code_review.base')
    if (config.focus !== undefined && !text(config.focus, 2000)) fail('code_review.focus')
    if (config.workspaceId !== undefined && !text(config.workspaceId, 200)) fail('code_review.workspaceId')
    return
  }
}

function assertRunnable(graph) {
  const triggers = graph.nodes.filter(node => node.type === 'trigger')
  if (!triggers.length) throw new Error('WORKFLOW_TRIGGER_MISSING')
  const outputs = graph.nodes.filter(node => node.type === 'output')
  if (!outputs.length) throw new Error('WORKFLOW_OUTPUT_MISSING')
  topologicalOrder(graph.nodes, graph.edges)
  const reachable = reachableFromTriggers(graph)
  for (const node of graph.nodes) if (!reachable.has(node.id)) throw new Error('WORKFLOW_UNREACHABLE_NODE')
  for (const node of graph.nodes) validateConfig(node)
  for (const node of graph.nodes) {
    if (requiresModel(node, graph.settings)) {
      if (!node.config.model && !graph.settings.defaultModel) throw new Error('WORKFLOW_MODEL_REQUIRED')
    }
  }
}

function requiresModel(node, settings = {}) {
  const explicit = node.config?.model || settings.defaultModel
  if (explicit) return false
  if (node.type === 'loop') {
    return Array.isArray(node.config?.steps) && node.config.steps.some(step =>
      requiresModel({ type: step?.type, config: step?.config ?? {} }, settings))
  }
  return ['llm', 'agent'].includes(node.type)
    || (node.type === 'knowledge' && node.config.mode === 'answer')
    || (node.type === 'memory' && node.config.mode === 'distill')
    || (node.type === 'code_review' && (!node.config.workspaceId || node.config.mode === 'ofm'))
}

/** Returns { ok, errors, warnings, graph }. Structural errors are fatal for storage. */
export function validateGraph(input, { forRun = false } = {}) {
  const errors = [], warnings = []
  let graph
  try {
    graph = normalizeGraph(input, { forRun: false })
  } catch (error) {
    errors.push({ code: error.message, message: error.message })
    return { ok: false, errors, warnings }
  }
  const triggers = graph.nodes.filter(node => node.type === 'trigger')
  if (!triggers.length) warnings.push({ code: 'WORKFLOW_TRIGGER_MISSING', message: 'Add a Start node before running.' })
  if (!graph.nodes.some(node => node.type === 'output')) warnings.push({ code: 'WORKFLOW_OUTPUT_MISSING', message: 'Add an Output node to choose the final result.' })
  try { topologicalOrder(graph.nodes, graph.edges) }
  catch { warnings.push({ code: 'WORKFLOW_CYCLE', message: 'The graph contains a cycle. Use a Loop node instead.' }) }
  const reachable = reachableFromTriggers(graph)
  const unreachable = graph.nodes.filter(node => !reachable.has(node.id))
  if (unreachable.length) warnings.push({ code: 'WORKFLOW_UNREACHABLE_NODE', message: `${unreachable.length} node(s) are not connected to Start.`, nodeIds: unreachable.map(node => node.id) })
  warnings.push(...validateTaskGraph(graph.tasks).warnings)
  for (const node of graph.nodes) {
    try { validateConfig(node) }
    catch (error) { warnings.push({ code: error.message, message: `${node.name}: ${error.message}`, nodeId: node.id }) }
  }
  for (const node of graph.nodes) {
    if (requiresModel(node, graph.settings)) warnings.push({ code: 'WORKFLOW_MODEL_REQUIRED', message: `${node.name}: choose a model.`, nodeId: node.id })
  }
  if (forRun) {
    try { assertRunnable(graph) }
    catch (error) { errors.push({ code: error.message, message: error.message }) }
  }
  return { ok: errors.length === 0, errors, warnings, graph }
}

export function autoLayout(nodes, edges) {
  const levels = new Map()
  let order
  try { order = topologicalOrder(nodes, edges) }
  catch { return nodes }
  const incoming = new Map(nodes.map(node => [node.id, []]))
  for (const edge of edges) incoming.get(edge.target).push(edge.source)
  for (const id of order) {
    const level = (incoming.get(id) ?? []).reduce((max, source) => Math.max(max, (levels.get(source) ?? 0) + 1), 0)
    levels.set(id, level)
  }
  const columns = new Map()
  return nodes.map(node => {
    const level = levels.get(node.id) ?? 0
    const row = columns.get(level) ?? 0
    columns.set(level, row + 1)
    return { ...node, position: { x: 72 + level * 312, y: 72 + row * 156 } }
  })
}

export function describeNodePorts(node) {
  return nodePorts(node)
}
