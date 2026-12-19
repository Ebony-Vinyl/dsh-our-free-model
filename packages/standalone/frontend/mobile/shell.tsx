import {
  BookHeart,
  MessageCircle,
  Orbit,
  RefreshCw,
  UserRound,
  WifiOff,
} from 'lucide-react'
import { useEffect, useRef } from 'react'
import type { ComponentType } from 'react'
import { ClassicLayer } from './classic'
import { ConnectScreen, LoadingScreen } from './connect'
import { useHistoryLayer, useKeyboardInset, useMobileRuntime } from './state'
import type { MobileTab } from './types'
import { LogoMark, cx, haptic } from './ui'
import { ChatTab } from './chat/ChatTab'
import { TavernTab } from './tavern/TavernTab'
import { OfmTab } from './ofm/OfmTab'
import { MeTab } from './me/MeTab'

type TabComponent = ComponentType

const TABS: {
  id: MobileTab
  zh: string
  en: string
  Icon: ComponentType<{ size?: number; strokeWidth?: number }>
  Component: TabComponent
}[] = [
  { id: 'chat', zh: '对话', en: 'Chat', Icon: MessageCircle, Component: ChatTab },
  { id: 'tavern', zh: '酒馆', en: 'Tavern', Icon: BookHeart, Component: TavernTab },
  { id: 'ofm', zh: 'OFM', en: 'OFM', Icon: Orbit, Component: OfmTab },
  { id: 'me', zh: '我的', en: 'Me', Icon: UserRound, Component: MeTab },
]

function TabPanel({ id, active, Component }: { id: MobileTab; active: boolean; Component: TabComponent }) {
  return (
    <section
      id={`m-panel-${id}`}
      className={cx('m-tab-panel', active && 'is-active')}
      role="tabpanel"
      aria-labelledby={`m-tab-${id}`}
      hidden={!active}
    >
      <Component />
    </section>
  )
}

function TabBar() {
  const runtime = useMobileRuntime()
  return (
    <nav className="m-tab-bar" aria-label={runtime.text('主导航', 'Main navigation')} role="tablist">
      {TABS.map(({ id, zh, en, Icon }) => {
        const selected = runtime.tab === id
        return (
          <button
            key={id}
            id={`m-tab-${id}`}
            type="button"
            role="tab"
            aria-selected={selected}
            aria-controls={`m-panel-${id}`}
            aria-current={selected ? 'page' : undefined}
            onClick={() => {
              haptic(7)
              if (selected) {
                document.querySelector<HTMLElement>(`#m-panel-${id} .m-page, #m-panel-${id} [data-tab-scroll]`)?.scrollTo({ top: 0, behavior: 'smooth' })
              } else runtime.setTab(id)
            }}
          >
            <span className="m-tab-bar-icon"><Icon size={23} strokeWidth={selected ? 2.2 : 1.75} /></span>
            <span>{runtime.text(zh, en)}</span>
          </button>
        )
      })}
    </nav>
  )
}

function RuntimeBanners() {
  const runtime = useMobileRuntime()
  if (runtime.online && !runtime.error) return null
  return (
    <div className={cx('m-offline-banner', runtime.online && 'is-error')} role="status">
      {runtime.online ? <RefreshCw size={14} /> : <WifiOff size={14} />}
      <span className="m-ellipsis">{runtime.online ? runtime.error : runtime.text('当前离线，可阅读已加载内容', 'Offline — loaded content stays readable')}</span>
      <button type="button" onClick={() => { runtime.clearError(); void runtime.refreshAll() }}>{runtime.text('重试', 'Retry')}</button>
    </div>
  )
}

export function MobileShell() {
  const runtime = useMobileRuntime()
  useKeyboardInset()
  const root = useRef<HTMLDivElement>(null)
  useHistoryLayer(Boolean(runtime.classic), runtime.closeClassic, `classic-shell-${runtime.classic?.page ?? 'none'}`)
  useEffect(() => {
    const visible = () => { if (document.visibilityState === 'visible' && runtime.online) void runtime.refreshSummary() }
    document.addEventListener('visibilitychange', visible)
    return () => document.removeEventListener('visibilitychange', visible)
  }, [runtime.online, runtime.refreshSummary])

  if (runtime.status === 'loading') return <LoadingScreen />
  if (runtime.status === 'connect') return <ConnectScreen />

  return (
    <div ref={root} className="m-app" data-tab={runtime.tab}>
      <RuntimeBanners />
      <main className="m-main">
        {TABS.map(({ id, Component }) => (
          <TabPanel key={id} id={id} active={runtime.tab === id} Component={Component} />
        ))}
      </main>
      {!runtime.tabBarHidden && !runtime.classic ? <TabBar /> : null}
      <ClassicLayer />
    </div>
  )
}

export function BrandedSplash() {
  return (
    <div className="m-splash">
      <div className="m-splash-orbit"><LogoMark size={58} /></div>
      <strong>Our Free Model</strong>
    </div>
  )
}
