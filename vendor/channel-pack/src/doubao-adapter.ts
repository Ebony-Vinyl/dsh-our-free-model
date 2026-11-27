/**
 * 豆包 LLM 适配器。
 *
 * 与其它渠道最大的差别：豆包**没有 OpenAI 兼容端点**。请求体要按客户端的三段
 * 结构拼（见 `doubao-protocol.ts`），响应要按 `id/event/data` 三行一帧读，思考
 * 在 `10040` 块里，工具调用只能靠提示词模拟。因此本适配器不复用
 * `openai-compat`，而是自己完成「DSH 消息 → 豆包提示词」「豆包帧 → StreamChunk」
 * 两次转换。
 *
 * 支持面（刻意收敛，做不到的事不摆进选择器）：
 * - 文本对话 + 思考透传；
 * - 工具调用（提示词模拟，`DSH_DOUBAO_TOOL_EMULATION=0` 可关）；
 * - 多账号（按模型限流选号由账号池负责）；
 * - **不支持**图片输入、「工作任务」模型、插件技能（图片生成等）：它们依赖
 *   客户端运行时或额外协议，本渠道不承诺。
 *
 * @module doubao-adapter
 */

import type { Context } from '@deepseek-ai/cordis'
import type { CredentialRef } from '@deepseek-ai/dsh-credentials'
import {
  LlmAdapter,
  LlmError,
  ReasoningEffortId,
  ToolCallId,
} from '@deepseek-ai/dsh-llm'
import type {
  GenerateOptions,
  LlmModelInfo,
  LlmProviderInfo,
  LlmResolvedModelInfo,
  StreamChunk,
} from '@deepseek-ai/dsh-llm'

import { AccountPool, providerCatalogVisible } from './account-pool.js'
import { RemoteCatalogGate } from './remote-catalog-gate.js'
import { registerAdapterIdempotent } from './llm-register-compat.js'
import { normalizeHarnessMessages, type HarnessMessageLike } from './message-shape.js'
import { readWithIdleTimeout } from './sse.js'
import {
  DOUBAO,
  DOUBAO_DEFAULT_REASONING_LEVEL_ID,
  DOUBAO_FALLBACK_MODELS,
  DOUBAO_REASONING_LEVELS,
  findDoubaoFallbackModel,
  findDoubaoReasoningLevel,
  type DoubaoProduct,
} from './doubao-product.js'
import {
  assembleDoubaoText,
  buildDoubaoChatBody,
  buildDoubaoPrompt,
  buildDoubaoToolContract,
  classifyDoubaoFailure,
  collectDoubaoBlocks,
  createDoubaoBlockState,
  DoubaoTextFilter,
  doubaoHeaders,
  doubaoQueryUrl,
  parseDoubaoCatalog,
  parseDoubaoFrames,
  type DoubaoCollected,
  type DoubaoCredential,
  type DoubaoModelEntry,
  type DoubaoPromptMessage,
} from './doubao-protocol.js'

/** 适配器构造选项（与其它渠道同形，RPC / index 直接复用）。 */
export interface DoubaoAdapterOptions {
  /** 默认单凭据 ref（手动 cookie 路径）。 */
  credentialRef?: CredentialRef
  /** 解析本轮要用哪个账号的凭据；入参是模型 id（账号池按模型限流选号）。 */
  resolveCredential: (modelId?: string) => Promise<DoubaoCredential | undefined>
  /** 静默续期；豆包没有可续期材料，实现通常会抛终态错误。 */
  refresh: (accountId?: string, reason?: 'auth') => Promise<void>
  /** 多账号池。 */
  accountPool?: AccountPool
  /** 注入的 fetch（单测用）。 */
  fetchImpl?: typeof fetch
  /** 产品配置；默认 {@link DOUBAO}。 */
  product?: DoubaoProduct
}

/** 工具模拟开关（默认开）。 */
const TOOL_EMULATION_ENV = 'DSH_DOUBAO_TOOL_EMULATION'

function toolEmulationEnabled(): boolean {
  return process.env[TOOL_EMULATION_ENV] !== '0'
}

/** 安全读错误文案。 */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 从错误体里抠业务码（豆包错误是 `{code, msg}`）。 */
function readBusinessCode(text: string): number | undefined {
  try {
    const parsed = JSON.parse(text) as { code?: unknown }
    return typeof parsed.code === 'number' ? parsed.code : undefined
  } catch {
    return undefined
  }
}

/** 判断消息里是否带图片（`content` 是分段数组时）。 */
function hasImagePart(content: unknown): boolean {
  if (!Array.isArray(content)) return false
  return content.some((part) => part !== null && typeof part === 'object'
    && (part as Record<string, unknown>).type === 'image')
}

/** 带空闲超时地读一段流；超时即 abort 整条连接。 */
async function readWithTimeout(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  timeoutMs: number,
  controller: AbortController,
): Promise<StreamReadResult> {
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort(new Error('豆包流超过空闲上限'))
      reject(new LlmError('豆包流超过空闲上限（服务端长时间没有输出）', 'TRANSPORT'))
    }, timeoutMs)
  })
  try {
    return await Promise.race([reader.read() as Promise<StreamReadResult>, timeout])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/** 思考/正文块的状态（决定何时发 block-start / block-end）。 */
interface OpenBlock {
  index: number
  open: boolean
  text: string
}

/** 思考/正文块的状态（决定何时发 block-start / block-end）。 */
interface OpenBlock {
  index: number
  open: boolean
  text: string
}

/** 与 `ReadableStreamReadResult` 等价的最小形状（不依赖 DOM lib）。 */
interface StreamReadResult {
  done: boolean
  value?: Uint8Array
}

/** 豆包适配器。 */
export class DoubaoAdapter extends LlmAdapter {
  private readonly product: DoubaoProduct
  private readonly fetcher: typeof fetch
  private readonly catalogGate = new RemoteCatalogGate()
  private remoteModels: DoubaoModelEntry[] | undefined
  private remoteMeta = new Map<string, DoubaoModelEntry>()

  constructor(private readonly options: DoubaoAdapterOptions) {
    super()
    this.product = options.product ?? DOUBAO
    this.fetcher = options.fetchImpl ?? fetch
  }

  /** provider 路由描述。 */
  providerInfo(provider: string): LlmProviderInfo {
    const id = typeof provider === 'string' && provider.length > 0 ? provider : this.product.id
    return { id, name: this.product.displayName }
  }

  /** 全量目录（不受用户黑名单影响，设置页要靠它显示已关闭的模型）。 */
  listAllModels(): readonly { id: string; name: string }[] {
    const source = this.remoteModels ?? DOUBAO_FALLBACK_MODELS
    return source.map((model) => ({ id: model.id, name: model.name }))
  }

  /** 懒加载远端目录：并发去重 + 失败冷却由 `RemoteCatalogGate` 负责。 */
  private async ensureRemoteModels(): Promise<void> {
    if (this.remoteModels !== undefined) return
    if (!await providerCatalogVisible(this.options.accountPool, this.product.id)) return
    const credential = await this.options.resolveCredential()
    if (credential === undefined) return
    await this.catalogGate.run(async () => {
      const models = await this.fetchCatalog(credential)
      if (models.length === 0) return false
      this.remoteModels = models
      this.remoteMeta = new Map(models.map((model) => [model.id, model]))
      return true
    })
  }

  /** 拉一次 `brief_list` 菜单（失败返回空数组，由兜底表兜住）。 */
  private async fetchCatalog(credential: DoubaoCredential): Promise<DoubaoModelEntry[]> {
    try {
      const response = await this.fetcher(`${this.product.origin}${this.product.catalogPath}`, {
        method: 'POST',
        headers: { ...doubaoHeaders(credential), 'content-type': 'application/json' },
        body: JSON.stringify({ entry_keys: ['coco_deep_thinking'], need_full_model_list: true }),
        signal: AbortSignal.timeout(this.product.requestTimeoutMs),
      })
      if (!response.ok) return []
      return parseDoubaoCatalog(await response.json())
    } catch {
      return []
    }
  }

  /** 某模型是否支持思考（远端声明优先；没声明时仅「豆包快速」按关处理）。 */
  private reasoningSupported(model: string): boolean {
    const entry = this.remoteMeta.get(model)
    if (entry !== undefined) return entry.reasoning
    return findDoubaoFallbackModel(model)?.reasoning ?? model !== '0'
  }

  /** 某模型自己的档位阶梯（远端菜单优先，兜底阶梯次之）。 */
  private levelsFor(model: string): readonly { id: string; name: string; level: number }[] {
    const entry = this.remoteMeta.get(model)
    if (entry?.levels !== undefined && entry.levels.length > 0) return entry.levels
    return DOUBAO_REASONING_LEVELS
  }

  async listModels(_provider: string): Promise<readonly LlmModelInfo[]> {
    if (!await providerCatalogVisible(this.options.accountPool, this.product.id)) return []
    await this.ensureRemoteModels()
    const source = this.remoteModels ?? DOUBAO_FALLBACK_MODELS
    const disabled = this.options.accountPool?.disabledModelsFor(this.product.id)
    const listed = disabled === undefined || disabled.size === 0
      ? source
      : source.filter((model) => !disabled.has(model.id))
    return listed.map((model) => ({
      provider: this.product.id,
      id: model.id,
      name: model.name,
      ...model.badge === undefined ? {} : { description: `额度倍率 ${model.badge}` },
      // 豆包端点只收文本块，图片会在 stream() 里明确报错（见那里的说明）。
      inputModalities: ['text'] as const,
    }))
  }

  async resolveModel(provider: string, model: string, _signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    await this.ensureRemoteModels()
    const name = this.remoteMeta.get(model)?.name ?? findDoubaoFallbackModel(model)?.name ?? model
    const resolved: LlmResolvedModelInfo = {
      provider,
      id: model,
      name,
      inputModalities: ['text'],
      context: { contextWindow: this.product.contextWindow },
      defaultMaxTokens: this.product.maxTokens,
    }
    if (this.reasoningSupported(model)) {
      const levels = this.levelsFor(model)
      if (levels.length > 0) {
        const defaultLevel = findDoubaoReasoningLevel(DOUBAO_DEFAULT_REASONING_LEVEL_ID)
        const defaultMatch = levels.find((level) => level.level === defaultLevel.level) ?? levels[0]
        resolved.reasoning = {
          efforts: levels.map((level) => ({
            id: ReasoningEffortId(level.id),
            name: level.name,
          })),
          defaultEffort: ReasoningEffortId(defaultMatch.id),
        }
      }
    }
    return resolved
  }

  async prepareCall(
    provider: string,
    model: string,
    signal?: AbortSignal,
  ): Promise<{ model: LlmResolvedModelInfo; stream: (options: GenerateOptions) => AsyncIterable<StreamChunk> }> {
    return {
      model: await this.resolveModel(provider, model, signal),
      stream: (options: GenerateOptions) => this.stream(options),
    }
  }

  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    await this.ensureRemoteModels()

    // 1. 凭据（按模型选号：限流标记是 per-model 的，必须把 model 透传进去）
    const credential = await this.options.resolveCredential(options.model)
    if (credential === undefined) {
      throw new LlmError('豆包：没有可用凭据，请先在 EAC router 的豆包卡片里登录', 'MISSING_CREDENTIAL')
    }

    // 2. 图片明确拒绝：豆包请求体只有 text_block，塞不进图片；静默丢弃会让
    //    用户以为模型「看到了」图。
    for (const message of options.messages) {
      if (hasImagePart(message.content)) {
        throw new LlmError(
          `豆包模型 "${options.model}" 不支持图片输入；请改用文字描述图片内容。`,
          'UNSUPPORTED_CONTENT',
        )
      }
    }

    // 3. 提示词 / 档位 / 工具契约
    const modelKey = options.model
    const reasoning = this.reasoningSupported(modelKey)
    const level = findDoubaoReasoningLevel(reasoning ? options.reasoningEffort : undefined)
    const tools = toolEmulationEnabled() ? options.tools ?? [] : []
    // 0.1.5 / 0.1.7 两种历史形状先归一到仓库通用形状，再压成提示词：
    // 工具结果在旧版是 user 里的包裹块、新版是一等 `role:'tool'` 消息。
    const prompt = buildDoubaoPrompt(
      options.system,
      normalizeHarnessMessages(options.messages as unknown as readonly HarnessMessageLike[]) as readonly DoubaoPromptMessage[],
    )
    const contract = tools.length === 0 ? '' : buildDoubaoToolContract(
      tools.map((tool) => ({
        name: tool.name,
        ...tool.description === undefined ? {} : { description: tool.description },
        ...tool.parameters === undefined ? {} : { parameters: tool.parameters },
      })),
    )
    const body = JSON.stringify(buildDoubaoChatBody({
      prompt,
      modelKey,
      level,
      deepThink: reasoning && level.level > 0,
      ...contract === '' ? {} : { toolContract: contract },
    }))

    // 4. 请求（连接超时 + 空闲超时都由本地 controller 管，`options.signal` 联动）
    const controller = new AbortController()
    const onAbort = (): void => controller.abort(options.signal?.reason)
    if (options.signal !== undefined) {
      if (options.signal.aborted) onAbort()
      else options.signal.addEventListener('abort', onAbort, { once: true })
    }
    const cleanup = (): void => options.signal?.removeEventListener('abort', onAbort)
    try {
      let response: Response
      try {
        response = await this.fetcher(
          doubaoQueryUrl(`${this.product.origin}${this.product.chatPath}`, credential.pairs.msToken),
          {
            method: 'POST',
            headers: { ...doubaoHeaders(credential), 'content-type': 'application/json' },
            body,
            signal: controller.signal,
          },
        )
      } catch (error) {
        if (controller.signal.aborted) throw error
        throw new LlmError(`豆包：请求发送失败：${errorMessage(error)}`, 'TRANSPORT')
      }

      if (!response.ok) {
        const text = await response.text().catch(() => '')
        const code = readBusinessCode(text)
        const failure = classifyDoubaoFailure({ status: response.status, code, message: text.slice(0, 300) })
        if (failure.kind === 'auth') {
          throw new LlmError(`豆包：${failure.message}`, 'AUTH', { status: response.status })
        }
        if (failure.kind === 'rate') {
          throw new LlmError(`豆包：${failure.message}`, 'RATE_LIMIT', { status: response.status })
        }
        if (failure.kind === 'server') {
          throw new LlmError(`豆包：${failure.message}`, 'SERVER', { status: response.status })
        }
        throw new LlmError(`豆包：${failure.message}`, 'SERVER', { status: response.status })
      }

      const reader = response.body?.getReader()
      if (reader === undefined) throw new LlmError('豆包：响应没有正文', 'EMPTY_RESPONSE')

      // 5. 逐帧解析。正文分两处来：开头在 `STREAM_MSG_NOTIFY`，余下是
      //    `STREAM_CHUNK` / `CHUNK_DELTA` 的增量或累计补丁。分桶收集后由
      //    `assembleDoubaoText` 判重，再对合并结果做「新前缀」差分。
      //    `FULL_MSG_NOTIFY` 必须跳过——它带的是**用户自己的提问**，收进来
      //    会把提示词当回答复述一遍。
      const notified: DoubaoCollected = { answer: [], thinking: [] }
      const chunked: DoubaoCollected = { answer: [], thinking: [] }
      const state = createDoubaoBlockState()
      const filter = new DoubaoTextFilter()
      const reasoningBlock: OpenBlock = { index: 0, open: false, text: '' }
      const textBlock: OpenBlock = { index: 1, open: false, text: '' }
      let emittedAnswer = ''
      let emittedThinking = ''
      let sawReplyEnd = false
      let sawAnyFrame = false
      let decoderBuffer = ''
      const decoder = new TextDecoder()

      try {
        while (true) {
          const { done, value } = await readWithIdleTimeout(reader, this.product.streamIdleTimeoutMs, 'doubao', controller.signal)
          if (done) break
          decoderBuffer += decoder.decode(value, { stream: true })
          const { frames, rest } = parseDoubaoFrames(decoderBuffer)
          decoderBuffer = rest
          for (const frame of frames) {
            sawAnyFrame = true
            if (frame.event === 'SSE_REPLY_END') {
              sawReplyEnd = true
              continue
            }
            // 用户提问帧 / 纯确认帧：不是模型输出。
            if (frame.event === 'FULL_MSG_NOTIFY' || frame.event === 'SSE_ACK') continue
            if (frame.event === 'STREAM_ERROR' || frame.event === 'SSE_ERROR') {
              const parsed = safeJson(frame.data)
              const code = readBusinessCode(frame.data)
              const failure = classifyDoubaoFailure({
                code,
                message: typeof parsed === 'object' && parsed !== null
                  ? String((parsed as Record<string, unknown>).message ?? '')
                  : frame.data.slice(0, 200),
              })
              const errorKind: 'RATE_LIMIT' | 'AUTH' | 'PERMISSION' | 'SERVER' = failure.kind === 'rate'
                ? 'RATE_LIMIT'
                : failure.kind === 'auth'
                  ? 'AUTH'
                  : failure.kind === 'content'
                    ? 'PERMISSION'
                    : 'SERVER'
              throw new LlmError(`豆包：${failure.message}`, errorKind)
            }
            if (frame.data === '' || frame.data === '[DONE]') continue
            const parsed = safeJson(frame.data)
            if (parsed === undefined) continue
            collectDoubaoBlocks(
              parsed,
              frame.event === 'STREAM_MSG_NOTIFY' ? notified : chunked,
              state,
            )
          }

          // 差分吐出正文与思考
          const answerNow = assembleDoubaoText(notified.answer.join(''), chunked.answer.join(''))
          if (answerNow.length > emittedAnswer.length) {
            const delta = answerNow.slice(emittedAnswer.length)
            emittedAnswer = answerNow
            if (!textBlock.open) {
              // 首个正文片段到达：先把思考块收口，再开正文块。
              if (reasoningBlock.open) {
                yield { type: 'block-end', index: reasoningBlock.index, block: { type: 'reasoning', text: reasoningBlock.text } }
                reasoningBlock.open = false
              }
              textBlock.open = true
              yield { type: 'block-start', index: textBlock.index, blockType: 'text' }
            }
            const visible = filter.push(delta)
            textBlock.text += visible
            if (visible !== '') yield { type: 'text-delta', index: textBlock.index, text: visible }
          }
          const thinkingNow = assembleDoubaoText(notified.thinking.join(''), chunked.thinking.join(''))
          if (thinkingNow.length > emittedThinking.length) {
            const delta = thinkingNow.slice(emittedThinking.length)
            emittedThinking = thinkingNow
            if (!reasoningBlock.open) {
              reasoningBlock.open = true
              yield { type: 'block-start', index: reasoningBlock.index, blockType: 'reasoning' }
            }
            reasoningBlock.text += delta
            yield { type: 'reasoning-delta', index: reasoningBlock.index, text: delta }
          }
        }
      } catch (error) {
        if (error instanceof LlmError) throw error
        throw new LlmError(`豆包：读取流失败：${errorMessage(error)}`, controller.signal.aborted ? 'TRANSPORT' : 'TRANSPORT')
      } finally {
        reader.releaseLock?.()
      }

      // 6. 收尾：吐净过滤器尾巴，再把工具调用作为独立块发出。
      const tail = filter.finish()
      if (tail.text !== '') {
        textBlock.text += tail.text
        if (!textBlock.open) {
          textBlock.open = true
          yield { type: 'block-start', index: textBlock.index, blockType: 'text' }
        }
        yield { type: 'text-delta', index: textBlock.index, text: tail.text }
      }
      if (reasoningBlock.open) {
        yield { type: 'block-end', index: reasoningBlock.index, block: { type: 'reasoning', text: reasoningBlock.text } }
        reasoningBlock.open = false
      }
      if (textBlock.open) {
        yield { type: 'block-end', index: textBlock.index, block: { type: 'text', text: textBlock.text } }
        textBlock.open = false
      }

      const declared = new Set(tools.map((tool) => tool.name))
      const calls = tail.calls.filter((call) => declared.has(call.name))
      for (let i = 0; i < calls.length; i++) {
        const call = calls[i]
        const index = textBlock.index + 1 + i
        const id = ToolCallId(`doubao-${crypto.randomUUID()}`)
        const args = JSON.stringify(call.arguments)
        yield { type: 'block-start', index, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index, id, name: call.name, argumentsDelta: args }
        yield { type: 'block-end', index, block: { type: 'tool-call', id, name: call.name, arguments: args } }
      }

      // 7. 没有回复结束帧 = 截断；一句内容都没有 = 空响应。两者都要报，
      //    不能静默 finish。
      if (!sawReplyEnd && sawAnyFrame) {
        throw new LlmError(classifyDoubaoFailure({ truncated: true }).message, 'TRANSPORT')
      }
      if (emittedAnswer.trim() === '' && calls.length === 0 && emittedThinking.trim() === '') {
        throw new LlmError('豆包：模型没有返回任何内容', 'EMPTY_RESPONSE')
      }

      // `FinishReason` 是 `{ kind }` 对象（不是字符串）：`tool-calls` 带连字符。
      yield { type: 'finish', reason: calls.length > 0 ? { kind: 'tool-calls' } : { kind: 'stop' } }
    } finally {
      cleanup()
    }
  }
}

/** 安全 JSON 解析。 */
function safeJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/** 在 `ctx.llm` 上注册豆包 provider 路由。 */
export function registerDoubaoLlm(ctx: Context, options: DoubaoAdapterOptions): DoubaoAdapter {
  const product = options.product ?? DOUBAO
  const adapter = new DoubaoAdapter(options)
  registerAdapterIdempotent(ctx.llm, [product.id], adapter)
  return adapter
}
