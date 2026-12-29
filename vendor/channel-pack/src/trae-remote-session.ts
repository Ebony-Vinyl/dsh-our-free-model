/**
 * TRAE remote chat-session transport (opt-in via
 * `DSH_TRAE_REMOTE_SESSION=1`).
 *
 * ## Why
 *
 * The adapter's default chat route posts directly to `llm_utils_chat` /
 * `llm_raw_chat`. The official TRAE CN desktop client (appVersion 3.4.38)
 * instead creates a remote SOLO session and subscribes to its event stream —
 * see dsh-our-free-model#1460 evidence C:
 *
 *   1. `POST {base}/chat_sessions`
 *        → `{code:0,data:{chat_session_id,message_id,...}}`
 *   2. `GET {base}/chat_sessions/{id}/events?reply_to_message_id={message_id}`
 *        → `text/event-stream`
 *
 * The event stream is not the SOLO SSE the adapter already consumes. Assistant
 * text arrives as `plan_item` events whose `thought` field is **cumulative per
 * plan-item id**; `token_usage` / `done` / `error` carry the rest. This module
 * translates that stream back into the exact SOLO frames `trae-adapter.ts`
 * `consumeSse` parses.
 *
 * ## Scope / limits
 *
 * - Opt-in and default off. A disabled or inapplicable request returns
 *   `undefined` without opening a socket, so the caller keeps its existing
 *   fallback route unchanged.
 * - Pure text only: any tool/tool-result/image part makes the request
 *   inapplicable. There is no tool-call loop and no image upload here.
 * - The official client also opens an `explorer` WebSocket for sandbox/file
 *   work. That is deliberately out of scope.
 * - Identity fields are derived from the stored TRAE credential. Values the
 *   credential does not expose (notably `web_id`) are omitted instead of
 *   fabricated. The CN constants (`region`, `scope`, `tenant`, versions) are
 *   pinned to the 3.4.38 capture rather than inherited from product-level
 *   values that also serve other endpoints.
 * - Tokens, full headers and request bodies are never logged.
 */

import { createHash, randomUUID } from 'node:crypto'
import { parseTraeErrorBody, traeErrorFields } from './trae-errors.js'
import { traeChatDeviceId, traeChatMachineId, type TraeCredential } from './trae.js'

/** Default remote API base captured from the CN desktop client. */
export const TRAE_REMOTE_SESSION_DEFAULT_BASE_URL = 'https://api5-normal.mchost.guru/api/remote/v1'
/** `appVersion` / IDE version sent by the captured client. */
export const TRAE_REMOTE_SESSION_APP_VERSION = '3.4.38'
/** Alias used by the `x-ide-version` header. */
export const TRAE_REMOTE_SESSION_IDE_VERSION = TRAE_REMOTE_SESSION_APP_VERSION
/** `x-ide-version-code` / build date sent by the captured client. */
export const TRAE_REMOTE_SESSION_IDE_VERSION_CODE = '20261124'
/** `package-type` for the CN stable desktop build. */
export const TRAE_REMOTE_SESSION_PACKAGE_TYPE = 'stable_cn'
/** Agent identity required by the remote session endpoint. */
export const TRAE_REMOTE_SESSION_AGENT = 'solo_agent_remote'
/** Session creation is a small control request; do not make fallback wait 5 min. */
export const TRAE_REMOTE_SESSION_CREATE_TIMEOUT_MS = 30_000
/** Total lifetime of the translated event stream. */
export const TRAE_REMOTE_SESSION_TIMEOUT_MS = 300_000
/** Maximum gap between upstream stream chunks before the turn is failed. */
export const TRAE_REMOTE_SESSION_IDLE_TIMEOUT_MS = 60_000
/** Default TTL for remote chat-session incremental snapshots. */
export const TRAE_REMOTE_SESSION_DEFAULT_HISTORY_TTL_MS = 30 * 60_000
const MAX_REMOTE_SNAPSHOTS = 512

export interface TraeRemoteSessionSnapshot {
  chatSessionId: string
  messageId: string
  covered: number
  prefixHash: string
  updatedAt: number
}

const remoteSnapshots = new Map<string, TraeRemoteSessionSnapshot>()

function remoteSnapshotTtlMs(): number {
  const raw = process.env.DSH_TRAE_REMOTE_SESSION_TTL_MS
  if (raw !== undefined) {
    const parsed = Number(raw.trim())
    if (Number.isFinite(parsed) && parsed > 0) return Math.floor(parsed)
  }
  return TRAE_REMOTE_SESSION_DEFAULT_HISTORY_TTL_MS
}

function remoteSnapshotKey(credential: Pick<TraeCredential, 'uid'>, sessionId: string | undefined): string {
  const uid = typeof credential.uid === 'string' ? credential.uid.trim() : ''
  const sid = typeof sessionId === 'string' ? sessionId.trim() : ''
  if (uid === '' || sid === '') return ''
  return `${uid}:${sid}`
}

function remotePrefixHash(messages: readonly TraeRemoteSessionMessage[], system: string | undefined, covered: number): string {
  return createHash('sha256')
    .update(JSON.stringify({ system: system ?? '', messages: messages.slice(0, covered) }))
    .digest('hex')
}

export function rememberTraeRemoteSessionSnapshot(key: string, snapshot: TraeRemoteSessionSnapshot): void {
  if (key === '') return
  remoteSnapshots.delete(key)
  remoteSnapshots.set(key, { ...snapshot })
  if (remoteSnapshots.size > MAX_REMOTE_SNAPSHOTS) remoteSnapshots.delete(remoteSnapshots.keys().next().value!)
}

export function takeTraeRemoteSessionSnapshot(
  key: string,
  now = Date.now(),
  ttlMs = remoteSnapshotTtlMs(),
): TraeRemoteSessionSnapshot | undefined {
  if (key === '') return undefined
  const snapshot = remoteSnapshots.get(key)
  if (snapshot === undefined) return undefined
  if (now - snapshot.updatedAt > ttlMs) {
    remoteSnapshots.delete(key)
    return undefined
  }
  return { ...snapshot }
}

export function forgetTraeRemoteSessionSnapshot(key: string): void {
  if (key !== '') remoteSnapshots.delete(key)
}

export function resetTraeRemoteSessionSnapshots(): void {
  remoteSnapshots.clear()
}

/**
 * `common_params` identity values. Only fields with a real source are emitted;
 * `web_id` has no source in the plugin credential and is therefore optional.
 */
export interface TraeRemoteSessionIdentity {
  user_unique_id?: string
  biz_user_id?: string
  web_id?: string
  region?: string
  scope?: string
  tenant?: string
}

/** OpenAI-wire message shape produced by `serializeTraeMessages`. */
export interface TraeRemoteSessionMessage {
  role?: unknown
  content?: unknown
  tool_calls?: unknown
}

/** Inputs accepted by {@link isTraeRemoteSessionApplicable}. */
export interface TraeRemoteSessionApplicableInput {
  messages: readonly TraeRemoteSessionMessage[]
  system?: string
  tools?: readonly unknown[]
  toolChoice?: unknown
}

/** Optional logger; the adapter passes its own `logger.warn`. */
export interface TraeRemoteSessionLogger {
  warn(message: string): void
}

/** One remote-session turn. */
export interface TraeRemoteSessionRequest extends TraeRemoteSessionApplicableInput {
  /** Model id as the adapter knows it (sent as `model_name`). */
  model: string
  /** Catalog `config_name`; defaults to {@link model}. */
  configName?: string
  /** Route metadata flag; custom models are normally filtered out already. */
  isCustomModel?: boolean
  /** Extra `custom_model` fields from the caller, merged last. */
  customModel?: Record<string, unknown>
  /** Overrides for the derived `common_params` identity fields. */
  identity?: TraeRemoteSessionIdentity
  /** Host session id used to reuse the remote chat session incrementally. */
  sessionId?: string
  signal?: AbortSignal
  fetchImpl?: typeof fetch
  /** Base URL override; defaults to `DSH_TRAE_REMOTE_BASE_URL` or the CN base. */
  baseUrl?: string
  /** Per-request timeout for `POST /chat_sessions`. */
  createTimeoutMs?: number
  /** Timeout for the `GET .../events` connection phase. */
  connectTimeoutMs?: number
  /** Total lifetime of the event stream. */
  timeoutMs?: number
  /** Maximum gap between upstream stream chunks. */
  idleTimeoutMs?: number
  logger?: TraeRemoteSessionLogger
}

/** Whether the opt-in transport is enabled (`1` / `true` / `yes`). */
export function isTraeRemoteSessionEnabled(): boolean {
  const raw = process.env.DSH_TRAE_REMOTE_SESSION
  if (raw === undefined) return false
  const value = raw.trim().toLowerCase()
  return value === '1' || value === 'true' || value === 'yes'
}

/** Remote API base URL, honouring `DSH_TRAE_REMOTE_BASE_URL`. */
export function traeRemoteSessionBaseUrl(override?: string): string {
  const raw = override?.trim()
    || process.env.DSH_TRAE_REMOTE_BASE_URL?.trim()
    || TRAE_REMOTE_SESSION_DEFAULT_BASE_URL
  return raw.replace(/\/+$/, '')
}

/**
 * Flatten a wire message's content into text.
 *
 * Returns `undefined` for anything that is not a string or an array of
 * `{type:'text',text}` blocks, so image/tool/reasoning parts make the request
 * inapplicable rather than being silently dropped.
 */
function textOfContent(content: unknown): string | undefined {
  if (typeof content === 'string') return content
  if (content === undefined || content === null) return ''
  if (!Array.isArray(content)) return undefined
  const parts: string[] = []
  for (const block of content) {
    if (typeof block === 'string') {
      parts.push(block)
      continue
    }
    if (block === null || typeof block !== 'object') return undefined
    const record = block as Record<string, unknown>
    if (record.type !== 'text' || typeof record.text !== 'string') return undefined
    parts.push(record.text)
  }
  return parts.join('')
}

function meaningfulToolCalls(value: unknown): boolean {
  if (value === undefined || value === null) return false
  return !Array.isArray(value) || value.length > 0
}

/**
 * Pure text + no tools + at least one non-empty message.
 *
 * This check is deliberately independent from the enable flag so callers can
 * reason about the transport without mutating the environment.
 */
export function isTraeRemoteSessionApplicable(input: TraeRemoteSessionApplicableInput): boolean {
  if (!Array.isArray(input.messages) || input.messages.length === 0) return false
  if (input.tools !== undefined && (!Array.isArray(input.tools) || input.tools.length > 0)) return false
  if (input.toolChoice !== undefined && input.toolChoice !== null && input.toolChoice !== 'none') return false
  if (input.system !== undefined && typeof input.system !== 'string') return false

  let hasText = typeof input.system === 'string' && input.system.trim().length > 0
  for (const message of input.messages) {
    if (typeof message.role !== 'string') return false
    const role = message.role.trim().toLowerCase()
    if (role !== 'system' && role !== 'developer' && role !== 'user' && role !== 'assistant') return false
    if (meaningfulToolCalls(message.tool_calls)) return false
    const text = textOfContent(message.content)
    if (text === undefined) return false
    if (text.trim().length > 0) hasText = true
  }
  return hasText
}

/**
 * Derive `common_params` identity fields from the credential.
 *
 * `uid` is the only stable user identifier the plugin stores, so it backs both
 * user ids. `web_id` has no source and stays absent unless the caller supplies
 * an override. CN region/scope/tenant are fixed by the captured transport.
 */
export function traeRemoteSessionIdentity(
  credential: Pick<TraeCredential, 'uid'>,
  overrides: TraeRemoteSessionIdentity = {},
): TraeRemoteSessionIdentity {
  const uid = typeof credential.uid === 'string' ? credential.uid.trim() : ''
  const identity: TraeRemoteSessionIdentity = {
    ...(uid.length > 0 ? { user_unique_id: uid, biz_user_id: uid } : {}),
    region: 'CN',
    scope: 'marscode-cn',
    tenant: 'marscode',
  }
  for (const key of ['user_unique_id', 'biz_user_id', 'web_id', 'region', 'scope', 'tenant'] as const) {
    const value = overrides[key]
    if (typeof value === 'string' && value.trim().length > 0) identity[key] = value.trim()
  }
  return identity
}

/** Build the JSON-string `common_params` embedded in `initial_message`. */
function buildCommonParams(credential: Pick<TraeCredential, 'uid'>, request: TraeRemoteSessionRequest): string {
  const params: Record<string, unknown> = {
    quality: 'stable',
    app_version: TRAE_REMOTE_SESSION_APP_VERSION,
    ...traeRemoteSessionIdentity(credential, request.identity),
    is_privacy_mode: 0,
    privacy_mode: 'off',
    solo_chat_mode: 'code',
  }
  return JSON.stringify(params)
}

function buildTranscript(request: TraeRemoteSessionRequest): string {
  const parts: string[] = []
  if (typeof request.system === 'string' && request.system.length > 0) {
    parts.push(`[System]\n${request.system}`)
  }
  for (const message of request.messages) {
    const text = textOfContent(message.content) ?? ''
    if (text.length === 0) continue
    const role = typeof message.role === 'string' ? message.role.trim().toLowerCase() : ''
    if (role === 'system' || role === 'developer') parts.push(`[System]\n${text}`)
    else if (role === 'assistant') parts.push(`[Assistant]\n${text}`)
    else parts.push(text)
  }
  return parts.join('\n\n')
}

/**
 * Build `POST /chat_sessions`. Exported so tests and diagnostics can inspect the
 * exact body without opening a socket.
 */
export function buildTraeRemoteSessionBody(
  credential: Pick<TraeCredential, 'uid'>,
  request: TraeRemoteSessionRequest,
): Record<string, unknown> {
  const configName = request.configName?.trim() || request.model
  return {
    mode: 'code',
    environment_id: 'default',
    initial_message: {
      chat_session_id: '',
      content: [],
      query: JSON.stringify([{ type: 'text', data: { content: buildTranscript(request) } }]),
      model_name: request.model,
      agent_type: TRAE_REMOTE_SESSION_AGENT,
      agent_id: TRAE_REMOTE_SESSION_AGENT,
      model_selection_strategy: 'manual',
      custom_model: {
        config_name: configName,
        is_custom_model: request.isCustomModel === true,
        ...request.customModel,
      },
      common_params: buildCommonParams(credential, request),
    },
    env: 'remote',
    auto_create_project: false,
    origin: 'web',
  }
}

/** Build the captured CN 3.4.38 header set for both requests. */
export function buildTraeRemoteSessionHeaders(
  credential: Pick<TraeCredential, 'access_token' | 'uid' | 'machine_id' | 'device_id'>,
  requestId = `req_${randomUUID()}`,
): Record<string, string> {
  return {
    Authorization: `Cloud-IDE-JWT ${credential.access_token}`,
    'x-ide-token': credential.access_token,
    'Content-Type': 'application/json',
    Accept: 'text/event-stream',
    'x-user-region': 'CN',
    'x-device-id': traeChatDeviceId(credential as TraeCredential),
    'x-machine-id': traeChatMachineId(credential as TraeCredential),
    'x-app-version': TRAE_REMOTE_SESSION_APP_VERSION,
    'x-ide-version': TRAE_REMOTE_SESSION_IDE_VERSION,
    'x-ide-version-code': TRAE_REMOTE_SESSION_IDE_VERSION_CODE,
    'package-type': TRAE_REMOTE_SESSION_PACKAGE_TYPE,
    'x-request-id': requestId,
    'User-Agent': 'TraeClient/TTNet',
  }
}

interface RemoteSessionIds {
  sessionId: string
  messageId: string
}

class RemoteSessionTimeout extends Error {
  readonly kind: 'total' | 'idle'

  constructor(kind: 'total' | 'idle') {
    super(kind === 'idle' ? 'trae remote session idle timeout' : 'trae remote session timed out')
    this.name = 'TraeRemoteSessionTimeout'
    this.kind = kind
  }
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message.length > 0) return error.message
  try {
    return String(error)
  } catch {
    return 'unknown error'
  }
}

function shortReason(error: unknown): string {
  return errorMessage(error)
    .replace(/Cloud-IDE-JWT\s+\S+/gi, 'Cloud-IDE-JWT <redacted>')
    .replace(/Bearer\s+\S+/gi, 'Bearer <redacted>')
    .replace(/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, '<redacted-jwt>')
    .replace(/\s+/g, ' ')
    .slice(0, 160)
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('Aborted', 'AbortError')
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw abortReason(signal)
}

function logWarning(logger: TraeRemoteSessionLogger | undefined, message: string): void {
  if (logger !== undefined) logger.warn(message)
  else console.warn(message)
}

/** Build `POST /chat_sessions/{id}/messages` body containing only new messages. */
export function buildTraeRemoteMessageBody(
  credential: Pick<TraeCredential, 'uid'>,
  request: TraeRemoteSessionRequest,
  chatSessionId: string,
  newMessages: readonly TraeRemoteSessionMessage[],
): Record<string, unknown> {
  const configName = request.configName?.trim() || request.model
  const query = JSON.stringify([{ type: 'text', data: { content: buildTranscript({ ...request, system: undefined, messages: newMessages }) } }])
  return {
    chat_session_id: chatSessionId,
    content: [],
    query,
    model_name: request.model,
    agent_type: TRAE_REMOTE_SESSION_AGENT,
    agent_id: TRAE_REMOTE_SESSION_AGENT,
    model_selection_strategy: 'manual',
    custom_model: {
      config_name: configName,
      is_custom_model: request.isCustomModel === true,
      ...request.customModel,
    },
    common_params: buildCommonParams(credential, request),
  }
}

async function appendRemoteMessage(
  credential: TraeCredential,
  request: TraeRemoteSessionRequest,
  chatSessionId: string,
  newMessages: readonly TraeRemoteSessionMessage[],
  baseUrl: string,
  fetchImpl: typeof fetch,
  controller: AbortController,
  timeoutMs: number,
): Promise<RemoteSessionIds> {
  const signal = request.signal
  const timer = setTimeout(() => controller.abort(new Error('trae remote session message timeout')), timeoutMs)
  const combined = signal === undefined ? controller.signal : AbortSignal.any([signal, controller.signal])
  try {
    const body = JSON.stringify(buildTraeRemoteMessageBody(credential, request, chatSessionId, newMessages))
    const response = await fetchImpl(`${baseUrl}/chat_sessions/${encodeURIComponent(chatSessionId)}/messages`, {
      method: 'POST',
      headers: buildTraeRemoteSessionHeaders(credential),
      body,
      signal: combined,
    })
    const text = await response.text()
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    let json: unknown
    try {
      json = JSON.parse(text)
    } catch {
      throw new Error('invalid message response')
    }
    if (json === null || typeof json !== 'object') throw new Error('invalid message response')
    const envelope = json as Record<string, unknown>
    const code = envelope.code
    if (code !== 0 && code !== '0') {
      const fields = parseTraeErrorBody(text)
      throw new Error(fields.code === undefined ? 'message rejected' : `code=${fields.code}`)
    }
    const data = envelope.data
    if (data === null || typeof data !== 'object') throw new Error('message response missing data')
    const record = data as Record<string, unknown>
    const messageId = typeof record.message_id === 'string' ? record.message_id.trim() : ''
    if (messageId.length === 0) throw new Error('message response missing id')
    return { sessionId: chatSessionId, messageId }
  } finally {
    clearTimeout(timer)
  }
}

async function createRemoteSession(
  credential: TraeCredential,
  request: TraeRemoteSessionRequest,
  baseUrl: string,
  fetchImpl: typeof fetch,
  controller: AbortController,
  timeoutMs: number,
): Promise<RemoteSessionIds> {
  const signal = request.signal
  const timer = setTimeout(() => controller.abort(new Error('trae remote session create timeout')), timeoutMs)
  const combined = signal === undefined ? controller.signal : AbortSignal.any([signal, controller.signal])
  try {
    const body = JSON.stringify(buildTraeRemoteSessionBody(credential, request))
    const response = await fetchImpl(`${baseUrl}/chat_sessions`, {
      method: 'POST',
      headers: buildTraeRemoteSessionHeaders(credential),
      body,
      signal: combined,
    })
    const text = await response.text()
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    let json: unknown
    try {
      json = JSON.parse(text)
    } catch {
      throw new Error('invalid session response')
    }
    if (json === null || typeof json !== 'object') throw new Error('invalid session response')
    const envelope = json as Record<string, unknown>
    const code = envelope.code
    if (code !== 0 && code !== '0') {
      const fields = parseTraeErrorBody(text)
      throw new Error(fields.code === undefined ? 'session rejected' : `code=${fields.code}`)
    }
    const data = envelope.data
    if (data === null || typeof data !== 'object') throw new Error('session response missing data')
    const record = data as Record<string, unknown>
    const sessionId = typeof record.chat_session_id === 'string' ? record.chat_session_id.trim() : ''
    const messageId = typeof record.message_id === 'string' ? record.message_id.trim() : ''
    if (sessionId.length === 0 || messageId.length === 0) throw new Error('session response missing ids')
    return { sessionId, messageId }
  } finally {
    clearTimeout(timer)
  }
}

async function openRemoteEvents(
  credential: TraeCredential,
  ids: RemoteSessionIds,
  request: TraeRemoteSessionRequest,
  baseUrl: string,
  fetchImpl: typeof fetch,
  controller: AbortController,
  timeoutMs: number,
): Promise<Response> {
  const signal = request.signal
  const timer = setTimeout(() => controller.abort(new Error('trae remote session connect timeout')), timeoutMs)
  const combined = signal === undefined ? controller.signal : AbortSignal.any([signal, controller.signal])
  try {
    const url = `${baseUrl}/chat_sessions/${encodeURIComponent(ids.sessionId)}/events`
      + `?reply_to_message_id=${encodeURIComponent(ids.messageId)}`
    return await fetchImpl(url, {
      method: 'GET',
      headers: buildTraeRemoteSessionHeaders(credential),
      signal: combined,
    })
  } finally {
    clearTimeout(timer)
  }
}

interface ParsedFrame {
  event: string
  data: unknown
  raw: string
}

function parseFrameData(raw: string): unknown {
  const text = raw.trim()
  if (text.length === 0) return undefined
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

/**
 * Translate the remote event stream into SOLO frames.
 *
 * Mapping (identical to the shape documented on `consumeSse`):
 *
 * | upstream | emitted |
 * |---|---|
 * | `plan_item` (`data.id` + cumulative `data.thought`) | `event: output\ndata:{"response":"<new suffix>"}` |
 * | `token_usage` | `event: token_usage\ndata:<upstream object>` |
 * | `done` | `event: done\ndata:<upstream object>` |
 * | `error` | `event: error\ndata:{"code":...,"message":...}` |
 *
 * Plan-item thoughts are cumulative and are concatenated in first-seen order;
 * a shorter thought for an already-seen id is ignored (longest wins).
 */
export function translateTraeRemoteSessionStream(
  response: Response,
  options: {
    signal?: AbortSignal
    /** Controller whose signal was passed to the upstream `fetch`. */
    controller?: AbortController
    timeoutMs?: number
    idleTimeoutMs?: number
    onDone?: () => void
  } = {},
): Response {
  if (response.body === null) throw new Error('trae remote session: empty event stream')

  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  const encoder = new TextEncoder()
  const signal = options.signal
  const upstream = options.controller ?? new AbortController()
  const totalTimeoutMs = options.timeoutMs ?? TRAE_REMOTE_SESSION_TIMEOUT_MS
  const idleTimeoutMs = options.idleTimeoutMs ?? TRAE_REMOTE_SESSION_IDLE_TIMEOUT_MS

  const order: string[] = []
  const thoughts = new Map<string, string>()
  let sent = 0
  let buffer = ''
  let eventName = ''
  const dataLines: string[] = []
  let closed = false
  let cleaned = false
  let totalTimer: ReturnType<typeof setTimeout> | undefined
  let idleTimer: ReturnType<typeof setTimeout> | undefined
  let timeoutKind: 'total' | 'idle' | undefined
  let frameCount = 0
  let onAbort: () => void = () => {}

  const cleanup = (): void => {
    if (cleaned) return
    cleaned = true
    if (totalTimer !== undefined) clearTimeout(totalTimer)
    if (idleTimer !== undefined) clearTimeout(idleTimer)
    signal?.removeEventListener('abort', onAbort)
    void reader.cancel().catch(() => {})
    try {
      reader.releaseLock()
    } catch {
      // A pending read still holds the lock; cancel() above settles it.
    }
  }

  const stopUpstream = (reason?: unknown): void => {
    if (!upstream.signal.aborted) upstream.abort(reason)
    void reader.cancel(reason).catch(() => {})
  }

  onAbort = (): void => {
    timeoutKind = undefined
    stopUpstream(signal === undefined ? undefined : abortReason(signal))
  }
  if (signal !== undefined) {
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
  }

  const armIdle = (): void => {
    if (idleTimeoutMs <= 0) return
    if (idleTimer !== undefined) clearTimeout(idleTimer)
    idleTimer = setTimeout(() => {
      timeoutKind = 'idle'
      stopUpstream(new RemoteSessionTimeout('idle'))
    }, idleTimeoutMs)
  }

  if (totalTimeoutMs > 0) {
    totalTimer = setTimeout(() => {
      timeoutKind = 'total'
      stopUpstream(new RemoteSessionTimeout('total'))
    }, totalTimeoutMs)
  }

  const closeStream = (controller: ReadableStreamDefaultController<Uint8Array>): void => {
    if (closed) return
    closed = true
    cleanup()
    try {
      controller.close()
    } catch {
      // Already closed by a consumer cancellation.
    }
  }

  const failStream = (
    controller: ReadableStreamDefaultController<Uint8Array>,
    message: string,
  ): void => {
    if (closed) return
    try {
      controller.enqueue(encoder.encode(`event: error\ndata: ${JSON.stringify({ message })}\n\n`))
    } catch {
      // Consumer already cancelled.
    }
    closeStream(controller)
  }

  const emitOutput = (delta: string): Uint8Array =>
    encoder.encode(`event: output\ndata: ${JSON.stringify({ response: delta })}\n\n`)

  const dispatchFrame = (
    controller: ReadableStreamDefaultController<Uint8Array>,
    frame: ParsedFrame,
  ): boolean => {
    if (frame.event === 'plan_item') {
      const data = asRecord(frame.data)
      if (data === undefined) return false
      const id = typeof data.id === 'string'
        ? data.id
        : typeof data.id === 'number' && Number.isFinite(data.id) ? String(data.id) : ''
      const thought = typeof data.thought === 'string' ? data.thought : ''
      if (id.length === 0) return false
      if (!thoughts.has(id)) order.push(id)
      const previous = thoughts.get(id) ?? ''
      if (thought.length >= previous.length) thoughts.set(id, thought)
      const full = order.map((item) => thoughts.get(item) ?? '').join('')
      if (full.length > sent) {
        controller.enqueue(emitOutput(full.slice(sent)))
        sent = full.length
        frameCount += 1
      }
      return false
    }
    if (frame.event === 'token_usage') {
      const data = frame.data === undefined || frame.data === null ? {} : frame.data
      controller.enqueue(encoder.encode(`event: token_usage\ndata: ${JSON.stringify(data)}\n\n`))
      frameCount += 1
      return false
    }
    if (frame.event === 'done') {
      const data = frame.data === undefined || frame.data === null ? {} : frame.data
      options.onDone?.()
      controller.enqueue(encoder.encode(`event: done\ndata: ${JSON.stringify(data)}\n\n`))
      frameCount += 1
      return true
    }
    if (frame.event === 'error') {
      const data = asRecord(frame.data)
      const rawCode = data?.code ?? data?.Code
      const fields = data === undefined ? {} : traeErrorFields(data)
      const code = fields.code
        ?? (typeof rawCode === 'string' && rawCode.trim().length > 0 ? rawCode.trim() : undefined)
      const rawMessage = frame.raw.trim().slice(0, 500)
      const payload: Record<string, unknown> = {
        ...(code === undefined ? {} : { code }),
        message: fields.message ?? (rawMessage.length > 0 ? rawMessage : 'trae remote session error'),
      }
      controller.enqueue(encoder.encode(`event: error\ndata: ${JSON.stringify(payload)}\n\n`))
      frameCount += 1
      return true
    }
    return false
  }

  const processBuffer = (
    controller: ReadableStreamDefaultController<Uint8Array>,
  ): { terminal: boolean } => {
    let newline: number
    while ((newline = buffer.indexOf('\n')) !== -1) {
      let line = buffer.slice(0, newline)
      buffer = buffer.slice(newline + 1)
      if (line.endsWith('\r')) line = line.slice(0, -1)
      if (line.length === 0) {
        if (eventName.length === 0 && dataLines.length === 0) continue
        const rawData = dataLines.join('\n')
        const frame: ParsedFrame = {
          event: eventName.length > 0 ? eventName.trim() : 'message',
          data: parseFrameData(rawData),
          raw: rawData,
        }
        eventName = ''
        dataLines.length = 0
        if (dispatchFrame(controller, frame)) return { terminal: true }
        continue
      }
      if (line.startsWith(':')) continue
      const colon = line.indexOf(':')
      const field = colon === -1 ? line : line.slice(0, colon)
      let value = colon === -1 ? '' : line.slice(colon + 1)
      if (value.startsWith(' ')) value = value.slice(1)
      if (field === 'event') eventName = value
      else if (field === 'data') dataLines.push(value)
    }
    return { terminal: false }
  }

  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (closed) return
      try {
        for (;;) {
          if (closed) return
          const emittedBefore = frameCount
          const processed = processBuffer(controller)
          if (processed.terminal) {
            closeStream(controller)
            return
          }
          // Hand enqueued frames back to the consumer before reading further so
          // a fast upstream cannot outrun the consumer's backpressure.
          if (frameCount > emittedBefore) return
          armIdle()
          const { value, done } = await reader.read()
          if (idleTimer !== undefined) {
            clearTimeout(idleTimer)
            idleTimer = undefined
          }
          if (signal?.aborted) throw abortReason(signal)
          if (timeoutKind !== undefined) throw new RemoteSessionTimeout(timeoutKind)
          if (done) {
            buffer += decoder.decode()
            buffer += '\n\n'
            processBuffer(controller)
            closeStream(controller)
            return
          }
          buffer += decoder.decode(value, { stream: true })
        }
      } catch (error) {
        if (closed) return
        if (signal?.aborted) {
          closed = true
          cleanup()
          try {
            controller.error(abortReason(signal))
          } catch {
            // Consumer already gone.
          }
          return
        }
        if (timeoutKind !== undefined || error instanceof RemoteSessionTimeout) {
          const kind = timeoutKind ?? (error as RemoteSessionTimeout).kind
          failStream(controller, kind === 'idle'
            ? 'trae remote session idle timeout'
            : 'trae remote session timed out')
          return
        }
        failStream(controller, `trae remote session stream failed: ${shortReason(error)}`)
      }
    },
    cancel(reason) {
      closed = true
      cleanup()
      stopUpstream(reason)
    },
  })

  return new Response(body, {
    status: 200,
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    },
  })
}

/**
 * Send one pure-text turn through the remote chat-session transport.
 *
 * Returns `undefined` when the transport is disabled, the request contains
 * tools/images, or session creation / event-stream connection fails before any
 * frame is emitted. Once the translated stream has been handed back, upstream
 * and transport failures are surfaced as `event: error` frames so the existing
 * `consumeSse` path can classify them.
 */
export async function sendTraeRemoteSession(
  credential: TraeCredential,
  request: TraeRemoteSessionRequest,
): Promise<Response | undefined> {
  if (!isTraeRemoteSessionEnabled()) return undefined
  if (!isTraeRemoteSessionApplicable(request)) return undefined
  if (typeof credential.access_token !== 'string' || credential.access_token.trim().length === 0) return undefined
  if (typeof request.model !== 'string' || request.model.trim().length === 0) return undefined

  const signal = request.signal
  throwIfAborted(signal)
  const fetchImpl = request.fetchImpl ?? fetch
  const baseUrl = traeRemoteSessionBaseUrl(request.baseUrl)
  const snapshotKey = remoteSnapshotKey(credential, request.sessionId)
  const snapshot = snapshotKey !== '' ? takeTraeRemoteSessionSnapshot(snapshotKey) : undefined
  const canContinue = snapshot !== undefined
    && snapshot.covered > 0
    && request.messages.length > snapshot.covered
    && remotePrefixHash(request.messages, request.system, snapshot.covered) === snapshot.prefixHash
  const timeoutMs = request.createTimeoutMs ?? TRAE_REMOTE_SESSION_CREATE_TIMEOUT_MS
  const connectTimeoutMs = request.connectTimeoutMs ?? TRAE_REMOTE_SESSION_CREATE_TIMEOUT_MS

  const openForIds = async (ids: RemoteSessionIds): Promise<{ upstream: Response; streamController: AbortController } | undefined> => {
    const streamController = new AbortController()
    let upstream: Response
    try {
      upstream = await openRemoteEvents(credential, ids, request, baseUrl, fetchImpl, streamController, connectTimeoutMs)
    } catch (error) {
      if (signal?.aborted) throw abortReason(signal)
      logWarning(request.logger, `[trae-remote-session] events stream failed (${shortReason(error)})`)
      return undefined
    }
    if (!upstream.ok || upstream.body === null) {
      await upstream.body?.cancel().catch(() => {})
      logWarning(request.logger, `[trae-remote-session] events stream failed (HTTP ${upstream.status})`)
      return undefined
    }
    if (signal?.aborted) {
      await upstream.body.cancel().catch(() => {})
      throw abortReason(signal)
    }
    return { upstream, streamController }
  }

  let ids: RemoteSessionIds | undefined
  let opened: { upstream: Response; streamController: AbortController } | undefined
  if (canContinue && snapshot !== undefined) {
    try {
      ids = await appendRemoteMessage(
        credential,
        request,
        snapshot.chatSessionId,
        request.messages.slice(snapshot.covered),
        baseUrl,
        fetchImpl,
        new AbortController(),
        timeoutMs,
      )
      opened = await openForIds(ids)
    } catch (error) {
      if (signal?.aborted) throw abortReason(signal)
      logWarning(request.logger, `[trae-remote-session] continue session failed (${shortReason(error)}); recreating`)
      ids = undefined
      opened = undefined
    }
    if (opened === undefined) forgetTraeRemoteSessionSnapshot(snapshotKey)
  }

  if (ids === undefined || opened === undefined) {
    try {
      ids = await createRemoteSession(
        credential,
        request,
        baseUrl,
        fetchImpl,
        new AbortController(),
        timeoutMs,
      )
    } catch (error) {
      if (signal?.aborted) throw abortReason(signal)
      logWarning(request.logger, `[trae-remote-session] create session failed (${shortReason(error)})`)
      return undefined
    }
    opened = await openForIds(ids)
    if (opened === undefined) return undefined
  }

  const finalIds = ids
  return translateTraeRemoteSessionStream(opened.upstream, {
    signal,
    controller: opened.streamController,
    timeoutMs: request.timeoutMs,
    idleTimeoutMs: request.idleTimeoutMs,
    onDone: () => {
      if (snapshotKey === '') return
      rememberTraeRemoteSessionSnapshot(snapshotKey, {
        chatSessionId: finalIds.sessionId,
        messageId: finalIds.messageId,
        covered: request.messages.length,
        prefixHash: remotePrefixHash(request.messages, request.system, request.messages.length),
        updatedAt: Date.now(),
      })
    },
  })
}
