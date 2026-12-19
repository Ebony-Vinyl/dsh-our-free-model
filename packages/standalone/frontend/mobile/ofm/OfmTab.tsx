import {
  Activity,
  ArrowLeft,
  Boxes,
  Cable,
  ChevronRight,
  CircleAlert,
  Gauge,
  LayoutDashboard,
  RefreshCw,
  ShieldCheck,
  Smartphone,
  Sparkles,
  Terminal,
  Wifi,
  WifiOff,
} from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type { TouchEvent as ReactTouchEvent } from 'react'
import { useMobileRuntime } from '../state'
import { IconButton, Segmented, cx, haptic } from '../ui'
import { ConnectView } from './ConnectView'
import { ConsoleView } from './ConsoleView'
import { DashboardView } from './DashboardView'
import { useOfmData } from './data'
import type { OfmSection } from './helpers'
import { ModelsView } from './ModelsView'
import { UsageView } from './UsageView'
import '../ofm.css'

const ROOT_VIEWS: { value: 'dashboard' | 'console'; zh: string; en: string }[] = [
  { value: 'dashboard', zh: '仪表盘', en: 'Dashboard' },
  { value: 'console', zh: '控制台', en: 'Console' },
]

const SUBPAGE_META: Record<Exclude<OfmSection, 'dashboard' | 'console'>, { zh: string; en: string; subtitleZh: string; subtitleEn: string; icon: typeof Boxes }> = {
  models: {
    zh: '模型',
    en: 'Models',
    subtitleZh: '目录、能力与连接测试',
    subtitleEn: 'Catalog, capabilities, and connection tests',
    icon: Boxes,
  },
  usage: {
    zh: '用量',
    en: 'Usage',
    subtitleZh: 'Token 趋势与来源占比',
    subtitleEn: 'Token trends and source shares',
    icon: Activity,
  },
  connect: {
    zh: '连接手机',
    en: 'Connect phone',
    subtitleZh: '网关、配对、设备与 API',
    subtitleEn: 'Gateway, pairing, devices, and API',
    icon: Smartphone,
  },
}

export function OfmTab() {
  const runtime = useMobileRuntime()
  const data = useOfmData()
  const [section, setSection] = useState<OfmSection>('dashboard')
  const [rootView, setRootView] = useState<'dashboard' | 'console'>('dashboard')
  const scrollRef = useRef<HTMLDivElement>(null)
  const pull = useRef<{ startY: number; tracking: boolean; distance: number }>({ startY: 0, tracking: false, distance: 0 })
  const [pullDistance, setPullDistance] = useState(0)
  const [pullBusy, setPullBusy] = useState(false)

  const lang = runtime.lang
  const summary = data.summary
  const stats = data.stats
  const enabled = summary?.settings.enabled !== false
  const serviceError = summary?.channels?.state === 'failed'
  const syncing = data.refreshing || (runtime.online && !summary)
  const status = !runtime.online
    ? { label: lang === 'zh' ? '离线' : 'Offline', tone: 'offline', icon: <WifiOff size={13} /> }
    : syncing
      ? { label: lang === 'zh' ? '同步中' : 'Syncing', tone: 'syncing', icon: <RefreshCw size={13} className="ofm-spin" /> }
      : serviceError
        ? { label: lang === 'zh' ? '服务异常' : 'Service issue', tone: 'error', icon: <CircleAlert size={13} /> }
        : enabled
          ? { label: lang === 'zh' ? '在线' : 'Online', tone: 'online', icon: <Wifi size={13} /> }
          : { label: lang === 'zh' ? '已暂停' : 'Paused', tone: 'paused', icon: <CircleAlert size={13} /> }

  const openClassic = (page: string, title: string, subtitle?: string, subpage?: string) => {
    runtime.openClassic({ page, title, subtitle, subpage })
  }

  const goSection = (next: OfmSection) => {
    haptic(5)
    if (next === 'dashboard' || next === 'console') setRootView(next)
    setSection(next)
    requestAnimationFrame(() => scrollRef.current?.scrollTo({ top: 0 }))
  }

  useEffect(() => {
    if (section === 'dashboard' || section === 'console') setRootView(section)
  }, [section])

  const refresh = async () => {
    if (pullBusy || data.refreshing) return
    setPullBusy(true)
    try {
      await data.refresh()
    } finally {
      setPullBusy(false)
      setPullDistance(0)
    }
  }

  const onTouchStart = (event: ReactTouchEvent<HTMLDivElement>) => {
    if (pullBusy || data.refreshing || event.touches.length !== 1) return
    if ((scrollRef.current?.scrollTop ?? 0) > 0) return
    pull.current = { startY: event.touches[0].clientY, tracking: true, distance: 0 }
  }

  const onTouchMove = (event: ReactTouchEvent<HTMLDivElement>) => {
    if (!pull.current.tracking) return
    if ((scrollRef.current?.scrollTop ?? 0) > 0) {
      pull.current.tracking = false
      setPullDistance(0)
      return
    }
    const raw = event.touches[0].clientY - pull.current.startY
    if (raw <= 0) {
      setPullDistance(0)
      return
    }
    if (raw > 8 && event.cancelable) event.preventDefault()
    const resisted = Math.min(92, raw * 0.48)
    pull.current.distance = resisted
    setPullDistance(resisted)
  }

  const onTouchEnd = () => {
    if (!pull.current.tracking) return
    pull.current.tracking = false
    if (pull.current.distance >= 56) void refresh()
    else setPullDistance(0)
  }

  const isRoot = section === 'dashboard' || section === 'console'
  const subMeta = isRoot ? null : SUBPAGE_META[section]
  const SubIcon = subMeta?.icon
  const showRootSegment = isRoot
  const segmentValue = rootView

  return (
    <div
      ref={scrollRef}
      className="m-page ofm-page"
      data-tab-scroll
      onTouchStart={onTouchStart}
      onTouchMove={onTouchMove}
      onTouchEnd={onTouchEnd}
      onTouchCancel={onTouchEnd}
    >
      <div className="ofm-pull" style={{ height: pullDistance, opacity: Math.min(1, pullDistance / 42) }} aria-hidden={pullDistance === 0}>
        <span className={cx(pullBusy && 'ofm-spin')}><RefreshCw size={17} /></span>
        <span>{pullBusy || data.refreshing
          ? (lang === 'zh' ? '正在刷新…' : 'Refreshing…')
          : pullDistance >= 56
            ? (lang === 'zh' ? '松开刷新' : 'Release to refresh')
            : (lang === 'zh' ? '下拉刷新' : 'Pull to refresh')}</span>
      </div>

      <header className={cx('ofm-header', !isRoot && 'is-detail')}>
        {!isRoot && subMeta ? (
          <div className="ofm-detail-bar">
            <IconButton
              label={lang === 'zh' ? '返回 OFM' : 'Back to OFM'}
              onClick={() => goSection(rootView)}
            >
              <ArrowLeft size={21} />
            </IconButton>
            <span className="ofm-detail-icon" aria-hidden="true">{SubIcon ? <SubIcon size={17} /> : null}</span>
            <div className="m-grow">
              <h1>{lang === 'zh' ? subMeta.zh : subMeta.en}</h1>
              <p>{lang === 'zh' ? subMeta.subtitleZh : subMeta.subtitleEn}</p>
            </div>
            <IconButton
              label={lang === 'zh' ? '刷新' : 'Refresh'}
              disabled={data.refreshing}
              onClick={() => { void refresh() }}
            >
              <RefreshCw size={18} className={data.refreshing ? 'ofm-spin' : undefined} />
            </IconButton>
          </div>
        ) : (
          <>
            <div className="ofm-title-row">
              <div>
                <span className="ofm-kicker">
                  <Sparkles size={13} />
                  {lang === 'zh' ? '控制中心' : 'Control center'}
                </span>
                <h1>OFM</h1>
              </div>
              <span className={cx('ofm-status-pill', `is-${status.tone}`)} role="status" aria-live="polite">
                {status.icon}
                {status.label}
              </span>
            </div>
            {showRootSegment ? (
              <Segmented
                value={segmentValue}
                values={ROOT_VIEWS.map(item => ({ value: item.value, label: lang === 'zh' ? item.zh : item.en }))}
                onChange={next => { setRootView(next); setSection(next); scrollRef.current?.scrollTo({ top: 0 }) }}
                label={lang === 'zh' ? 'OFM 根页面视图' : 'OFM root view'}
                className="ofm-root-segment"
              />
            ) : null}
            {rootView === 'dashboard' ? (
              <nav className="ofm-subnav" aria-label={lang === 'zh' ? 'OFM 功能页' : 'OFM pages'}>
                <button type="button" onClick={() => goSection('models')}>
                  <span><Boxes size={17} /></span>
                  <strong>{lang === 'zh' ? '模型' : 'Models'}</strong>
                  <small>{summary?.catalog.length ?? 0}</small>
                  <ChevronRight size={15} />
                </button>
                <button type="button" onClick={() => goSection('usage')}>
                  <span><Activity size={17} /></span>
                  <strong>{lang === 'zh' ? '用量' : 'Usage'}</strong>
                  <small>{lang === 'zh' ? '趋势' : 'Trends'}</small>
                  <ChevronRight size={15} />
                </button>
                <button type="button" onClick={() => goSection('connect')}>
                  <span><Cable size={17} /></span>
                  <strong>{lang === 'zh' ? '连接手机' : 'Connect'}</strong>
                  <small>{summary?.mobile?.running ? (lang === 'zh' ? '网关在线' : 'Gateway on') : (lang === 'zh' ? '配对与 API' : 'Pair & API')}</small>
                  <ChevronRight size={15} />
                </button>
              </nav>
            ) : null}
          </>
        )}
      </header>

      <div className="ofm-content">
        {section === 'dashboard' ? (
          <DashboardView
            summary={summary}
            stats={stats}
            loading={data.loading}
            refreshing={data.refreshing}
            error={data.error}
            hardError={data.hardError}
            onRefresh={() => { void refresh() }}
            onNavigate={goSection}
            onOpenClassic={openClassic}
            onOpenModel={() => goSection('models')}
          />
        ) : null}

        {section === 'models' ? (
          <ModelsView
            summary={summary}
            loading={data.loading}
            refreshing={data.refreshing}
            error={data.error}
            hardError={data.hardError}
            onRefresh={() => { void refresh() }}
            onSummaryUpdated={data.applySummary}
          />
        ) : null}

        {section === 'usage' ? (
          <UsageView
            summary={summary}
            stats={stats}
            loading={data.loading}
            refreshing={data.refreshing}
            error={data.error}
            hardError={data.hardError}
            onRefresh={() => { void refresh() }}
          />
        ) : null}

        {section === 'connect' ? (
          <ConnectView
            summary={summary}
            loading={data.loading}
            error={data.error}
            hardError={data.hardError}
            onRefresh={() => { void refresh() }}
            onSummaryUpdated={data.applySummary}
          />
        ) : null}

        {section === 'console' ? (
          <ConsoleView
            summary={summary}
            loading={data.loading}
            refreshing={data.refreshing}
            error={data.error}
            hardError={data.hardError}
            onRefresh={() => { void refresh() }}
            onSummaryUpdated={data.applySummary}
            onNavigate={goSection}
            onOpenClassic={openClassic}
          />
        ) : null}
      </div>
    </div>
  )
}
