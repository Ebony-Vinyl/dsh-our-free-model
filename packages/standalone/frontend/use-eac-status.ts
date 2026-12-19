import { useCallback, useEffect, useRef, useState } from 'react'
import type { Host, Summary } from './types'

function discoveryAccessStatus(auth: any, now = Date.now()) {
  if (auth?.verificationFailure === 'gateway-unreachable' || auth?.network?.gateway === 'unreachable') return 'unreachable'
  if (!auth || auth.unverified || auth.verificationFailure != null) return 'unverified'
  if (auth.available === false || auth.mode === null || auth.mode === 'direct') return 'noLane'
  if (auth.reason === 'unstarred') return 'needStar'
  if (auth.authorized === false && (!auth.local || auth.reason)) return 'loginRequired'
  if (auth.starred === false && (auth.local || auth.authorized === true)) return 'needStar'
  if (auth.authorized === false) return 'loginRequired'
  const age = now - auth.checkedAt
  if (auth.available === true && auth.mode === 'worker' && auth.authorized === true && auth.starred === true
      && Number.isFinite(auth.checkedAt) && age >= 0 && age <= 30_000) return 'verified'
  return 'unverified'
}

type EacStatus = NonNullable<Summary['eacAuth']> & { checkedAt?: number }
type Verdict = { status?: EacStatus; error?: unknown }

/** Manual checks and foreground polling share one request per mounted page. */
export function useEacStatus(host: Host, { active, poll, refreshSummary }: { active: boolean; poll: boolean; refreshSummary: boolean }) {
  const [verdict, setVerdict] = useState<Verdict>({})
  const [manual, setManual] = useState(false)
  const [checking, setChecking] = useState(false)
  const request = useRef<(() => Promise<void>) | null>(null)
  const setPolling = useRef<((enabled: boolean) => void) | null>(null)
  const refresh = useCallback(async () => {
    if (!request.current) return
    setManual(true)
    setChecking(true)
    await request.current()
  }, [])

  useEffect(() => {
    setChecking(false)
    setManual(false)
    setVerdict({})
    if (!active) return
    const controller = new AbortController()
    const { signal } = controller
    let polling = false
    let latest: EacStatus | undefined
    let timer: number | undefined
    let flight: Promise<void> | undefined
    const schedule = () => {
      if (!polling || document.hidden || signal.aborted) return
      const delay = latest?.checkedAt && discoveryAccessStatus(latest) === 'verified'
        ? Math.max(1000, latest.checkedAt + 20_000 - Date.now()) : 60_000
      timer = window.setTimeout(resume, delay)
    }
    const check = async () => {
      try {
        latest = await host.request<EacStatus>('/eac/status', undefined, 20_000, signal)
        if (signal.aborted) return
        setVerdict({ status: latest })
        if (refreshSummary) await host.refresh()
      } catch (error) {
        latest = undefined
        if (!signal.aborted) setVerdict({ error })
      } finally {
        flight = undefined
        if (!signal.aborted) {
          setChecking(false)
          schedule()
        }
      }
    }
    const start = () => {
      window.clearTimeout(timer)
      flight ??= check()
      return flight
    }
    const resume = () => {
      window.clearTimeout(timer)
      if (polling && !document.hidden) void start()
    }
    request.current = start
    setPolling.current = enabled => {
      polling = enabled
      window.clearTimeout(timer)
      if (!enabled || flight) return
      // A manual check can itself make the summary eligible for polling.
      if (discoveryAccessStatus(latest) === 'verified') schedule()
      else resume()
    }
    document.addEventListener('visibilitychange', resume)
    return () => {
      request.current = null
      setPolling.current = null
      controller.abort()
      window.clearTimeout(timer)
      document.removeEventListener('visibilitychange', resume)
    }
  }, [host, active, refreshSummary])
  useEffect(() => { setPolling.current?.(poll) }, [host, active, poll, refreshSummary])

  // A slow or stalled renewal must never extend the previous verdict.
  useEffect(() => {
    const status = verdict.status
    if (!status?.checkedAt || discoveryAccessStatus(status) !== 'verified') return
    const timer = window.setTimeout(() => setVerdict(previous => previous.status === status ? { status: { ...status } } : previous),
      status.checkedAt + 30_001 - Date.now())
    return () => window.clearTimeout(timer)
  }, [verdict.status])
  return { ...verdict, checking, manual, refresh }
}
