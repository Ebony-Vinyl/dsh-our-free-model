export type NodeType =
  | 'trigger' | 'prompt' | 'llm' | 'agent' | 'knowledge' | 'memory' | 'tool' | 'web_fetch'
  | 'code' | 'parallel' | 'condition' | 'switch' | 'loop' | 'approval' | 'code_review' | 'output'

export interface Point { x: number; y: number }
export interface WorkflowNode {
  id: string
  type: NodeType
  name: string
  position: Point
  config: Record<string, any>
  outputKey?: string
}
export interface WorkflowEdge {
  id: string
  source: string
  sourcePort: string
  target: string
  targetPort: string
  label?: string
  condition?: string
}
export interface LiveActivity {
  kind: string
  tool?: string
  hint?: string
  step?: number
  isError?: boolean
  model?: string
  label?: string
  at?: string
}
export interface LiveTool {
  name: string
  hint?: string
  status: 'running' | 'done' | 'error'
  at?: string
}
export type TaskStatus = 'todo' | 'in_progress' | 'pending_acceptance' | 'done' | 'blocked'
export type TaskDifficulty = 'easy' | 'medium' | 'hard' | 'expert'
export interface WorkflowTask {
  id: string
  title: string
  description: string
  difficulty: TaskDifficulty
  difficultyScore: number
  difficultyReason: string
  status: TaskStatus
  dependsOn: string[]
  acceptance: string
  nodeIds: string[]
  estimateMinutes?: number
  tags?: string[]
  source?: 'ai' | 'markdown' | 'manual' | 'derived'
  position?: Point
}
export interface WorkflowGroup {
  id: string
  label: string
  x: number
  y: number
  width: number
  height: number
  color?: string
}
export interface WorkflowVariable { name: string; type: 'string' | 'number' | 'boolean' | 'json'; default?: unknown; description?: string }
export interface WorkflowSettings { timeoutMs: number; maxConcurrency: number; errorPolicy: 'fail' | 'continue'; defaultModel?: string }
export interface WorkflowViewport { x: number; y: number; zoom: number }
export interface WorkflowGraph {
  nodes: WorkflowNode[]
  edges: WorkflowEdge[]
  variables: WorkflowVariable[]
  settings: WorkflowSettings
  groups?: WorkflowGroup[]
  viewport?: WorkflowViewport
  document?: string
  tasks?: WorkflowTask[]
}
export interface Workflow {
  schema: 'ofm.workflow/1'
  id: string
  name: string
  description: string
  revision: number
  graph: WorkflowGraph
  createdAt: string
  updatedAt: string
  templateId?: string
}
export interface RunSummary { id: string; status: string; startedAt: string; completedAt?: string | null }
export interface WorkflowSummary {
  id: string; name: string; description: string; revision: number; nodeCount: number; edgeCount: number
  taskCount: number; taskDone: number; taskPendingAcceptance: number
  createdAt: string; updatedAt: string; lastRun: RunSummary | null
}
export interface WorkflowTemplate { id: string; name: string; description: string; category: string; graph: WorkflowGraph }
export interface ValidationIssue { code: string; message: string; nodeId?: string; nodeIds?: string[] }
export interface ValidationResult { ok: boolean; errors: ValidationIssue[]; warnings: ValidationIssue[] }
export type NodeRunStatus = 'pending' | 'running' | 'waiting' | 'succeeded' | 'failed' | 'skipped' | 'cancelled'
export interface NodeRun {
  nodeId: string; name: string; type: NodeType; status: NodeRunStatus
  logs: { at: string; code: string }[]
  startedAt?: string; completedAt?: string; durationMs?: number
  output?: unknown; stream?: string; error?: string; errorMessage?: string
  usage?: Record<string, number>
  model?: string
  activity?: LiveActivity
  tools?: LiveTool[]
  steps?: number
  approval?: { message: string; requestedAt: string; decision: string | null; decidedAt?: string; note?: string; noteRequired?: boolean }
}
export interface WorkflowRun {
  id: string; workflowId: string; workflowName: string; workflowRevision: number
  status: 'queued' | 'running' | 'waiting' | 'succeeded' | 'failed' | 'cancelled'
  input: Record<string, unknown>; output?: unknown; errorCode?: string; errorMessage?: string
  nodes: Record<string, NodeRun>; events: unknown[]
  startedAt: string; completedAt?: string | null; durationMs?: number | null
  tokens?: Record<string, number>
}
export interface WorkflowModel { reasoning?: boolean; maxOutput?: number | null; effortDefault?: string; id: string; contextWindow: number | null; efforts: string[] }
export interface ToolInfo { name: string; description: string; inputSchema: Record<string, unknown> }
export interface AiPlan {
  name: string; description: string; explanation: string; graph: WorkflowGraph; validation: ValidationResult
}
export interface TaskPlanResult { tasks: WorkflowTask[]; explanation: string; model: string }
export interface ModelRecommendation {
  model: string; reason: string; alternatives: string[]; contextWindow: number | null; efforts: string[]
}
export interface ModelRecommendationResult { recommendation: ModelRecommendation; usedModel: string }
export interface MarkdownConvertResult {
  markdown: string; title: string; alreadyMarkdown: boolean
  stats: { headings: number; tasksOpen: number; tasksDone: number; words: number; characters: number }
}
export type WorkflowStreamEvent =
  | { type: 'snapshot'; [key: string]: unknown }
  | { type: 'node.started' | 'node.finished' | 'node.skipped' | 'node.delta'; nodeId?: string; status?: NodeRunStatus; output?: unknown; delta?: string }
  | { type: 'node.activity'; nodeId?: string; activity?: LiveActivity; tools?: LiveTool[]; usage?: Record<string, number>; model?: string; steps?: number }
  | { type: 'run.waiting'; status?: string; nodeId?: string; message?: string; noteRequired?: boolean; at?: string }
  | { type: 'run.created' | 'run.started' | 'run.completed' | 'run.failed' | 'run.cancelled' | 'stream.closed'; status?: string; errorCode?: string | null; nodeId?: string; message?: string }
