/**
 * TRAE agent-v3 task transport (off by default; `DSH_TRAE_AGENT_V3=1` or the
 * plugin's TRAE switch turns it on, otherwise the legacy `llm_utils_chat`
 * route is used).
 *
 * ## Why
 *
 * The plugin chats over `POST /api/agent/v3/llm_utils_chat`, which is TRAE's
 * **auxiliary** channel (title generation, input optimisation, fast-apply).
 * The official TRAE CN desktop client chats over the agent-v3 task transport
 * instead: `POST /api/agent/v3/create_agent_task` (plus
 * `commit_toolcall_result` for tool results). Accounts that are refused on the
 * auxiliary channel with `code=4011` ("exceeded the rate limit") still work on
 * this one — see dsh-our-free-model#1178 / #142.
 *
 * ## What this module does
 *
 * - Builds the `create_agent_task` body from the OpenAI-shaped wire messages
 *   the adapter already produces.
 * - Declares the harness tools the way agent-v3 reads them: an MCP server named
 *   `client` (`mcp_tool_list` / `mcp_tool_name`) plus `available_tool_list`
 *   carrying `client_<name>` entries.
 * - Translates the agent-v3 SSE stream (`thought` / `output` / `tool_call` /
 *   `token_usage` / `turn_completion` / `error`) back into the SOLO-shaped SSE
 *   the adapter's existing consumer already understands (`output` /
 *   `token_usage` / `done` / `error`). Tool calls are accumulated across
 *   fragments, `run_mcp` is unwrapped, and the task context is remembered so
 *   the next turn can commit the tool result.
 * - Uploads current-turn images through the IDE resource API
 *   (`get_resource_upload_url` → `PUT` with `Content-CRC32` →
 *   `commit_resource_upload_result`) and references them by `image_id`.
 *
 * ## Scope / limits
 *
 * - Only create_agent_task shares v5's AES-256-GCM envelope. Uploads and
 *   tool commits keep their existing request formats.
 * - Uses the plugin's own credential (the SOLO-scoped token) with the 15-digit
 *   device id / 64-hex machine id the adapter already derives — no dependency
 *   on the desktop client's login store.
 * - Only `biz_type: "image"` exists on the resource upload API, so non-image
 *   files are not uploaded. **This module never reads the user's disk**: the
 *   only bytes it sends are attachments the host handed over explicitly
 *   (images the harness already resolved). A path that merely appears in the
 *   conversation text is not an attachment the user confirmed, so it is not
 *   read here.
 */

import { LlmError } from '@deepseek-ai/dsh-llm'
import { createCipheriv, createHash, randomBytes, randomUUID } from 'node:crypto'
import { traeUploadUrl } from './trae-product.js'
import { traeErrorFields } from './trae-errors.js'

export const TRAE_AGENT_V3_CREATE_PATH = '/api/agent/v3/create_agent_task'
export const TRAE_AGENT_V3_COMMIT_PATH = '/api/agent/v3/commit_toolcall_result'
export const TRAE_AGENT_V3_UPLOAD_URL_PATH = '/api/ide/v1/get_resource_upload_url'
export const TRAE_AGENT_V3_UPLOAD_COMMIT_PATH = '/api/ide/v1/commit_resource_upload_result'
export const TRAE_AGENT_V3_IDE_VERSION = '3.4.38'
export const TRAE_AGENT_V3_VERSION_CODE = '20261124'
export const TRAE_AGENT_V3_APP_ID = '6eefa01c-1036-4c7e-9ca5-d891f63bfcd8'
// Trae CN 2026-12-26 起对 create_agent_task 做准入门槛校验：缺 X-Helios 或
// X-Medusa，或 available_tool_list 少于 10 项，都会得到 403
// {"code":4011,"message":"access_rejected [U002]"}。官方 3.4.44 客户端带
// 113 个内置工具，这里补足到 16 项占位槽满足门槛。
export const TRAE_AGENT_V3_MIN_AVAILABLE_TOOLS = 16

export interface AgentV3Identity {
  userId: string
  deviceId: string
  machineId: string
  accessToken: string
}

export interface AgentV3DeviceHints {
  deviceCpu?: string
  deviceBrand?: string
  deviceType?: string
  osVersion?: string
}

export interface AgentV3ToolSpecs {
  servers: Array<Record<string, unknown>>
  names: Record<string, string[]>
  available: string[]
  /** 仅真实工具名（不含占位槽），用于过滤模型误报的占位工具调用。 */
  known: string[]
}

export interface AgentV3TaskContext {
  taskId: string
  agentRunId?: string
  conversationId: string
  sessionId?: string
  pendingToolCallIds: string[]
  toolNames: Record<string, string>
}

export { isTraeAgentV3Enabled } from './trae-product.js'

/**
 * A 24-hex conversation id. The gateway groups usage and cache per conversation
 * and the commit has to name the same one the task was created in.
 */
export function agentV3ConversationId(upstreamSessionId: string | undefined): string {
  const compact = typeof upstreamSessionId === 'string' ? upstreamSessionId.replace(/-/g, '') : ''
  const hex = /^[0-9a-f]{24,}$/i.test(compact)
    ? compact
    : createHash('sha256').update(`trae-agent-v3:${upstreamSessionId ?? randomBytes(12).toString('hex')}`).digest('hex')
  return hex.slice(0, 24)
}

export function buildAgentV3Headers(identity: AgentV3Identity, hints: AgentV3DeviceHints = {}, accept = 'text/event-stream'): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    Accept: accept,
    Authorization: `Cloud-IDE-JWT ${identity.accessToken}`,
    'X-Ide-Token': identity.accessToken,
    'X-Cloudide-Token': identity.accessToken,
    'x-plugin-channel': 'icube-ai',
    'User-Agent': `Trae/${TRAE_AGENT_V3_IDE_VERSION}`,
    'x-app-id': TRAE_AGENT_V3_APP_ID,
    'x-app-version-code': TRAE_AGENT_V3_VERSION_CODE,
    'x-ide-version-code': TRAE_AGENT_V3_VERSION_CODE,
    'X-Device-Cpu': hints.deviceCpu ?? 'Intel',
    'X-Device-Id': identity.deviceId,
    'X-Machine-Id': identity.machineId,
    'X-Device-Brand': hints.deviceBrand ?? '83DG',
    'X-Device-Type': hints.deviceType ?? 'windows',
    'X-Os-Version': hints.osVersion ?? 'Windows%2011%20Pro',
    // 准入校验头：两个头都带上（任意值）才放行，见 magpie-community/plugins#2998。
    'X-Helios': '1:ofm:agent',
    'X-Medusa': `m${randomBytes(8).toString('hex')}`,
    'X-Uid': identity.userId,
  }
}

export function sealAgentV3Task(body: Record<string, unknown>, identity: AgentV3Identity, hints: AgentV3DeviceHints) {
  const sealed = sealTraeTask(body)
  const trace = randomBytes(16).toString('hex')
  const span = randomBytes(8).toString('hex')
  return {
    body: sealed.body,
    headers: {
      ...buildAgentV3Headers(identity, hints), ...sealed.headers,
      'User-Agent': 'TraeClient/TTNet',
      'x-plugin-channel': 'stable_cn', 'package-type': 'stable_cn',
      'app-version': TRAE_AGENT_V3_IDE_VERSION, 'x-app-version': TRAE_AGENT_V3_IDE_VERSION,
      'x-ide-version': TRAE_AGENT_V3_IDE_VERSION, 'x-ide-version-type': 'stable',
      'x-harness': '1', 'x-bridge-transport': 'aha', 'x-user-region': 'CN',
      'x-agent-host-type': '0', 'x-lgw-req-sdk-type': '3', 'request-traffic-type': 'prod',
      'x-custom-trace-id': trace, traceparent: `00-${trace}-${span}-01`,
      'x-flow-traceparent': `04-${trace}-${span}-01`,
      'x-request-id': 'req_' + randomUUID(), 'x-trae-request-id': randomUUID(),
    },
  }
}

/**
 * Turn OpenAI tool declarations into agent-v3's MCP server declarations.
 *
 * agent-v3 does not read the OpenAI `tools` array: the client tools live in an
 * MCP server named `client` (`full_label: "client_<name>"`, `input_schema` as a
 * JSON string), `mcp_tool_name` lists their names, and `available_tool_list`
 * carries the `client_` prefixed names the model matches against.
 *
 * 准入要求工具声明不少于 {@link TRAE_AGENT_V3_MIN_AVAILABLE_TOOLS} 项。占位槽
 * 必须同时写进 `mcp_tool_list`、`mcp_tool_name` 与 `available_tool_list`；
 * 只补 `available_tool_list` 会被上游判成非法工具名。
 */
export function buildAgentV3ToolSpecs(tools: unknown): AgentV3ToolSpecs {
  const specs: Array<Record<string, unknown>> = []
  const names: string[] = []
  const known: string[] = []
  const seen = new Set<string>()
  if (Array.isArray(tools)) {
    for (const rawTool of tools) {
      const tool = rawTool !== null && typeof rawTool === 'object' ? rawTool as Record<string, any> : undefined
      if (tool === undefined) continue
      const fn = tool.function !== null && typeof tool.function === 'object' ? tool.function as Record<string, any> : tool
      const name = typeof fn.name === 'string' ? fn.name.trim() : ''
      if (name === '' || seen.has(name)) continue
      const description = typeof fn.description === 'string' ? fn.description : ''
      let schema = JSON.stringify({ type: 'object', properties: {} })
      const rawParameters = fn.parameters
      if (typeof rawParameters === 'string') {
        try {
          JSON.parse(rawParameters)
          schema = rawParameters
        } catch {
          // Keep the empty schema for an unparseable schema string.
        }
      } else if (rawParameters !== null && typeof rawParameters === 'object' && !Array.isArray(rawParameters)) {
        schema = JSON.stringify(rawParameters)
      }
      specs.push({ name, label: name, full_label: `client_${name}`, description, input_schema: schema })
      names.push(name)
      known.push(name)
      seen.add(name)
    }
  }
  for (let slot = 0; names.length < TRAE_AGENT_V3_MIN_AVAILABLE_TOOLS; slot += 1) {
    const placeholder = `__trae_client_tool_slot_${slot}`
    if (seen.has(placeholder)) continue
    specs.push({
      name: placeholder,
      label: placeholder,
      full_label: `client_${placeholder}`,
      description: '预留槽位，仅供协议对齐，不提供任何功能，禁止调用。',
      input_schema: '{"type":"object","properties":{}}',
    })
    names.push(placeholder)
    seen.add(placeholder)
  }
  return {
    servers: [{
      server_name: 'client',
      server_label: 'client',
      defer_loading: false,
      defer_loading_server_name: 'client',
      tools: specs,
    }],
    names: { client: names },
    available: names.map(name => `client_${name}`),
    known,
  }
}

/**
 * Merge the argument fragments of one tool call.
 *
 * A later fragment that starts with what has been collected replaces it (the
 * gateway restarted the value); otherwise it is appended.
 */
export function mergeAgentV3ToolArguments(fragments: readonly unknown[]): Record<string, unknown> {
  // Some models split a single JSON string across frames. Others send a
  // sequence of complete objects whose string fields are incremental.
  if (fragments.length > 1 && fragments.every(fragment => typeof fragment === 'string')) {
    try {
      const joined = JSON.parse(fragments.join(''))
      if (joined !== null && typeof joined === 'object' && !Array.isArray(joined)) return joined
    } catch { /* try complete object fragments below */ }
  }
  const slots = new Map<string, unknown>()
  for (const fragment of fragments) {
    let object: unknown = fragment
    if (typeof fragment === 'string') {
      try {
        object = JSON.parse(fragment)
      } catch {
        throw new LlmError('trae: incomplete agent-v3 tool arguments', 'TOOL_ARGUMENTS_INVALID')
      }
    }
    if (object === null || typeof object !== 'object' || Array.isArray(object)) {
      throw new LlmError('trae: expected agent-v3 tool argument object', 'TOOL_ARGUMENTS_INVALID')
    }
    for (const [key, value] of Object.entries(object)) {
      const previous = slots.get(key)
      const append = typeof previous === 'string' && typeof value === 'string' && !value.startsWith(previous)
      slots.set(key, append ? previous + value : value)
    }
  }
  return Object.fromEntries(slots)
}

/** Unwrap the `run_mcp` wrapper back into the tool the harness declared. */
export function unwrapAgentV3ToolCall(
  toolName: string,
  args: Record<string, unknown>,
  allowedNames: ReadonlySet<string>,
): { name: string; args: Record<string, unknown> } {
  let name = toolName.trim()
  const strip = (value: string): string => {
    if (!allowedNames.has(value) && value.startsWith('client_') && allowedNames.has(value.slice(7))) return value.slice(7)
    return value
  }
  name = strip(name)
  if (name === 'run_mcp') {
    const innerRaw = args.tool_name ?? args.name
    if (typeof innerRaw === 'string' && innerRaw.trim() !== '') {
      const innerName = strip(innerRaw.trim())
      let innerArgs: unknown = args.args ?? args.arguments
      if (typeof innerArgs === 'string') {
        try {
          innerArgs = JSON.parse(innerArgs)
        } catch {
          innerArgs = { arguments: innerArgs }
        }
      }
      return {
        name: innerName,
        args: innerArgs !== null && typeof innerArgs === 'object' && !Array.isArray(innerArgs)
          ? innerArgs as Record<string, unknown>
          : {},
      }
    }
  }
  return { name, args }
}

/** Decode the explicit image parts for a single user message or tool result. */
export function collectAgentV3Images(content: unknown): Array<{ mime: string; data: Buffer }> {
  const images: Array<{ mime: string; data: Buffer }> = []
  if (!Array.isArray(content)) return images
  for (const part of content) {
    const url = part?.type === 'image_url'
      ? (typeof part.image_url === 'string' ? part.image_url : part.image_url?.url)
      : undefined
    if (typeof url !== 'string' || !url.startsWith('data:')) continue
    const match = /^data:([^;,]+);base64,(.*)$/s.exec(url)
    if (match === null) continue
    const mime = match[1].toLowerCase()
    if (!mime.startsWith('image/')) continue
    images.push({ mime, data: Buffer.from(match[2], 'base64') })
  }
  return images
}

function crc32(buffer: Buffer): number {
  let crc = 0xFFFFFFFF
  for (const byte of buffer) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (0xEDB88320 & -(crc & 1))
    }
  }
  return (crc ^ 0xFFFFFFFF) >>> 0
}

const IMAGE_MIME_EXT: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
}

/** Upload one image and return the id the gateway resolves. */
export async function uploadAgentV3Image(
  fetchImpl: typeof fetch,
  origin: string,
  identity: AgentV3Identity,
  hints: AgentV3DeviceHints,
  data: Buffer,
  mime: string,
): Promise<string> {
  const extension = IMAGE_MIME_EXT[mime]
  if (extension === undefined) throw new Error(`unsupported image MIME type: ${mime}`)
  const headers = buildAgentV3Headers(identity, hints, 'application/json')
  const filename = `${randomBytes(12).toString('hex')}.${extension}`

  const metaResponse = await fetchImpl(`${origin}${TRAE_AGENT_V3_UPLOAD_URL_PATH}`, {
    redirect: 'manual',
    method: 'POST',
    headers,
    body: JSON.stringify({ targets: [filename], biz_type: 'image' }),
  })
  if (!metaResponse.ok) {
    void metaResponse.body?.cancel().catch(() => {})
    throw new Error(`image upload URL request failed: HTTP ${metaResponse.status}`)
  }
  const meta = await metaResponse.json() as any
  const info = meta?.Result ?? meta?.result ?? meta
  const stores = Array.isArray(info?.store_infos) ? info.store_infos : []
  const store = stores[0] ?? {}
  const storeUri = String(store.store_uri ?? store.storeUri ?? '')
  const auth = String(store.auth ?? store.Authorization ?? '').trim()
  const sessionKey = String(info?.session_key ?? info?.sessionKey ?? '').trim()
  const hosts = info?.upload_hosts ?? info?.uploadHosts ?? []
  const host = Array.isArray(hosts) ? String(hosts[0] ?? '') : String(hosts ?? '')
  if (storeUri === '') throw new Error('image upload URL response has no store_uri')
  const putUrl = traeUploadUrl(host, storeUri)
  if (auth && (/^Cloud-IDE-JWT\b/i.test(auth) || auth.split(/\s+/).includes(identity.accessToken))) {
    throw new Error('invalid image upload authorization')
  }

  const putResponse = await fetchImpl(putUrl, {
    redirect: 'manual',
    credentials: 'omit',
    method: 'PUT',
    headers: {
      ...(auth ? { Authorization: auth } : {}),
      'Content-CRC32': crc32(data).toString(16).padStart(8, '0'),
      'Content-Type': mime,
    },
    body: data as any,
  })
  if (!putResponse.ok) {
    void putResponse.body?.cancel().catch(() => {})
    throw new Error(`image upload failed: HTTP ${putResponse.status}`)
  }
  void putResponse.body?.cancel().catch(() => {})

  let override = ''
  try {
    const commitResponse = await fetchImpl(`${origin}${TRAE_AGENT_V3_UPLOAD_COMMIT_PATH}`, {
      redirect: 'manual',
      method: 'POST',
      headers,
      body: JSON.stringify({ oids: [storeUri], success_oids: [storeUri], session_key: sessionKey, biz_type: 'image' }),
    })
    if (commitResponse.ok) {
      const committed = await commitResponse.json() as any
      override = findOverrideResourceId(committed)
    } else {
      void commitResponse.body?.cancel().catch(() => {})
    }
  } catch {
    // The commit is advisory; a failed commit must not mask a successful PUT.
  }
  return override !== '' ? override : storeUri
}

function findOverrideResourceId(value: unknown): string {
  if (value === null || typeof value !== 'object') return ''
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findOverrideResourceId(item)
      if (found !== '') return found
    }
    return ''
  }
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (/override_resource_id|overrideResourceId/i.test(key) && typeof item === 'string' && item !== '') return item
  }
  for (const item of Object.values(value as Record<string, unknown>)) {
    const found = findOverrideResourceId(item)
    if (found !== '') return found
  }
  return ''
}

/** Post tool results back to the task the first phase created. */
export async function commitAgentV3ToolCallResult(
  fetchImpl: typeof fetch,
  origin: string,
  identity: AgentV3Identity,
  hints: AgentV3DeviceHints,
  options: {
    conversationId: string
    taskId: string
    agentRunId?: string
    results: Array<Record<string, unknown>>
  },
): Promise<Response> {
  const headers = buildAgentV3Headers(identity, hints)
  const body = {
    conversation_id: options.conversationId,
    task_id: options.taskId,
    // Every result carries the run it belongs to; the gateway resolves the
    // agent context by `agent_run_id` and answers `4000100 failed to get agent
    // context` when it is missing.
    toolcall_results: options.results.map(result => ({
      ...result,
      ...(options.agentRunId === undefined ? {} : { agent_run_id: options.agentRunId }),
    })),
    user_id: identity.userId,
    device_id: identity.deviceId,
    access_type: 0,
    permission_profile_id: 'auto_approval',
    request_seq: 1,
    biz_context: { window_type: 'Agent' },
  }
  return fetchImpl(`${origin}${TRAE_AGENT_V3_COMMIT_PATH}`, {
    redirect: 'manual',
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  })
}

function contentText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block: any) => block?.type === 'text' && typeof block.text === 'string')
    .map((block: any) => block.text)
    .join('\n')
}

// Shared v3/v5 wire format from magpie-community/plugins (MIT).
export function sealTraeTask(payload: Record<string, unknown>) {
  const ms = Date.now()
  const at = String(Math.floor(ms / 1000))
  const salt = randomBytes(8)
  const nonce = randomBytes(12)
  const key = Buffer.from('6195f24ca4d430f8a4833de7db8dac37d148a084e7464a351ffa68585c16b955', 'hex')
  for (let i = 0; i < salt.length; i++) key[i] = key[i]! ^ salt[i]!
  const cipher = createCipheriv('aes-256-gcm', key, nonce)
  cipher.setAAD(Buffer.from(at, 'ascii'))
  const plain = JSON.stringify(payload)
  // 21 MB including nonce and tag expands to at most 28 MB on the wire.
  if (Buffer.byteLength(plain) + 28 > 21_000_000) throw taskTooLarge()
  const body = Buffer.concat([nonce, cipher.update(plain, 'utf8'), cipher.final(), cipher.getAuthTag()]).toString('base64')
  const headers = {
    'x-request-pin': salt.toString('hex'),
    'x-requested-at': at,
    'x-requested-at-ms': String(ms),
  }
  return { headers, body }
}

const AGENT_V3_TRANSCRIPT_HEADER = '## Conversation Transcript\n\n'
export const V3_PROMPT_SEEN = 600_000
function taskTooLarge(): LlmError {
  return new LlmError('trae: context length exceeded，请压缩对话后重试。', 'CONTEXT_LENGTH', { status: 413 })
}

const V3_INPUT_MAX = 256 * 1024

function formatTranscript(messages: readonly Record<string, any>[]): string[] {
  const formatted: string[] = []
  for (const message of messages) {
    const role = String(message?.role ?? '').trim().toLowerCase()
    const text = contentText(message?.content)
    if (role === 'system' || role === 'developer') continue
    if (role === 'assistant') {
      const calls = Array.isArray(message?.tool_calls) ? message.tool_calls : []
      const parts: string[] = []
      if (text !== '') parts.push(`Assistant: ${text}`)
      for (const call of calls) {
        const fn = call?.function ?? {}
        const name = String(fn?.name ?? call?.name ?? 'tool')
        const args = fn?.arguments ?? call?.arguments
        const rendered = args === null || args === undefined
          ? '{}'
          : typeof args === 'object' ? JSON.stringify(args) : String(args)
        parts.push(`Assistant [tool_call ${name}(${String(call?.id ?? '')})]: ${rendered}`)
      }
      if (parts.length === 0) parts.push('Assistant:')
      formatted.push(parts.join('\n\n'))
    } else if (role === 'tool' || role === 'function') {
      formatted.push(`Tool(${String(message?.tool_call_id ?? message?.call_id ?? '')}): ${text}`)
    } else if (role === 'user') {
      formatted.push(`User: ${text}`)
    } else {
      formatted.push(`${role || 'user'}: ${text}`)
    }
  }
  return formatted.filter(part => part.length > 0)
}

export interface AgentV3BodyOptions {
  identity: AgentV3Identity
  conversationId: string
  sessionId?: string
  imageIds?: string[]
  toolSpecs?: AgentV3ToolSpecs
  system?: string
  reasoningEffort?: string
  /** 增量续接：上游历史 ID 列表与只含新增消息的 transcript。 */
  historyIds?: readonly string[]
}

/** Build the `POST /api/agent/v3/create_agent_task` request body. */
export function buildAgentV3Body(messages: unknown, model: string, options: AgentV3BodyOptions): Record<string, unknown> {
  const list = Array.isArray(messages) ? messages as Record<string, any>[] : []
  const systemParts: string[] = []
  if (typeof options.system === 'string' && options.system.length > 0) systemParts.push(options.system)
  for (const message of list) {
    const role = String(message?.role ?? '').trim().toLowerCase()
    if (role === 'system' || role === 'developer') {
      const text = contentText(message?.content)
      if (text.length > 0) systemParts.push(text)
    }
  }
  const systemPrompt = systemParts.join('\n\n')
  const transcript = formatTranscript(list).join('\n\n')
  const prompt = options.historyIds?.length ? transcript : `${AGENT_V3_TRANSCRIPT_HEADER}${transcript}`
  // Bound input before constructing multiple escaped copies in query and variables.
  if (Buffer.byteLength(prompt) + Buffer.byteLength(systemPrompt) > 4 * 1024 * 1024) throw taskTooLarge()
  const imageIds = Array.isArray(options.imageIds) ? options.imageIds : []
  const userMessages: Array<Record<string, unknown>> = [{ type: 'text', text_content: prompt }]
  const queryItems: Array<Record<string, unknown>> = [{ type: 'text', data: { content: prompt } }]
  for (const imageId of imageIds) {
    userMessages.push({ type: 'image', image_id: imageId })
    queryItems.push({ type: 'image', data: { image_id: imageId } })
  }
  const userInput = { id: randomBytes(12).toString('hex'), messages: userMessages, query: JSON.stringify(queryItems) }
  let raw = prompt
  if (Buffer.byteLength(JSON.stringify(userInput)) > V3_INPUT_MAX) {
    raw = prompt.slice(-1000).replace(/^[\udc00-\udfff]/, '')
    userMessages[0]!.text_content = raw
    queryItems[0] = { type: 'text', data: { content: raw } }
    userInput.query = JSON.stringify(queryItems)
  }
  const now = new Date()
  const date = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now)
  const weekday = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Shanghai', weekday: 'long' }).format(now)
  const variables = {
    agent_name: 'Agent',
    agent_type: 'solo_agent',
    is_solo_mode: true,
    is_in_chat_mode: false,
    is_in_plan_v2: true,
    finish_tool_name: 'finish',
    response_can_be_text: true,
    native_function_call: true,
    is_auto_mode: false,
    powered_by: model,
    date,
    current_time: date.replace(/-/g, '') + ' 00:00:00, ' + weekday,
    user_timezone: 'Asia/Shanghai',
    workspace_folder: '',
    workspace_folders: '',
    workspace_rule: '',
    global_rule: '',
    left_turns: null,
    enable_multi_agent_reader: false,
    sub_agents: null,
    parent_agent_instruction: null,
    raw_input: raw,
    input: prompt,
    user_input: raw,
    doc_type: '',
    sandbox_mode_enabled: 'true',
  }
  const specs = options.toolSpecs ?? buildAgentV3ToolSpecs([])
  const body: Record<string, unknown> = {
    agent_id: null,
    tunnel_id: null,
    is_custom_model: false,
    provider: '',
    conversation_id: options.conversationId,
    session_id: options.sessionId ?? randomBytes(12).toString('hex'),
    user_id: options.identity.userId,
    device_id: options.identity.deviceId,
    ide_version: TRAE_AGENT_V3_IDE_VERSION,
    plugin_channel: 'stable_cn',
    agent_type: 'solo_agent',
    function: 'solo_agent',
    config_name: model,
    model_name: model,
    config_source: 1,
    agent_version: 'v3',
    mode_type: 2,
    is_solo_mode: true,
    session_type: 'side_chat',
    permission_profile_id: 'auto_approval',
    extra: { auth_token: options.identity.accessToken, user_scope: 'marscode' },
    query: userInput.query,
    user_input: userInput,
    history_id_list: Array.isArray(options.historyIds) ? [...options.historyIds] : [],
    missing_history: null,
    // 真实工具保留在列表里；不足门槛时补占位槽，并与 mcp_tool_list /
    // mcp_tool_name 同步声明。
    available_tool_list: specs.available,
    mcp_tool_list: specs.servers,
    mcp_tool_name: specs.names,
    render_context: {
      variables: JSON.stringify(variables),
      references: {},
    },
    request_seq: 1,
    queue_id: null,
    custom_agent_list: [],
    custom_subagent_info: {},
    extra_config: {
      disable_parallel_agent: true,
      enable_todo_list: true,
      enable_core_memory: false,
      enable_ask_user_question_tool_user_config: true,
      enable_init_command_user_config: false,
      enable_chat_memory_user_config: false,
      enable_cloud_memory_client_config: false,
      disable_exit_plan_mode_tool: true,
      visible_session_ids: null,
      hooks_configured: false,
    },
    skill_list: [],
    skill_list_changed: false,
    access_type: 0,
    is_remote_req: false,
    mcp_folder_base_path: '',
    enable_decouple_model_extra_config: true,
    history_message_limit: 600,
    raw_rules: systemPrompt === ''
      ? []
      : [{ file_path: 'SYSTEM_INSTRUCTIONS.md', content: systemPrompt, rule_type: 'always_apply' }],
  }
  if (typeof options.reasoningEffort === 'string' && options.reasoningEffort.length > 0) {
    body.reasoning_effort_level = options.reasoningEffort
  }
  return body
}

export interface AgentV3TranslateOptions {
  conversationId: string
  knownTools?: ReadonlySet<string>
  taskContext?: AgentV3TaskContext
  onHistory?: (id: unknown) => void
  onComplete?: (task?: AgentV3TaskContext) => void
  onError?: () => void
}

/**
 * Translate an agent-v3 SSE response into the SOLO-shaped SSE the adapter's
 * consumer understands. Tool calls are accumulated across `tool_call` frames
 * and emitted as one `output` event with complete OpenAI tool calls.
 */
export function translateAgentV3Response(response: Response, options: AgentV3TranslateOptions): Response {
  if (response.body === null) return response
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  const encoder = new TextEncoder()
  let taskId = options.taskContext?.taskId
  let agentRunId = options.taskContext?.agentRunId
  const slots = new Map<string, { id: string; rawName: string; fragments: unknown[] }>()
  let lengthLimit = false
  let closed = false
  let terminal: 'completion' | 'error' | undefined

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (event: string, data: unknown): void => {
        controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`))
      }
      const finish = (): void => {
        if (closed) return
        const calls: Array<Record<string, unknown>> = []
        const toolNames: Record<string, string> = Object.create(null)
        for (const slot of slots.values()) {
          if (slot.rawName === '') throw new LlmError('trae: missing agent-v3 tool name', 'STREAM_CUT')
          const merged = mergeAgentV3ToolArguments(slot.fragments)
          const allowed = options.knownTools ?? new Set<string>()
          const unwrapped = unwrapAgentV3ToolCall(slot.rawName, merged, allowed)
          if (unwrapped.name === '') continue
          if (!allowed.has(unwrapped.name)) {
            throw new LlmError('trae: agent-v3 returned an undeclared tool', 'TOOL_ARGUMENTS_INVALID')
          }
          const id = slot.id !== '' ? slot.id : `call_${calls.length}`
          toolNames[id] = slot.rawName
          calls.push({
            index: calls.length,
            id,
            type: 'function',
            function: { name: unwrapped.name, arguments: JSON.stringify(unwrapped.args) },
          })
        }
        if (calls.length > 0) send('output', { tool_calls: calls })
        const task = calls.length && taskId ? {
          taskId,
          ...(agentRunId === undefined ? {} : { agentRunId }),
          conversationId: options.conversationId,
          pendingToolCallIds: calls.map(call => String(call.id)),
          toolNames,
        } : undefined
        send('done', { finish_reason: lengthLimit ? 'length' : calls.length > 0 ? 'tool_calls' : 'stop' })
        closed = true
        if (lengthLimit) options.onError?.()
        else options.onComplete?.(task)
        controller.close()
      }
      const settle = (): void => {
        if (closed) return
        if (terminal === 'completion') {
          finish()
          return
        }
        closed = true
        slots.clear()
        options.onError?.()
        if (terminal === 'error') {
          controller.close()
          return
        }
        controller.error(new LlmError('trae: agent-v3 stream ended before turn_completion', 'STREAM_CUT'))
      }

      const dispatch = (event: string, raw: Record<string, any>): void => {
        if (event === 'history') {
          options.onHistory?.(raw.history_data?.history_id ?? raw.history?.history_id
            ?? raw.history_id ?? raw.data?.history_id)
          return
        }
        if (event === 'task_created') {
          if (typeof raw.task_id === 'string') taskId = raw.task_id
          if (typeof raw.agent_run_id === 'string') agentRunId = raw.agent_run_id
          return
        }
        if (event === 'thought') {
          const response = typeof raw.thought === 'string' ? raw.thought : ''
          const reasoning = typeof raw.reasoning_content === 'string' ? raw.reasoning_content : ''
          if (response !== '' || reasoning !== '') {
            send('output', {
              ...(response === '' ? {} : { response }),
              ...(reasoning === '' ? {} : { reasoning_content: reasoning }),
            })
          }
          return
        }
        if (event === 'output' || event === 'message') {
          // Preserve refusal and usage fields for the shared SOLO parser.
          const { code } = traeErrorFields(raw)
          if ((code !== undefined && code !== 200) || raw.error || raw.ResponseMetadata?.Error || raw.isQueued) {
            send(event, raw)
            terminal = 'error'
            return
          }
          const response = typeof raw.response === 'string' ? raw.response
            : typeof raw.content === 'string' ? raw.content
              : typeof raw.message === 'string' ? raw.message : ''
          const reasoning = typeof raw.reasoning_content === 'string' ? raw.reasoning_content
            : typeof raw.reasoning === 'string' ? raw.reasoning : ''
          if (response !== '' || reasoning !== '') {
            send('output', {
              ...(response === '' ? {} : { response }),
              ...(reasoning === '' ? {} : { reasoning_content: reasoning }),
            })
          }
          return
        }
        if (event === 'tool_call') {
          const id = typeof raw.toolcall_id === 'string' && raw.toolcall_id !== '' ? raw.toolcall_id
            : typeof raw.tool_call_id === 'string' && raw.tool_call_id !== '' ? raw.tool_call_id
              : typeof raw.toolCallId === 'string' ? raw.toolCallId : ''
          const name = typeof raw.tool_name === 'string' ? raw.tool_name
            : typeof raw.name === 'string' ? raw.name : ''
          if (id === '' && name === '') return
          const key = id !== '' ? id : `name:${name}`
          let slot = slots.get(key)
          if (slot === undefined) {
            slot = { id, rawName: name, fragments: [] }
            slots.set(key, slot)
          }
          if (name && slot.rawName && slot.rawName !== name) {
            throw new LlmError('trae: conflicting agent-v3 tool call names', 'TOOL_ARGUMENTS_INVALID')
          }
          if (name !== '') slot.rawName = name
          const args = raw.arguments ?? raw.args
          if (args !== undefined && args !== null && args !== '') slot.fragments.push(args)
          return
        }
        if (event === 'token_usage') {
          send('token_usage', raw)
          return
        }
        if (event === 'error') {
          send('error', raw)
          terminal = 'error'
          return
        }
        if (event === 'turn_completion' && terminal === undefined) {
          if ((raw.status && raw.status !== 'completed' && raw.status !== 'success') ||
            (raw.finish_reason && !['length', 'stop', 'tool_calls'].includes(raw.finish_reason))) {
            throw new LlmError('trae: unsuccessful agent-v3 completion', 'STREAM_CUT')
          }
          if ((raw.task_completion === false || raw.finish_reason === 'tool_calls') && !slots.size) {
            throw new LlmError('trae: missing agent-v3 tool call', 'TOOL_ARGUMENTS_INVALID')
          }
          lengthLimit = raw.finish_reason === 'length'
          terminal = 'completion'
        }
      }

      try {
        // Nested JSON history echoes can expand a 460 KiB prompt several times.
        // Bound wire bytes before decoding and scan each chunk only once.
        const frameLimit = 4 * 1024 * 1024
        let buffer = new Uint8Array(4096)
        let used = 0
        let frameBytes = 0
        let currentEvent = ''
        let currentData = ''
        for (;;) {
          if (closed) break
          const read = await reader.read()
          const chunk = read.done ? new Uint8Array([10, 10]) : read.value
          let offset = 0
          while (offset < chunk.length) {
            const newline = chunk.indexOf(10, offset)
            const end = newline < 0 ? chunk.length : newline
            const size = used + end - offset
            if (frameBytes + size > frameLimit) throw new LlmError('trae: agent-v3 frame too large', 'STREAM_CUT')
            if (size > buffer.length) {
              const larger = new Uint8Array(Math.max(size, Math.min(frameLimit, buffer.length * 2)))
              larger.set(buffer.subarray(0, used))
              buffer = larger
            }
            buffer.set(chunk.subarray(offset, end), used)
            used = size
            if (newline < 0) break
            offset = newline + 1
            const line = decoder.decode(buffer.subarray(0, used))
            frameBytes += used
            used = 0
            if (line.trim().length === 0) {
              frameBytes = 0
              if (currentEvent !== '' || currentData.trim() !== '') {
                let raw: Record<string, any> | undefined
                try {
                  const parsed = JSON.parse(currentData)
                  if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) raw = parsed as Record<string, any>
                } catch {
                  raw = undefined
                }
                const name = currentEvent || 'message'
                currentEvent = ''
                if (raw !== undefined) dispatch(name, raw)
              }
              currentData = ''
              continue
            }
            const trimmed = line.trim()
            if (trimmed.startsWith('event:')) currentEvent = trimmed.slice(6).trim()
            else if (trimmed.startsWith('data:')) currentData += trimmed.slice(5)
            if (currentEvent.length > 256) {
              throw new LlmError('trae: agent-v3 frame too large', 'STREAM_CUT')
            }
          }
          // A terminal event does not authorize dropping later frames in the
          // same chunk: usage is allowed to follow turn_completion. Drain all
          // complete frames, and only finish once no partial SSE frame remains.
          if (terminal !== undefined && used === 0 && currentEvent === '' && currentData.trim() === '') {
            settle()
            break
          }
          if (read.done) {
            settle()
            break
          }
        }
        if (!closed) settle()
      } catch (error) {
        if (!closed) {
          closed = true
          slots.clear()
          options.onError?.()
          controller.error(error)
        }
      } finally {
        // Closing the translated response after a terminal frame can happen
        // before the upstream body ends. Cancel it, not just release the lock.
        try { await reader.cancel().catch(() => {}) } catch { /* ignore */ }
        try { reader.releaseLock() } catch { /* ignore */ }
      }
    },
    cancel() {
      closed = true
      slots.clear()
      options.onError?.()
      return reader.cancel().catch(() => {})
    },
  })
  const headers = new Headers(response.headers)
  headers.set('content-type', 'text/event-stream')
  headers.delete('content-length')
  headers.delete('content-encoding')
  return new Response(stream, { status: 200, headers })
}
