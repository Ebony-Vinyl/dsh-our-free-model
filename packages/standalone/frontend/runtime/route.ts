import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { Page } from '../types'

const urlPage = () => new URL(window.location.href).searchParams.get('page') || 'overview'

export function usePageRoute(allowed: Page[], ready: boolean) {
  const [page, setPage] = useState<Page>(urlPage)
  const [visited, setVisited] = useState<Page[]>(() => [urlPage()])
  const allowedRef = useRef(allowed)
  allowedRef.current = allowed
  const visit = useCallback((next: Page) => {
    window.dispatchEvent(new Event('ofm:before-navigate'))
    setPage(next)
    setVisited(previous => previous.includes(next) ? previous : [...previous, next])
  }, [])
  const navigate = useCallback((next: Page) => {
    if (!allowedRef.current.includes(next)) return
    const url = new URL(window.location.href)
    if (url.searchParams.get('page') !== next) {
      url.searchParams.set('page', next)
      history.pushState(history.state, '', url)
    }
    visit(next)
  }, [visit])
  useEffect(() => {
    const pop = () => visit(urlPage())
    window.addEventListener('popstate', pop)
    return () => window.removeEventListener('popstate', pop)
  }, [visit])
  useEffect(() => {
    if (!ready) return
    const next = allowed.includes(page) ? page : 'overview'
    const url = new URL(window.location.href)
    if (url.searchParams.get('page') !== next) {
      url.searchParams.set('page', next)
      history.replaceState(history.state, '', url)
    }
    if (next !== page) visit(next)
  }, [allowed, page, ready, visit])
  const reset = useCallback(() => { setVisited([urlPage()]) }, [])
  return { page, visited, navigate, reset }
}

export function usePagePosition(page: Page, ready: boolean) {
  const positions = useRef(new Map<Page, { top: number; left: number }>())
  useEffect(() => {
    const previous = history.scrollRestoration
    history.scrollRestoration = 'manual'
    return () => { history.scrollRestoration = previous }
  }, [])
  useLayoutEffect(() => {
    if (!ready) return
    const stage = Array.from(document.querySelectorAll<HTMLElement>('[data-page-stage]')).find(element => element.dataset.pageStage === page)
    if (!stage) return
    const saved = positions.current.get(page) ?? { top: 0, left: 0 }
    let restoring = true
    let observer: MutationObserver | undefined
    let resize: ResizeObserver | undefined
    let stopObserving: number | undefined
    const finish = () => {
      restoring = false
      observer?.disconnect()
      resize?.disconnect()
      window.clearTimeout(stopObserving)
    }
    const restore = () => {
      if (!restoring) return
      window.scrollTo({ top: saved.top, left: saved.left, behavior: 'instant' })
      if (Math.abs(window.scrollY - saved.top) < 1) restoring = false
    }
    let focused = false
    const focusHeading = () => {
      if (focused || stage.hidden) return
      const heading = stage.querySelector<HTMLElement>('h1, [role="heading"][aria-level="1"]')
      if (!heading) return
      const active = document.activeElement
      if (active !== stage && active !== document.body && active !== document.documentElement) { focused = true; return }
      heading.tabIndex = -1
      heading.focus({ preventScroll: true })
      focused = true
    }
    const settle = () => {
      restore()
      focusHeading()
      if (!restoring && focused) finish()
    }
    observer = new MutationObserver(settle)
    observer.observe(stage, { childList: true, subtree: true })
    resize = new ResizeObserver(settle)
    resize.observe(stage)
    stopObserving = window.setTimeout(finish, 10000)
    if (!document.querySelector('dialog[open], [role="dialog"][aria-modal="true"]')) stage.focus({ preventScroll: true })
    settle()
    const save = () => { if (!restoring) positions.current.set(page, { top: window.scrollY, left: window.scrollX }) }
    const leave = () => { save(); finish() }
    window.addEventListener('scroll', save, { passive: true })
    window.addEventListener('ofm:before-navigate', leave)
    window.addEventListener('wheel', finish, { passive: true, once: true })
    window.addEventListener('pointerdown', finish, { passive: true, once: true })
    window.addEventListener('keydown', finish, { once: true })
    window.addEventListener('input', finish, { once: true })
    return () => {
      finish()
      window.removeEventListener('scroll', save)
      window.removeEventListener('ofm:before-navigate', leave)
      window.removeEventListener('wheel', finish)
      window.removeEventListener('pointerdown', finish)
      window.removeEventListener('keydown', finish)
      window.removeEventListener('input', finish)
    }
  }, [page, ready])
}
