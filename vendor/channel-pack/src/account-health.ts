import { AsyncLocalStorage } from 'node:async_hooks'
import { createAccountHealth } from '../../../src/account-health.js'
import { retryAfterMsFromResponse } from './retry-after.js'
import type { RateLimitSpread } from './rate-limit-spread.js'

type Health = ReturnType<typeof createAccountHealth>
type Pending = {
  ticket: NonNullable<ReturnType<Health['begin']>>
  account: string
  status?: number
  retryAfterMs?: number
  kind?: string
  until?: number
}
type Context = {
  health?: Health
  provider: string
  model: string
  signal?: AbortSignal
  account?: string
  attempt?: Pending
  /** 「限流打散」控制器；省缺时按关闭处理（不延迟、不记延迟窗口）。 */
  spread?: RateLimitSpread
}
const active = new AsyncLocalStorage<Context>()

// A single stream can visit several accounts, or send again on the same one.
// Never infer its account from the last request made by the provider.
export function noteAccount(provider: string, account: string): void {
  const state = active.getStore()
  if (state?.provider === provider && account) state.account = account
}
export function noteCooldown(account: string, until: number): void {
  const pending = active.getStore()?.attempt
  if (pending?.account === account) pending.until = until
}
export function noteKind(kind: string): void {
  const pending = active.getStore()?.attempt
  if (pending && kind !== 'none') pending.kind = kind
}
function settle(state: Context, ok: boolean, error?: unknown, aborted = false) {
  const pending = state.attempt
  if (!pending) return
  state.attempt = undefined
  const cause = error as { code?: string; status?: number; retryAfterMs?: number; failure?: { providerRetryAfterMs?: number } } | undefined
  pending.ticket.finish(ok ? undefined : {
    kind: pending.kind, status: pending.status ?? cause?.status, code: cause?.code,
    aborted: aborted || state.signal?.aborted, until: pending.until,
    retryAfterMs: pending.retryAfterMs ?? cause?.retryAfterMs ?? cause?.failure?.providerRetryAfterMs,
  })
}

export function failAttempt(error: unknown): void {
  const state = active.getStore()
  if (state) settle(state, false, error)
}

// Only inference dispatches enter here, never account discovery, refresh,
// catalog, captcha or billing traffic. Resolve time measures response headers.
export async function dispatchAttempt(
  send: () => Promise<Response>,
  account?: string,
  beforeSend?: () => void,
): Promise<Response> {
  const state = active.getStore()
  if (!state) {
    beforeSend?.()
    return send()
  }
  settle(state, false)
  // 「限流打散 · 延迟」：仅在实际发出推理请求前等待。开关关闭或观测已慢时
  // `delayMsFor` 返回 0，行为与改动前逐字节一致。放在 ticket 判断**之前** ——
  // 错开的是「请求发出时刻」，与有没有可记健康度的账号无关。
  const delayMs = state.spread?.delayMsFor(state.provider, state.model) ?? 0
  if (delayMs > 0) await pause(delayMs, state.signal)
  // A local refusal after the wait is not an inference attempt.
  beforeSend?.()
  const id = account || state.account
  const ticket = id && state.health?.begin('channel', state.provider, id, 'account:' + state.provider + '/' + state.model)
  if (!ticket) {
    const started = Date.now()
    const response = await send()
    state.spread?.recordLatency(state.provider, state.model, Date.now() - started)
    return response
  }
  const pending = state.attempt = { ticket, account: id } as Pending
  try {
    const started = Date.now()
    const response = await send()
    state.spread?.recordLatency(state.provider, state.model, Date.now() - started)
    ticket.first()
    pending.status = response.status
    if (typeof response.headers?.get === 'function') pending.retryAfterMs = retryAfterMsFromResponse(response.headers)
    return response
  } catch (error) {
    settle(state, false, { code: 'TRANSPORT' })
    throw error
  }
}

/** 可被 abort 打断的定时等待；与 `queue-rotation.ts` 的 `wait` 同语义。 */
function pause(ms: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted()
  return new Promise((resolve, reject) => {
    const finish = () => { signal?.removeEventListener('abort', abort); resolve() }
    const timer = setTimeout(finish, ms)
    const abort = () => { clearTimeout(timer); signal?.removeEventListener('abort', abort); reject(signal?.reason) }
    signal?.addEventListener('abort', abort, { once: true })
  })
}

export async function* observeStream<T>(health: Health | undefined, provider: string, model: string,
  signal: AbortSignal | undefined, open: () => AsyncIterable<T>, spread?: RateLimitSpread): AsyncIterable<T> {
  // 既没有健康度统计也没有「限流打散」时保持零开销的旧行为。
  if (!health && spread === undefined) { yield* open(); return }
  const state: Context = { health, provider, model, signal, spread }
  const iterator = open()[Symbol.asyncIterator]()
  try {
    for (;;) {
      const step = await active.run(state, () => iterator.next())
      if (step.done) { settle(state, true); return }
      const chunk = step.value as { type?: string; reason?: { kind?: string; failure?: unknown } }
      if (chunk?.type === 'finish') {
        const reason = chunk.reason
        settle(state, reason?.kind !== 'error' && reason?.kind !== 'aborted', reason?.failure, reason?.kind === 'aborted')
      }
      yield step.value
    }
  } catch (error) {
    settle(state, false, error)
    throw error
  } finally {
    settle(state, false, undefined, true)
    await active.run(state, () => iterator.return?.())
  }
}
