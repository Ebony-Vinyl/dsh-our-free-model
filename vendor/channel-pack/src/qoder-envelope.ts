/**
 * Qoder 加密推理端点的**响应解包**。
 *
 * ## 为什么需要
 *
 * 加密端点 `agent_chat_generation` 的响应是 SSE，但每帧多一层信封：
 *
 * ```
 * data:{"headers":{...},"body":"{\"choices\":[{\"delta\":{\"content\":\"Q\"}}]}","statusCodeValue":200,"statusCode":"OK"}
 *                               ↑ 这里才是标准 OpenAI chunk（JSON 字符串）
 * ```
 *
 * ⚠️ **内层 `body` 并未加密** —— 只有**请求**体需要 WASM 加密。
 * 因此这里只做「剥信封」，不涉及任何解密。
 *
 * 剥完后就是标准的 OpenAI SSE，可直接交给 `consumeOpenAiSse`。
 *
 * ## 错误形态
 *
 * 失败时内层 `body` 是业务错误 JSON（`[FAIL]node:... msg:...`），
 * 必须**抛出**而不是当成无内容 —— 否则会重演「静默停止」那个缺陷。
 *
 * ⚠️ **转发时必须保留 `code` 字段**（真实缺陷，用户报障 2026-09-27）：
 * 旧实现把内层 `{code, message}` 降级重组为 `{error:{message:"… (code)"}}`，
 * 把 `code` 拼成文案后缀并**丢掉字段** —— 于是下游
 * `consumeOpenAiSse` 的排队识别（依赖顶层 `code === '10605'`）**永远不命中**，
 * 排队错误被归为 `SERVER`，harness 用 500…8000ms 快退避重试 5 次
 * （共约 15.5 秒），而服务端要求等 30 秒 —— **永远等不到**。
 * 现在改为保真转发 `{code, message, type}`。
 */
import { LlmError } from '@deepseek-ai/dsh-llm'
import { isBillingBusinessCode } from './model-queue.js'

/** 信封里的单帧结构。 */
interface QoderEnvelope {
  headers?: Record<string, unknown>
  body?: unknown
  statusCodeValue?: number
  statusCode?: string
}

/** 从信封 JSON 文本里取出内层 OpenAI 帧文本；无法识别时返回 null。 */
function innerTextOf(payload: string): string | null {
  let envelope: QoderEnvelope
  try {
    envelope = JSON.parse(payload) as QoderEnvelope
  } catch {
    return null
  }
  // 不是信封（缺 body 字段）→ 视为已经是标准帧
  if (envelope.body === undefined) return null
  return typeof envelope.body === 'string' ? envelope.body : JSON.stringify(envelope.body)
}

/** 内层帧的**结构分类**（不再靠 `includes('"choices"')` 嗅探）。 */
type InnerKind =
  /** 正常 chunk：有 `choices` 数组或 `usage`。 */
  | 'chunk'
  /** 业务错误：显式带 `code` / `message` / `error` / `statusCodeValue` / `type`。 */
  | 'error'
  /** 心跳/空帧：无任何可消费内容（`null`、空串、`{}`、裸标量）。 */
  | 'heartbeat'

/**
 * 按 **JSON 结构**给内层帧分类。
 *
 * ⚠️ 旧实现是**字符串嗅探**（`!inner.includes('"choices"')` 即判业务错误），
 * 有两个方向相反的缺陷：
 *   ① `body: null` 经 `JSON.stringify` 变成 `'null'` → 「不含 choices」
 *      → **心跳帧被当成业务错误** ⇒ 模型正常回完内容却报失败（issue IKJOZ8）；
 *   ② 错误文案里恰好含 `"choices"` 的帧会被当正常帧**静默透传**。
 */
function classifyInner(inner: string): InnerKind {
  const trimmed = inner.trim()
  if (trimmed.length === 0) return 'heartbeat'
  // ⚠️ 保留旧的子串语义（含 `[DONE]` 即视为正常帧），避免回归
  if (trimmed.includes('[DONE]')) return 'chunk'
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    // 解析不了的原文：按业务错误处理（保持旧行为，如纯文本错误体）
    return 'error'
  }
  // ⚠️ `typeof null === 'object'` —— 必须**先**判 null，否则下面会把它
  // 当成普通对象、落到「无任何错误字段 ⇒ heartbeat」，而空对象同理。
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return 'heartbeat'
  }
  const obj = parsed as Record<string, unknown>
  // ⚠️ `choices: []` 也算正常帧（`stream_options.include_usage` 的末帧形态）
  if (Array.isArray(obj.choices) || obj.usage !== undefined) return 'chunk'
  if (
    obj.code !== undefined
    || obj.message !== undefined
    || obj.error !== undefined
    || obj.statusCodeValue !== undefined
    || obj.type !== undefined
  ) {
    return 'error'
  }
  return 'heartbeat'
}

/**
 * 把信封 SSE 转成标准 OpenAI SSE。
 *
 * 逐帧处理 `data:` 行；非 `data:` 行（如 `event:finish`）原样保留，
 * `[DONE]` 原样传递。
 */
export function unwrapQoderEnvelopePayload(payload: string): string | null {
  const inner = innerTextOf(payload)
  if (inner === null) return null
  return inner
}

/**
 * 把 Qoder 信封 SSE 流转成标准 OpenAI SSE 流。
 *
 * @param response 原始响应（`body` 必须是可读流）。
 * @returns 新的 `Response`，其 body 为标准 OpenAI SSE 文本流。
 */
export function unwrapQoderEnvelopeStream(response: Response, label: string): Response {
  const upstream = response.body
  if (upstream === null) {
    throw new LlmError(`${label}: 响应没有 body`, 'SERVER')
  }

  const decoder = new TextDecoder('utf-8')
  const encoder = new TextEncoder()
  let buffer = ''

  const processLine = (line: string, controller: TransformStreamDefaultController<Uint8Array>): void => {
    const emit = (value: unknown): void => {
      controller.enqueue(encoder.encode(`data: ${JSON.stringify(value)}\n`))
    }
    if (line === '') {
      controller.enqueue(encoder.encode('\n'))
      return
    }
    if (!line.startsWith('data:')) {
      // 保留 event: 等行，便于诊断。
      controller.enqueue(encoder.encode(`${line}\n`))
      return
    }

    const payload = line.slice(5).trim()
    if (payload === '[DONE]') {
      controller.enqueue(encoder.encode('data: [DONE]\n'))
      return
    }

    const inner = innerTextOf(payload)
    if (inner === null) {
      // 无 body 的失败帧也要按外层状态处理。保留业务码及其他字段，
      // 以便下游识别排队、额度和购买提示；choices 不能掩盖失败状态。
      try {
        const frame: unknown = JSON.parse(payload)
        if (typeof frame === 'object' && frame !== null && !Array.isArray(frame)) {
          const record = frame as Record<string, unknown>
          const status = record.statusCodeValue
          if (typeof status === 'number' && status >= 400) {
            const { choices: _choices, error, ...rest } = record
            const errorObject = typeof error === 'object' && error !== null && !Array.isArray(error)
              ? error as Record<string, unknown> : undefined
            const errorText = typeof error === 'string' ? error
              : error !== undefined && error !== null ? JSON.stringify(error) : undefined
            const message = typeof record.message === 'string' ? record.message
              : typeof errorObject?.message === 'string' ? errorObject.message
                : errorText ?? `${label}: upstream status ${status}`
            const normalizedError = errorObject === undefined ? undefined
              : { ...errorObject, message: typeof errorObject.message === 'string' ? errorObject.message : message }
            // 下游先处理 error 再检查业务码；额度码需优先走额度分支。
            const errorFields = normalizedError === undefined ? {}
              : isBillingBusinessCode(record.code) ? { qoderError: normalizedError } : { error: normalizedError }
            emit({ ...rest, ...errorFields, message, type: 'model_error' })
            return
          }
        }
      } catch { /* 非 JSON 的普通帧原样透传。 */ }
      controller.enqueue(encoder.encode(`data: ${payload}\n`))
      return
    }

    const kind = classifyInner(inner)
    // 社区插件也优先检查外层状态，避免失败被当作心跳或普通响应。
    const envelope = JSON.parse(payload) as QoderEnvelope
    if (kind !== 'error' && typeof envelope.statusCodeValue === 'number' && envelope.statusCodeValue >= 400) {
      emit({
        code: envelope.statusCodeValue,
        message: `${label}: upstream status ${envelope.statusCodeValue}`,
        type: 'model_error',
      })
      return
    }
    // 空信封是心跳，不传给下游作为错误或 null 帧。
    if (kind === 'heartbeat') return

    if (kind === 'error') {
      let code: unknown
      let message = inner
      let fields: Record<string, unknown> = {}
      try {
        const parsed: unknown = JSON.parse(inner)
        if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
          fields = parsed as Record<string, unknown>
          if (fields.code !== undefined) code = fields.code
          if (typeof fields.message === 'string') message = fields.message
        }
      } catch { /* 保留非 JSON 错误原文。 */ }
      // code 与 message 必须分别保留：排队码 10605 和其中的等待时间
      // 需要下游解析，不能把业务码拼接进 message。
      emit({ ...fields, ...(code === undefined ? {} : { code }), message, type: 'model_error' })
      return
    }

    controller.enqueue(encoder.encode(`data: ${inner}\n`))
  }

  const transform = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      buffer += decoder.decode(chunk, { stream: true })
      let newline: number
      while ((newline = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, newline).replace(/\r$/, '')
        buffer = buffer.slice(newline + 1)
        processLine(line, controller)
      }
    },
    flush(controller) {
      buffer += decoder.decode()
      if (buffer.length > 0) processLine(buffer.replace(/\r$/, ''), controller)
    },
  })

  return new Response(upstream.pipeThrough(transform), {
    status: response.status,
    statusText: response.statusText,
    headers: { 'Content-Type': 'text/event-stream' },
  })
}
