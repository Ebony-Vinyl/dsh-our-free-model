import { useCallback, useEffect, useRef, useState } from 'react'
import { t, getLocale } from './i18n.mjs'
import { managementTransport } from './management-transport'

/**
 * 请求管理接口。
 *
 * `signOutOn401` 决定 401 是否要踢掉整个控制台会话。默认要（管理会话确实过期了），
 * 但反馈页的 401 是"GitHub 登录失效"，不是"管理会话失效" —— 那种情况踢到登录页会
 * 让用户丢掉已经写好的反馈正文，而重连 GitHub 本来只需要在页面里点一下。
 */
export async function management<T>(path: string, body?: unknown, signal?: AbortSignal, options?: { method?: 'GET' | 'POST' | 'PUT' | 'DELETE'; signOutOn401?: boolean; timeoutMs?: number; responseType?: 'json' | 'blob' | 'stream'; sessionOnly401?: boolean; headers?: { Accept?: string; 'Last-Event-ID'?: string } }): Promise<T> {
  return managementTransport<T>(`/api/management${path}`, {
    ...options, body, signal, locale: getLocale(), t,
    onUnauthorized: () => window.dispatchEvent(new CustomEvent('ofm:unauthorized')),
  })
}

export const failureMessage = (error: unknown) => error instanceof Error
  ? error.name === 'TimeoutError' ? t('manage.timeout') : error.message
  : t('manage.failed')

export function useManagementResource<T>(path: string, active: boolean) {
  const [data, setData] = useState<T>()
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const controller = useRef<AbortController | undefined>(undefined)
  const live = useRef(false)
  const reload = useCallback(async () => {
    if (!live.current) return
    controller.current?.abort()
    const next = new AbortController()
    controller.current = next
    setLoading(true)
    try {
      const value = await management<T>(path, undefined, next.signal)
      if (!next.signal.aborted && live.current) { setData(value); setError('') }
    } catch (reason) {
      if (!next.signal.aborted && live.current) setError(failureMessage(reason))
    } finally { if (!next.signal.aborted && live.current) setLoading(false) }
  }, [path])
  useEffect(() => {
    live.current = active
    if (active) void reload()
    return () => { live.current = false; controller.current?.abort() }
  }, [active, reload])
  return { data, error, loading, reload }
}

export const c10Request = <T>(path: string, body?: unknown, signal?: AbortSignal, responseType?: 'blob') =>
  management<T>(path, body, signal, { responseType, timeoutMs: 75000, sessionOnly401: true })

export function c10FailureMessage(error: unknown) {
  const { code, retryAfter } = error as { code?: string; retryAfter?: string } ?? {}
  if (code && t('c10.error.' + code) !== 'c10.error.' + code) {
    const message = t('c10.error.' + code)
    if (code === 'upstream_rate_limited' && retryAfter) {
      const seconds = /^\d+$/.test(retryAfter) ? Number(retryAfter) : Math.ceil((Date.parse(retryAfter) - Date.now()) / 1000)
      if (Number.isFinite(seconds) && seconds > 0) return message + ' ' + t.format('c10.retryAfter', { seconds })
    }
    return message
  }
  return failureMessage(error)
}

/** One in-flight command per panel. A cancelled completion cannot update the panel. */
export function useManagementAction() {
  const operation = useRef<AbortController | null>(null)
  const [pending, setPending] = useState('')
  const [error, setError] = useState('')
  const cancel = useCallback(() => {
    operation.current?.abort()
    operation.current = null
    setPending('')
  }, [])
  useEffect(() => () => {
    operation.current?.abort()
    operation.current = null
  }, [])
  const run = useCallback(async <T,>(name: string, request: (signal: AbortSignal) => Promise<T>, apply: (value: T) => void) => {
    if (operation.current) return
    const controller = new AbortController()
    operation.current = controller
    setError('')
    setPending(name)
    try {
      const result = await request(controller.signal)
      if (!controller.signal.aborted) apply(result)
    } catch (reason) {
      if (!controller.signal.aborted) setError(c10FailureMessage(reason))
    } finally {
      if (operation.current === controller) {
        operation.current = null
        setPending('')
      }
    }
  }, [])
  return { pending, error, setError, run, cancel }
}
