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
import { randomBytes } from 'node:crypto'
import { LlmError } from '@deepseek-ai/dsh-llm'
import { readWithIdleTimeout } from './sse.js'
import { observeTraePayload } from './trae.js'
import { classifyTraeFields, traeErrorFields, traeEmbeddedClientStatus, type TraeErrorKind } from './trae-errors.js'
import { AgentHistoryIds } from './trae-agent-v3-history.js'
import { buildAgentV3Headers, type AgentV3DeviceHints, type AgentV3Identity } from './trae-agent-v3.js'
import { TRAE_AGENT_V5_TEMPLATE_JSON } from './trae-agent-v5-template.js'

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
/** 客户端应当执行的 execution_target 允许列表（实测只有这两个）。 */
const V5_CLIENT_EXECUTION_TARGETS: ReadonlySet<string> = new Set(['harness', 'cloud'])

// Parse only the reassembled object. JSON.parse accepts duplicate keys, so
// additionally check the original key tokens (including escaped spellings).
// No property assignment or recursive merge of untrusted objects is needed.
/** Deep-merge for re-issued fragment objects: strings concatenate unless a
 * fragment restates a value in full (prefix rule from magpie PR #162). */
function mergeArgsDeep(dst: Record<string, unknown>, src: Record<string, unknown>): Record<string, unknown> {
  for (const [key, value] of Object.entries(src)) {
    // 防御：调用方已 validateToolKeys 校验过每片，这里再拒绝一次特殊键，
    // 并且只读自有属性（不读继承属性，也不能通过赋值写到原型链上）。
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') invalidTool()
    const current = Object.hasOwn(dst, key) ? dst[key] : undefined
    if (typeof value === 'string') {
      dst[key] = typeof current === 'string' && current !== ''
        ? (value.startsWith(current) ? value : current + value)
        : value
    } else if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      const child = typeof current === 'object' && current !== null && !Array.isArray(current)
        ? current as Record<string, unknown>
        : Object.create(null) as Record<string, unknown>
      dst[key] = mergeArgsDeep(child, value)
    } else {
      dst[key] = value
    }
  }
  return dst
}

/**
 * DeferExecuteTool 的参数分片形态 —— 目前唯一有实测依据的「每片都是完整 JSON
 * 对象」的流式续写。
 *
 * 实测形态（2027-01-01，抓包 069/070）：
 *   - 每片顶层键只出现 params / toolName（别名 tool_name、name）；
 *   - params 是对象，叶子都是字符串（命令、描述、工作目录等逐片续写）；
 *   - toolName 在后续某一独立分片里补上（如 {"toolName":"bash"}）。
 *   例：{"params":{"command":"cd /tmp"}}、
 *       {"params":{"command":"/ofm-fix && sed -n '485"}}、
 *       {"params":{"description":"...","workdir":"/tmp"}}、
 *       {"toolName":"bash"}。
 *
 * 其它形状（例如两个 `{"city":"Paris"}` / `{"city":"Rome"}`）不视为续写：
 * 那是两个完整参数对象对同一键给出冲突值，必须 invalidTool。
 */
function isDeferredChunk(value: Record<string, unknown>): boolean {
  const keys = Object.keys(value)
  if (keys.length === 0) return false
  for (const key of keys) {
    if (key !== 'params' && key !== 'toolName' && key !== 'tool_name' && key !== 'name') return false
  }
  if (Object.hasOwn(value, 'params')) {
    const params = value['params']
    if (typeof params !== 'string') {
      const record = asRecord(params)
      if (record === undefined) return false
      for (const leaf of Object.values(record)) {
        if (typeof leaf !== 'string') return false
      }
    }
  }
  for (const key of ['toolName', 'tool_name', 'name']) {
    if (Object.hasOwn(value, key) && typeof value[key] !== 'string') return false
  }
  return true
}

/**
 * Reassemble tool arguments. Upstream fragments normally form one JSON text,
 * but long values can be split so that later fragments restate the opening
 * `{"key":` (observed live: `{"command":"pwd && echo \"---` +
 * `{"command":"\" && ls -la"}`). Three passes, mirroring magpie's
 * mergeToolArgs plus a reassembly pass for the restated-key shape:
 * 1. plain concatenation;
 * 2. per-fragment object merge (each fragment is a complete JSON object), only
 *    for the documented DeferExecuteTool `params` chunk shape;
 * 3. fragment-wise splice: every fragment from the second one onward sheds a
 *    leading `{"key":` before its value text, then the tail is closed.
 */
function reassembleToolArguments(pieces: readonly string[], allowDeferredChunks: boolean): string | undefined {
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
    // 先逐片校验：重复键 / 特殊键（__proto__、constructor、prototype）/ 过深嵌套。
    validateToolKeys(piece)
    fragments.push(parsed)
  }
  // 冲突不静默拼接：只有外层工具是 DeferExecuteTool 且分片是可证明的 params 形态，
  // 才允许「每片完整 JSON 对象」的字符串续写；普通工具按完整对象解析视为冲突。
  if (!allowDeferredChunks || !fragments.every(isDeferredChunk)) return undefined
  let merged: Record<string, unknown> = Object.create(null) as Record<string, unknown>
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
function toolArgumentsFromPieces(pieces: readonly string[], allowDeferredChunks = false): Record<string, unknown> {
  const candidates = [reassembleToolArguments(pieces, allowDeferredChunks)]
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
}

function oneField(args: Record<string, unknown>, names: string[]): unknown {
  const keys = names.filter(key => Object.hasOwn(args, key))
  if (keys.length !== 1) invalidTool()
  return args[keys[0]!]
}

/**
 * 与 {@link oneField} 同形，但“一个都没有”不算协议错误。
 *
 * 上游偶发漏发字段（已实测：DeferExecuteTool 的 39 个 arguments_delta
 * 分片全部只有 `{"params":...}`，零个 `{"toolName":...}`），此时
 * 两个以上同名键仍判非法（真冲突），零个则交给调用方决定是否重试。
 */
function optionalField(args: Record<string, unknown>, names: string[]): unknown {
  const keys = names.filter(key => Object.hasOwn(args, key))
  if (keys.length > 1) invalidTool()
  return keys.length === 1 ? args[keys[0]!] : undefined
}

/**
 * 上游漏发工具名：偶发抖动，重发一笔就能恢复，不应等同于协议非法。
 *
 * 真实抓包（2027-01-01T01-38-41Z）：同一会话前后三笔里，069 / 072 各有
 * 一个 `{"toolName":"bash"}` 分片，却 070 的 39 个分片一个都没有；
 * 上游回的是 `completed / tool_calls`，于是 `oneField` 判空直接整轮失败。
 */
export class AgentV5MissingToolName extends Error {
  constructor() {
    super('trae: 上游工具调用缺少 toolName 字段（偶发，已重试）。')
  }
}

/** Validate the entire batch before emitting even one executable call. */
function unwrapCalls(slots: Map<string, Slot>, tools: Map<string, AgentV5Tool>) {
  const real: Array<{ index: number; id: string; type: 'function'; function: { name: string; arguments: string } }> = []
  const searches: Array<{ id: string; args: Record<string, unknown> }> = []
  if (!slots.size || !tools.size) invalidTool()
  for (const { id, name, pieces } of slots.values()) {
    let args = toolArgumentsFromPieces(pieces, name === 'DeferExecuteTool')
    if (name === 'ToolSearch') {
      searches.push({ id, args })
      continue
    }
    let target: unknown = name
    if (name === 'DeferExecuteTool') {
      target = optionalField(args, ['toolName', 'tool_name', 'name'])
      // 缺失是可重试的上游抖动；真冲突（多个别名同时存在）仍由 optionalField 判非法。
      if (target === undefined) throw new AgentV5MissingToolName()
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
    // work2api `v5DeltaBody` 的每条 tool_result 都带 `output`；缺它时上游对工具
    // 结果的处理不一致（工具轮最常见的报错就是参数/结果不完整）。
    return { tool_call_id: id, tool_name: 'ToolSearch', status: 'success', content, output: content, is_truncated: false }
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
  // 重发屏障：本轮是否已经向调用方交付过可见输出 / 用量。
  // 任何一项为真都不得重发，否则等于把已透明可见的内容和计费再放一遍。
  const dispatchesAtStart = budget.dispatches
  let emittedVisible = false
  let emittedUsage = false
  // Budget reduction and login renewal both start a fresh conversation,
  // sharing the one reduction allowance and the request-wide dispatch limit.
  for (;;) {
    const base = buildAgentV5Body(options, tools, budget.reduced ? 0.5 : 1)
    let payload = base
    let contextId = ''
    // 上游偶发漏发 DeferExecuteTool 的 toolName，本轮最多重发一次。
    let callRetried = false
    const history = new AgentHistoryIds()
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
          emittedUsage = true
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
          case 'history':
            history.add(asRecord(row.history)?.history_id ?? asRecord(row.history_data)?.history_id ?? row.history_id)
            if (!history.valid) throw malformed()
            break
          case 'reasoning_delta':
          case 'output_text_delta':
            if (typeof row.delta !== 'string') throw malformed()
            if (row.delta) {
              mark()
              emittedVisible = true
              yield eventBytes('output', event === 'reasoning_delta' ? { reasoning_content: row.delta } : { response: row.delta })
            }
            break
          case 'tool_call_delta': {
            // 上游服务端自己执行的工具不属于客户端调用，当作客户端调用会让整轮
            // （包括真实的 ToolSearch）被误判成参数不完整。
            //
            // `execution_target` 用**允许列表**判定：只有已观测到、且确实由客户端
            // 执行的取值才处理。实测（2027-01-01，8,890 帧）只有两个值：
            //   harness → DeferExecuteTool（真实工具调用）
            //   cloud   → ToolSearch（本地回 tool_results 带 schema）
            // 其余（server / upstream / 未知 / 缺失）都不是客户端调用。
            if (row['require_local_execution'] === false) break
            const target = row['execution_target']
            if (typeof target !== 'string' || !V5_CLIENT_EXECUTION_TARGETS.has(target)) break
            // 子智能体的工具帧带 `parent_agent_run_id`，本流不消费。
            const parentRun = row['parent_agent_run_id']
            if (typeof parentRun === 'string' && parentRun !== '') break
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
        let unwrapped: ReturnType<typeof unwrapCalls>
        try {
          unwrapped = unwrapCalls(slots, tools)
        } catch (error) {
          // 上游偶尔会把 DeferExecuteTool 的参数切成纯 `{"params":…}` 分片，
          // 一个 `{"toolName":…}` 都不发（实测 39 个分片全缺）。那不是协议
          // 损坏，重发同一笔即可恢复；直接失败等于把上游抖动变成用户的错误。
          // `payload` 未动，所以重发仍带 context_id / history_id_list，上行只有 KB 级。
          if (!(error instanceof AgentV5MissingToolName) || callRetried) throw error
          // 重发屏障：已交付过可见输出 / 用量，或本轮已经发生过其它 dispatch
          // （ToolSearch 续发等副作用），都不再重放，直接报错让调用方决定。
          // 注意不能用 `committed`：tool_call_delta 本身（含正在判定的这个缺名调用）
          // 就会置位它，但它尚未向调用方交付任何东西。
          if (emittedVisible || emittedUsage
            || budget.dispatches !== dispatchesAtStart + 1) throw error
          callRetried = true
          continue
        }
        const { real, searches } = unwrapped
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
        if (error instanceof AgentV5Refusal || error instanceof AgentV5MissingToolName || error instanceof LlmError) controller.error(error)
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
