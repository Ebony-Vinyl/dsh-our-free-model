/**
 * Trae CN 3.4.44 agent-v5 原生对话通道（`POST /api/agent/v5/generate`）。
 *
 * 协议归因：请求模板、事件格式与 ToolSearch / DeferExecuteTool 工具发现循环
 * 移植自 MIT 许可的 `magpie-community/plugins` 的 `packages/trae`（经 dsh-connect-trae PR #162 整理），
 * 并复用本项目 `trae-agent-v3.ts` 的身份头与工具解包约定。请求体以明文 JSON
 * 发送（网关同时接受明文与官方客户端密文；实测 CN 网关明文返回 HTTP 200）。
 *
 * 与 `trae-agent-v3.ts` 一样直接产出 SOLO 命名的 SSE 事件（`output` /
 * `token_usage` / `done`）。失败通过类型化错误向适配器传递，避免暴露上游原文。
 */
import { createHash, randomBytes } from 'node:crypto'
import { LlmError } from '@deepseek-ai/dsh-llm'
import { readWithIdleTimeout } from './sse.js'
import { observeTraePayload } from './trae.js'
import { classifyTraeFields, traeErrorFields, traeEmbeddedClientStatus, type TraeErrorKind } from './trae-errors.js'
import { buildAgentV3Headers, type AgentV3DeviceHints, type AgentV3Identity } from './trae-agent-v3.js'
import { TRAE_AGENT_V5_TEMPLATE_JSON } from './trae-agent-v5-template.js'
import {
  AgentV5History, agentV5MessageDigest, agentV5ToolDigest, planAgentV5Resume,
  publishAgentV5Session, reserveAgentV5Session,
  type AgentV5Resume, type AgentV5Session, type AgentV5StoredCall,
} from './trae-agent-v5-session.js'

const sha256Hex = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex')

export const TRAE_AGENT_V5_PATH = '/api/agent/v5/generate'
export const TRAE_AGENT_V5_DEFAULT_MODEL = 'deepseek-v4.1-flash'
export const TRAE_AGENT_V5_INPUT_TOKEN_BUDGET = 180_000
const TRAE_AGENT_V5_MAX_DISCOVERY_ROUNDS = 10
const TRAE_AGENT_V5_STALL_MS = 120_000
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
  model: string
  messages: readonly Record<string, unknown>[]
  system?: string | undefined
  tools?: readonly unknown[] | undefined
  reasoningEffort?: unknown
  imageIds?: readonly string[]
  /** 跨轮续接键（DSH 会话 + 账号 + 模型）。不给则每次都是全量轮。 */
  resumeKey?: string | undefined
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
  const prompt = fitAgentV5Prompt(rawMessages, flattenAgentV5Messages(rawMessages), budget) + note
  const um = t['input']['user_message']
  um['messages'] = [
    { type: 'text', text_content: prompt },
    ...(options.imageIds ?? []).map(image_id => ({ type: 'image', image_id })),
  ]
  t['history_id_list'] = []

  const rc = t['run_context']['base_render_context']['render_context']
  const variables = JSON.parse(String(rc['variables'])) as Record<string, unknown>
  const clock = beijingClock()
  variables['input'] = prompt
  variables['raw_input'] = prompt
  variables['unique_user_id'] = options.identity.deviceId
  variables['date'] = clock.date
  variables['current_time'] = clock.stamp
  rc['variables'] = JSON.stringify(variables)

  return t
}

/**
 * 续接轮到上游的最小请求体。
 *
 * 真会话抓包（`/root/.dsh/v5-capture` 第 012 笔）只有 1,263 B：一句
 * `user_message` + `context_id` + 12 个锚点。整个 `run_context`（工具声明
 * 81 KB）无需重发——上游把当轮声明绑在 `context_id` 快照上。
 */
function buildAgentV5DeltaBody(
  base: Record<string, unknown>,
  session: AgentV5Session,
  resume: AgentV5Resume,
  imageIds: readonly string[],
): Record<string, unknown> {
  const payload: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(base)) {
    if (key === 'run_context' || key === 'input' || key === 'history_id_list') continue
    payload[key] = value
  }
  payload['turn'] = {
    user_message_id: session.turn.userMessageId,
    conversation_id: session.turn.conversationId,
    agent_run_id: session.turn.agentRunId,
    session_id: session.turn.conversationId,
  }
  payload['context_id'] = session.contextId
  payload['history_id_list'] = [...session.history]
  if (resume.kind === 'tools') {
    payload['input'] = {
      tool_results: {
        results: resume.results,
        materials: { goal: { reason: 4 }, session_initial_items: null },
      },
    }
    return payload
  }
  payload['input'] = {
    user_message: {
      messages: [
        { type: 'text', text_content: resume.text },
        ...imageIds.map(image_id => ({ type: 'image', image_id })),
      ],
    },
  }
  return payload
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
const MAX_CALLS = 128

// Parse only the reassembled object. JSON.parse accepts duplicate keys, so
// additionally check the original key tokens (including escaped spellings).
// No property assignment or recursive merge of untrusted objects is needed.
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
  for (const { id, name, pieces } of slots.values()) {
    let args = toolArguments(pieces.join(''))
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
  base: Record<string, unknown>, contextId: string, history: AgentV5History,
  searches: Array<{ id: string; args: Record<string, unknown> }>, tools: Map<string, AgentV5Tool>,
) {
  // 同轮续接只要求 context_id：上游在 ToolSearch 那一轮不一定先发 history 帧。
  if (!contextId) throw new LlmError('trae: 缺少可用的 v5 工具上下文。', 'STREAM_CUT')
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
        if (Buffer.byteLength(part) > MAX_FRAME_BYTES) throw malformed()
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
      if (Buffer.byteLength(pending) > MAX_FRAME_BYTES) throw malformed()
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
  ) {
    super('trae: agent-v5 ' + (kind === 'access-rejected' ? 'access_rejected [U002]' : kind)
      + ' (HTTP ' + status + (code === undefined ? '' : ', code=' + code) + ')')
  }
}

function refusal(response: Response, row: Record<string, unknown>, committed: boolean): AgentV5Refusal {
  const fields = traeErrorFields(row)
  const { code, message = '' } = fields
  const nested = asRecord(row.error) ?? asRecord(asRecord(row.ResponseMetadata)?.Error)
  const embedded = Number(nested?.status ?? nested?.status_code ?? row.status_code ?? row.statusCode
    ?? (Number.isInteger(Number(row.status)) ? row.status : undefined) ?? traeEmbeddedClientStatus(message) ?? code)
  const status = ![401, 403, 429].includes(response.status) && Number.isInteger(embedded) && embedded >= 400 && embedded < 600
    ? embedded : response.status
  const kind = classifyTraeFields(status, fields)
  const retry = response.headers.get('retry-after') ?? String(nested?.retry_after ?? row.retry_after ?? row.retryAfter ?? '')
  const retryAfter = /^\d{1,9}$/.test(retry) || (retry.length < 64 && Number.isFinite(Date.parse(retry))) ? retry : null
  let action: AgentV5Refusal['action'] = 'stop'
  // A specific unsupported route or budget error is required. HTTP 401/403,
  // quota, explicit rejection and rate limits always take priority.
  if (!committed && (status < 300 || [400, 404, 405, 422, 501].includes(status) || (status >= 500 && code === 5900000))
    && ['none', 'client', 'not-found', 'server'].includes(kind) && code !== 1001
    && !/access_rejected|unauth|forbidden|invalid.token|quota|rate.limit|permission.denied/i.test(message)) {
    if (code === 4026) action = 'reduce'
    else if (code === 5900000 || ([404, 405, 501].includes(status) && (code === undefined || code === status))) action = 'fallback'
  }
  return new AgentV5Refusal(status, code, kind, retryAfter, action, committed)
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
function v5FinishReason(frame: Record<string, unknown>, hasCalls: boolean): string {
  const { status, finish_reason: finish, stop_reason: stop } = frame
  if (status !== undefined && status !== 'completed') return ''
  if (finish !== undefined && stop !== undefined && finish !== stop) return ''
  if (status === 'completed' && finish === undefined && stop === undefined) return hasCalls ? 'tool_calls' : 'stop'
  const reason = finish ?? stop
  return typeof reason === 'string' ? reason : ''
}

interface V5Budget { dispatches: number; reduced: boolean }

async function* generateV5(options: AgentV5RequestOptions, signal: AbortSignal, budget: V5Budget): AsyncGenerator<Uint8Array> {
  const tools = declaredAgentV5Tools(options.tools)
  let committed = false
  const mark = () => { committed = true }
  // 跨轮续接：先占位拿到上一轮会话（占位即消费，并发分支互不打架）。
  const toolDigest = agentV5ToolDigest(tools)
  const reservation = reserveAgentV5Session(options.resumeKey)
  const planned = planAgentV5Resume(reservation?.previous, options.messages, toolDigest)
  const session = planned === undefined ? undefined : reservation?.previous
  const resumeInput = planned?.resume
  const priorHistory = session?.history ?? []
  /** 本轮发出过的真实调用：call id → 身份，供下一轮比对 tool 消息。 */
  const issued = new Map<string, AgentV5StoredCall>()
  /** 本轮是否动过 history 列表（新增）。 */
  let historyUpdated = false
  // Budget reduction and login renewal both start a fresh conversation,
  // sharing the one reduction allowance and the request-wide dispatch limit.
  for (;;) {
    const base = buildAgentV5Body(options, tools, budget.reduced ? 0.5 : 1)
    // 降级重发必须换全新 conversation：4026 意味着上游对上一轮快照已无法续接。
    const resumingNow = session !== undefined && resumeInput !== undefined && !budget.reduced
    let payload = resumingNow
      ? buildAgentV5DeltaBody(base, session, resumeInput, options.imageIds ?? [])
      : base
    let contextId = resumingNow && session !== undefined ? session.contextId : ''
    /** 本轮实际发给客户端的 assistant 正文（用于发布 `reply` 摘要）。 */
    let assistantText = ''
    // 跨轮会话里 AgentV5History 是权威历史（4096 条 / 256 KiB，支持 replace）；
    // 续接轮先把上一轮已确认的 history 带进来，同轮 toolContinuation 才不丢前缀。
    const history = new AgentV5History()
    if (resumingNow && session !== undefined) for (const id of session.history) history.add(id)
    const seenIds = new Set<string>()
    let previous: Counts = {}
    for (;;) {
      signal.throwIfAborted()
      if (++budget.dispatches > TRAE_AGENT_V5_MAX_DISCOVERY_ROUNDS) throw malformed()
      const body = JSON.stringify(payload)
      let response: Response
      try {
        response = await options.fetchImpl(options.origin + TRAE_AGENT_V5_PATH, {
          method: 'POST', redirect: 'manual', signal,
          headers: buildAgentV3Headers(options.identity, options.hints), body,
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
      const current: Counts = {}
      let aggregate = previous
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
        if (event === 'request_completion') {
          const next = v5FinishReason(row, slots.size > 0)
          reason = reason === undefined || reason === next ? next : ''
        }
        if (reason !== undefined) continue
        switch (event) {
          case 'context_config':
            if (typeof row.context_id !== 'string' || !row.context_id || Buffer.byteLength(row.context_id) > 512) throw malformed()
            if (contextId && contextId !== row.context_id) throw malformed()
            contextId = row.context_id
            break
          case 'history': {
            // 上游会发 `replaces_history_ids` 把之前的历史前缀作废（压缩后）。
            // 不裁剪就会把已作废的 id 继续回送，下一轮直接 5100013 / 4026。
            const frame = asRecord(row.history) ?? asRecord(row.history_data)
            const before = history.size
            const dropped = history.replace(frame?.['replaces_history_ids'] ?? row['replaces_history_ids'])
            const added = history.add(frame?.['history_id'] ?? row['history_id'])
            if (added === 'invalid') throw malformed()
            if (dropped || history.size !== before) historyUpdated = true
            break
          }
          case 'reasoning_delta':
          case 'output_text_delta':
            if (typeof row.delta !== 'string') throw malformed()
            if (row.delta) {
              mark()
              if (event === 'output_text_delta') assistantText += row.delta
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
              if (row.arguments_delta) slot.pieces.push(row.arguments_delta)
            }
            slots.set(id, slot)
            if (slots.size > MAX_CALLS) invalidTool()
            break
          }
        }
      }
      signal.throwIfAborted()
      if (rejected || !response.ok) {
        const failure = refusal(response, rejected ?? {}, committed || slots.size > 0)
        if (failure.action === 'reduce' && !budget.reduced) {
          budget.reduced = true
          break
        }
        throw failure
      }
      if (!reason) throw malformed()
      if (reason === 'content_filter') throw new LlmError('trae: v5 内容受限。', 'PERMISSION_DENIED')
      if (reason === 'tool_calls') {
        const { real, searches } = unwrapCalls(slots, tools)
        if (searches.length) {
          for (const { id } of searches) seenIds.add(id)
          // 本轮请求的 turn 必须沿用：续接轮 delta payload 的 turn 来自上一轮
          // 三元组，而 toolContinuation 默认写 base.turn（新生成的随机 turn），
          // 会让上游判 context scope 对不上。
          const requestTurn = payload['turn']
          payload = toolContinuation(base, contextId, history, searches, tools)
          if (requestTurn !== undefined) payload['turn'] = requestTurn
          previous = aggregate
          continue
        }
        yield eventBytes('output', { tool_calls: real })
        for (const call of real) {
          issued.set(call.id, {
            wire: slots.get(call.id)?.name ?? call.function.name,
            name: call.function.name,
            args: sha256Hex(call.function.arguments),
          })
        }
      } else {
        if (slots.size) invalidTool()
        if (reason !== 'stop' && reason !== 'length') throw malformed()
      }
      // 发布本轮续接状态：对齐 work2api `finishV5Session` 的判定形状。
      if (options.resumeKey !== undefined && contextId !== '') {
        // `/turn` 在请求体里是 snake_case（buildAgentV5Body 写 user_message_id 等），
        // 而会话对象里是 camelCase。这里从本轮实际发出的 payload 读，两种形态都覆盖：
        // 首轮 base 的 turn 是 snake_case，续接轮 delta payload 的 turn 也是 snake_case。
        // 旧实现把 snake_case 对象断言成 camelCase 读，结果首轮字段全空、永不发布。
        const turn = asRecord(payload['turn'])
        const userMessageId = typeof turn?.['user_message_id'] === 'string' ? turn['user_message_id'] : ''
        const conversationId = typeof turn?.['conversation_id'] === 'string' ? turn['conversation_id'] : ''
        const agentRunId = typeof turn?.['agent_run_id'] === 'string' ? turn['agent_run_id'] : ''
        // history 已含续接轮前缀（resume 时 seeded），并按 replaces_history_ids 裁过；
        // 直接以它为准，不能再把 priorHistory 并回去（那会把已作废的 id 带回来）。
        const merged = history.values()
        if (merged.length > 0 && conversationId !== '' && userMessageId !== '' && agentRunId !== '') {
          publishAgentV5Session(options.resumeKey, {
            updatedAt: Date.now(),
            contextId,
            history: merged,
            turn: { userMessageId, conversationId, agentRunId },
            count: options.messages.length,
            prefix: agentV5MessageDigest(options.messages),
            tools: toolDigest,
            calls: new Map(issued),
            reply: sha256Hex(assistantText),
          }, {
            completed: !signal.aborted,
            historyUpdated: historyUpdated || merged.length > priorHistory.length,
            token: reservation?.token,
          })
        }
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
