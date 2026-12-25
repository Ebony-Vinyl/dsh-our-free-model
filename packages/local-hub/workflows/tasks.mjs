import {
  MAX_TASKS, TASK_DIFFICULTIES, TASK_ID, TASK_SOURCES, TASK_STATUSES,
} from './constants.mjs'

const DEFAULT_SCORE = Object.freeze({ easy: 25, medium: 50, hard: 75, expert: 90 })
const DERIVED_DIFFICULTY = Object.freeze({
  prompt: 'easy', output: 'easy',
  llm: 'medium', knowledge: 'medium', memory: 'medium', tool: 'medium', web_fetch: 'medium', code: 'medium',
  agent: 'hard', loop: 'hard', condition: 'hard', switch: 'hard', approval: 'hard', code_review: 'hard',
})

const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const clamp = (value, min, max, fallback) => Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback
const cleanText = (value, max, fallback = '') => {
  if (typeof value !== 'string') return fallback
  const clean = value.includes('\u0000') ? value.replaceAll('\u0000', '') : value
  return clean.slice(0, max)
}
const cleanTitle = (value, fallback) => cleanText(value, 140).trim() || fallback
const uniqueStrings = (value, maxItems, maxLength) => {
  if (!Array.isArray(value)) return []
  const result = []
  const seen = new Set()
  for (const item of value) {
    if (typeof item !== 'string') continue
    const clean = cleanText(item, maxLength).trim()
    if (!clean || seen.has(clean)) continue
    seen.add(clean)
    result.push(clean)
    if (result.length >= maxItems) break
  }
  return result
}

function normalizePosition(value) {
  if (!record(value)) return undefined
  return {
    x: clamp(value.x, -100000, 100000, 0),
    y: clamp(value.y, -100000, 100000, 0),
  }
}

export function normalizeTask(input, index = 0, nodeIds = new Set()) {
  if (!record(input)) throw new Error('WORKFLOW_TASK_INVALID')
  const id = typeof input.id === 'string' && TASK_ID.test(input.id) ? input.id : `t${index + 1}`
  const difficulty = TASK_DIFFICULTIES.includes(input.difficulty) ? input.difficulty : 'medium'
  const status = TASK_STATUSES.includes(input.status) ? input.status : 'todo'
  const source = TASK_SOURCES.includes(input.source) ? input.source : undefined
  const dependsOn = uniqueStrings(input.dependsOn, 32, 64).filter(ref => ref !== id)
  const task = {
    id,
    title: cleanTitle(input.title, `Task ${index + 1}`),
    description: cleanText(input.description, 4000),
    difficulty,
    difficultyScore: Math.round(clamp(input.difficultyScore, 1, 100, DEFAULT_SCORE[difficulty])),
    difficultyReason: cleanText(input.difficultyReason, 1000),
    status,
    dependsOn,
    acceptance: cleanText(input.acceptance, 2000),
    nodeIds: uniqueStrings(input.nodeIds, 16, 64).filter(nodeId => nodeIds.has(nodeId)),
  }
  if (Number.isFinite(input.estimateMinutes) && input.estimateMinutes >= 1 && input.estimateMinutes <= 100000) {
    task.estimateMinutes = Math.round(input.estimateMinutes)
  }
  const tags = uniqueStrings(input.tags, 16, 32)
  if (tags.length) task.tags = tags
  if (source) task.source = source
  const position = normalizePosition(input.position)
  if (position) task.position = position
  return task
}

export function normalizeTasks(input, nodes = []) {
  if (input === undefined) return []
  if (!Array.isArray(input)) throw new Error('WORKFLOW_TASKS_INVALID')
  if (input.length > MAX_TASKS) throw new Error('WORKFLOW_TASKS_COUNT')
  const nodeIds = new Set(nodes.map(node => node.id))
  const tasks = input.map((row, index) => normalizeTask(row, index, nodeIds))
  if (new Set(tasks.map(task => task.id)).size !== tasks.length) throw new Error('WORKFLOW_TASK_DUPLICATE')
  const ids = new Set(tasks.map(task => task.id))
  for (const task of tasks) {
    for (const dependency of task.dependsOn) {
      if (!ids.has(dependency)) throw new Error('WORKFLOW_TASK_DEPENDENCY')
    }
  }
  if (tasks.length && (tasks.some(task => !task.position) || tasks.every(task => task.position.x === 0 && task.position.y === 0))) {
    return autoLayoutTasks(tasks)
  }
  return tasks
}

export function taskTopologicalOrder(tasks) {
  const byId = new Map(tasks.map(task => [task.id, task]))
  const indegree = new Map(tasks.map(task => [task.id, 0]))
  const outgoing = new Map(tasks.map(task => [task.id, []]))
  for (const task of tasks) {
    for (const dependency of task.dependsOn) {
      if (!byId.has(dependency)) return null
      indegree.set(task.id, (indegree.get(task.id) ?? 0) + 1)
      outgoing.get(dependency).push(task.id)
    }
  }
  const queue = tasks.filter(task => indegree.get(task.id) === 0).map(task => task.id)
  const order = []
  while (queue.length) {
    const id = queue.shift()
    order.push(id)
    for (const next of outgoing.get(id) ?? []) {
      const count = (indegree.get(next) ?? 0) - 1
      indegree.set(next, count)
      if (count === 0) queue.push(next)
    }
  }
  return order.length === tasks.length ? order : null
}

export function validateTaskGraph(tasks) {
  const warnings = []
  if (tasks.length && !taskTopologicalOrder(tasks)) {
    warnings.push({ code: 'WORKFLOW_TASK_CYCLE', message: 'Task dependencies contain a cycle.' })
  }
  return { ok: warnings.length === 0, warnings }
}

export function autoLayoutTasks(tasks) {
  const order = taskTopologicalOrder(tasks) ?? tasks.map(task => task.id)
  const byId = new Map(tasks.map(task => [task.id, task]))
  const levels = new Map()
  for (const id of order) {
    const task = byId.get(id)
    const level = (task.dependsOn ?? []).reduce((max, dependency) => Math.max(max, (levels.get(dependency) ?? -1) + 1), 0)
    levels.set(id, level)
  }
  const rows = new Map()
  return tasks.map(task => {
    const level = levels.get(task.id) ?? 0
    const row = rows.get(level) ?? 0
    rows.set(level, row + 1)
    return { ...task, position: { x: 48 + level * 288, y: 48 + row * 112 } }
  })
}

function taskIdForNode(nodeId) {
  return `t-${nodeId}`
}

export function deriveTasksFromGraph(graph) {
  if (Array.isArray(graph.tasks) && graph.tasks.length) return graph.tasks
  const nodes = graph.nodes.filter(node => node.type !== 'trigger' && node.type !== 'output')
  if (!nodes.length) return []
  const nodeSet = new Set(nodes.map(node => node.id))
  const dependencies = new Map(nodes.map(node => [node.id, []]))
  for (const edge of graph.edges) {
    if (!nodeSet.has(edge.source) || !nodeSet.has(edge.target)) continue
    const target = dependencies.get(edge.target)
    const dependencyId = taskIdForNode(edge.source)
    if (target && !target.includes(dependencyId)) target.push(dependencyId)
  }
  const tasks = nodes.map((node, index) => {
    const difficulty = DERIVED_DIFFICULTY[node.type] ?? 'medium'
    return {
      id: taskIdForNode(node.id),
      title: cleanTitle(node.name, node.type),
      description: `${node.type} node in the workflow`,
      difficulty,
      difficultyScore: DEFAULT_SCORE[difficulty],
      difficultyReason: 'Derived from the workflow node type; ask AI to assess it in context.',
      status: 'todo',
      dependsOn: dependencies.get(node.id) ?? [],
      acceptance: node.type === 'approval' ? 'Human decision recorded' : '',
      nodeIds: [node.id],
      source: 'derived',
      position: { x: 0, y: 0 },
    }
  })
  return autoLayoutTasks(tasks)
}

export function summarizeTasks(tasks = []) {
  const counts = Object.fromEntries(TASK_STATUSES.map(status => [status, 0]))
  for (const task of tasks) {
    if (Object.hasOwn(counts, task.status)) counts[task.status]++
  }
  return { total: tasks.length, ...counts }
}
