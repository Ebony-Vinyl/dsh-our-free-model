import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { hubApi, hubFailure, hubRequest, hubStream } from './api'
import { acceptEvent, readEventStream } from './events'
import { capabilityState, mergeJob } from './policy'
import type { Capability, HubEvent, HubStatus, Job } from './types'
import type { Host, Summary } from '../types'
import { PageActivity } from '../runtime/activity'
import { freshNvidiaCheck, needsNvidiaNimAuth, NVIDIA_STATUS_MAX_AGE_MS } from '../nvidia'
import { t } from '../i18n.mjs'

export function useHubResource<T>(path: string | null) {
  const [data, setData] = useState<T>(), [error, setError] = useState(''), [loading, setLoading] = useState(false)
  const generation = useRef(0), owner = useRef<AbortController | null>(null), live = useRef(false)
  const reload = useCallback(async () => {
    if (!path || !live.current) return
    const current = ++generation.current
    owner.current?.abort()
    const controller = new AbortController(); owner.current = controller
    setLoading(true)
    try {
      const value = await hubRequest<T>(path, undefined, controller.signal)
      if (current === generation.current && !controller.signal.aborted) { setData(value); setError('') }
    } catch (reason) { if (current === generation.current && !controller.signal.aborted) setError(hubFailure(reason)) }
    finally { if (current === generation.current && !controller.signal.aborted) setLoading(false) }
  }, [path])
  useEffect(() => {
    live.current = true
    setData(undefined); setError(''); setLoading(Boolean(path)); void reload()
    return () => { live.current = false; generation.current++; owner.current?.abort() }
  }, [reload, path])
  return { data, error, loading, reload, setData }
}
type HubContextValue = { status?: HubStatus; capabilities: Capability[]; jobs: Job[]; loading: boolean; error: string;
  connection: 'connecting' | 'live' | 'offline' | 'denied'; revision: number; pending: string; toast: string;
  nvidia: { needsSetup?: boolean; checked: boolean; checkedAt?: number; available: boolean; authorized: boolean; starred: boolean; repo?: string; error: string; locked: boolean };
  refreshNvidia(): Promise<void>;
  refresh(): Promise<void>; addJob(job: Job): void; run<T>(name: string, action: (signal: AbortSignal) => Promise<T>, apply?: (value: T) => void): Promise<void>;
  module(id: string): boolean; capability(id: string, modelId?: string): Capability | undefined; dismiss(): void }
const HubContext = createContext<HubContextValue | null>(null)
export const useHub = () => { const value = useContext(HubContext); if (!value) throw new Error('LocalStudio provider missing'); return value }

export function HubProvider({ host, children }: { host: Host; children: ReactNode }) {
  const [status, setStatus] = useState<HubStatus>(), [capabilities, setCapabilities] = useState<Capability[]>([]), [jobs, setJobs] = useState<Job[]>([])
  const [loading, setLoading] = useState(true), [error, setError] = useState(''), [connection, setConnection] = useState<HubContextValue['connection']>('connecting')
  const [revision, setRevision] = useState(0), [pending, setPending] = useState(''), [toast, setToast] = useState('')
  const [nvidia, setNvidia] = useState<HubContextValue['nvidia']>({ checked: false, available: false, authorized: false, starred: false, error: '', locked: true })
  const lifecycle = useRef<AbortController | null>(null), operation = useRef<AbortController | null>(null), refreshId = useRef(0)
  const addJob = useCallback((job: Job) => { setJobs(rows => mergeJob(rows, job)) }, [])
  const active = useContext(PageActivity), authId = useRef(0)
  const refreshNvidia = useCallback(async () => {
    const signal = lifecycle.current?.signal
    if (!signal || signal.aborted) return
    const current = ++authId.current
    setNvidia(previous => ({ ...previous, checked: false, needsSetup: false, locked: true, error: '' }))
    try {
      const status = await host.request<Summary['eacAuth'] & { nvidiaConfigured?: boolean }>('/eac/status', undefined, 20000, signal)
      if (signal.aborted || current !== authId.current) return
      const unavailable = status?.available !== true || status.mode !== 'worker' || status.regionUnavailable === true
      const unverified = status?.unverified || status?.verificationFailure != null || !freshNvidiaCheck(status?.checkedAt)
      const needsAuth = needsNvidiaNimAuth(status)
      // Older hosts omit this flag. Leave the final check to those hosts.
      const needsSetup = !needsAuth && status?.nvidiaConfigured === false
      setNvidia({ needsSetup, checked: true, checkedAt: status?.checkedAt, available: !unavailable, authorized: status?.authorized === true, starred: status?.starred === true,
        repo: typeof status?.repo === 'string' ? status.repo : undefined, locked: needsAuth || needsSetup,
        error: unavailable ? t('lh.nvidia.unavailable') : unverified ? t('lh.nvidia.unverified') : '' })
    } catch {
      if (!signal.aborted && current === authId.current) setNvidia(previous => ({ ...previous, checked: true, error: t('lh.nvidia.unverified'), locked: true }))
    }
  }, [host])
  const refresh = useCallback(async () => {
    const signal = lifecycle.current?.signal
    if (!signal || signal.aborted) return
    const current = ++refreshId.current
    // Hardware and engine probes can be slow. Show each independent result as it arrives.
    const latest = () => !signal.aborted && current === refreshId.current
    const values = await Promise.allSettled([
      hubApi.status(signal).then(value => { if (latest()) setStatus(value) }),
      hubApi.capabilities(signal).then(value => { if (latest()) setCapabilities(value.capabilities) }),
      hubApi.jobs(signal).then(value => { if (latest()) setJobs(rows => value.jobs.reduce(mergeJob, rows)) }),
    ])
    if (!latest()) return
    const failed = values.find(value => value.status === 'rejected')
    setError(failed?.status === 'rejected' ? hubFailure(failed.reason) : '')
    setLoading(false); setRevision(value => value + 1)
  }, [])
  useEffect(() => {
    const controller = new AbortController(); lifecycle.current = controller
    let cursor = '', attempt = 0, refreshTimer: ReturnType<typeof setTimeout> | undefined, progressTimer: ReturnType<typeof setTimeout> | undefined
    const stagedJobs = new Map<string, Job>()
    const flushJobs = () => { progressTimer = undefined; const batch = [...stagedJobs.values()]; stagedJobs.clear(); setJobs(rows => batch.reduce(mergeJob, rows)) }
    const update = (event: HubEvent) => {
      if (event.type === 'job.updated' && event.data && typeof event.data === 'object') {
        const candidate = event.data as Job
        if (typeof candidate.id === 'string' && typeof candidate.updatedAt === 'string') {
          stagedJobs.set(candidate.id, candidate)
          if (['succeeded', 'failed', 'cancelled'].includes(candidate.state)) {
            if (progressTimer) clearTimeout(progressTimer); flushJobs()
            if (!refreshTimer) refreshTimer = setTimeout(() => { refreshTimer = undefined; void refresh() }, 1000)
          }
          else if (!progressTimer) progressTimer = setTimeout(flushJobs, 250)
        }
      } else if (!refreshTimer) refreshTimer = setTimeout(() => { refreshTimer = undefined; void refresh() }, 1000)
    }
    const delay = (ms: number) => new Promise<void>(resolve => {
      const done = () => { clearTimeout(timer); controller.signal.removeEventListener('abort', done); resolve() }
      const timer = setTimeout(done, ms); controller.signal.addEventListener('abort', done, { once: true })
    })
    void (async () => {
      await refresh()
      while (!controller.signal.aborted) {
        try {
          const response = await hubStream(`/events${cursor ? `?after=${encodeURIComponent(cursor)}` : ''}`, controller.signal)
          if (controller.signal.aborted) break
          setConnection('live'); attempt = 0
          await readEventStream(response, controller.signal, frame => {
            let value: unknown
            try { value = JSON.parse(frame.data) } catch { return }
            if (acceptEvent(value, frame.id, cursor)) { cursor = value.id; update(value) }
          })
          if (!controller.signal.aborted) setConnection('offline')
        } catch (reason) {
          if (controller.signal.aborted) break
          const failure = reason as { code?: string; status?: number }
          if (failure.code === 'LH_REPLAY_EXPIRED') { cursor = ''; await refresh(); continue }
          if (failure.status === 401 || failure.status === 403 || failure.status === 404) { setConnection('denied'); break }
          setConnection('offline')
        }
        await delay(Math.min(15000, 1000 * 2 ** Math.min(attempt++, 4)))
      }
    })()
    return () => { controller.abort(); operation.current?.abort(); if (refreshTimer) clearTimeout(refreshTimer); if (progressTimer) clearTimeout(progressTimer); lifecycle.current = null; refreshId.current++ }
  }, [addJob, refresh])
  useEffect(() => {
    if (!active) return
    void refreshNvidia()
    return () => { authId.current++ }
  }, [active, refreshNvidia])
  useEffect(() => {
    if (!active || !nvidia.checked) return
    const delay = nvidia.locked ? 60_000 : Math.max(0, (nvidia.checkedAt ?? 0) + NVIDIA_STATUS_MAX_AGE_MS - Date.now())
    const timer = setTimeout(() => { void refreshNvidia() }, delay)
    return () => clearTimeout(timer)
  }, [active, nvidia, refreshNvidia])
  const run = useCallback(async <T,>(name: string, action: (signal: AbortSignal) => Promise<T>, apply?: (value: T) => void) => {
    if (operation.current || !lifecycle.current || lifecycle.current.signal.aborted) return
    const controller = new AbortController(); operation.current = controller
    setPending(name); setToast('')
    try { const value = await action(controller.signal); if (!controller.signal.aborted) apply?.(value) }
    catch (reason) { if (!controller.signal.aborted) setToast(hubFailure(reason)) }
    finally { if (operation.current === controller) { operation.current = null; setPending('') } }
  }, [])
  const value: HubContextValue = { status, capabilities, jobs, loading, error, connection, revision, pending, toast, nvidia, refreshNvidia, refresh, addJob, run,
    module: id => status?.modules.some(row => row.id === id) === true,
    capability: (id, modelId) => capabilities.find(row => row.id === id && capabilityState(row) !== 'hidden' && (!modelId || row.modelId === modelId)),
    dismiss: () => setToast('') }
  return <HubContext value={value}>{children}</HubContext>
}
