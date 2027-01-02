import { createElement, lazy, useState } from 'react'
import type { ComponentType } from 'react'
import type { Page } from '../types'

function named<T, K extends keyof T>(loader: () => Promise<T>, name: K) {
  let promise: Promise<T> | undefined
  let loaded: ComponentType<any> | undefined
  const load = () => promise ??= loader()
    .then(module => { loaded = module[name] as ComponentType<any>; return module })
    .catch(reason => { promise = undefined; throw reason })
  const Pending: ComponentType<any> = lazy(() => load().then(module => ({ default: module[name] as ComponentType<any> })))
  // React.lazy 首次渲染必定先挂起，而 React 会把刚提交的占位至少保留 300ms，
  // 所以代码已经到手时直接渲染组件。选定后固定到卸载，避免中途换类型丢失页面状态。
  function PageView(props: Record<string, unknown>) {
    const [View] = useState(() => loaded ?? Pending)
    return createElement(View, props)
  }
  return { load, ready: () => loaded !== undefined, Component: PageView as ComponentType<any> }
}

export const pages = {
  connection: named(() => import('../connection'), 'Connection'),
  agents: named(() => import('../agents'), 'Agents'),
  providers: named(() => import('../providers'), 'Providers'),
  native: named(() => import('../native'), 'NativeAccounts'),
  library: named(() => import('../library'), 'Library'),
  routing: named(() => import('../routing'), 'Routing'),
  workspace: named(() => import('../workspace'), 'Workspace'),
  plugins: named(() => import('../plugins'), 'Plugins'),
  'plugin-page': named(() => import('../plugin-page'), 'PluginPage'),
  updates: named(() => import('../desktop-update'), 'DesktopUpdate'),
  feedback: named(() => import('../feedback'), 'Feedback'),
  guide: named(() => import('../guide'), 'Guide'),
  saver: named(() => import('../saver'), 'Saver'),
  'local-hub': named(() => import('../local-hub'), 'default'),
  workflows: named(() => import('../workflows'), 'default'),
  'code-review': named(() => import('../code-review'), 'default'),
  sponsor: named(() => import('../sponsor'), 'SponsorPage'),
  settings: named(() => import('../settings'), 'Settings'),
  'local-models': named(() => import('../local-models'), 'default'),
  'multimodal-studio': named(() => import('../multimodal-studio'), 'default'),
  quota: named(() => import('../quota'), 'Quota'),
  leaderboard: named(() => import('../leaderboard'), 'Leaderboard'),
}

export const channelPages = {
  channels: () => import('../channels.mjs?channel-page'),
  eac: () => import('../channels.mjs?eac-page'),
}

const pluginPageIds = new Set<Page>()
export function setPluginPreloads(ids: Page[]) {
  pluginPageIds.clear()
  for (const id of ids) pluginPageIds.add(id)
}

const pageEntry = (page: Page) => pages[page as keyof typeof pages] ?? (pluginPageIds.has(page) ? pages['plugin-page'] : undefined)

export function preloadPage(page: Page) {
  const load = pageEntry(page)?.load ?? channelPages[page as keyof typeof channelPages]
  if (load) void load().catch(() => {})
}

/** 页面代码还没到手时返回加载中的 Promise；可以立即渲染时返回 undefined。 */
export function pendingPage(page: Page): Promise<unknown> | undefined {
  const entry = pageEntry(page)
  return entry && !entry.ready() ? entry.load() : undefined
}

export function preloadIdlePages() {
  const candidates = ['connection', 'settings', 'providers', 'routing']
  let cancelled = false
  let timer: number | undefined
  const idleWindow = window as Window & { requestIdleCallback?: (callback: () => void, options: { timeout: number }) => number; cancelIdleCallback?: (id: number) => void }
  let idle: number | undefined
  const next = () => {
    if (cancelled || document.hidden || navigator.onLine === false) return
    const page = candidates.shift()
    if (!page) return
    preloadPage(page)
    schedule()
  }
  const schedule = () => {
    if (idleWindow.requestIdleCallback) idle = idleWindow.requestIdleCallback(next, { timeout: 4000 })
    else timer = window.setTimeout(next, 1500)
  }
  schedule()
  return () => {
    cancelled = true
    window.clearTimeout(timer)
    if (idle !== undefined) idleWindow.cancelIdleCallback?.(idle)
  }
}
