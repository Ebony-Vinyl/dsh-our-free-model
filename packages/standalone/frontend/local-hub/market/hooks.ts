import { useCallback, useEffect, useRef, useState } from 'react'
import { hubFailure } from '../api'

// Request generation and abort ownership are local UI concerns. Business state
// and resumable bytes stay on the existing host jobs/downloads authorities.
export function useMarketResource<T>(key: string | null, load: (signal: AbortSignal) => Promise<T>) {
  const loader = useRef(load); loader.current = load
  const owner = useRef<AbortController | null>(null), generation = useRef(0)
  const [data, setData] = useState<T>(), [error, setError] = useState(''), [loading, setLoading] = useState(Boolean(key))
  const reload = useCallback(async () => {
    if (!key) return
    owner.current?.abort()
    const controller = new AbortController(), current = ++generation.current; owner.current = controller
    setLoading(true); setError('')
    try {
      const next = await loader.current(controller.signal)
      if (!controller.signal.aborted && current === generation.current) setData(next)
    } catch (reason) { if (!controller.signal.aborted && current === generation.current) setError(marketFailure(reason)) }
    finally { if (!controller.signal.aborted && current === generation.current) setLoading(false) }
  }, [key])
  useEffect(() => { setData(undefined); setError(''); setLoading(Boolean(key)); void reload(); return () => { generation.current++; owner.current?.abort() } }, [key, reload])
  return { data, error, loading, reload }
}
export function marketFailure(reason: unknown) {
  const raw = (reason as { code?: unknown })?.code
  const code = typeof raw === 'string' && /^[A-Z][A-Z0-9_]{1,80}$/.test(raw) ? raw : 'MARKET_NETWORK_ERROR'
  return `${hubFailure(reason)} (${code})`
}
export function useMarketAction() {
  const owner = useRef<AbortController | null>(null)
  const [pending, setPending] = useState(''), [error, setError] = useState('')
  useEffect(() => () => owner.current?.abort(), [])
  const run = async <T,>(name: string, action: (signal: AbortSignal) => Promise<T>, apply: (value: T) => void) => {
    if (owner.current) return
    const controller = new AbortController(); owner.current = controller
    setPending(name); setError('')
    try { const result = await action(controller.signal); if (!controller.signal.aborted) apply(result) }
    catch (reason) { if (!controller.signal.aborted) setError(marketFailure(reason)) }
    finally { if (owner.current === controller) { owner.current = null; if (!controller.signal.aborted) setPending('') } }
  }
  return { run, pending, error }
}
