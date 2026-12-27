import { L } from './catalog'
import type { TaskDifficulty, TaskStatus, WorkflowTask } from './types'

export const TASK_CARD_WIDTH = 272
export const TASK_CARD_HEIGHT = 184

export const TASK_STATUSES: TaskStatus[] = ['todo', 'in_progress', 'pending_acceptance', 'done', 'blocked']

export const TASK_STATUS_LABEL: Record<TaskStatus, string> = {
  todo: L('待办', 'To do'),
  in_progress: L('进行中', 'In progress'),
  pending_acceptance: L('待验收', 'Pending acceptance'),
  done: L('已完成', 'Done'),
  blocked: L('阻塞', 'Blocked'),
}

export const TASK_DIFFICULTY_LABEL: Record<TaskDifficulty, string> = {
  easy: L('简单', 'Easy'),
  medium: L('中等', 'Medium'),
  hard: L('困难', 'Hard'),
  expert: L('专家级', 'Expert'),
}

export const TASK_DIFFICULTY_ORDER: TaskDifficulty[] = ['easy', 'medium', 'hard', 'expert']

export function taskStatusTone(status: TaskStatus) {
  return status === 'done' ? 'ok' : status === 'pending_acceptance' ? 'warn' : status === 'blocked' ? 'err' : status === 'in_progress' ? 'blue' : 'neutral'
}

export function nextTaskId(tasks: WorkflowTask[]): string {
  const used = new Set(tasks.map(task => task.id))
  let index = tasks.length + 1
  let id = `t-${index}`
  while (used.has(id)) { index++; id = `t-${index}` }
  return id
}

export function layoutTasks(tasks: WorkflowTask[]): WorkflowTask[] {
  return layoutTasksWith(tasks, 292, 120)
}

export function layoutTasksCompact(tasks: WorkflowTask[]): WorkflowTask[] {
  return layoutTasksWith(tasks, TASK_CARD_WIDTH + 64, TASK_CARD_HEIGHT + 48)
}

function layoutTasksWith(tasks: WorkflowTask[], stepX: number, stepY: number): WorkflowTask[] {
  const byId = new Map<string, WorkflowTask>(tasks.map(task => [task.id, task]))
  const indegree = new Map<string, number>(tasks.map(task => [task.id, 0]))
  const outgoing = new Map<string, string[]>(tasks.map(task => [task.id, []]))
  for (const task of tasks) {
    for (const dependency of task.dependsOn ?? []) {
      if (!byId.has(dependency)) continue
      indegree.set(task.id, (indegree.get(task.id) ?? 0) + 1)
      outgoing.get(dependency)!.push(task.id)
    }
  }
  const queue = tasks.filter(task => indegree.get(task.id) === 0).map(task => task.id)
  const order: string[] = []
  while (queue.length) {
    const id = queue.shift()!
    order.push(id)
    for (const next of outgoing.get(id) ?? []) {
      const count = (indegree.get(next) ?? 0) - 1
      indegree.set(next, count)
      if (count === 0) queue.push(next)
    }
  }
  for (const task of tasks) if (!order.includes(task.id)) order.push(task.id)
  const levels = new Map<string, number>()
  for (const id of order) {
    const task = byId.get(id)!
    const level = (task.dependsOn ?? []).reduce((max, dependency) => Math.max(max, (levels.get(dependency) ?? -1) + 1), 0)
    levels.set(id, level)
  }
  const rows = new Map<number, number>()
  return tasks.map(task => {
    const level = levels.get(task.id) ?? 0
    const row = rows.get(level) ?? 0
    rows.set(level, row + 1)
    return { ...task, position: { x: 48 + level * stepX, y: 48 + row * stepY } }
  })
}

export function taskRowsHeight(tasks: WorkflowTask[]): number {
  if (tasks.length === 0) return 0
  const laid = layoutTasksCompact(tasks)
  const saved = new Map(tasks.map(task => [task.id, task.position]))
  return Math.max(...laid.map(task => ((saved.get(task.id)?.y ?? task.position?.y ?? 48) + TASK_CARD_HEIGHT)))
}

/** The flow band sits below the plan band so both layers share one world without overlap. */
export function flowBandOffset(tasks: WorkflowTask[]): number {
  return tasks.length > 0 ? Math.max(320, taskRowsHeight(tasks) + 104) : 0
}

export function taskCounts(tasks: WorkflowTask[]) {
  const counts = Object.fromEntries(TASK_STATUSES.map(status => [status, 0])) as Record<TaskStatus, number>
  for (const task of tasks) counts[task.status] = (counts[task.status] ?? 0) + 1
  return { total: tasks.length, ...counts }
}

export function taskDependents(taskId: string, tasks: WorkflowTask[]): WorkflowTask[] {
  return tasks.filter(task => task.dependsOn?.includes(taskId))
}
