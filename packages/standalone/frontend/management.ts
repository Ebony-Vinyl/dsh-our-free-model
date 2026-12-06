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
export async function management<T>(path: string, body?: unknown, signal?: AbortSignal, options?: { signOutOn401?: boolean; timeoutMs?: number }): Promise<T> {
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
