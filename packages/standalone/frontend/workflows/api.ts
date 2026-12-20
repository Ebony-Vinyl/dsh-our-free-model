import { management } from '../management'
import { workflowError as formatWorkflowError } from './errors.mjs'
import type {
  AiPlan, MarkdownConvertResult, ModelRecommendationResult, TaskPlanResult, ToolInfo, ValidationResult, Workflow,
  WorkflowGraph, WorkflowModel, WorkflowRun, WorkflowSummary, WorkflowTask, WorkflowTemplate,
} from './types'

const HUB = '/local-hub'
const enc = (value: string) => encodeURIComponent(value)

export function workflowError(reason: unknown): string {
  return formatWorkflowError(reason)
}

export const wfApi = {
  list: (signal?: AbortSignal) => management<{ workflows: WorkflowSummary[]; templates: WorkflowTemplate[] }>(`${HUB}/workflows`, undefined, signal),
  get: (id: string, signal?: AbortSignal) => management<{ workflow: Workflow }>(`${HUB}/workflows/${enc(id)}`, undefined, signal),
  create: (body: { name?: string; description?: string; graph?: WorkflowGraph; templateId?: string }, signal?: AbortSignal) => management<{ workflow: Workflow }>(`${HUB}/workflows`, body, signal),
  save: (id: string, expectedRevision: number, patch: { name?: string; description?: string; graph?: WorkflowGraph }, signal?: AbortSignal) => management<{ workflow: Workflow }>(`${HUB}/workflows/${enc(id)}`, { expectedRevision, ...patch }, signal, { method: 'PUT', timeoutMs: 20000 }),
  remove: (id: string, signal?: AbortSignal) => management<{ deleted: boolean }>(`${HUB}/workflows/${enc(id)}`, {}, signal, { method: 'DELETE' }),
  duplicate: (id: string, signal?: AbortSignal) => management<{ workflow: Workflow }>(`${HUB}/workflows/${enc(id)}/duplicate`, {}, signal),
  validate: (graph: WorkflowGraph, forRun: boolean, signal?: AbortSignal) => management<ValidationResult>(`${HUB}/workflows/validate`, { graph, forRun }, signal),
  run: (id: string, input: Record<string, unknown>, signal?: AbortSignal) => management<{ run: WorkflowRun }>(`${HUB}/workflows/${enc(id)}/run`, { input }, signal),
  runs: (workflowId?: string, signal?: AbortSignal) => management<{ runs: WorkflowRun[] }>(`${HUB}/workflow-runs${workflowId ? `?workflowId=${enc(workflowId)}&limit=30` : '?limit=30'}`, undefined, signal),
  runGet: (id: string, signal?: AbortSignal) => management<{ run: WorkflowRun }>(`${HUB}/workflow-runs/${enc(id)}`, undefined, signal),
  cancel: (id: string, signal?: AbortSignal) => management<{ run: WorkflowRun }>(`${HUB}/workflow-runs/${enc(id)}/cancel`, {}, signal),
  approve: (id: string, approved: boolean, note: string, signal?: AbortSignal) => management<{ run: WorkflowRun }>(`${HUB}/workflow-runs/${enc(id)}/approve`, { approved, note }, signal),
  retry: (id: string, signal?: AbortSignal) => management<{ run: WorkflowRun }>(`${HUB}/workflow-runs/${enc(id)}/retry`, {}, signal),
  events: (id: string, signal: AbortSignal) => management<Response>(`${HUB}/workflow-runs/${enc(id)}/events`, undefined, signal, {
    responseType: 'stream', timeoutMs: 15000, headers: { Accept: 'text/event-stream' },
  }),
  models: (signal?: AbortSignal) => management<{ models: WorkflowModel[] }>(`${HUB}/workflow-models`, undefined, signal),
  tools: (signal?: AbortSignal) => management<{ tools: ToolInfo[] }>(`${HUB}/workflow-tools`, undefined, signal),
  ai: (body: {
    prompt?: string; mode?: 'create' | 'edit'; model?: string; document?: string; preserveModels?: boolean
    current?: { name: string; description: string; graph: WorkflowGraph }
  }, signal?: AbortSignal) =>
    management<{ plan: AiPlan; model: string }>(`${HUB}/workflow-ai/generate`, body, signal, { timeoutMs: 120000 }),
  tasks: (body: {
    mode?: 'generate' | 'assess' | 'dependencies'; prompt?: string; document?: string; model?: string
    tasks?: WorkflowTask[]; graph?: WorkflowGraph
  }, signal?: AbortSignal) =>
    management<TaskPlanResult>(`${HUB}/workflow-ai/tasks`, body, signal, { timeoutMs: 120000 }),
  recommendModel: (body: {
    prompt?: string; document?: string; model?: string; preferred?: string; tasks?: WorkflowTask[]; graph?: WorkflowGraph
  }, signal?: AbortSignal) =>
    management<ModelRecommendationResult>(`${HUB}/workflow-ai/recommend-model`, body, signal, { timeoutMs: 120000 }),
  textToMarkdown: (text: string, signal?: AbortSignal) =>
    management<MarkdownConvertResult>(`${HUB}/workflows/markdown/convert`, { text }, signal, { timeoutMs: 20000 }),
}
