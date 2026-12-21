import { lazy, Suspense, useEffect, useRef, useState } from 'react'
import type { KeyboardEvent } from 'react'
import { Database, Layers, LockKeyhole, RefreshCw, X } from '../system/icons'
import { t } from '../i18n.mjs'
import { Badge, Button, Spinner, Tooltip } from '../components/ui'
import type { Host, LocalStudioPage } from '../types'
import './studio.css'
import { StudioIcon } from './icon-map'
import { HubProvider, useHub } from './state'
import { Heading, Notice } from './components'
import type { StudioProps } from './types'

function StudioNavIcon({ page, size = 18 }: { page: LocalStudioPage; size?: number }) {
  if (page === 'retrieval') return <Database size={size} weight="duotone" />
  if (page === 'structured') return <Layers size={size} weight="duotone" />
  return <StudioIcon page={page} size={size} weight="duotone" />
}

const pages = {
  overview: lazy(() => import('./pages/overview')), models: lazy(() => import('./pages/models')),
  chat: lazy(() => import('./pages/chat')), image: lazy(() => import('./pages/image')), video: lazy(() => import('./pages/video')),
  router: lazy(() => import('./pages/router')), review: lazy(() => import('./pages/review')),
  guard: lazy(() => import('./pages/guard')), research: lazy(() => import('./pages/research')), vision: lazy(() => import('./pages/vision')),
  retrieval: lazy(() => import('./pages/retrieval')), structured: lazy(() => import('./pages/structured')),
  voice: lazy(() => import('./pages/voice')), agents: lazy(() => import('./pages/agents')), channels: lazy(() => import('./pages/channels')),
  monitor: lazy(() => import('./pages/monitor')), benchmarks: lazy(() => import('./pages/benchmarks')), settings: lazy(() => import('./pages/settings')),
}
type StudioNavItem = { id: LocalStudioPage; capability?: string; module?: string }
const navigation: StudioNavItem[] = [
  { id: 'overview' }, { id: 'models' }, { id: 'chat', capability: 'llm.chat' },
  { id: 'router', capability: 'routing.route' }, { id: 'review', capability: 'review.judge' },
  { id: 'guard', capability: 'safety.classify' },
  { id: 'research', capability: 'research.plan' }, { id: 'vision', capability: 'vision.describe' },
  { id: 'retrieval', capability: 'rag.hybrid' }, { id: 'structured', module: 'structured' },
  { id: 'image', capability: 'media.images.generate' }, { id: 'video', capability: 'media.videos.generate' },
  { id: 'voice', capability: 'voice.profiles' }, { id: 'agents', capability: 'agents.install' },
  { id: 'channels', capability: 'connectors.qq.text' }, { id: 'monitor' },
  { id: 'benchmarks', capability: 'llm.benchmark' }, { id: 'settings' },
]

export default function LocalStudio({ host, initialPage = 'overview' }: { host: Host; initialPage?: LocalStudioPage }) {
  return <HubProvider host={host}><Studio host={host} initialPage={initialPage} /></HubProvider>
}
const eacPages = new Set(['router', 'review', 'guard', 'research', 'vision', 'retrieval', 'structured'])
function Studio({ host, initialPage }: { host: Host; initialPage: LocalStudioPage }) {
  const hub = useHub(), content = useRef<HTMLDivElement>(null), navigationRef = useRef<HTMLElement>(null)
  const [page, setPage] = useState<LocalStudioPage>(initialPage)
  useEffect(() => setPage(initialPage), [initialPage])
  // Public navigation is not the execution registry. Only mount a live page
  // when its capability is actually present; a missing one gets no data hooks.
  const connected = (item: StudioNavItem) => (!item.module || hub.module(item.module))
    && (!item.capability || Boolean(hub.capability(item.capability)))
  const visible = navigation.filter(item => eacPages.has(item.id) || connected(item))
  const selected = visible.find(item => item.id === page) ?? navigation[0]
  const safePage = selected.id, Component = pages[safePage]
  const navigate = (next: LocalStudioPage) => { if (visible.some(item => item.id === next)) { setPage(next); requestAnimationFrame(() => content.current?.focus()) } }
  const keys = (event: KeyboardEvent<HTMLElement>) => {
    const buttons = [...(navigationRef.current?.querySelectorAll<HTMLButtonElement>('button') ?? [])], current = buttons.indexOf(document.activeElement as HTMLButtonElement)
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key) || current < 0) return
    event.preventDefault()
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 : (current + (event.key === 'ArrowRight' ? 1 : -1) + buttons.length) % buttons.length
    buttons[next]?.focus()
  }
  if (hub.connection === 'starting' || (hub.connection === 'connecting' && hub.loading && !hub.status)) return <div className="lh-studio" data-testid="local-studio">
    <div className="lh-loading" role="status"><Spinner />{t('lh.state.starting')}</div>
  </div>
  if (['unsafe', 'busy', 'storage', 'failed'].includes(hub.connection)) return <div className="lh-studio" data-testid="local-studio">
    <Notice error>{t(`lh.startup.${hub.connection}`)}</Notice>
  </div>
  const props: StudioProps = { host, navigate }
  return <div className="lh-studio" data-testid="local-studio">
    <a className="lh-skip" href="#lh-content">{t('lh.nav.title')}</a>
    <nav ref={navigationRef} className="lh-navigation" aria-label={t('lh.nav.title')} onKeyDown={keys}>
      {visible.map(({ id }) => <button key={id} className={`ofm-icon-host${safePage === id ? ' is-active' : ''}`} aria-current={safePage === id ? 'page' : undefined} onClick={() => navigate(id)}><StudioNavIcon page={id} size={18} /><span>{t(`lh.nav.${id}`)}</span></button>)}
    </nav>
    {hub.error && <Notice error><p>{hub.error}</p><Button size="sm" variant="outline" onClick={() => void hub.refresh()}><RefreshCw size={14} />{t('lh.action.retry')}</Button></Notice>}
    {hub.connection === 'offline' && <Notice warning>{t('lh.state.offline')}</Notice>}
    {hub.connection === 'denied' && <Notice>{t('lh.state.permission')}</Notice>}
    {(eacPages.has(safePage) || safePage === 'voice') && <div className="lh-notice lh-eac-gate" role="status">
      <LockKeyhole size={17} aria-hidden="true" />{t('lh.eacModels.maintenance')}
    </div>}
    <div className="lh-event-status"><span className={`lh-dot ${hub.connection === 'live' ? 'is-live' : ''}`} /><span>{t(`lh.state.${hub.connection === 'live' ? 'connected' : hub.connection === 'connecting' ? 'connecting' : 'unverified'}`)}</span></div>
    <div ref={content} id="lh-content" className="lh-content" tabIndex={-1} data-page={safePage}>
      {safePage === 'overview' && <section className="lh-card lh-eac-preview">
        <h2>{t('lh.eacModels.preview')}</h2>
        <p className="lh-help">{t('lh.eacModels.maintenance')}</p>
        <div className="lh-actions">
          {visible.filter(item => eacPages.has(item.id)).map(({ id }) => <Button key={id} size="sm" variant="outline" onClick={() => navigate(id)}>
            <StudioNavIcon page={id} size={14} />{t('lh.nav.' + id)}
          </Button>)}
        </div>
      </section>}
      {!connected(selected) ? <><Heading page={safePage} /><Notice>{t(hub.loading ? 'lh.state.loading' : 'lh.eacModels.notConnected')}</Notice></> :
      <Suspense fallback={<div className="lh-loading" role="status"><Spinner />{t('lh.state.loading')}</div>}><Component {...props} /></Suspense>}
    </div>
    {hub.toast && <div className="lh-toast" role="alert"><span>{hub.toast}</span><Button size="icon" variant="ghost" onClick={hub.dismiss} aria-label={t('lh.action.close')}><X size={16} /></Button></div>}
  </div>
}
