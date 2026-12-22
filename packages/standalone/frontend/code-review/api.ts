import { management } from '../management'

const HUB = '/local-hub'
const cr = (path: string) => `${HUB}/code-review${path}`
const enc = (value: string | number) => encodeURIComponent(String(value))

export interface ReviewFinding {
  id: string; file: string; line?: number | null; severity: string; category?: string; title: string; body: string
  codegenInstructions?: string; ignored?: boolean; resolved?: boolean; url?: string; replies?: string[]
}
export interface ReviewStats { total: number; open: number; resolved: number; ignored: number; bySeverity: Record<string, number> }
export interface ReviewRecord {
  id: string; workspaceId?: string | null; workspaceName: string; branch: string; scope: string; base?: string | null
  engine: string; status: string; summary: string; findings: ReviewFinding[]; stats: ReviewStats
  date: string; startedAt: string; completedAt: string; activity?: { who: string; date: string; kind: string; body: string; url?: string }[]
  mr?: { repo: string; iid: number; title: string; url: string; state?: string; branch?: string; base?: string }
  gitlabStats?: { open: number; resolved: number; security: number; risk?: string; checks?: string[]; limit?: { remaining: number; rate?: number; at: number; retryAt?: number }; lastCommand?: string }
  summaryText?: string; statusText?: string; truncated?: boolean; omittedFindings?: number
}
export interface WorkspaceRow { id: string; name: string; branch: string; dirty: boolean; statusUnknown?: boolean; changes?: { file: string; status: string }[]; baseCandidates?: string[]; coderabbit?: { installed: boolean }; addedAt?: string }

export const crApi = {
  workspaces: (signal?: AbortSignal) => management<{ workspaces: WorkspaceRow[]; cli: { coderabbit: boolean; glab: boolean; git: boolean }; cliReasons?: Partial<Record<'coderabbit' | 'glab' | 'git', string>> }>(cr('/workspaces'), undefined, signal),
  addWorkspace: (path: string, signal?: AbortSignal) => management<{ workspace: WorkspaceRow }>(cr('/workspaces'), { path }, signal),
  removeWorkspace: (id: string, signal?: AbortSignal) => management<{ deleted: boolean }>(cr(`/workspaces/${enc(id)}`), {}, signal, { method: 'DELETE' }),
  status: (id: string, signal?: AbortSignal) => management<WorkspaceRow>(cr(`/workspaces/${enc(id)}/status`), undefined, signal),
  usage: (id: string, signal?: AbortSignal) => management<{ installed: boolean; text: string; error?: string; reason?: string }>(cr(`/workspaces/${enc(id)}/usage`), undefined, signal, { timeoutMs: 60000 }),
  localReview: (id: string, body: { scope: string; base?: string; mode: string; focus?: string; model?: string }, signal?: AbortSignal) =>
    management<{ job: { id: string }; run?: { id: string }; reviewId: string }>(cr(`/workspaces/${enc(id)}/local`), body, signal, { timeoutMs: 30000 }),
  job: (id: string, signal?: AbortSignal) => management<{ job: { id: string; state: string; phase: string; errorCode?: string } }>(`${HUB}/jobs/${enc(id)}`, undefined, signal),
  reviews: (params: { workspaceId?: string; branch?: string; limit?: number } = {}, signal?: AbortSignal) => {
    const query = new URLSearchParams()
    if (params.workspaceId) query.set('workspaceId', params.workspaceId)
    if (params.branch) query.set('branch', params.branch)
    if (params.limit) query.set('limit', String(params.limit))
    return management<{ reviews: ReviewRecord[] }>(cr(`/reviews${query.toString() ? `?${query}` : ''}`), undefined, signal)
  },
  review: (id: string, signal?: AbortSignal) => management<{ review: ReviewRecord }>(cr(`/reviews/${enc(id)}`), undefined, signal),
  ignore: (reviewId: string, findingId: string, ignored: boolean) => management<{ review: ReviewRecord }>(cr(`/reviews/${enc(reviewId)}/ignore`), { findingId, ignored }),
  fixPrompt: (reviewId: string, body: { findingIds?: string[]; includeNits?: boolean; mode?: 'copy' | 'workflow' }) =>
    management<{ prompt: string; findingIds: string[]; truncated?: boolean }>(cr(`/reviews/${enc(reviewId)}/fix-prompt`), body),
  gitlabFixPrompt: (repo: string, iid: number | string, body: { findingIds?: string[]; includeNits?: boolean; mode?: 'copy' | 'workflow' }) =>
    management<{ prompt: string; findingIds: string[]; truncated?: boolean }>(cr('/gitlab/fix-prompt'), { repo, iid, ...body }),
  inbox: (workspaceId?: string, signal?: AbortSignal) => management<{ mrs: any[]; hostConfigured: boolean }>(cr(`/gitlab/inbox${workspaceId ? `?workspaceId=${enc(workspaceId)}` : ''}`), undefined, signal, { timeoutMs: 45000 }),
  mr: (repo: string, iid: number | string, signal?: AbortSignal) => management<{ review: ReviewRecord }>(cr(`/gitlab/mr?repo=${enc(repo)}&iid=${enc(iid)}`), undefined, signal, { timeoutMs: 45000 }),
  diffs: (repo: string, iid: number | string, signal?: AbortSignal) => management<{ rows: { file: string; status: string; diff: string; limited?: boolean }[]; more?: boolean }>(cr(`/gitlab/mr/diffs?repo=${enc(repo)}&iid=${enc(iid)}`), undefined, signal, { timeoutMs: 45000 }),
  thread: (body: { repo: string; iid: number; discussionId: string; action: 'reply' | 'resolve' | 'reopen'; body?: string }, signal?: AbortSignal) =>
    management<{ ok: boolean }>(cr('/gitlab/thread'), body, signal, { timeoutMs: 45000 }),
  commands: (signal?: AbortSignal) => management<{ state: { message?: string; timer?: { note: number; user: number; url: string; iid: number; repo: string; until: number } } }>(cr('/commands'), undefined, signal),
  command: (body: { action: 'pause' | 'resume' | 'cancel'; repo: string; iid: number; url: string; mrUrl?: string; until?: number }, signal?: AbortSignal) =>
    management<{ state: { message?: string; timer?: any } }>(cr('/commands'), body, signal, { timeoutMs: 45000 }),
  tick: (signal?: AbortSignal) => management<{ state: { message?: string; timer?: any } }>(cr('/commands/tick'), {}, signal, { timeoutMs: 45000 }),
}

export function crError(reason: unknown): string {
  const value = reason as { code?: string; message?: string; details?: { reason?: string } }
  const map: Record<string, string> = {
    CODERABBIT_MISSING: '未检测到 CodeRabbit CLI。可切换到 OFM 模型审查，或安装 coderabbit CLI。',
    CLI_SHIM_UNSUPPORTED: '检测到 Windows 批处理垫片（.cmd/.bat），出于安全原因不会通过 shell 执行。请安装原生 CodeRabbit / glab 可执行文件，或改用 OFM 模型审查。',
    CLI_NOT_EXECUTABLE: 'CLI 文件存在但无法执行（可能缺少执行权限或不是可执行程序）。请检查 CodeRabbit / glab 安装后重试。',
    MODEL_RUNTIME_UNAVAILABLE: '模型运行时不可用，无法执行 OFM 模型审查。',
    GITLAB_NOT_CONFIGURED: '尚未配置 GitLab：请设置 GITLAB_HOST 或运行 glab auth login。',
    GLAB_MISSING: '未检测到 glab CLI。',
    INVALID_WORKSPACE_ID: '工作区不存在。',
    NOT_A_GIT_REPOSITORY: '该目录不是 Git 仓库。',
    INVALID_PATH: '路径无效或不存在。',
  }
  const code = value?.details?.reason ?? value?.code
  if (code && map[code]) return map[code]
  if (value?.code === 'LH_TIMEOUT') return '操作超时。'
  return value?.message || '操作失败，请重试。'
}
