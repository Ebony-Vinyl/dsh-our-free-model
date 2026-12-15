import { lazy, Suspense, useEffect, useRef, useState } from 'react'
import type { KeyboardEvent } from 'react'
import { LayoutDashboard, Boxes, Activity, Settings2, AudioLines, Image, Film, Bot, MessageSquare, Radio, Gauge, X, RefreshCw, GitBranch, ClipboardCheck, Globe, ScanLine, ShieldCheck, Database, Table2, LockKeyhole, LogIn, Star } from 'lucide-react'
import { t } from '../i18n.mjs'
import { Badge, Button, Spinner, Tooltip } from '../components/ui'
import type { Host, LocalStudioPage } from '../types'
import './studio.css'
import { HubProvider, useHub } from './state'
import { Heading, Notice } from './components'
import { githubRepoUrl } from '../nvidia'
import type { StudioProps } from './types'

const pages = {
  overview: lazy(() => import('./pages/overview')), models: lazy(() => import('./pages/models')),
  chat: lazy(() => import('./pages/chat')), image: lazy(() => import('./pages/image')), video: lazy(() => import('./pages/video')),
  router: lazy(() => import('./pages/router')), review: lazy(() => import('./pages/review')),
  guard: lazy(() => import('./pages/guard')), research: lazy(() => import('./pages/research')), vision: lazy(() => import('./pages/vision')),
  retrieval: lazy(() => import('./pages/retrieval')), structured: lazy(() => import('./pages/structured')),
  voice: lazy(() => import('./pages/voice')), agents: lazy(() => import('./pages/agents')), channels: lazy(() => import('./pages/channels')),
  monitor: lazy(() => import('./pages/monitor')), benchmarks: lazy(() => import('./pages/benchmarks')), settings: lazy(() => import('./pages/settings')),
}
const navigation = [
  { id: 'overview', Icon: LayoutDashboard }, { id: 'models', Icon: Boxes }, { id: 'chat', Icon: MessageSquare, capability: 'llm.chat' },
  { id: 'router', Icon: GitBranch, capability: 'routing.route' }, { id: 'review', Icon: ClipboardCheck, capability: 'review.judge' },
  { id: 'guard', Icon: ShieldCheck, capability: 'safety.classify' },
  { id: 'research', Icon: Globe, capability: 'research.plan' }, { id: 'vision', Icon: ScanLine, capability: 'vision.describe' },
  { id: 'retrieval', Icon: Database, capability: 'rag.hybrid' }, { id: 'structured', Icon: Table2, module: 'structured' },
  { id: 'image', Icon: Image, capability: 'media.images.generate' }, { id: 'video', Icon: Film, capability: 'media.videos.generate' },
  { id: 'voice', Icon: AudioLines, capability: 'voice.profiles' }, { id: 'agents', Icon: Bot, capability: 'agents.install' },
  { id: 'channels', Icon: Radio, capability: 'connectors.qq.text' }, { id: 'monitor', Icon: Activity },
  { id: 'benchmarks', Icon: Gauge, capability: 'llm.benchmark' }, { id: 'settings', Icon: Settings2 },
] as const

export default function LocalStudio({ host }: { host: Host }) {
  return <HubProvider host={host}><Studio host={host} /></HubProvider>
}
const nvidiaPages = new Set(['router', 'review', 'guard', 'research', 'vision', 'retrieval', 'structured'])
function NvidiaBanner({ host, page }: { host: Host; page: LocalStudioPage }) {
  const hub = useHub()
  if (!nvidiaPages.has(page) || !hub.nvidia.locked || (page === 'structured' && !hub.capability('tabular.predict'))) return null
  const star = githubRepoUrl(hub.nvidia.repo)
  const setup = hub.nvidia.needsSetup
  return <div className="lh-notice lh-error lh-nvidia-gate" role="alert">
    <LockKeyhole size={17} aria-hidden="true" />
    <div>
      <strong>{t(setup ? 'lh.nvidia.setupTitle' : 'lh.nvidia.lockedTitle')}</strong>
      <p>{setup ? t('lh.nvidia.setupHelp') : !hub.nvidia.checked ? t('lh.nvidia.unverified') : hub.nvidia.error || t('lh.nvidia.lockedHelp')}</p>
      <div className="lh-actions">
        {setup ? <Button size="sm" variant="outline" onClick={() => host.navigate('providers')}><Settings2 size={14} />{t('lh.nvidia.setup')}</Button>
          : <Button size="sm" variant="outline" onClick={() => host.navigate('eac')}><LogIn size={14} />{t('lh.nvidia.login')}</Button>}
        {!setup && star && <a className="ui-button ui-button-ghost" href={star} target="_blank" rel="noopener noreferrer"><Star size={14} />{t('lh.nvidia.star')}</a>}
        <Button size="sm" variant="ghost" disabled={!hub.nvidia.checked} onClick={() => void hub.refreshNvidia()}><RefreshCw size={14} />{t('lh.nvidia.refresh')}</Button>
      </div>
    </div>
  </div>
}
function Studio({ host }: { host: Host }) {
  const hub = useHub(), content = useRef<HTMLDivElement>(null), navigationRef = useRef<HTMLElement>(null)
  const [page, setPage] = useState<LocalStudioPage>('overview')
  // Public navigation is not the execution registry. Only mount a live page
  // when its capability is actually present; a missing one gets no data hooks.
  const connected = (item: typeof navigation[number]) => (!('module' in item) || hub.module(item.module))
    && (!('capability' in item) || Boolean(hub.capability(item.capability)))
  const visible = navigation.filter(item => nvidiaPages.has(item.id) || connected(item))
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
  const props: StudioProps = { host, navigate }
  return <div className="lh-studio" data-testid="local-studio">
    <a className="lh-skip" href="#lh-content">{t('lh.nav.title')}</a>
    <nav ref={navigationRef} className="lh-navigation" aria-label={t('lh.nav.title')} onKeyDown={keys}>
      {visible.map(({ id, Icon }) => <button key={id} className={safePage === id ? 'is-active' : ''} aria-current={safePage === id ? 'page' : undefined} onClick={() => navigate(id)}><Icon size={17} /><span>{t(`lh.nav.${id}`)}</span></button>)}
    </nav>
    {hub.error && <Notice error><p>{hub.error}</p><Button size="sm" variant="outline" onClick={() => void hub.refresh()}><RefreshCw size={14} />{t('lh.action.retry')}</Button></Notice>}
    {hub.connection === 'offline' && <Notice warning>{t('lh.state.offline')}</Notice>}
    {hub.connection === 'denied' && <Notice>{t('lh.state.permission')}</Notice>}
    <NvidiaBanner host={host} page={safePage} />
    <div className="lh-event-status"><span className={`lh-dot ${hub.connection === 'live' ? 'is-live' : ''}`} /><span>{t(`lh.state.${hub.connection === 'live' ? 'connected' : hub.connection === 'connecting' ? 'connecting' : 'unverified'}`)}</span></div>
    <div ref={content} id="lh-content" className="lh-content" tabIndex={-1} data-page={safePage}>
      {safePage === 'overview' && <section className="lh-card lh-nvidia-preview">
        <h2>{t('lh.nvidia.preview')}</h2>
        <p className="lh-help">{t('lh.nvidia.examples')}</p>
        <div className="lh-actions">
          {visible.filter(item => nvidiaPages.has(item.id)).map(({ id, Icon }) => <Button key={id} size="sm" variant="outline" onClick={() => navigate(id)}>
            <Icon size={14} />{t('lh.nav.' + id)}
          </Button>)}
        </div>
      </section>}
      {!connected(selected) ? <><Heading page={safePage} /><Notice>{t(hub.loading ? 'lh.state.loading' : 'lh.nvidia.notConnected')}</Notice></> :
      <Suspense fallback={<div className="lh-loading" role="status"><Spinner />{t('lh.state.loading')}</div>}><Component {...props} /></Suspense>}
    </div>
    {hub.toast && <div className="lh-toast" role="alert"><span>{hub.toast}</span><Button size="icon" variant="ghost" onClick={hub.dismiss} aria-label={t('lh.action.close')}><X size={16} /></Button></div>}
  </div>
}
