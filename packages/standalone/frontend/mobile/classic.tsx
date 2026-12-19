import { ArrowLeft, RefreshCw } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useMobileRuntime } from './state'
import { IconButton } from './ui'

export function ClassicLayer() {
  const runtime = useMobileRuntime()
  const [reloadKey, setReloadKey] = useState(0)
  const target = runtime.classic
  const resolvedTheme = document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light'
  useEffect(() => {
    if (!target) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') history.back()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [target])
  useEffect(() => {
    if (!target) return
    setReloadKey(value => value + 1)
  }, [target?.page])
  if (!target) return null
  const extra = target.page === 'local-hub' && target.subpage ? `&lh=${encodeURIComponent(target.subpage)}` : ''
  const url = `/?page=${encodeURIComponent(target.page)}&embed=mobile&disclaimer=0&theme=${resolvedTheme}${extra}`
  return (
    <div className="m-detail-layer" data-classic-page={target.page}>
      <div className="m-classic-bar">
        <IconButton label="返回" onClick={() => history.back()}><ArrowLeft size={21} /></IconButton>
        <div className="m-grow">
          <strong>{target.title}</strong>
          {target.subtitle ? <div className="m-caption m-ellipsis">{target.subtitle}</div> : null}
        </div>
        <IconButton label="刷新" onClick={() => setReloadKey(value => value + 1)}>
          <RefreshCw size={18} />
        </IconButton>
      </div>
      <iframe
        key={`${target.page}:${reloadKey}`}
        className="m-classic-frame"
        src={url}
        title={target.title}
        allow="clipboard-read; clipboard-write; microphone; camera"
      />
    </div>
  )
}
