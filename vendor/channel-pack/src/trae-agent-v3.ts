/**
 * TRAE agent-v3 task transport (opt-in via `DSH_TRAE_AGENT_V3=1`).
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
 * - The request body is sent as plain JSON. The official client encrypts it
 *   with AES-256-GCM, but the gateway accepts both (verified on the CN
 *   consumer gateway). No client key is embedded here.
 * - Uses the plugin's own credential (the SOLO-scoped token) with the 15-digit
 *   device id / 64-hex machine id the adapter already derives — no dependency
 *   on the desktop client's login store.
 * - Only `biz_type: "image"` exists on the resource upload API, so non-image
 *   files are inlined as text or reported as metadata.
 */

import { createHash, randomBytes } from 'node:crypto'
import { statSync, readFileSync } from 'node:fs'

export const TRAE_AGENT_V3_CREATE_PATH = '/api/agent/v3/create_agent_task'
export const TRAE_AGENT_V3_COMMIT_PATH = '/api/agent/v3/commit_toolcall_result'
export const TRAE_AGENT_V3_UPLOAD_URL_PATH = '/api/ide/v1/get_resource_upload_url'
export const TRAE_AGENT_V3_UPLOAD_COMMIT_PATH = '/api/ide/v1/commit_resource_upload_result'
export const TRAE_AGENT_V3_IDE_VERSION = '3.4.38'
export const TRAE_AGENT_V3_VERSION_CODE = '20261124'
export const TRAE_AGENT_V3_APP_ID = '6eefa01c-1036-4c7e-9ca5-d891f63bfcd8'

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
}

export interface AgentV3TaskContext {
  taskId: string
  agentRunId?: string
  conversationId: string
  pendingToolCallIds: string[]
  toolNames: Record<string, string>
}

export interface AgentV3ToolResult {
  toolCallId: string
  name: string
  content: string
  isError: boolean
}

const taskContexts = new Map<string, AgentV3TaskContext>()

/** Whether the agent-v3 task transport is enabled. Opt-in for now. */
export function isTraeAgentV3Enabled(): boolean {
  const raw = process.env.DSH_TRAE_AGENT_V3
  if (raw === undefined) return false
  const value = raw.trim().toLowerCase()
  return value === '1' || value === 'true' || value === 'yes'
}

/** Scheduled task context for the turn that will carry a tool result. */
export function rememberAgentV3TaskContext(key: string, context: AgentV3TaskContext): void {
  if (key !== '') taskContexts.set(key, context)
}

export function takeAgentV3TaskContext(key: string): AgentV3TaskContext | undefined {
  return key === '' ? undefined : taskContexts.get(key)
}

export function forgetAgentV3TaskContext(key: string): void {
  if (key !== '') taskContexts.delete(key)
}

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
    'X-Uid': identity.userId,
  }
}

/** Collect the tool results a wire conversation carries (OpenAI `role: tool` messages). */
export function collectAgentV3ToolResults(messages: unknown): AgentV3ToolResult[] {
  const results: AgentV3ToolResult[] = []
  if (!Array.isArray(messages)) return results
  for (const raw of messages) {
    const message = raw as Record<string, unknown> | null
    if (message?.role !== 'tool') continue
    const content = message.content
    results.push({
      toolCallId: typeof message.tool_call_id === 'string' ? message.tool_call_id : '',
      name: typeof message.name === 'string' ? message.name : '',
      content: typeof content === 'string'
        ? content
        : Array.isArray(content)
          ? content.filter((part: any) => part?.type === 'text').map((part: any) => String(part.text ?? '')).join('\n')
          : '',
      isError: message.isError === true,
    })
  }
  return results
}

/**
 * Turn OpenAI tool declarations into agent-v3's MCP server declarations.
 *
 * agent-v3 does not read the OpenAI `tools` array: the client tools live in an
 * MCP server named `client` (`full_label: "client_<name>"`, `input_schema` as a
 * JSON string), `mcp_tool_name` lists their names, and `available_tool_list`
 * carries the `client_` prefixed names the model matches against.
 */
export function buildAgentV3ToolSpecs(tools: unknown): AgentV3ToolSpecs {
  const specs: Array<Record<string, unknown>> = []
  const names: string[] = []
  const seen = new Set<string>()
  if (!Array.isArray(tools)) return { servers: [], names: {}, available: [] }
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
    seen.add(name)
  }
  if (specs.length === 0) return { servers: [], names: {}, available: [] }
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
  }
}

/**
 * Merge the argument fragments of one tool call.
 *
 * A later fragment that starts with what has been collected replaces it (the
 * gateway restarted the value); otherwise it is appended.
 */
export function mergeAgentV3ToolArguments(fragments: readonly unknown[]): Record<string, unknown> {
  const slots = new Map<string, { string: string; raw: unknown; isString: boolean }>()
  const order: string[] = []
  for (const fragment of fragments) {
    let object: unknown = fragment
    if (typeof fragment === 'string') {
      try {
        object = JSON.parse(fragment)
      } catch {
        continue
      }
    }
    if (object === null || typeof object !== 'object' || Array.isArray(object)) continue
    for (const [key, value] of Object.entries(object as Record<string, unknown>)) {
      if (!slots.has(key)) {
        slots.set(key, { string: '', raw: null, isString: false })
        order.push(key)
      }
      const slot = slots.get(key)!
      if (typeof value === 'string') {
        if (value === '') continue
        slot.isString = true
        if (slot.string !== '' && value.startsWith(slot.string)) slot.string = value
        else slot.string += value
      } else {
        slot.raw = value
      }
    }
  }
  if (order.length === 0) {
    for (let index = fragments.length - 1; index >= 0; index -= 1) {
      try {
        const fragment = fragments[index]
        const object = typeof fragment === 'string' ? JSON.parse(fragment) : fragment
        if (object !== null && typeof object === 'object' && !Array.isArray(object)) return object as Record<string, unknown>
      } catch {
        // A fragment that is not complete JSON cannot be recovered.
      }
    }
    return {}
  }
  const result: Record<string, unknown> = {}
  for (const key of order) {
    const slot = slots.get(key)!
    result[key] = slot.isString ? slot.string : slot.raw
  }
  return result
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

/** Current-turn images: inline data URLs from the trailing user message only. */
export function collectAgentV3CurrentImages(messages: unknown): Array<{ mime: string; data: Buffer }> {
  const images: Array<{ mime: string; data: Buffer }> = []
  if (!Array.isArray(messages)) return images
  let lastUser: Record<string, any> | undefined
  for (const message of messages) {
    if (message !== null && typeof message === 'object' && (message as any).role === 'user') lastUser = message as Record<string, any>
  }
  const content = lastUser?.content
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
  const storeUri = String(store.store_uri ?? store.storeUri ?? '').trim()
  const auth = String(store.auth ?? store.Authorization ?? '').trim()
  const sessionKey = String(info?.session_key ?? info?.sessionKey ?? '').trim()
  const hosts = info?.upload_hosts ?? info?.uploadHosts ?? []
  const host = Array.isArray(hosts) ? String(hosts[0] ?? '') : String(hosts ?? '')
  if (storeUri === '') throw new Error('image upload URL response has no store_uri')
  const putUrl = storeUri.startsWith('http')
    ? storeUri
    : `https://${host.replace(/\/$/, '')}/${storeUri.replace(/^\//, '')}`

  const putResponse = await fetchImpl(putUrl, {
    method: 'PUT',
    headers: {
      Authorization: auth,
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

function formatTranscript(messages: readonly Record<string, any>[]): string {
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
  return formatted.filter(part => part.length > 0).join('\n\n')
}

export interface AgentV3BodyOptions {
  identity: AgentV3Identity
  conversationId: string
  sessionId?: string
  imageIds?: string[]
  toolSpecs?: AgentV3ToolSpecs
  system?: string
  reasoningEffort?: string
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
  const transcript = formatTranscript(list)
  const prompt = `## Conversation Transcript\n\n${transcript}`
  const imageIds = Array.isArray(options.imageIds) ? options.imageIds : []
  const userMessages: Array<Record<string, unknown>> = [{ type: 'text', text_content: prompt }]
  const queryItems: Array<Record<string, unknown>> = [{ type: 'text', data: { content: prompt } }]
  for (const imageId of imageIds) {
    userMessages.push({ type: 'image', image_id: imageId })
    queryItems.push({ type: 'image', data: { image_id: imageId } })
  }
  const query = JSON.stringify(queryItems)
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
    raw_input: prompt,
    input: prompt,
    user_input: prompt,
    doc_type: '',
    sandbox_mode_enabled: 'true',
  }
  const specs = options.toolSpecs ?? { servers: [], names: {}, available: [] }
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
    query,
    user_input: {
      id: randomBytes(12).toString('hex'),
      messages: userMessages,
      query,
    },
    history_id_list: [],
    missing_history: null,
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

const BINARY_EXTENSIONS = new Set([
  'pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'odt', 'ods', 'odp',
  'zip', 'rar', '7z', 'tar', 'gz', 'bz2', 'xz',
  'png', 'jpg', 'jpeg', 'gif', 'bmp', 'webp', 'svg', 'ico', 'tiff',
  'mp3', 'mp4', 'wav', 'avi', 'mov', 'mkv', 'flac', 'ogg', 'webm',
  'exe', 'dll', 'so', 'dylib', 'bin', 'iso', 'wasm',
])

export function readTraeFileAsText(path: string, maxBytes = 512 * 1024):
  | { ok: true; name: string; content: string; truncated?: boolean }
  | { ok: false; name?: string; binary?: boolean; reason: string } {
  let stats
  try {
    stats = statSync(path)
  } catch (error) {
    return { ok: false, reason: `cannot read ${path}: ${error instanceof Error ? error.message : String(error)}` }
  }
  if (!stats.isFile()) return { ok: false, reason: `${path} is not a regular file` }
  const name = path.split(/[\\/]/).pop() ?? path
  const dot = name.lastIndexOf('.')
  if (dot >= 0 && BINARY_EXTENSIONS.has(name.slice(dot + 1).toLowerCase())) {
    return {
      ok: false,
      binary: true,
      name,
      reason: `${name} is a binary file (${stats.size} bytes); its content must be extracted by a document reader`,
    }
  }
  let content: string
  try {
    content = readFileSync(path, 'utf8')
  } catch (error) {
    return { ok: false, reason: `cannot read ${name}: ${error instanceof Error ? error.message : String(error)}` }
  }
  if (content.includes('\u0000')) {
    return { ok: false, binary: true, name, reason: `${name} looks binary (${stats.size} bytes)` }
  }
  if (content.length > maxBytes) return { ok: true, name, truncated: true, content: content.slice(0, maxBytes) }
  return { ok: true, name, content }
}

/**
 * DSH projects an attached file into the message text as `@<absolute path>`.
 * The model cannot read a path on the user's machine, so the file's text is
 * inlined into the trailing user message; binary files are reported by name.
 */
export function inlineAgentV3LocalFiles(messages: unknown): unknown {
  if (!Array.isArray(messages)) return messages
  const notes: string[] = []
  for (const raw of messages) {
    const message = raw as Record<string, any> | null
    if (message === null || typeof message !== 'object') continue
    const text = contentText(message.content)
    if (text === '') continue
    for (const match of text.matchAll(/@((?:[A-Za-z]:\\|\/)[^\s"'<>|]+)/g)) {
      const file = readTraeFileAsText(match[1]!)
      if (file.ok) {
        notes.push(`\n\n--- 文件内容: ${file.name}${file.truncated === true ? ' (已截断)' : ''} ---\n${file.content}`)
      } else if (file.binary === true) {
        notes.push(`\n\n--- 附件: ${file.name ?? match[1]} ---\n${file.reason}`)
      }
    }
  }
  if (notes.length === 0) return messages
  const copy = messages.map(row => ({ ...(row as Record<string, unknown>) }))
  let index = copy.length - 1
  while (index >= 0 && copy[index]!.role !== 'user') index -= 1
  if (index < 0) return messages
  const target = copy[index]!
  const addition = notes.join('')
  if (typeof target.content === 'string') target.content = `${target.content}${addition}`
  else if (Array.isArray(target.content)) target.content = [...target.content as unknown[], { type: 'text', text: addition }]
  else target.content = addition
  return copy
}

export interface AgentV3TranslateOptions {
  conversationId: string
  knownTools?: ReadonlySet<string>
  taskContext?: AgentV3TaskContext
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
  const slots = new Map<string, { id: string; rawName: string; fragments: unknown[]; order: number }>()
  let order = 0
  let closed = false

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (event: string, data: unknown): void => {
        controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`))
      }
      const finish = (): void => {
        if (closed) return
        closed = true
        const calls: Array<Record<string, unknown>> = []
        const toolNames: Record<string, string> = {}
        for (const slot of [...slots.values()].sort((a, b) => a.order - b.order)) {
          if (slot.rawName === '') continue
          const merged = mergeAgentV3ToolArguments(slot.fragments)
          const allowed = options.knownTools ?? new Set<string>()
          const unwrapped = unwrapAgentV3ToolCall(slot.rawName, merged, allowed)
          if (unwrapped.name === '') continue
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
        if (calls.length > 0 && taskId !== undefined) {
          rememberAgentV3TaskContext(options.conversationId, {
            taskId,
            ...(agentRunId === undefined ? {} : { agentRunId }),
            conversationId: options.conversationId,
            pendingToolCallIds: calls.map(call => String(call.id)),
            toolNames,
          })
        } else if (calls.length === 0) {
          forgetAgentV3TaskContext(options.conversationId)
        }
        send('done', { finish_reason: calls.length > 0 ? 'tool_calls' : 'stop' })
        controller.close()
      }

      const dispatch = (event: string, raw: Record<string, any>): void => {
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
            slot = { id, rawName: name, fragments: [], order: order++ }
            slots.set(key, slot)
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
          return
        }
        if (event === 'turn_completion') {
          finish()
        }
      }

      try {
        let buffer = ''
        let currentEvent = ''
        let currentData = ''
        let eof = false
        for (;;) {
          if (closed) break
          const read = await reader.read()
          if (read.done) {
            buffer += decoder.decode()
            buffer += '\n\n'
            eof = true
          } else {
            buffer += decoder.decode(read.value, { stream: true })
          }
          let newline: number
          while ((newline = buffer.indexOf('\n')) !== -1) {
            const line = buffer.slice(0, newline)
            buffer = buffer.slice(newline + 1)
            if (line.trim().length === 0) {
              if (currentEvent !== '' || currentData.trim() !== '') {
                let raw: Record<string, any> | undefined
                try {
                  const parsed = JSON.parse(currentData)
                  if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) raw = parsed as Record<string, any>
                } catch {
                  raw = undefined
                }
                const name = currentEvent
                currentEvent = ''
                currentData = ''
                if (name !== '' && raw !== undefined) dispatch(name, raw)
              }
              continue
            }
            const trimmed = line.trim()
            if (trimmed.startsWith('event:')) currentEvent = trimmed.slice(6).trim()
            else if (trimmed.startsWith('data:')) currentData += trimmed.slice(5)
          }
          if (eof) {
            if (!closed) finish()
            break
          }
        }
        if (!closed) finish()
      } catch (error) {
        if (!closed) {
          closed = true
          controller.error(error)
        }
      } finally {
        try { reader.releaseLock() } catch { /* ignore */ }
      }
    },
    cancel() {
      void reader.cancel().catch(() => {})
    },
  })
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}
