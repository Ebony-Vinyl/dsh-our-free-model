import { useCallback, useEffect, useRef, useState } from 'react'
import { mobileApi } from '../api'
import { useMobileRuntime } from '../state'
import type { MobileStats, MobileSummary } from '../types'

export function useOfmData() {
  const runtime = useMobileRuntime()
  const [localSummary, setLocalSummary] = useState<MobileSummary>()
  const [localStats, setLocalStats] = useState<MobileStats>()
  const [loading, setLoading] = useState(!runtime.summary || !runtime.stats)
  const [refreshing, setRefreshing] = useState(false)
  const [error, setError] = useState('')
  const mounted = useRef(true)
  const active = useRef<AbortController | null>(null)
  const inFlight = useRef<Promise<void> | null>(null)
  const text = runtime.text

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      active.current?.abort()
    }
  }, [])

  const refresh = useCallback(async (quiet = false): Promise<void> => {
    if (inFlight.current) return inFlight.current
    let run: Promise<void>
    run = (async () => {
      active.current?.abort()
      const controller = new AbortController()
      active.current = controller
      if (!quiet) setRefreshing(true)
      try {
        const [summary, stats] = await Promise.all([
          mobileApi.summary(controller.signal),
          mobileApi.stats(controller.signal),
        ])
        if (!mounted.current || controller.signal.aborted) return
        setLocalSummary(summary)
        setLocalStats(stats)
        setError('')
      } catch (reason) {
        if (!mounted.current || controller.signal.aborted) return
        setError(reason instanceof Error ? reason.message : text('刷新失败，已保留上次数据', 'Refresh failed; showing the last data'))
      } finally {
        if (mounted.current) {
          setLoading(false)
          setRefreshing(false)
        }
        if (active.current === controller) inFlight.current = null
      }
    })()
    inFlight.current = run
    return run
  }, [text])

  useEffect(() => {
    if (runtime.summary && runtime.stats) {
      setLocalSummary(runtime.summary)
      setLocalStats(runtime.stats)
      setLoading(false)
    }
  }, [runtime.summary, runtime.stats])

  useEffect(() => {
    if (runtime.online) void refresh(true)
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible' && navigator.onLine !== false) void refresh(true)
    }, 30_000)
    const visible = () => {
      if (document.visibilityState === 'visible' && navigator.onLine !== false) void refresh(true)
    }
    document.addEventListener('visibilitychange', visible)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', visible)
    }
  }, [refresh, runtime.online])

  const summary = localSummary ?? runtime.summary
  const stats = localStats ?? runtime.stats
  const hardError = !summary && !stats ? (error || runtime.error) : ''

  return {
    runtime,
    summary,
    stats,
    loading,
    refreshing,
    error,
    hardError,
    refresh: () => refresh(false),
    refreshQuiet: () => refresh(true),
    applySummary: (value: MobileSummary) => setLocalSummary(value),
  }
}
