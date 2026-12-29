/**
 * Trae CN 3.4.44 agent-v5 原生对话通道（`POST /api/agent/v5/generate`）。
 *
 * 协议归因：请求模板、事件格式与 ToolSearch / DeferExecuteTool 工具发现循环
 * 移植自 MIT 许可的 `@magpie-community/opencode-trae-auth`（经 PR #162 整理），
 * 并复用本项目 `trae-agent-v3.ts` 的身份头与工具解包约定。请求体以明文 JSON
 * 发送（网关同时接受明文与官方客户端密文；实测 CN 网关明文返回 HTTP 200）。
 *
 * 与 `trae-agent-v3.ts` 一样直接产出 SOLO 命名的 SSE 事件（`output` /
 * `token_usage` / `done` / `error`），因此 `TraeAdapter.consumeSse` 无需改动。
 */
import { randomBytes } from 'node:crypto'
import { buildAgentV3Headers, type AgentV3DeviceHints, type AgentV3Identity } from './trae-agent-v3.js'
import { TRAE_AGENT_V5_TEMPLATE_JSON } from './trae-agent-v5-template.js'

export const TRAE_AGENT_V5_PATH = '/api/agent/v5/generate'
export const TRAE_AGENT_V5_DEFAULT_MODEL = 'deepseek-v4.1-flash'
export const TRAE_AGENT_V5_INPUT_TOKEN_BUDGET = 180_000
const TRAE_AGENT_V5_MIN_BUDGET = 4_000
const TRAE_AGENT_V5_MAX_DISCOVERY_ROUNDS = 10
const TRAE_AGENT_V5_STALL_MS = 120_000
const TOOL_DISCOVERY = new Set(['ToolSearch', 'DeferExecuteTool'])
/**
 * v5 只允许直接调用 ToolSearch / DeferExecuteTool。扁平化的 DSH 历史里若
 * 出现过 bash/read 等直接调用，模型会模仿并调用未声明工具，上游静默丢弃
 * tool_call，只剩思考内容或回复“没有任务”。结尾固定附桥接说明。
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
  logger?: { warn?: (message: string) => void } | undefined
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
    const name = String(fn['name'] ?? '').trim()
    if (name === '' || out.has(name)) continue
    const params = fn['parameters']
    out.set(name, {
      name,
      description: String(fn['description'] ?? ''),
      parameters: typeof params === 'string' ? params : JSON.stringify(params ?? { type: 'object', properties: {} }),
    })
  }
  return out
}

const normName = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, '')

function resolveDeclared(tools: Map<string, AgentV5Tool>, raw: string, loose = false): AgentV5Tool | undefined {
  const key = raw.trim()
  if (key === '') return undefined
  const hit = tools.get(key) ?? [...tools.values()].find(t => t.name.toLowerCase() === key.toLowerCase())
  if (hit !== undefined) return hit
  if (loose) {
    const n = normName(key)
    if (n.length >= 2) {
      const near = [...tools.values()].filter(t => {
        const xn = normName(t.name)
        return xn.includes(n) || n.includes(xn)
      })
      if (near.length === 1) return near[0]
    }
  }
  return undefined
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
  if (estimateAgentV5Tokens(prompt) <= budget || messages.length <= 1) {
    return estimateAgentV5Tokens(prompt) <= budget ? prompt : tailWithinBudget(prompt, budget)
  }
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
  const sysTokens = estimateAgentV5Tokens(sysText)
  if (sysText !== '' && sysTokens <= budget / 2) {
    return `${sysText}\n\n${tailWithinBudget(out, budget - sysTokens - 20)}`
  }
  return tailWithinBudget(out, budget)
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
  const cfg = V5_MODEL_ALIAS[raw] ?? raw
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
  let toolChars = 0
  for (const fn of tools.values()) toolChars += fn.name.length + fn.description.length + fn.parameters.length
  let budget = TRAE_AGENT_V5_INPUT_TOKEN_BUDGET - Math.ceil(toolChars * 0.35) - 200
  if (scale !== 1) budget = Math.round(Math.max(budget, TRAE_AGENT_V5_MIN_BUDGET) * scale)
  budget = Math.max(budget, TRAE_AGENT_V5_MIN_BUDGET)
  const noteTokens = estimateAgentV5Tokens(V5_BRIDGE_NOTE)
  const fitBudget = budget > noteTokens + 1000 ? budget - noteTokens : budget
  const prompt = fitAgentV5Prompt(rawMessages, flattenAgentV5Messages(rawMessages), fitBudget) + V5_BRIDGE_NOTE

  const t = JSON.parse(TRAE_AGENT_V5_TEMPLATE_JSON) as Record<string, any>
  const umid = randomBytes(12).toString('hex')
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
  return t
}

function toolSearchResultText(names: unknown, tools: Map<string, AgentV5Tool>): string {
  const list = Array.isArray(names) ? names : [names]
  const items: string[] = []
  const seen = new Set<string>()
  for (const rawName of list) {
    const fn = resolveDeclared(tools, String(rawName ?? ''), true)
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

function mergeDeep(dst: Record<string, unknown>, src: Record<string, unknown>): Record<string, unknown> {
  for (const [k, v] of Object.entries(src)) {
    const cur = dst[k]
    if (typeof v === 'string') dst[k] = typeof cur === 'string' && cur !== '' ? (v.startsWith(cur) ? v : cur + v) : v
    else if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
      dst[k] = mergeDeep(cur !== null && typeof cur === 'object' && !Array.isArray(cur) ? cur as Record<string, unknown> : {}, v as Record<string, unknown>)
    } else dst[k] = v
  }
  return dst
}

function mergeToolArgs(pieces: readonly string[]): Record<string, unknown> {
  try {
    const whole = JSON.parse(pieces.join('')) as unknown
    if (whole !== null && typeof whole === 'object' && !Array.isArray(whole)) return whole as Record<string, unknown>
  } catch { /* streamed fragments */ }
  let out: Record<string, unknown> = {}
  for (const p of pieces) {
    try {
      const o = JSON.parse(p) as unknown
      if (o !== null && typeof o === 'object' && !Array.isArray(o)) out = mergeDeep(out, o as Record<string, unknown>)
    } catch { /* partial fragment */ }
  }
  return out
}

interface ParsedCall {
  id: string
  name: string
  args: Record<string, unknown>
}

function unwrapCalls(
  parsed: readonly ParsedCall[],
  tools: Map<string, AgentV5Tool>,
): { real: Array<{ index: number, id: string, type: 'function', function: { name: string, arguments: string } }>, searches: ParsedCall[] } {
  const realCalls: Array<{ index: number, id: string, type: 'function', function: { name: string, arguments: string } }> = []
  const searches: ParsedCall[] = []
  for (const c of parsed) {
    if (c.name === 'ToolSearch') {
      searches.push(c)
      continue
    }
    if (c.name === 'DeferExecuteTool') {
      const tn = String(c.args['toolName'] ?? c.args['tool_name'] ?? c.args['name'] ?? '').trim()
      let params: unknown = c.args['params'] ?? c.args['arguments'] ?? c.args['input'] ?? c.args['args'] ?? {}
      if (typeof params === 'string') {
        try { params = JSON.parse(params) as unknown } catch { params = { input: params } }
      }
      const declared = resolveDeclared(tools, tn)
      const resolvedName = declared?.name ?? tn.replace(/^client_/, '')
      if (resolvedName === '' || TOOL_DISCOVERY.has(resolvedName)) continue
      const resolvedArgs = params !== null && typeof params === 'object' && !Array.isArray(params)
        ? params as Record<string, unknown>
        : {}
      realCalls.push({
        index: realCalls.length,
        id: c.id || `call_${randomBytes(8).toString('hex')}`,
        type: 'function',
        function: { name: resolvedName, arguments: JSON.stringify(resolvedArgs) },
      })
      continue
    }
    const declared = resolveDeclared(tools, c.name)
    const resolvedName = declared?.name ?? (c.name.startsWith('client_') ? c.name.slice(7) : c.name)
    realCalls.push({
      index: realCalls.length,
      id: c.id || `call_${randomBytes(8).toString('hex')}`,
      type: 'function',
      function: { name: resolvedName, arguments: JSON.stringify(c.args) },
    })
  }
  return { real: realCalls, searches }
}

function shouldFallbackV5(status: number, body: string): boolean {
  if (status === 429 || /4011|access_rejected/i.test(body)) return false
  if (status === 400 || status === 404 || status >= 500 || status === 401 || status === 403) return true
  return /"code"\s*:\s*"?5900000"?|5900000/.test(body)
}

function usageNumber(row: Record<string, unknown>, keys: readonly string[]): number {
  for (const key of keys) {
    const value = Number(row[key])
    if (Number.isFinite(value) && value > 0) return value
  }
  return 0
}

interface V5StreamContext {
  url: string
  identity: AgentV3Identity
  hints: AgentV3DeviceHints
  tools: Map<string, AgentV5Tool>
  baseTurn: Record<string, any>
  signal: AbortSignal | undefined
  fetchImpl: typeof fetch
  modelLabel: string
  logger?: { warn?: (message: string) => void } | undefined
  retrySmallerBudget?: (() => Promise<Response | undefined>) | undefined
}

function errorCodeOf(value: unknown): number | string | undefined {
  if (typeof value === 'number' || typeof value === 'string') return value
  return undefined
}

function parseErrorCode(text: string): number | string | undefined {
  try {
    const row = asRecord(JSON.parse(text))
    if (row !== undefined) return errorCodeOf(row['code'])
  } catch { /* non-json */ }
  return undefined
}

/**
 * 把 v5 响应流（含内部 ToolSearch 续轮）转成本项目消费的 SOLO 命名 SSE。
 */
function translateV5Response(initial: Response, context: V5StreamContext): Response {
  const encoder = new TextEncoder()
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let closed = false
      let emittedVisible = false
      const emit = (event: string, data: unknown): void => {
        if (closed) return
        if (event === 'output') emittedVisible = true
        try {
          controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`))
        } catch { closed = true }
      }
      const emitError = (message: string, code?: unknown): void => {
        const normalized = errorCodeOf(code)
        emit('error', { ...(normalized === undefined ? {} : { code: normalized }), message })
      }

      try {
        let resp = initial
        let ctxId = ''
        const historyIds: string[] = []
        let aggUsage: Record<string, number> | undefined
        const addUsage = (u: Record<string, unknown>): void => {
          const prompt = usageNumber(u, ['prompt_tokens', 'input_tokens', 'promptTokens', 'inputTokens'])
          const completion = usageNumber(u, ['completion_tokens', 'output_tokens', 'completionTokens', 'outputTokens'])
          const reasoning = usageNumber(u, ['reasoning_tokens', 'reasoningTokens'])
          if (aggUsage === undefined) {
            aggUsage = { prompt_tokens: prompt, completion_tokens: completion, reasoning_tokens: reasoning }
          } else {
            aggUsage['completion_tokens']! += completion
            aggUsage['reasoning_tokens']! += reasoning
            aggUsage['prompt_tokens'] = Math.max(aggUsage['prompt_tokens']!, prompt)
          }
          aggUsage['total_tokens'] = aggUsage['prompt_tokens']! + aggUsage['completion_tokens']!
        }

        for (let round = 0; round < TRAE_AGENT_V5_MAX_DISCOVERY_ROUNDS; round += 1) {
          const reader = resp.body?.getReader()
          if (reader === undefined) {
            emitError('Trae v5 returned an empty stream body')
            closed = true
            controller.close()
            return
          }
          const decoder = new TextDecoder()
          let buf = ''
          let eventName = ''
          let dataLines: string[] = []
          const slots = new Map<string, { id: string, name: string, pieces: string[] }>()
          let finishReason = ''
          let streamErr: { code?: unknown, message: string } | undefined
          let lastProgress = Date.now()
          let stalled = false

          const handleFrame = (): void => {
            if (dataLines.length === 0) { eventName = ''; return }
            const raw = dataLines.join('\n')
            dataLines = []
            let d: Record<string, unknown> = {}
            try {
              const parsed = JSON.parse(raw) as unknown
              if (asRecord(parsed) !== undefined) d = parsed as Record<string, unknown>
            } catch { eventName = ''; return }
            const ev = eventName || String(d['event'] ?? d['type'] ?? '')
            eventName = ''
            lastProgress = Date.now()
            if (ev === 'error') {
              streamErr = { code: d['code'], message: String(d['message'] ?? d['msg'] ?? 'Trae v5 returned an error') }
            } else if (ev === 'context_config') {
              if (ctxId === '' && d['context_id']) ctxId = String(d['context_id'])
            } else if (ev === 'history') {
              const hid = asRecord(d['history'])?.['history_id']
              if (hid !== undefined && !historyIds.includes(String(hid))) historyIds.push(String(hid))
            } else if (ev === 'reasoning_delta') {
              const delta = String(d['delta'] ?? '')
              if (delta !== '') emit('output', { reasoning_content: delta })
            } else if (ev === 'output_text_delta') {
              const delta = String(d['delta'] ?? '')
              if (delta !== '') emit('output', { response: delta })
            } else if (ev === 'tool_call_delta') {
              const id = String(d['tool_call_id'] ?? d['id'] ?? '')
              const slot = slots.get(id) ?? { id, name: '', pieces: [] as string[] }
              slots.set(id, slot)
              if (d['tool_name']) slot.name = String(d['tool_name'])
              if (typeof d['arguments_delta'] === 'string') slot.pieces.push(d['arguments_delta'])
            } else if (ev === 'token_usage') {
              addUsage(d)
            } else if (ev === 'request_completion') {
              const status = String(d['status'] ?? 'completed')
              finishReason = String(d['finish_reason'] ?? d['stop_reason'] ?? (status === 'completed' ? 'stop' : ''))
            }
          }

          try {
            for (;;) {
              let timer: ReturnType<typeof setTimeout> | undefined
              const next = await Promise.race([
                reader.read(),
                new Promise<never>((_, reject) => {
                  timer = setTimeout(() => reject(new Error('v5-idle-timeout')), Math.max(1_000, TRAE_AGENT_V5_STALL_MS - (Date.now() - lastProgress)))
                }),
              ]).finally(() => { if (timer !== undefined) clearTimeout(timer) }).catch((error: unknown) => {
                if (error instanceof Error && error.message === 'v5-idle-timeout') return { done: true as const, value: undefined }
                throw error
              })
              if (next.done) { stalled = finishReason === '' && streamErr === undefined; break }
              buf += decoder.decode(next.value, { stream: true })
              let idx = buf.indexOf('\n')
              while (idx >= 0) {
                const line = buf.slice(0, idx).replace(/\r$/, '')
                buf = buf.slice(idx + 1)
                idx = buf.indexOf('\n')
                if (line === '') handleFrame()
                else if (!line.startsWith(':')) {
                  if (line.startsWith('event:')) eventName = line.slice(6).trim()
                  else if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''))
                }
              }
              if (streamErr !== undefined) break
            }
            if (buf !== '') {
              const line = buf.replace(/\r$/, '')
              buf = ''
              if (line === '') handleFrame()
              else if (!line.startsWith(':')) {
                if (line.startsWith('event:')) eventName = line.slice(6).trim()
                else if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''))
              }
            }
            if (!stalled) handleFrame()
          } finally {
            try { await reader.cancel() } catch { /* already closed */ }
          }

          if (streamErr !== undefined) {
            const is4026 = String(streamErr.code ?? '') === '4026'
            if (is4026 && !emittedVisible && context.retrySmallerBudget !== undefined) {
              const retryFn = context.retrySmallerBudget
              context.retrySmallerBudget = undefined
              const retried = await retryFn()
              if (retried !== undefined && retried.ok) {
                resp = retried
                round = -1
                continue
              }
            }
            emitError(streamErr.message, streamErr.code)
            closed = true
            controller.close()
            return
          }
          if (stalled || finishReason === '') {
            emitError(`Trae v5 模型未在限定时间内给出有效回复（${context.modelLabel}）`, 'V5_STALL')
            closed = true
            controller.close()
            return
          }

          const parsedCalls: ParsedCall[] = [...slots.values()]
            .filter(s => s.name !== '')
            .map(s => ({ id: s.id, name: s.name, args: mergeToolArgs(s.pieces) }))
          const { real, searches } = unwrapCalls(parsedCalls, context.tools)

          if (finishReason === 'tool_calls' && searches.length > 0 && real.length === 0) {
            if (ctxId === '') {
              emitError('Trae v5 未返回用于续轮的 context_id')
              closed = true
              controller.close()
              return
            }
            const results = searches.map(c => {
              const a = c.args
              const names = Array.isArray(a['tool_names']) ? a['tool_names']
                : Array.isArray(a['names']) ? a['names']
                : a['tool_name'] !== undefined ? [a['tool_name']]
                : a['query'] !== undefined ? [a['query']] : []
              return {
                tool_call_id: c.id || `call_${randomBytes(8).toString('hex')}`,
                tool_name: 'ToolSearch',
                status: 'success',
                content: toolSearchResultText(names, context.tools),
                is_truncated: false,
              }
            })
            const base = context.baseTurn
            const payload = {
              context_id: ctxId,
              history_id_list: [...historyIds],
              input: { tool_results: { results, materials: { goal: { reason: 4 }, session_initial_items: null } } },
              turn_context: base['turn_context'],
              options: base['options'],
              render_state: base['render_state'],
              turn: base['turn'],
              biz_context: base['biz_context'],
              compaction_capabilities: base['compaction_capabilities'],
              output_length_recovery_supported: true,
              trustlayer_context: {},
            }
            let nextRes: Response
            try {
              nextRes = await context.fetchImpl(context.url, {
                method: 'POST',
                headers: buildAgentV3Headers(context.identity, context.hints),
                body: JSON.stringify(payload),
                signal: context.signal ?? AbortSignal.timeout(180_000),
              })
            } catch (error) {
              emitError(`Trae v5 工具发现续轮失败：${error instanceof Error ? error.message : String(error)}`)
              closed = true
              controller.close()
              return
            }
            if (!nextRes.ok) {
              const text = (await nextRes.text().catch(() => '')).slice(0, 1024)
              emitError(text || `HTTP ${nextRes.status}`, parseErrorCode(text))
              closed = true
              controller.close()
              return
            }
            resp = nextRes
            continue
          }

          if (real.length > 0) {
            emit('output', { tool_calls: real })
            if (aggUsage !== undefined) emit('token_usage', aggUsage)
            emit('done', { finish_reason: finishReason === 'length' || finishReason === 'content_filter' ? finishReason : 'tool_calls' })
          } else {
            if (aggUsage !== undefined) emit('token_usage', aggUsage)
            emit('done', { finish_reason: finishReason || 'stop' })
          }
          closed = true
          controller.close()
          return
        }
        emitError('Trae v5 工具发现轮次超出上限')
      } catch (error) {
        emitError(`Trae v5 流读取错误：${error instanceof Error ? error.message : String(error)}`)
      } finally {
        if (!closed) {
          closed = true
          try { controller.close() } catch { /* closed */ }
        }
      }
    },
  })
  return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
}

/**
 * 发送一次 v5 对话。返回：
 * - `Response`：v5 成功（已翻译为 SOLO SSE）或需要原样交给上层分类的错误响应；
 * - `undefined`：v5 路由/模型不可用，调用方应回退 agent-v3 或旧通道。
 */
export async function runAgentV5(options: AgentV5RequestOptions): Promise<Response | undefined> {
  const url = `${options.origin}${TRAE_AGENT_V5_PATH}`
  const tools = declaredAgentV5Tools(options.tools)
  const sendWithScale = async (scale: number): Promise<{ response: Response, body: Record<string, unknown> }> => {
    const body = buildAgentV5Body(options, tools, scale)
    const response = await options.fetchImpl(url, {
      method: 'POST',
      headers: buildAgentV3Headers(options.identity, options.hints),
      body: JSON.stringify(body),
      signal: options.signal ?? AbortSignal.timeout(180_000),
    })
    return { response, body }
  }

  let sent = await sendWithScale(1)
  if (!sent.response.ok) {
    let text = await sent.response.text().catch(() => '')
    if (/\b4026\b/.test(text) || /"code"\s*:\s*"?4026"?/.test(text)) {
      try {
        const retried = await sendWithScale(0.5)
        sent = retried
        if (!retried.response.ok) text = await retried.response.text().catch(() => '')
      } catch { /* keep original error */ }
    }
    if (!sent.response.ok) {
      if (shouldFallbackV5(sent.response.status, text)) return undefined
      const headers = new Headers(sent.response.headers)
      headers.delete('content-encoding')
      headers.delete('content-length')
      headers.delete('transfer-encoding')
      if (!headers.has('content-type')) headers.set('content-type', 'application/json')
      return new Response(text, {
        status: sent.response.status,
        statusText: sent.response.statusText,
        headers,
      })
    }
  }

  return translateV5Response(sent.response, {
    url,
    identity: options.identity,
    hints: options.hints,
    tools,
    baseTurn: sent.body,
    signal: options.signal,
    fetchImpl: options.fetchImpl,
    modelLabel: options.model,
    ...(options.logger === undefined ? {} : { logger: options.logger }),
    retrySmallerBudget: async () => {
      try {
        const retried = await sendWithScale(0.5)
        return retried.response.ok ? retried.response : undefined
      } catch {
        return undefined
      }
    },
  })
}
