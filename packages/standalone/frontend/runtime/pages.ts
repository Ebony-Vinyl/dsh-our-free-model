import { lazy } from 'react'
import type { ComponentType } from 'react'
import type { Page } from '../types'

function named<T, K extends keyof T>(loader: () => Promise<T>, name: K) {
  let promise: Promise<T> | undefined
  const load = () => promise ??= loader().catch(reason => { promise = undefined; throw reason })
  return { load, Component: lazy(() => load().then(module => ({ default: module[name] as ComponentType<any> }))) }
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
  workflows: named(() => import('../workflows'), 'default'),
  'code-review': named(() => import('../code-review'), 'default'),
  sponsor: named(() => import('../sponsor'), 'SponsorPage'),
  settings: named(() => import('../settings'), 'Settings'),
  'local-models': named(() => import('../local-models'), 'default'),
  'multimodal-studio': named(() => import('../multimodal-studio'), 'default'),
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

export function preloadPage(page: Page) {
  const load = pages[page as keyof typeof pages]?.load ?? channelPages[page as keyof typeof channelPages]
    ?? (pluginPageIds.has(page) ? pages['plugin-page'].load : undefined)
  if (load) void load().catch(() => {})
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
