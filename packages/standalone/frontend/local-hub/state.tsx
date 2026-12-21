import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { hubApi, hubFailure, hubRequest, hubStream } from './api'
import { acceptEvent, readEventStream } from './events'
import { capabilityState, mergeJob } from './policy'
import type { Capability, HubEvent, HubStatus, Job } from './types'
import type { Host } from '../types'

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
  connection: 'connecting' | 'live' | 'offline' | 'denied' | 'starting' | 'unsafe' | 'busy' | 'storage' | 'failed'; revision: number; pending: string; toast: string;
  refresh(): Promise<void>; addJob(job: Job): void; run<T>(name: string, action: (signal: AbortSignal) => Promise<T>, apply?: (value: T) => void): Promise<void>;
  module(id: string): boolean; capability(id: string, modelId?: string): Capability | undefined; dismiss(): void }
const HubContext = createContext<HubContextValue | null>(null)
export const useHub = () => { const value = useContext(HubContext); if (!value) throw new Error('LocalStudio provider missing'); return value }

export function HubProvider({ host, children }: { host: Host; children: ReactNode }) {
  const [status, setStatus] = useState<HubStatus>(), [capabilities, setCapabilities] = useState<Capability[]>([]), [jobs, setJobs] = useState<Job[]>([])
  const [loading, setLoading] = useState(true), [error, setError] = useState(''), [connection, setConnection] = useState<HubContextValue['connection']>('connecting')
  const [revision, setRevision] = useState(0), [pending, setPending] = useState(''), [toast, setToast] = useState('')
  const lifecycle = useRef<AbortController | null>(null), operation = useRef<AbortController | null>(null), refreshId = useRef(0)
  const incomplete = useRef(false)
  const addJob = useCallback((job: Job) => { setJobs(rows => mergeJob(rows, job)) }, [])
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
    incomplete.current = !!failed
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
      // Probe only the lightweight capability list during startup. A slow
      // Windows ACL check must not trigger hardware probes or an SSE retry loop.
      while (!controller.signal.aborted) {
        try { await hubApi.capabilities(controller.signal); break }
        catch (reason) {
          if (controller.signal.aborted) return
          const failure = reason as { code?: string; status?: number }
          // The embedded Studio uses LH_NOT_READY during its own startup and
          // relies on the existing event-stream reconnect path to recover.
          if (failure.status !== 503 || failure.code === 'LH_NOT_READY') break
          if (failure.code !== 'LH_STARTING') {
            setConnection(failure.code === 'LH_STORAGE_UNSAFE' ? 'unsafe' : failure.code === 'LH_BUSY' ? 'busy' :
              failure.code === 'LH_STORAGE_FAILED' ? 'storage' : 'failed')
            return
          }
          setConnection('starting')
          await delay(Math.min(4000, 500 * 2 ** Math.min(attempt++, 3)))
        }
      }
      if (controller.signal.aborted) return
      attempt = 0
      setConnection('connecting')
      await refresh()
      while (!controller.signal.aborted) {
        try {
          const response = await hubStream(`/events${cursor ? `?after=${encodeURIComponent(cursor)}` : ''}`, controller.signal)
          if (controller.signal.aborted) break
          setConnection('live'); attempt = 0
          // Cold start may return 503 before the hub is ready. An idle stream
          // sends no events to repair that partial initial snapshot.
          if (incomplete.current) void refresh()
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
  const run = useCallback(async <T,>(name: string, action: (signal: AbortSignal) => Promise<T>, apply?: (value: T) => void) => {
    if (operation.current || !lifecycle.current || lifecycle.current.signal.aborted) return
    const controller = new AbortController(); operation.current = controller
    setPending(name); setToast('')
    try { const value = await action(controller.signal); if (!controller.signal.aborted) apply?.(value) }
    catch (reason) { if (!controller.signal.aborted) setToast(hubFailure(reason)) }
    finally { if (operation.current === controller) { operation.current = null; setPending('') } }
  }, [])
  const value: HubContextValue = { status, capabilities, jobs, loading, error, connection, revision, pending, toast, refresh, addJob, run,
    module: id => status?.modules.some(row => row.id === id) === true,
    capability: (id, modelId) => capabilities.find(row => row.id === id && capabilityState(row) !== 'hidden' && (!modelId || row.modelId === modelId)),
    dismiss: () => setToast('') }
  return <HubContext value={value}>{children}</HubContext>
}
