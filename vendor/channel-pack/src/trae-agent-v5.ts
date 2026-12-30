/**
 * Trae CN 3.4.44 agent-v5 原生对话通道（`POST /api/agent/v5/generate`）。
 *
 * 协议归因：请求模板、事件格式与 ToolSearch / DeferExecuteTool 工具发现循环
 * 移植自 MIT 许可的 `magpie-community/plugins` 的 `packages/trae`（经 dsh-connect-trae PR #162 整理）。
 * 请求体按官方客户端做法用 AES-256-GCM 封装（`x-request-pin` / `x-requested-at`），
 * 请求头用 3.4.44 / 20261222 的完整 v5 头；缺任一都会收到上游 HTTP 400 code=4001。
 * agent 身份三字段（function / agent_type / agent_id）统一用 `solo_work_lite` 上行：
 * 2026-12 底上游把 `solo_agent` 对话路由整体拉黑（同 token/设备/请求体，
 * solo_agent → 403 U002，solo_work_lite → 200；见 TraeWorkAssistant#325 的消融定案），
 * 且官方客户端 200 响应回显的也是 solo_work_lite。
 *
 * 与 `trae-agent-v3.ts` 一样直接产出 SOLO 命名的 SSE 事件（`output` /
 * `token_usage` / `done`）。失败通过类型化错误向适配器传递，避免暴露上游原文。
 */
import { createCipheriv, randomBytes, randomUUID } from 'node:crypto'
import { LlmError } from '@deepseek-ai/dsh-llm'
import { readWithIdleTimeout } from './sse.js'
import { observeTraePayload } from './trae.js'
import { classifyTraeFields, traeErrorFields, traeEmbeddedClientStatus, type TraeErrorKind } from './trae-errors.js'
import { AgentHistoryIds } from './trae-agent-v3-history.js'
import { TRAE_AGENT_V3_APP_ID, type AgentV3DeviceHints, type AgentV3Identity } from './trae-agent-v3.js'
import { TRAE_AGENT_V5_TEMPLATE_JSON } from './trae-agent-v5-template.js'

export const TRAE_AGENT_V5_PATH = '/api/agent/v5/generate'
export const TRAE_AGENT_V5_DEFAULT_MODEL = 'deepseek-v4.1-flash'
/**
 * 上游对单次输入的 token 硬上限 ≈ 182,000（2026-12-30 二分实测：
 * 177,000 汉字 → prompt_tokens 181,755 通过；178,000 汉字 → 4026）。
 *
 * 本地 `estimateAgentV5Tokens` 只是近似（CJK 0.6/字符、ASCII 0.2/字符），
 * 与上游真实 token 的比值实测 1.71（纯中文）~1.86（混合内容）。
 * 98,000 × 1.86 ≈ 182,280，正好卡在上游硬顶前 —— 这条比值就是余量的来源。
 *
 * 原值 180_000 超出上游真实上限约 68%，长会话必然被拒（表现为
 * 「trae: v5 响应不完整或超出协议限制。」）。
 */
export const TRAE_AGENT_V5_INPUT_TOKEN_BUDGET = 98_000
/**
 * 上游对**整个请求体**的硬上限（2026-12-30 真账号二分实测）：
 * 1,599,442 B 通过，1,608,817 B 回 4026 `no consumed history prefix available for compaction`。
 *
 * 上游按请求体字节判定，而 token 估算与字节数完全脱钩（ASCII 0.2/字符、
 * CJK 0.6/字符），所以仅按 token 裁剪会让中文长会话把请求体推到 2.7 MB → 必挂 4026。
 * 这里留出工具声明、桥接说明和 JSON 转义余量。
 */
export const TRAE_AGENT_V5_MAX_BODY_BYTES = 1_600_000
const TRAE_AGENT_V5_BODY_RESERVE_BYTES = 24_000
const TRAE_AGENT_V5_MAX_DISCOVERY_ROUNDS = 10
const TRAE_AGENT_V5_STALL_MS = 120_000
const TRAE_AGENT_V5_CLIENT_VERSION = '3.4.44'
const TRAE_AGENT_V5_CLIENT_VERSION_CODE = '20261222'
const TRAE_AGENT_V5_DEFAULT_BASE_KEY_HEX = '6195f24ca4d430f8a4833de7db8dac37d148a084e7464a351ffa68585c16b955'
const TOOL_DISCOVERY = new Set(['ToolSearch', 'DeferExecuteTool'])
/**
 * v5 只允许直接调用 ToolSearch / DeferExecuteTool。扁平化的 DSH 历史里若
 * 出现过 bash/read 等直接调用，模型会模仿并调用未声明工具，上游静默丢弃
 * tool_call，只剩思考内容或回复“没有任务”。仅有工具时在结尾附桥接说明。
 */
const V5_BRIDGE_NOTE = '\n\n[System note: This is a flattened transcript of an ongoing IDE session. Continue from the last message. If you need a tool, call ToolSearch first, then call DeferExecuteTool with {"toolName":"<name>","params":{...}}; never call tools such as bash/read/write directly by name. Do not reply with a generic request for a task; continue the user\'s work.]'

/** v5 不认识的旧别名，发过去会直接被拒。 */
const V5_MODEL_ALIAS: Readonly<Record<string, string>> = {
  Doubao_1_6: 'Doubao-Seed-Code',
  'doubao-for-auto': 'Doubao-Seed-Code',
}

export interface AgentV5Tool {
  name: string
  description: string
  parameters: string
}

export interface AgentV5RequestOptions {
  origin: string
  identity: AgentV3Identity
  hints: AgentV3DeviceHints
  fetchImpl: typeof fetch
  stopFetch: typeof fetch
  model: string
  messages: readonly Record<string, unknown>[]
  system?: string | undefined
  tools?: readonly unknown[] | undefined
  reasoningEffort?: unknown
  imageIds?: readonly string[]
  signal?: AbortSignal | undefined
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

/** 从适配器传入的 tools 数组提取真实工具（兼容 OpenAI function 包装）。 */
export function declaredAgentV5Tools(tools: unknown): Map<string, AgentV5Tool> {
  const out = new Map<string, AgentV5Tool>()
  if (!Array.isArray(tools)) return out
  for (const raw of tools) {
    const record = asRecord(raw)
    if (record === undefined) continue
    const fn = asRecord(record['function']) ?? record
    const name = fn['name']
    if (typeof name !== 'string' || !name || name.trim() !== name || TOOL_DISCOVERY.has(name)) continue
    if (out.has(name)) invalidTool()
    const params = fn['parameters']
    out.set(name, {
      name,
      description: String(fn['description'] ?? ''),
      parameters: typeof params === 'string' ? params : JSON.stringify(params ?? { type: 'object', properties: {} }),
    })
  }
  return out
}

function invalidTool(): never {
  throw new LlmError('trae: 无法确认工具声明、调用编号或完整参数。', 'TOOL_ARGUMENTS_INVALID')
}

/** The sole alias is the protocol's client_ prefix. Ambiguity fails closed. */
function resolveDeclared(tools: Map<string, AgentV5Tool>, raw: string): AgentV5Tool | undefined {
  const exact = tools.get(raw)
  const alias = raw.startsWith('client_') ? tools.get(raw.slice(7)) : undefined
  if (exact && alias) invalidTool()
  return exact ?? alias
}

function textOfContent(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return content === undefined || content === null ? '' : String(content)
  const parts: string[] = []
  for (const item of content) {
    if (typeof item === 'string') parts.push(item)
    else {
      const rec = asRecord(item)
      if (rec === undefined) continue
      const t = String(rec['type'] ?? '')
      if (t === 'text' || t === 'input_text' || t === 'output_text' || rec['text'] !== undefined) {
        const value = String(rec['text'] ?? rec['text_content'] ?? '')
        if (value !== '') parts.push(value)
      } else if (rec['image_url'] !== undefined || t === 'image' || t === 'image_url') {
        parts.push('[图片]')
      }
    }
  }
  return parts.join('\n')
}

/** 与 v5 观测到的分词器粗估：CJK ≈ 0.6 token/字符，ASCII ≈ 0.2。 */
function charCost(code: number): number {
  return (code >= 0x2e80 && code <= 0x9fff) || (code >= 0xf900 && code <= 0xfaff)
    || (code >= 0xfe30 && code <= 0xfe4f) || (code >= 0xff00 && code <= 0xffef) ? 0.6 : 0.2
}

export function estimateAgentV5Tokens(text: string): number {
  let n = 0
  for (let i = 0; i < text.length; i += 1) n += charCost(text.charCodeAt(i))
  return Math.ceil(n)
}

function tailWithinBudget(text: string, budget: number): string {
  let at = text.length
  for (let left = budget; at > 0; at -= 1) {
    left -= charCost(text.charCodeAt(at - 1))
    if (left < 0) break
  }
  // Never split a UTF-16 surrogate pair.
  const c = text.charCodeAt(at)
  return text.slice(c >= 0xdc00 && c <= 0xdfff ? at + 1 : at)
}

/** 单个码点的 UTF-8 字节数。 */
function codePointBytes(code: number): number {
  if (code < 0x80) return 1
  if (code < 0x800) return 2
  if (code < 0x10000) return 3
  return 4
}

/**
 * 保留文本**尾部**直到用满字节预算，从头裁掉多余部分。
 * 用于超长单条消息：最新内容在尾部，必须保留。
 */
function tailWithinBytes(text: string, byteBudget: number): string {
  if (byteBudget <= 0) return ''
  if (Buffer.byteLength(text, 'utf8') <= byteBudget) return text
  let bytes = 0
  let start = text.length
  while (start > 0) {
    const code = text.charCodeAt(start - 1)
    let size: number
    let step = 1
    if (code >= 0xdc00 && code <= 0xdfff && start >= 2) {
      const prev = text.charCodeAt(start - 2)
      if (prev >= 0xd800 && prev <= 0xdbff) {
        size = 4
        step = 2
      }
    }
    if (size === undefined) size = codePointBytes(code)
    if (bytes + size > byteBudget) break
    bytes += size
    start -= step
  }
  return text.slice(start)
}

/** 把 OpenAI 形状的消息扁平化为 v5 单条 `user_message` 文本。 */
export function flattenAgentV5Messages(messages: readonly unknown[]): string {
  const system: string[] = []
  const blocks: string[] = []
  const toolNames = new Map<string, string>()
  for (const raw of messages) {
    const m = asRecord(raw)
    if (m === undefined) continue
    for (const call of Array.isArray(m['tool_calls']) ? m['tool_calls'] : []) {
      const c = asRecord(call)
      const fn = asRecord(c?.['function'])
      if (c?.['id'] && fn?.['name']) toolNames.set(String(c['id']), String(fn['name']))
    }
  }
  for (const raw of messages) {
    const m = asRecord(raw)
    if (m === undefined) continue
    const role = String(m['role'] ?? 'user').toLowerCase()
    const text = textOfContent(m['content'])
    if (role === 'system' || role === 'developer') {
      if (text.trim() !== '') system.push(text.trim())
      continue
    }
    if (role === 'user') {
      blocks.push('User: ' + text)
    } else if (role === 'assistant') {
      let line = text.trim() === '' ? 'Assistant:' : 'Assistant: ' + text
      for (const rawCall of Array.isArray(m['tool_calls']) ? m['tool_calls'] : []) {
        const c = asRecord(rawCall)
        const fn = asRecord(c?.['function']) ?? c ?? {}
        const name = String(fn['name'] ?? '').trim()
        const rawArgs = fn['arguments']
        const args = typeof rawArgs === 'string' ? rawArgs : JSON.stringify(rawArgs ?? {})
        line += `\n[Assistant called tool ${name} (call_id=${String(c?.['id'] ?? '')}) with arguments: ${args}]`
      }
      blocks.push(line)
    } else if (role === 'tool' || role === 'function') {
      const id = String(m['tool_call_id'] ?? m['call_id'] ?? '')
      const name = String(m['name'] ?? toolNames.get(id) ?? '')
      blocks.push(`Tool result (call_id=${id}${name !== '' ? ', name=' + name : ''}):\n` + text)
    } else {
      blocks.push(`${role}: ${text}`)
    }
  }
  const prompt = blocks.join('\n\n')
  return system.length > 0 ? `${system.join('\n\n')}\n\n${prompt}` : prompt
}

/**
 * 对齐 PR #162 `fitPromptBudget`：保留 system、首条任务和最新尾部，中间用
 * 占位提示替换；仍超限再截断尾部，避免 v5 因无历史前缀可压缩而回 4026。
 */
export function fitAgentV5Prompt(messages: readonly unknown[], prompt: string, budget: number): string {
  if (estimateAgentV5Tokens(prompt) <= budget) return prompt
  const sys: unknown[] = []
  const rest: unknown[] = []
  for (const m of messages) {
    const role = String(asRecord(m)?.['role'] ?? 'user').toLowerCase()
    if (role === 'system' || role === 'developer') sys.push(m)
    else rest.push(m)
  }
  const cost = (m: unknown): number => estimateAgentV5Tokens(flattenAgentV5Messages([m])) + 10
  const costs = rest.map(cost)
  let left = budget - sys.reduce<number>((n, m) => n + cost(m), 0) - 10
  let keepFirst = rest.length > 1 && costs[0]! <= left / 4
  if (keepFirst) left -= costs[0]!
  let from = rest.length
  while (from > (keepFirst ? 1 : 0) && costs[from - 1]! <= left) left -= costs[--from]!
  if (rest.length > 0 && from === rest.length) from -= 1
  const assemble = (): string => flattenAgentV5Messages([
    ...sys,
    ...(from > (keepFirst ? 1 : 0) ? [{ role: 'system', content: '[Earlier messages were omitted.]' }] : []),
    ...(keepFirst ? [rest[0]] : []),
    ...rest.slice(from),
  ])
  let out = assemble()
  for (let over; (over = estimateAgentV5Tokens(out) - budget) > 0 && (keepFirst || from < rest.length - 1); out = assemble()) {
    if (from === rest.length - 1) keepFirst = false
    while (over > 0 && from < rest.length - 1) over -= costs[from++]!
  }
  if (estimateAgentV5Tokens(out) <= budget) return out
  const sysText = flattenAgentV5Messages(sys)
  const leftForTail = budget - estimateAgentV5Tokens(sysText) - 2
  if (leftForTail < 1) throw new LlmError('trae: system 指令超过 v5 输入预算。', 'INVALID_REQUEST')
  return sysText + tailWithinBudget(flattenAgentV5Messages(rest), leftForTail)
}

/**
 * 按 UTF-8 字节预算裁剪 prompt。上游对整个请求体有约 1.6 MB 硬上限，
 * 按 token 估算裁剪会在中文长会话下超限（4026）。这里保留 system 与最新尾部，
 * 中间历史用占位提示替换，再按字节精确裁尾。
 */
export function fitAgentV5PromptByBytes(
  messages: readonly unknown[],
  prompt: string,
  byteBudget: number,
): string {
  if (Buffer.byteLength(prompt, 'utf8') <= byteBudget) return prompt
  const sys: unknown[] = []
  const rest: unknown[] = []
  for (const m of messages) {
    const role = String(asRecord(m)?.['role'] ?? 'user').toLowerCase()
    if (role === 'system' || role === 'developer') sys.push(m)
    else rest.push(m)
  }
  const sysText = flattenAgentV5Messages(sys)
  const sysBytes = Buffer.byteLength(sysText, 'utf8')
  // Keep the system prompt whole; the conversation tail is what gets trimmed.
  const leftForTail = byteBudget - sysBytes - 2
  if (leftForTail < 1) throw new LlmError('trae: system 指令超过 v5 输入预算。', 'INVALID_REQUEST')
  const omittedMarker = '\n\n[Earlier messages were omitted.]'
  const omittedBytes = Buffer.byteLength(omittedMarker, 'utf8')
  const perMessage = (m: unknown): number => Buffer.byteLength(flattenAgentV5Messages([m]), 'utf8') + 2

  // Walk backwards over the newest turns, keeping the ones that fit whole.
  // `from` is the index of the first kept turn; older turns are dropped.
  let from = rest.length
  let left = leftForTail
  const kept: unknown[] = []
  for (let i = rest.length - 1; i >= 0; i -= 1) {
    const cost = perMessage(rest[i]!)
    if (cost > left) break
    left -= cost
    kept.unshift(rest[i]!)
    from = i
  }
  if (kept.length === 0) {
    // Even the newest turn does not fit: keep a truncated tail of it.
    return sysText + tailWithinBytes(flattenAgentV5Messages(rest), leftForTail)
  }
  const marker = from > 0 ? omittedMarker : ''
  let out = sysText + marker + flattenAgentV5Messages(kept)
  if (Buffer.byteLength(out, 'utf8') <= byteBudget) return out
  // The kept turns alone still exceed the budget (a single huge turn): trim
  // the tail text of the newest turn down to the remaining room.
  const keptText = flattenAgentV5Messages(kept)
  const room = byteBudget - Buffer.byteLength(sysText + marker, 'utf8')
  return sysText + marker + tailWithinBytes(keptText, room)
}

function effortLevel(effort: unknown): string {
  switch (String(effort ?? '').toLowerCase()) {
    case 'max': case 'xhigh': case 'extra_high': return 'extra_high'
    case 'low': case 'light': case 'minimal': return 'light'
    default: return 'high'
  }
}

function normalizeV5Model(model: string): string {
  const raw = model.trim().replace(/^trae-cn\//i, '')
  const cfg = Object.hasOwn(V5_MODEL_ALIAS, raw) ? V5_MODEL_ALIAS[raw]! : raw
  return cfg === '' ? TRAE_AGENT_V5_DEFAULT_MODEL : cfg
}

function beijingClock(now = new Date()): { date: string, stamp: string } {
  const date = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(now)
  const weekday = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Shanghai', weekday: 'long' }).format(now)
  const time = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  }).format(now)
  return { date, stamp: `${date} ${time}, ${weekday}, UTC+8` }
}

/** 构造 v5 请求体（不加密，按明文 JSON 发送）。 */
export function buildAgentV5Body(
  options: Pick<AgentV5RequestOptions, 'identity' | 'model' | 'messages' | 'system' | 'reasoningEffort' | 'imageIds'>,
  tools: Map<string, AgentV5Tool>,
  scale = 1,
): Record<string, unknown> {
  const system = typeof options.system === 'string' ? options.system.trim() : ''
  const rawMessages = system === ''
    ? options.messages
    : [{ role: 'system', content: system }, ...options.messages]
  const umid = randomBytes(12).toString('hex')
  const t = JSON.parse(TRAE_AGENT_V5_TEMPLATE_JSON.replaceAll('PLACEHOLDER_USER_MESSAGE_ID', umid)) as Record<string, any>
  t['turn'] = {
    user_message_id: umid,
    conversation_id: randomBytes(32).toString('hex'),
    agent_run_id: `arun_${randomBytes(10).toString('hex')}`,
  }
  const agent = t['run_context']['agent']
  const model = normalizeV5Model(options.model)
  agent['model_name'] = model
  agent['config_name'] = model
  // solo_agent 对话路由已被上游拉黑：三字段一并降级（仅改 function 仍 403 U002）。
  agent['function'] = 'solo_work_lite'
  agent['agent_type'] = 'solo_work_lite'
  agent['agent_id'] = 'solo_work_lite'
  t['options']['reasoning_effort_level'] = effortLevel(options.reasoningEffort)

  const cap = t['run_context']['capabilities']
  if (tools.size > 0) {
    cap['available_tool_list'] = ['ToolSearch', 'DeferExecuteTool']
    cap['mcp_tool_names'] = { client: [...tools.keys()] }
    cap['mcp_tools'] = [{
      server_name: 'client',
      server_label: null,
      description: null,
      defer_loading_server_name: 'client',
      tools: [...tools.values()].map(fn => ({
        name: fn.name,
        label: null,
        full_label: fn.name,
        description: fn.description,
        input_schema: fn.parameters,
      })),
    }]
  } else {
    cap['available_tool_list'] = []
    cap['mcp_tool_names'] = {}
    cap['mcp_tools'] = []
  }

  const note = tools.size ? V5_BRIDGE_NOTE : ''
  const budget = Math.floor(TRAE_AGENT_V5_INPUT_TOKEN_BUDGET * scale) - 200
    - estimateAgentV5Tokens(JSON.stringify(cap)) - estimateAgentV5Tokens(note)
  if (budget < 1) throw new LlmError('trae: 工具声明超过 v5 输入预算。', 'INVALID_REQUEST')
  // 上游按请求体字节数判定上限（实测 ~1.6 MB），而 token 估算与字节数脱钩。
  // prompt 只在 input.user_message.text_content 出现一次
  // （variables.input / raw_input 的重复拷贝已去掉），所以字节预算可以给到整份。
  const bodyBudget = Math.floor(
    (TRAE_AGENT_V5_MAX_BODY_BYTES - TRAE_AGENT_V5_BODY_RESERVE_BYTES) * scale,
  )
  const promptByteBudget = bodyBudget
  let prompt = fitAgentV5Prompt(rawMessages, flattenAgentV5Messages(rawMessages), budget) + note
  if (Buffer.byteLength(prompt, 'utf8') > promptByteBudget) {
    const headroom = promptByteBudget - Buffer.byteLength(note, 'utf8')
    if (headroom < 1) throw new LlmError('trae: 工具声明超过 v5 输入预算。', 'INVALID_REQUEST')
    prompt = fitAgentV5PromptByBytes(
      rawMessages,
      flattenAgentV5Messages(rawMessages),
      headroom,
    ) + note
  }
  const um = t['input']['user_message']
  um['messages'] = [
    { type: 'text', text_content: prompt },
    ...(options.imageIds ?? []).map(image_id => ({ type: 'image', image_id })),
  ]
  // history_id_list 只用于同轮工具续传（toolContinuation），跨轮始终为空。
  // 上游确实维护跨轮历史（带锚点能把历史拼进上下文、且照样计入 182K 上限），
  // 但累计一越 182K 压缩握手就不收敛（2026-12-31 五轮实测，Issue #1499）。
  // 跨轮带锚点只会更早撞上限，所以跨轮仍不发锚点。
  t['history_id_list'] = []

  const rc = t['run_context']['base_render_context']['render_context']
  const variables = JSON.parse(String(rc['variables'])) as Record<string, unknown>
  const clock = beijingClock()
  // 官方客户端把整段 prompt 又抄进 variables.input 与 variables.raw_input，
  // 于是 prompt 在请求体里出现三次，请求体直接翻三倍。上游只读
  // input.user_message.messages —— 实测把这两份删掉，上游仍正常生成并输出正确结果，
  // 而上游对请求体有约 1.6 MB 硬上限。去掉两份重复拷贝后，可用上下文放大 3 倍：
  // 中文字符约 17.4 万 → 约 52.2 万。
  // 注意必须同时删掉模板里的 PLACEHOLDER_PROMPT 占位值，不能留占位符。
  delete variables['raw_input']
  delete variables['input']
  variables['unique_user_id'] = options.identity.deviceId
  variables['date'] = clock.date
  variables['current_time'] = clock.stamp
  rc['variables'] = JSON.stringify(variables)

  return t
}

function toolSearchResultText(names: unknown, tools: Map<string, AgentV5Tool>): string {
  const list = Array.isArray(names) ? names : [names]
  const items: string[] = []
  const seen = new Set<string>()
  for (const rawName of list) {
    const fn = resolveDeclared(tools, String(rawName ?? ''))
    if (fn === undefined || seen.has(fn.name)) continue
    seen.add(fn.name)
    let pretty = fn.parameters
    try { pretty = JSON.stringify(JSON.parse(fn.parameters), null, 2) } catch { /* keep raw */ }
    items.push(`## ${fn.name}\n${fn.description}\n\nParameters:\n\`\`\`json\n${pretty}\n\`\`\``)
  }
  if (items.length === 0) {
    for (const fn of [...tools.values()].slice(0, 40)) {
      let pretty = fn.parameters
      try { pretty = JSON.stringify(JSON.parse(fn.parameters), null, 2) } catch { /* keep raw */ }
      items.push(`## ${fn.name}\n${fn.description}\n\nParameters:\n\`\`\`json\n${pretty}\n\`\`\``)
    }
  }
  if (items.length === 0) return 'No tools are available to this client.'
  return `Found ${items.length} tool(s). Use DeferExecuteTool to invoke them.\n\n` + items.join('\n\n')
}

const MAX_ARGS_BYTES = 256 * 1024
const MAX_FRAME_BYTES = 1024 * 1024
const MAX_ERROR_BYTES = 64 * 1024
// 上游把整段对话快照塞进单个 event:history 帧（实测 1.05MB+），长会话必然超过 1 MiB 硬上限，
// 而该帧本地只用于提取 history_id，不参与工具协议校验，单独放宽到 8 MiB。
const MAX_HISTORY_FRAME_BYTES = 8 * 1024 * 1024
const isHistoryFrame = (chunk: string) => /(?:^|\n)id:\d+\r?\nevent:history\r?\n/.test(chunk.slice(0, 96))
const frameLimit = (chunk: string) => isHistoryFrame(chunk) ? MAX_HISTORY_FRAME_BYTES : MAX_FRAME_BYTES
const MAX_CALLS = 128

/** Deep-merge for re-issued fragment objects: strings concatenate unless a
 * fragment restates a value in full (prefix rule from magpie PR #162). */
function mergeArgsDeep(dst: Record<string, unknown>, src: Record<string, unknown>): Record<string, unknown> {
  for (const [key, value] of Object.entries(src)) {
    const current = dst[key]
    if (typeof value === 'string') {
      dst[key] = typeof current === 'string' && current !== ''
        ? (value.startsWith(current) ? value : current + value)
        : value
    } else if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      dst[key] = mergeArgsDeep(asRecord(current) ?? {}, value)
    } else {
      dst[key] = value
    }
  }
  return dst
}

/**
 * Reassemble tool arguments. Upstream fragments normally form one JSON text,
 * but long values can be split so that later fragments restate the opening
 * `{"key":` (observed live: `{"command":"pwd && echo \"---` +
 * `{"command":"\" && ls -la"}`). Three passes, mirroring magpie's
 * mergeToolArgs plus a reassembly pass for the restated-key shape:
 * 1. plain concatenation;
 * 2. per-fragment object merge (each fragment is a complete JSON object);
 * 3. fragment-wise splice: every fragment from the second one onward sheds a
 *    leading `{"key":` before its value text, then the tail is closed.
 */
function reassembleToolArguments(pieces: readonly string[]): string | undefined {
  const effective = pieces.filter(piece => piece !== '')
  if (effective.length === 0) return undefined
  const joined = effective.join('')
  if (joined.length <= MAX_ARGS_BYTES) {
    try {
      const whole = asRecord(JSON.parse(joined))
      if (whole !== undefined) return joined
    } catch { /* fall through to merge passes */ }
  }
  if (effective.length === 1) return undefined
  const fragments: Record<string, unknown>[] = []
  for (const piece of effective) {
    if (Buffer.byteLength(piece) > MAX_ARGS_BYTES) return undefined
    let parsed: Record<string, unknown> | undefined
    try { parsed = asRecord(JSON.parse(piece)) } catch { parsed = undefined }
    if (parsed === undefined) return undefined
    fragments.push(parsed)
  }
  let merged: Record<string, unknown> = {}
  for (const fragment of fragments) merged = mergeArgsDeep(merged, fragment)
  return JSON.stringify(merged)
}

function fragmentSpliceJson(pieces: readonly string[]): string | undefined {
  if (pieces.length < 2) return undefined
  // Each later fragment restates the opening `{"key":` plus the value's open
  // quote; its tail carries the value's close quote and the object's `}`.
  const restated = /^\s*\{\s*"(?:\\.|[^"\\])*"\s*:\s*"/
  let joined = pieces[0]!
  for (const piece of pieces.slice(1)) {
    if (!restated.test(piece)) return undefined
    joined += piece.replace(restated, '')
  }
  // Balance defensively only when a middle fragment lacked the close; more
  // closers than openers means a shape this splicer does not model.
  const open = (joined.match(/\{/g) ?? []).length
  const close = (joined.match(/\}/g) ?? []).length
  if (close > open) return undefined
  return joined + '}'.repeat(open - close)
}

// Parse only the reassembled object. JSON.parse accepts duplicate keys, so
// additionally check the original key tokens (including escaped spellings).
// No property assignment or recursive merge of untrusted objects is needed.
function toolArgumentsFromPieces(pieces: readonly string[]): Record<string, unknown> {
  const candidates = [reassembleToolArguments(pieces)]
  const joined = pieces.filter(piece => piece !== '').join('')
  if (Buffer.byteLength(joined) > MAX_ARGS_BYTES) invalidTool()
  const spliced = fragmentSpliceJson(pieces.filter(piece => piece !== ''))
  if (spliced !== undefined && Buffer.byteLength(spliced) <= MAX_ARGS_BYTES) candidates.unshift(spliced)
  for (const candidate of candidates) {
    if (candidate === undefined) continue
    try { return toolArguments(candidate) } catch { /* try the next reassembly */ }
  }
  invalidTool()
}

function toolArguments(json: string): Record<string, unknown> {
  if (Buffer.byteLength(json) > MAX_ARGS_BYTES) invalidTool()
  let value: Record<string, unknown> | undefined
  try { value = asRecord(JSON.parse(json)) } catch { invalidTool() }
  if (!value) invalidTool()
  validateToolKeys(json)
  return value
}

function validateToolKeys(json: string): void {
  const keys: Set<string>[] = []
  for (const match of json.matchAll(/"(?:\\.|[^"\\])*"\s*:?|[{}\[\]]/g)) {
    const token = match[0]
    if (token === '{' || token === '[') {
      if (keys.length >= 32) invalidTool()
      keys.push(new Set())
    } else if (token === '}' || token === ']') {
      keys.pop()
    } else if (token.endsWith(':')) {
      const key: string = JSON.parse(token.slice(0, -1))
      const current = keys.at(-1)!
      if (current.has(key) || key === '__proto__' || key === 'constructor' || key === 'prototype') invalidTool()
      current.add(key)
    }
  }
}

interface Slot {
  id: string
  name: string
  pieces: string[]
  /** A nameless follow-up frame re-declared the call with a complete object. */
  nameConflict?: boolean
}

/** Cheap structural check: a complete JSON object (balanced braces at depth 0
 * outside strings, first non-space char `{`). */
function isCompleteJsonObject(text: string): boolean {
  const start = text.search(/\S/)
  if (start < 0 || text[start] !== '{') return false
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
    } else if (ch === '"') inString = true
    else if (ch === '{' || ch === '[') depth += 1
    else if (ch === '}' || ch === ']') {
      depth -= 1
      if (depth === 0) return text.slice(i + 1).trim() === ''
    }
  }
  return false
}

function oneField(args: Record<string, unknown>, names: string[]): unknown {
  const keys = names.filter(key => Object.hasOwn(args, key))
  if (keys.length !== 1) invalidTool()
  return args[keys[0]!]
}

/** Validate the entire batch before emitting even one executable call. */
function unwrapCalls(slots: Map<string, Slot>, tools: Map<string, AgentV5Tool>) {
  const real: Array<{ index: number; id: string; type: 'function'; function: { name: string; arguments: string } }> = []
  const searches: Array<{ id: string; args: Record<string, unknown> }> = []
  if (!slots.size || !tools.size) invalidTool()
  for (const { id, name, pieces, nameConflict } of slots.values()) {
    if (nameConflict) invalidTool()
    let args = toolArgumentsFromPieces(pieces)
    if (name === 'ToolSearch') {
      searches.push({ id, args })
      continue
    }
    let target: unknown = name
    if (name === 'DeferExecuteTool') {
      target = oneField(args, ['toolName', 'tool_name', 'name'])
      const params = oneField(args, ['params', 'arguments', 'input', 'args'])
      args = typeof params === 'string' ? toolArguments(params) : asRecord(params) ?? invalidTool()
    }
    if (typeof target !== 'string' || TOOL_DISCOVERY.has(target)) invalidTool()
    const declared = resolveDeclared(tools, target) ?? invalidTool()
    real.push({ index: real.length, id, type: 'function',
      function: { name: declared.name, arguments: JSON.stringify(args) } })
  }
  if (searches.length && real.length) invalidTool()
  return { real, searches }
}

function toolContinuation(
  base: Record<string, unknown>, contextId: string, history: AgentHistoryIds,
  searches: Array<{ id: string; args: Record<string, unknown> }>, tools: Map<string, AgentV5Tool>,
) {
  if (!contextId || !history.valid) throw new LlmError('trae: 缺少可用的 v5 工具上下文。', 'STREAM_CUT')
  let bytes = 0
  const results = searches.map(({ id, args }) => {
    const content = toolSearchResultText(args.tool_names ?? args.names ?? args.tool_name ?? args.query ?? [], tools)
    bytes += Buffer.byteLength(content)
    if (bytes > MAX_FRAME_BYTES) invalidTool()
    return { tool_call_id: id, tool_name: 'ToolSearch', status: 'success', content, is_truncated: false }
  })
  return {
    context_id: contextId,
    history_id_list: history.values(),
    input: { tool_results: { results, materials: { goal: { reason: 4 }, session_initial_items: null } } },
    turn_context: base.turn_context,
    options: base.options,
    render_state: base.render_state,
    turn: base.turn,
    biz_context: base.biz_context,
    compaction_capabilities: base.compaction_capabilities,
    output_length_recovery_supported: true,
    trustlayer_context: {},
  }
}

type V5Frame = { event: string; row: Record<string, unknown> }
const malformed = () => new LlmError('trae: v5 响应不完整或超出协议限制。', 'STREAM_CUT')

function parseFrame(part: string, httpError: boolean, terminal = false): V5Frame | undefined {
  if (!part.trim()) return
  let event = ''
  let data = ''
  if (part.trimStart().startsWith('{')) {
    data = part
    event = 'error'
  } else {
    for (const line of part.split(/\r?\n/)) {
      if (line.startsWith('event:')) event = line.slice(6).trim()
      if (line.startsWith('data:')) data += line.slice(5).trimStart()
    }
    if (!data && !event && part.trimStart().startsWith(':')) return
    if (!data && httpError && !terminal) return { event: 'error', row: { message: part } }
  }
  if (!data && !event) return
  // A completed SSE response may share its final chunk with a heartbeat,
  // [DONE] or a partial keepalive. Still read accounting and explicit errors.
  const trailer = terminal && event !== 'token_usage' && event !== 'error' && event !== 'request_completion'
  if ((httpError || event === 'error') && Buffer.byteLength(part) > MAX_ERROR_BYTES) throw malformed()
  let row: Record<string, unknown> | undefined
  try { row = asRecord(JSON.parse(data)) } catch {
    if (trailer) return
    if (event === 'tool_call_delta') invalidTool()
    throw malformed()
  }
  if (!row && trailer) return
  if (!row) throw malformed()
  event ||= String(row.event ?? row.type ?? '')
  if (event === 'tool_call_delta' || event === 'request_completion') validateToolKeys(data)
  return { event, row }
}

/** Drain complete frames already received alongside a terminal (notably usage),
 * then cancel the body immediately, even on a persistent connection. */
async function* readV5Frames(response: Response, signal: AbortSignal): AsyncGenerator<V5Frame> {
  const reader = response.body?.getReader()
  if (!reader) {
    if (response.ok) throw malformed()
    return
  }
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let pending = ''
  let received = 0
  let terminal = false
  const cancel = () => { void reader.cancel().catch(() => {}) }
  signal.addEventListener('abort', cancel, { once: true })
  try {
    const errorBody = !response.ok || /application\/json/i.test(response.headers.get('content-type') ?? '')
    const deadline = Date.now() + 5000
    while (!terminal) {
      const timeout = errorBody || pending.trimStart().startsWith('{') ? deadline - Date.now() : TRAE_AGENT_V5_STALL_MS
      if (timeout <= 0) throw malformed()
      const result = await readWithIdleTimeout(reader, timeout, 'trae-v5', signal).catch(error => {
        if (received > 0) throw error
        throw v5NetworkFailure(error, signal)
      })
      received += result.value?.byteLength ?? 0
      if (errorBody && received > MAX_ERROR_BYTES) throw malformed()
      pending += decoder.decode(result.value, { stream: !result.done })
      const json = pending.trimStart().startsWith('{')
      if (json && Buffer.byteLength(pending) > MAX_ERROR_BYTES) throw malformed()
      if (json) {
        if (!pending.trimEnd().endsWith('}') && !result.done) continue
        let row: Record<string, unknown> | undefined
        try { row = asRecord(JSON.parse(pending)) } catch {
          if (!result.done) continue // A chunk may end at a nested closing brace.
        }
        if (!row) throw malformed()
        yield { event: 'error', row }
        break
      }
      if (result.done) pending += '\n\n'
      let offset = 0
      for (const sep of pending.matchAll(/\r?\n[ \t]*\r?\n/g)) {
        const part = pending.slice(offset, sep.index)
        offset = sep.index! + sep[0].length
        if (Buffer.byteLength(part) > frameLimit(part)) throw malformed()
        const frame = parseFrame(part, !response.ok, terminal)
        if (!frame) continue
        const code = Number(frame.row.code ?? frame.row.Code ?? asRecord(frame.row.data)?.code)
        if (frame.event === 'request_completion' || frame.event === 'error' || frame.row.error
          || asRecord(frame.row.ResponseMetadata)?.Error || (code > 0 && code !== 200)) {
          terminal = true
        }
        yield frame
      }
      pending = pending.slice(offset)
      if (Buffer.byteLength(pending) > frameLimit(pending)) throw malformed()
      if (terminal && pending.trim()) {
        const tail = parseFrame(pending, !response.ok, true)
        if (tail) yield tail
      }
      if (result.done) break
    }
  } finally {
    signal.removeEventListener('abort', cancel)
    cancel()
    reader.releaseLock()
  }
}

/** Carries only classified metadata across the adapter boundary. Raw upstream
 * messages, signed URLs, request headers and credentials never leave this parser. */
export class AgentV5Refusal extends Error {
  constructor(
    readonly status: number,
    readonly code: number | undefined,
    readonly kind: TraeErrorKind,
    readonly retryAfter: string | null,
    readonly action: 'stop' | 'fallback' | 'reduce',
    readonly committed: boolean,
    upstreamMessage = '',
  ) {
    const detail = sanitizeUpstreamMessage(upstreamMessage)
    super('trae: agent-v5 ' + (kind === 'access-rejected' ? 'access_rejected [U002]' : kind)
      + ' (HTTP ' + status + (code === undefined ? '' : ', code=' + code) + ')'
      + (detail === '' ? '' : ': ' + detail))
  }
}

/** Only echo known diagnostic phrases, never arbitrary upstream text (signed URLs, tokens). */
function sanitizeUpstreamMessage(message: unknown): string {
  const raw = String(message ?? '').trim()
  const known = /^(invalid request body|invalid request|invalid envelope|invalid parameter|input too long|context length exceeded)\b/i.exec(raw)?.[1] ?? ''
  if (known !== '') return known
  // 已知拒绝码用固定短语兜底，避免把上游自由文本（可能含 token/签名 URL）透出。
  return /access_rejected|unauth|forbidden/i.test(raw) ? 'access rejected' : ''
}

function refusal(response: Response, row: Record<string, unknown>, committed: boolean, fallbackLocked = false): AgentV5Refusal {
  const fields = traeErrorFields(row)
  const { code, message = '' } = fields
  const nested = asRecord(row.error) ?? asRecord(asRecord(row.ResponseMetadata)?.Error)
  const embedded = Number(nested?.status ?? nested?.status_code ?? row.status_code ?? row.statusCode
    ?? (Number.isInteger(Number(row.status)) ? row.status : undefined) ?? traeEmbeddedClientStatus(message) ?? code)
  const status = ![401, 403, 429].includes(response.status) && Number.isInteger(embedded) && embedded >= 400 && embedded < 600
    ? embedded : response.status
  // v5 另有短码和带诊断链接的拒绝格式，只在该协议内终止，不进入旧通道回退。
  const kind = code === 4011 && /^(?:U002|access_rejected\s+\[U002\](?::.*)?)$/i.test(message.trim())
    && ![413, 444].includes(status) ? 'access-rejected' : classifyTraeFields(status, fields)
  const retry = response.headers.get('retry-after') ?? String(nested?.retry_after ?? row.retry_after ?? row.retryAfter ?? '')
  const retryAfter = /^\d{1,9}$/.test(retry) || (retry.length < 64 && Number.isFinite(Date.parse(retry))) ? retry : null
  let action: AgentV5Refusal['action'] = 'stop'
  // A specific unsupported route or budget error is required. HTTP 401/403,
  // quota, explicit rejection and rate limits always take priority.
  // A v5 refusal usually arrives as an `event:error` frame inside a 200 stream:
  // the HTTP status is 200 while the embedded status carries the real code.
  // Those refusals must be judged on the embedded status, not on `status < 300`
  // — otherwise 4026 (context too large) never reaches the reduce path and the
  // oversized request is replayed byte-for-byte.
  const budgetError = code === 4026
  if (!committed && (status < 300 || budgetError || [400, 404, 405, 422, 501].includes(status) || (status >= 500 && code === 5900000))
    && ['none', 'client', 'not-found', 'server'].includes(kind) && code !== 1001
    && !/access_rejected|unauth|forbidden|invalid.token|quota|rate.limit|permission.denied/i.test(message)) {
    if (budgetError) action = 'reduce'
    // Once the v5 stream has accepted any frame (including ToolSearch
    // discovery), replaying the same turn over agent-v3 would double-charge
    // and re-run side effects. The fallback allowance is spent.
    else if (!fallbackLocked) {
      // 4001 only means "this envelope was rejected" when the status is 400 and
      // the message names the envelope. A 4001 carrying a model/param fault
      // would be replayed verbatim on agent-v3, so it stops here instead.
      const envelopeRejected = response.status === 400 && status === 400 && code === 4001
        && /^(?:invalid request(?: body)?|invalid envelope)$/i.test(message.trim())
      if (envelopeRejected || code === 5900000
        || ([404, 405, 501].includes(status) && (code === undefined || code === status))) action = 'fallback'
    }
  }
  return new AgentV5Refusal(status, code, kind, retryAfter, action, committed, message)
}

const encoder = new TextEncoder()
const eventBytes = (event: string, data: unknown) =>
  encoder.encode('event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n')

const usageKeys = ['prompt_tokens', 'completion_tokens', 'reasoning_tokens', 'cache_read_input_tokens', 'total_tokens'] as const
type Counts = Record<string, number>

/** Each upstream generation reports cumulative values. Send cumulative totals
 * to SOLO immediately so cancellation or a later error still settles the turn. */
function collectV5Usage(row: Record<string, unknown>, tokenEvent: boolean, previous: Counts, current: Counts, mark: () => void) {
  let updated = false
  observeTraePayload(row, tokenEvent, usage => {
    for (const key of usageKeys) {
      const n = Number(usage[key])
      if (Number.isSafeInteger(n) && n > (current[key] ?? 0)) {
        current[key] = n
        updated = true
        mark()
      }
    }
  }, mark)
  if (!updated) return
  const total: Counts = {}
  for (const key of usageKeys) total[key] = (previous[key] ?? 0) + (current[key] ?? 0)
  total.total_tokens = Math.max(total.total_tokens!, total.prompt_tokens! + total.completion_tokens!)
  return total
}

// Only classify failures at the network boundary, never JSON/protocol failures.
// The adapter converts errors after delivered text or usage to STREAM_CUT.
function v5NetworkFailure(error: unknown, signal: AbortSignal) {
  signal.throwIfAborted()
  if (error instanceof LlmError) return error
  if (error instanceof Error && error.name === 'AbortError') return new LlmError('trae: v5 请求已取消。', 'ABORTED')
  const timeout = (error instanceof Error && error.name === 'TimeoutError') || asRecord(error)?.code === 'TIMEOUT'
  return new LlmError('trae: v5 网络传输失败。', timeout ? 'TIMEOUT' : 'TRANSPORT')
}

// An empty reason means an invalid terminal. Defer rejection until trailing
// accounting in the same chunk has been collected.
//
// `compaction_required` is not a malformed terminal: upstream asks the client
// to compact a history prefix and hands back the ids it wants compacted. The
// client answers on the next request by echoing `compact_history_ids`.
// Treating it as an invalid terminal produced the misleading
// "trae: v5 响应不完整或超出协议限制。" and dropped the pending compaction.
function v5FinishReason(frame: Record<string, unknown>, hasCalls: boolean): string {
  const { status, finish_reason: finish, stop_reason: stop } = frame
  if (status === 'compaction_required') return 'compaction_required'
  if (status !== undefined && status !== 'completed') return ''
  if (finish !== undefined && stop !== undefined && finish !== stop) return ''
  if (status === 'completed' && finish === undefined && stop === undefined) return hasCalls ? 'tool_calls' : 'stop'
  const reason = finish ?? stop
  return typeof reason === 'string' ? reason : ''
}

export interface AgentV5SealedBody {
  body: string
  pin: string
  requestedAt: string
}

function agentV5BaseKey(): Buffer {
  const raw = process.env.TRAE_AGENT_V3_BASE_KEY ?? process.env.TRAE_BASE_KEY ?? TRAE_AGENT_V5_DEFAULT_BASE_KEY_HEX
  if (!/^[a-f0-9]{64}$/i.test(raw.trim())) {
    throw new LlmError('trae: agent-v5 请求加密密钥格式无效。', 'INVALID_REQUEST')
  }
  return Buffer.from(raw.trim(), 'hex')
}

/**
 * 官方客户端把明文 JSON 用 AES-256-GCM 封装后放到请求体：
 * key = baseKey XOR salt（salt 前 8 字节），nonce 12 字节，AAD = 秒级 requestedAt，
 * 请求体 = base64(nonce || ciphertext || authTag)。
 * `x-request-pin` 携带 salt 的 hex，`x-requested-at` 携带同一时间戳。
 */
export function sealAgentV5Body(plaintext: string): AgentV5SealedBody {
  const salt = randomBytes(8)
  const nonce = randomBytes(12)
  const requestedAt = String(Math.floor(Date.now() / 1000))
  const key = agentV5BaseKey()
  for (let i = 0; i < 8; i += 1) key[i] = (key[i] ?? 0) ^ (salt[i] ?? 0)
  const cipher = createCipheriv('aes-256-gcm', key, nonce)
  cipher.setAAD(Buffer.from(requestedAt, 'ascii'))
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  return {
    body: Buffer.concat([nonce, ciphertext, cipher.getAuthTag()]).toString('base64'),
    pin: salt.toString('hex'),
    requestedAt,
  }
}

/** Build the full official 3.4.44 / 20261222 header set for one v5 request. */
export function buildAgentV5Headers(
  identity: AgentV3Identity,
  hints: AgentV3DeviceHints,
  sealed: AgentV5SealedBody,
  url: string,
): Record<string, string> {
  const trace = randomBytes(16).toString('hex')
  const span = randomBytes(8).toString('hex')
  const version = TRAE_AGENT_V5_CLIENT_VERSION
  const code = TRAE_AGENT_V5_CLIENT_VERSION_CODE
  return {
    'Authorization': `Cloud-IDE-JWT ${identity.accessToken}`,
    'x-ide-token': identity.accessToken,
    'x-uid': identity.userId,
    'x-app-id': TRAE_AGENT_V3_APP_ID,
    'x-machine-id': identity.machineId,
    'x-device-id': identity.deviceId,
    'x-device-type': hints.deviceType ?? 'windows',
    'x-device-brand': hints.deviceBrand ?? '83DG',
    'x-device-cpu': hints.deviceCpu ?? 'Intel',
    'x-os-version': hints.osVersion ?? 'Windows 11',
    'Content-Type': 'application/json',
    'Accept': '*/*',
    'User-Agent': 'TraeClient/TTNet',
    'app-version': version,
    'package-type': 'stable_cn',
    'x-app-version': version,
    'x-app-version-code': code,
    'x-ide-version': version,
    'x-ide-version-code': code,
    'x-ide-version-type': 'stable',
    'x-user-region': 'CN',
    'x-harness': '1',
    'x-bridge-transport': 'aha',
    'x-agent-host-type': '0',
    'x-lgw-req-sdk-type': '3',
    'x-trae-exec-review-capability': 'exec_review_v1',
    'x-custom-trace-id': trace,
    'traceparent': `00-${trace}-${span}-01`,
    'x-flow-traceparent': `04-${trace}-${span}-01`,
    'x-request-id': `req_${randomUUID()}`,
    'x-trae-request-id': `req_${randomBytes(12).toString('hex')}`,
    'x-lscbd-aid': '787976',
    'x-ss-dp': '787976',
    'x-lscbd-platform': 'windows',
    'x-ahanet-timeout': '86400',
    'referer': url,
    'x-request-pin': sealed.pin,
    'x-requested-at': sealed.requestedAt,
    'x-requested-at-ms': String(Date.now()),
  }
}

/** Tell upstream to cancel the queued generation. Uses the same sealed
 * envelope and full header set as the generate call, but a dedicated fetch so
 * the attempt ledger does not count it as a paid dispatch. */
async function stopV5(options: AgentV5RequestOptions, contextId: string): Promise<void> {
  const url = new URL('/api/agent/v5/stop', options.origin)
  if (url.origin !== options.origin || url.protocol !== 'https:') return
  const sealed = sealAgentV5Body(JSON.stringify({ context_id: contextId, action: 'cancel' }))
  const response = await options.stopFetch(url.href, {
    method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(5000),
    headers: buildAgentV5Headers(options.identity, options.hints, sealed, url.href),
    body: sealed.body,
  })
  await response.body?.cancel()
}

/**
 * 从上游的 request_completion 帧里读出它点名要压缩的历史 id。
 *
 * 上游压缩协议（2026-12-30 真账号实测）：
 *   - 上游以 `{"status":"compaction_required","compact_history_ids":[...]}` 要求压缩；
 *   - 客户端在下一轮请求体顶层回送这些 id，上游完成压缩并继续生成。
 *
 * 但实测还有一条更硬的约束：压缩握手只在「没有未消费锚点」时才收敛。
 * 带跨轮锚点回送一律被拒（compaction_required / 4026）；空锚点回送虽能通过，
 * 却把 prompt_tokens 打回单轮基线、历史丢失（2026-12-31 五轮实测）。
 * 所以跨轮一律不发锚点（官方原始设计），这里只处理同轮内的压缩握手。
 */

/** 从 request_completion 帧里读出上游点名要压缩的历史 id。 */
function compactIdsFromFrame(row: Record<string, unknown>): string[] {
  const raw = row.compact_history_ids
  if (!Array.isArray(raw)) return []
  const out: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const id = item.trim()
    if (id && id.length <= 256 && !out.includes(id)) out.push(id)
  }
  return out
}
interface V5Budget { dispatches: number; reduced: boolean; fallbackLocked?: boolean }

async function* generateV5(options: AgentV5RequestOptions, signal: AbortSignal, budget: V5Budget): AsyncGenerator<Uint8Array> {
  const tools = declaredAgentV5Tools(options.tools)
  let committed = false
  const mark = () => { committed = true }
  // Budget reduction and login renewal both start a fresh conversation,
  // sharing the one reduction allowance and the request-wide dispatch limit.
  for (;;) {
    const base = buildAgentV5Body(options, tools, budget.reduced ? 0.5 : 1)
    let payload = base
    let contextId = ''
    const history = new AgentHistoryIds()
    const seenIds = new Set<string>()
    let previous: Counts = {}
    for (;;) {
      signal.throwIfAborted()
      if (++budget.dispatches > TRAE_AGENT_V5_MAX_DISCOVERY_ROUNDS) throw malformed()
      const url = options.origin + TRAE_AGENT_V5_PATH
      const sealed = sealAgentV5Body(JSON.stringify(payload))
      let response: Response
      try {
        response = await options.fetchImpl(url, {
          method: 'POST', redirect: 'manual', signal,
          headers: buildAgentV5Headers(options.identity, options.hints, sealed, url), body: sealed.body,
        })
      } catch (error) {
        throw v5NetworkFailure(error, signal)
      }
      if (signal.aborted || (response.status >= 300 && response.status < 400)) {
        void response.body?.cancel().catch(() => {})
        signal.throwIfAborted()
        throw new LlmError('trae: 拒绝 v5 重定向。', 'PERMISSION_DENIED', { status: response.status })
      }
      const slots = new Map<string, Slot>()
      let bytes = 0
      let reason: string | undefined
      let rejected: Record<string, unknown> | undefined
      // 上游点名要压缩的历史前缀；命中时带它重发一次，让上游完成压缩。
      let compactIds: string[] = []
      let upstreamSessionId = ''
      const current: Counts = {}
      let aggregate = previous
      // Cancelling the turn must also cancel the queued upstream generation.
      // The stop call is sealed like the generate call and goes through its
      // own fetch so the attempt ledger never counts it as a paid dispatch.
      const stop = () => {
        if (contextId) void stopV5(options, contextId).catch(() => {})
      }
      signal.addEventListener('abort', stop, { once: true })
      try {
        for await (const { event, row } of readV5Frames(response, signal)) {
          signal.throwIfAborted()
          const usage = collectV5Usage(row, event === 'token_usage', previous, current, mark)
          if (usage) {
            aggregate = usage
            yield eventBytes('token_usage', aggregate)
          }
          if (event === 'token_usage' && !row.error && !row.code && !row.ResponseMetadata) continue
          const data = asRecord(row.data)
          const envelope = data && (data.error || data.code || data.Code) ? data : row
          const { code } = traeErrorFields(envelope)
          if (event === 'error' || envelope.error || asRecord(envelope.ResponseMetadata)?.Error || (code && code !== 200)) {
            if (row.delta || row.content || envelope.delta || envelope.content || event === 'tool_call_delta') mark()
            if (!rejected || (refusal(response, rejected, committed).kind !== 'access-rejected'
              && refusal(response, envelope, committed).action === 'stop')) rejected = envelope
            continue
          }
          if (rejected || !response.ok) {
            if (row.delta || event === 'tool_call_delta') mark()
            rejected ??= row
            continue
          }
          // The stream accepted a real frame: the turn is now committed on this
          // channel. Keep that fact across discovery, renewal and budget retries
          // so the same turn is never replayed over agent-v3 (double charge and
          // duplicated side effects). Internal events are not paid output.
          budget.fallbackLocked = true
          if (event === 'request_completion') {
            const next = v5FinishReason(row, slots.size > 0)
            if (next === 'compaction_required') {
              // 上游要求压缩指定历史前缀：记下它点名的 id，带它重发一次。
              compactIds = compactIdsFromFrame(row)
              reason = 'compaction_required'
            } else {
              reason = reason === undefined || reason === next ? next : ''
            }
          }
          if (reason !== undefined) continue
          switch (event) {
            case 'context_config':
              if (typeof row.context_id !== 'string' || !row.context_id || Buffer.byteLength(row.context_id) > 512) throw malformed()
              if (contextId && contextId !== row.context_id) throw malformed()
              contextId = row.context_id
              break
            case 'history':
              history.add(asRecord(row.history)?.history_id ?? asRecord(row.history_data)?.history_id ?? row.history_id)
              if (!history.valid) throw malformed()
              upstreamSessionId = String(asRecord(row.history)?.session_id ?? upstreamSessionId)
              break
            case 'reasoning_delta':
            case 'output_text_delta':
              if (typeof row.delta !== 'string') throw malformed()
              if (row.delta) {
                mark()
                yield eventBytes('output', event === 'reasoning_delta' ? { reasoning_content: row.delta } : { response: row.delta })
              }
              break
            case 'tool_call_delta': {
              const id = row.tool_call_id ?? row.id
              if (typeof id !== 'string' || !id.trim() || id.trim() !== id || id.length > 256 || !tools.size
                || (row.id !== undefined && row.id !== id) || seenIds.has(id)) invalidTool()
              const slot = slots.get(id) ?? { id, name: '', pieces: [] as string[] }
              const name = row.tool_name
              if (name !== undefined && name !== '') {
                if (typeof name !== 'string' || name.length > 256 || (slot.name && slot.name !== name)) invalidTool()
                slot.name = name
                // ToolSearch is internal, read-only discovery. Never replay a
                // real/deferred call even if the server rejects the same round.
                if (name !== 'ToolSearch') mark()
              }
              if (row.arguments_delta !== undefined) {
                if (typeof row.arguments_delta !== 'string') invalidTool()
                bytes += Buffer.byteLength(row.arguments_delta)
                if (bytes > MAX_ARGS_BYTES || slot.pieces.length >= 8192) invalidTool()
                if (row.arguments_delta) {
                  // A nameless follow-up frame carrying a complete JSON object
                  // is a conflicting re-declaration, not a continuation
                  // fragment (real continuations are incomplete JSON text).
                  if (name !== undefined && name === '' && slot.name !== '' && slot.pieces.length > 0
                    && isCompleteJsonObject(row.arguments_delta)) slot.nameConflict = true
                  slot.pieces.push(row.arguments_delta)
                }
              }
              slots.set(id, slot)
              if (slots.size > MAX_CALLS) invalidTool()
              break
            }
          }
        }
      } finally {
        signal.removeEventListener('abort', stop)
      }
      signal.throwIfAborted()
      if (rejected || !response.ok) {
        const failure = refusal(response, rejected ?? {}, committed || slots.size > 0, budget.fallbackLocked)
        if (failure.action === 'reduce' && !budget.reduced) {
          budget.reduced = true
          // 4026 = 上游找不到可续接的已消费前缀。缩本地预算改不了上游快照，是空转；
          // 真正要清的是跨轮锚点 —— 本实现不再跨轮发锚点，故此处只需重发全量。
          break
        }
        throw failure
      }
      if (reason === 'compaction_required') {
        // 上游要求压缩指定历史前缀：带上它点名的 id 原样重发，上游据此完成压缩
        // 并继续生成（实测终帧回到 status=completed）。
        if (compactIds.length === 0) throw malformed()
        payload = { ...payload, compact_history_ids: [...compactIds], compact_prompt_intent: {} }
        continue
      }
      if (!reason) throw malformed()
      if (reason === 'content_filter') throw new LlmError('trae: v5 内容受限。', 'PERMISSION_DENIED')
      if (reason === 'tool_calls') {
        const { real, searches } = unwrapCalls(slots, tools)
        if (searches.length) {
          for (const { id } of searches) seenIds.add(id)
          payload = toolContinuation(base, contextId, history, searches, tools)
          previous = aggregate
          continue
        }
        yield eventBytes('output', { tool_calls: real })
      } else {
        if (slots.size) invalidTool()
        if (reason !== 'stop' && reason !== 'length') throw malformed()
      }
      yield eventBytes('done', { finish_reason: reason })
      return
    }
  }
}

/** Pull one translated event at a time. No discovery requests can run ahead
 * of the consumer (including the reasoning loop guard). */
export async function runAgentV5(options: AgentV5RequestOptions, budget: V5Budget = { dispatches: 0, reduced: false }): Promise<Response> {
  const local = new AbortController()
  const signal = options.signal ? AbortSignal.any([local.signal, options.signal]) : local.signal
  const events = generateV5(options, signal, budget)
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await events.next()
        signal.throwIfAborted()
        if (next.done) controller.close()
        else controller.enqueue(next.value)
      } catch (error) {
        local.abort()
        if (error instanceof AgentV5Refusal || error instanceof LlmError) controller.error(error)
        else controller.error(new LlmError('trae: v5 连接中断。', 'STREAM_CUT'))
      }
    },
    cancel() {
      local.abort()
      void events.return(undefined).catch(() => {})
    },
  }, { highWaterMark: 0 })
  return new Response(stream, { headers: { 'content-type': 'text/event-stream' } })
}
