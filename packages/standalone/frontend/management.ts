import { useCallback, useContext, useEffect, useRef, useState } from 'react'
import { t, getLocale } from './i18n.mjs'
import { managementTransport } from './management-transport'
import { PageActivity, useDocumentActive } from './runtime/activity'
import { Resource, useResource } from './runtime/resource'
import { deduplicate } from './runtime/requests'

const MANAGEMENT_API = '/api/management'
export function managementBase() {
  if (typeof window === 'undefined') return MANAGEMENT_API
  // Keep the host's reverse-proxy prefix when the plugin is mounted under a subdirectory.
  const path = window.location.pathname
  if (path === '/studio/' || path.endsWith('/api/our-free-model/studio/')) {
    return new URL('api', window.location.href).pathname.replace(/^\/+/, '/')
  }
  return MANAGEMENT_API
}

export function managementUrl(path: string) {
  return `${managementBase()}${path}`
}

/**
 * 请求管理接口。
 *
 * `signOutOn401` 决定 401 是否要踢掉整个控制台会话。默认要（管理会话确实过期了），
 * 但反馈页的 401 是"GitHub 登录失效"，不是"管理会话失效" —— 那种情况踢到登录页会
 * 让用户丢掉已经写好的反馈正文，而重连 GitHub 本来只需要在页面里点一下。
 */
export async function management<T>(path: string, body?: unknown, signal?: AbortSignal, options?: { method?: 'GET' | 'POST' | 'PUT' | 'DELETE'; signOutOn401?: boolean; timeoutMs?: number; responseType?: 'json' | 'blob' | 'stream'; sessionOnly401?: boolean; headers?: { Accept?: string; 'Last-Event-ID'?: string } }): Promise<T> {
  const request = (requestSignal?: AbortSignal) => managementTransport<T>(managementUrl(path), {
    ...options, body, signal: requestSignal, locale: getLocale(), t,
    onUnauthorized: () => window.dispatchEvent(new CustomEvent('ofm:unauthorized')),
  })
  return body === undefined
    ? deduplicate(`${getLocale()}:${path}:${JSON.stringify(options ?? {})}`, request, signal)
    : request(signal)
}

export const failureMessage = (error: unknown) => error instanceof Error
  ? error.name === 'TimeoutError' ? t('manage.timeout') : error.message
  : t('manage.failed')

const resources = new Map<string, { resource: Resource<unknown>; users: number; stop?: () => void }>()

export function resetManagementResources() {
  for (const entry of resources.values()) entry.resource.reset()
  resources.clear()
}

export function useManagementResource<T>(path: string, active: boolean) {
  const pageActive = useContext(PageActivity)
  const documentActive = useDocumentActive()
  const enabled = active && pageActive && documentActive
  let entry = resources.get(path)
  if (!entry) {
    entry = { resource: new Resource<unknown>({ request: signal => management(path, undefined, signal), interval: 30000 }), users: 0 }
    resources.set(path, entry)
  }
  const shared = entry
  const resource = shared.resource as Resource<T>
  const state = useResource(resource, enabled)
  useEffect(() => {
    if (!enabled) return
    shared.users++
    if (shared.users === 1) shared.stop = resource.start()
    return () => { if (--shared.users === 0) shared.stop?.() }
  }, [resource, enabled])
  const reload = useCallback(async () => {
    if (enabled) await resource.refresh().catch(() => {})
  }, [resource, enabled])
  return { data: state.data, error: state.error ? failureMessage(state.error) : '', loading: enabled && state.pending, reload }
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
