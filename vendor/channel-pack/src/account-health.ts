import { AsyncLocalStorage } from 'node:async_hooks'
import { createAccountHealth } from '../../../src/account-health.js'
import { retryAfterMsFromResponse } from './retry-after.js'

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
  health: Health
  provider: string
  model: string
  signal?: AbortSignal
  account?: string
  attempt?: Pending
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
export async function dispatchAttempt(send: () => Promise<Response>, account?: string): Promise<Response> {
  const state = active.getStore()
  if (!state) return send()
  settle(state, false)
  const id = account || state.account
  const ticket = id && state.health.begin('channel', state.provider, id, 'account:' + state.provider + '/' + state.model)
  if (!ticket) return send()
  const pending = state.attempt = { ticket, account: id } as Pending
  try {
    const response = await send()
    ticket.first()
    pending.status = response.status
    if (typeof response.headers?.get === 'function') pending.retryAfterMs = retryAfterMsFromResponse(response.headers)
    return response
  } catch (error) {
    settle(state, false, { code: 'TRANSPORT' })
    throw error
  }
}

export async function* observeStream<T>(health: Health | undefined, provider: string, model: string,
  signal: AbortSignal | undefined, open: () => AsyncIterable<T>): AsyncIterable<T> {
  if (!health) { yield* open(); return }
  const state: Context = { health, provider, model, signal }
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
