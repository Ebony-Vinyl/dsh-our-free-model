import { management } from '../management'
import type {
  AiPlan, MarkdownConvertResult, ModelRecommendationResult, TaskPlanResult, ToolInfo, ValidationResult, Workflow,
  WorkflowGraph, WorkflowModel, WorkflowRun, WorkflowSummary, WorkflowTask, WorkflowTemplate,
} from './types'

const HUB = '/local-hub'
const enc = (value: string) => encodeURIComponent(value)

export function workflowError(reason: unknown): string {
  const value = reason as { code?: string; message?: string; details?: { reason?: string } }
  if (value?.details?.reason && /^[A-Z][A-Z0-9_:.-]+$/.test(value.details.reason)) {
    const localized: Record<string, string> = {
      REVISION_CONFLICT: '工作流已被其他页面修改，请刷新后重试。',
      WORKFLOW_TRIGGER_MISSING: '需要一个开始节点。',
      WORKFLOW_OUTPUT_MISSING: '需要一个输出节点。',
      WORKFLOW_CYCLE: '图中存在循环，请使用循环节点。',
      WORKFLOW_UNREACHABLE_NODE: '存在未连接到开始节点的节点。',
      WORKFLOW_MODEL_REQUIRED: '请为所有模型节点选择模型。',
      MODEL_RUNTIME_UNAVAILABLE: '模型运行时暂不可用。',
      MODEL_FAILED: '模型调用失败。',
      MEMORY_UNAVAILABLE: '记忆服务不可用。',
      KNOWLEDGE_UNAVAILABLE: '知识库服务不可用。',
      APPROVAL_UNAVAILABLE: '人工审核不可用。',
      AI_PLAN_INVALID: 'AI 生成的工作流无效，请调整提示后重试。',
      AI_PROMPT_INVALID: '请输入有效的描述。',
      TEMPLATE_UNKNOWN: '模板不存在。',
      GRAPH_INVALID: '工作流图无效。',
      CODE_TIMEOUT: '代码执行超时。',
      WORKFLOW_CODE_FAILED: '代码执行失败。',
      WORKFLOW_TOOL_UNAVAILABLE: '所选工具不可用。',
      WORKFLOW_TASK_DEPENDENCY: '任务依赖引用了不存在的任务。',
      WORKFLOW_TASK_CYCLE: '任务依赖存在循环，请调整依赖关系。',
      WORKFLOW_TASK_DUPLICATE: '任务 ID 重复。',
      WORKFLOW_DOCUMENT_TOO_LARGE: 'Markdown 文档过大。',
      MARKDOWN_INPUT_INVALID: '请输入要转换的文字。',
      AI_TASKS_INVALID: 'AI 返回的任务规划无效，请重试。',
      AI_TASKS_REQUIRED: '请先生成或添加任务。',
      AI_TASK_MODE_INVALID: '任务规划模式无效。',
      AI_MODEL_INVALID: 'AI 未返回可用的模型，已保留当前选择。',
      AI_DOCUMENT_INVALID: 'Markdown 文档无效。',
      AI_DOCUMENT_TOO_LARGE: 'Markdown 文档过大。',
      MODEL_NOT_CONFIGURED: '尚未配置可用模型。',
      CLI_PLAN_UNAVAILABLE: 'CLI 计划服务暂不可用。',
      CLI_CLIENT_NOT_READY: '客户端尚未就绪，请先安装或接入本地网关。',
      CLI_PLAN_TIMEOUT: 'CLI 生成超时，请重试或换一个模型。',
      CLI_PLAN_FAILED: 'CLI 生成失败，请检查客户端是否可用。',
      AGENT_MCP_UNAVAILABLE: 'Agent MCP 服务暂不可用。',
      AGENT_MCP_FAILED: '配置 Agent MCP 失败，请重试。',
      CLIENT_RUNNING: '请先停止运行中的客户端再修改 MCP 配置。',
      CLIENT_NOT_READY: '未找到可用的 CLI 客户端。',
    }
    if (localized[value.details.reason]) return localized[value.details.reason]
  }
  if (value?.code === 'LH_BUSY') return '操作繁忙或版本冲突，请稍后重试。'
  if (value?.code === 'LH_NOT_READY') return '所需服务尚未就绪。'
  if (value?.code === 'LH_CANCELLED') return '操作已取消。'
  if (value?.message) return value.message
  return '工作流操作失败，请重试。'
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
