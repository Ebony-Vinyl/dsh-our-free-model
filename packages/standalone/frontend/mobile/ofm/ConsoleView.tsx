import {
  Activity,
  ArrowUpRight,
  BarChart3,
  BookOpen,
  Boxes,
  Cable,
  Check,
  ChevronDown,
  CircleAlert,
  CloudCog,
  Coffee,
  Copy,
  Cpu,
  Database,
  Gauge,
  Globe,
  Handshake,
  Layers3,
  LayoutDashboard,
  LibraryBig,
  ListChecks,
  MessageSquareWarning,
  Monitor,
  Network,
  PanelsTopLeft,
  Plug,
  Puzzle,
  RefreshCw,
  RotateCw,
  Route,
  Server,
  Settings2,
  ShieldCheck,
  Smartphone,
  Sparkles,
  Square,
  Terminal,
  Wrench,
} from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { mobileApi } from '../api'
import { useMobileRuntime } from '../state'
import type { MobileSummary } from '../types'
import type { ProbeOutcome } from '../../types'
import {
  Badge,
  Button,
  Card,
  ErrorState,
  ProgressBar,
  SectionHeader,
  Sheet,
  Skeleton,
  cx,
  haptic,
} from '../ui'
import type { OfmSection } from './helpers'
import {
  compactNumber,
  copyText,
  LOCAL_STUDIO_GROUPS,
  relativeTime,
} from './helpers'

interface ConsoleProps {
  summary?: MobileSummary
  loading: boolean
  refreshing: boolean
  error: string
  hardError: string
  onRefresh(): void
  onSummaryUpdated(value: MobileSummary): void
  onNavigate(section: OfmSection): void
  onOpenClassic(page: string, title: string, subtitle?: string, subpage?: string): void
}

type CatalogOp = 'refresh' | 'probe' | null

type Feature = {
  page: string
  title: string
  titleEn: string
  description: string
  descriptionEn: string
  icon: ReactNode
  badge?: string
  badgeEn?: string
}

type FeatureGroup = {
  id: string
  title: string
  titleEn: string
  subtitle: string
  subtitleEn: string
  features: Feature[]
}

const CORE_GROUPS: FeatureGroup[] = [
  {
    id: 'workspace',
    title: '工作区与模型',
    titleEn: 'Workspace & models',
    subtitle: '桌面核心页面与模型工作台',
    subtitleEn: 'Core desktop pages and the model workspace',
    features: [
      { page: 'overview', title: '桌面概览', titleEn: 'Desktop overview', description: '完整运行状态与检查项', descriptionEn: 'Full runtime status and checks', icon: <LayoutDashboard size={18} /> },
      { page: 'workspace', title: '模型工作台', titleEn: 'Model workspace', description: 'Claude 等模型的完整工作区', descriptionEn: 'Full workspace for Claude and other models', icon: <PanelsTopLeft size={18} /> },
      { page: 'models', title: '桌面模型目录', titleEn: 'Desktop model catalog', description: '可见性策略、渠道与批量操作', descriptionEn: 'Visibility policy, channels, and bulk actions', icon: <Boxes size={18} />, badge: '完整版', badgeEn: 'Full' },
      { page: 'usage', title: '桌面用量与延迟', titleEn: 'Desktop usage & latency', description: '速度、首字延迟与模型对照', descriptionEn: 'Speed, TTFT, and model comparison', icon: <BarChart3 size={18} />, badge: '完整版', badgeEn: 'Full' },
      { page: 'library', title: '资源库', titleEn: 'Library', description: '角色、预设、提示词与数据资源', descriptionEn: 'Characters, presets, prompts, and data', icon: <LibraryBig size={18} /> },
      { page: 'local-hub', title: 'Local Studio', titleEn: 'Local Studio', description: '本地模型、图像、语音与智能工具', descriptionEn: 'Local models, media, voice, and AI tools', icon: <Sparkles size={18} /> },
    ],
  },
  {
    id: 'channels',
    title: '渠道与接入',
    titleEn: 'Channels & access',
    subtitle: '供应商、路由、账户与客户端',
    subtitleEn: 'Providers, routing, accounts, and clients',
    features: [
      { page: 'channels', title: '渠道', titleEn: 'Channels', description: '免费池与渠道健康状态', descriptionEn: 'Free pools and channel health', icon: <Network size={18} /> },
      { page: 'providers', title: '供应商', titleEn: 'Providers', description: '自定义 API、模型与密钥', descriptionEn: 'Custom APIs, models, and keys', icon: <Server size={18} /> },
      { page: 'routing', title: '路由组', titleEn: 'Routing groups', description: '组合路由与优先级策略', descriptionEn: 'Combos and priority routing', icon: <Route size={18} /> },
      { page: 'eac', title: 'EAC 协付渠道', titleEn: 'EAC shared lane', description: 'GitHub 授权与共享资源池', descriptionEn: 'GitHub authorization and shared pool', icon: <Handshake size={18} /> },
      { page: 'native', title: '原生账户', titleEn: 'Native accounts', description: '订阅账户与模型访问范围', descriptionEn: 'Subscription accounts and model scope', icon: <ShieldCheck size={18} /> },
      { page: 'agents', title: '智能体与客户端', titleEn: 'Agents & clients', description: '桌面客户端、订阅与工具接入', descriptionEn: 'Desktop clients, subscriptions, and tools', icon: <Monitor size={18} /> },
      { page: 'connection', title: '服务连接', titleEn: 'Connection', description: '局域网 API、密钥与接入示例', descriptionEn: 'LAN API, keys, and examples', icon: <Cable size={18} /> },
    ],
  },
  {
    id: 'manage',
    title: '扩展与管理',
    titleEn: 'Extensions & management',
    subtitle: '插件市场、系统设置与项目支持',
    subtitleEn: 'Plugin market, system settings, and project support',
    features: [
      { page: 'plugins', title: '插件与扩展市场', titleEn: 'Plugins & market', description: '安装、更新与插件配置', descriptionEn: 'Install, update, and configure plugins', icon: <Puzzle size={18} /> },
      { page: 'settings', title: '服务设置', titleEn: 'Service settings', description: '探测、恢复、可见性与运行参数', descriptionEn: 'Probes, recovery, visibility, and runtime', icon: <Settings2 size={18} /> },
      { page: 'updates', title: '桌面更新', titleEn: 'Desktop updates', description: '桌面容器检查与更新；网页版由主机版本决定', descriptionEn: 'Desktop shell updates; web follows the host version', icon: <RotateCw size={18} />, badge: '桌面', badgeEn: 'Desktop' },
      { page: 'feedback', title: '反馈与许愿', titleEn: 'Feedback', description: '提交问题与功能建议', descriptionEn: 'Report issues and request features', icon: <MessageSquareWarning size={18} /> },
      { page: 'sponsor', title: '赞助项目', titleEn: 'Sponsor', description: '支持 Our Free Model 持续维护', descriptionEn: 'Support ongoing OFM maintenance', icon: <Coffee size={18} /> },
    ],
  },
]

function describeProbe(outcome: ProbeOutcome | undefined, lang: 'zh' | 'en'): { title: string; detail: string; tone: 'success' | 'warning' | 'neutral' } {
  if (outcome == null) {
    return {
      title: lang === 'zh' ? '本轮未返回探测结果' : 'No probe result was returned',
      detail: lang === 'zh' ? '服务可能较旧或未执行探测；目录已刷新。' : 'The service may be older or skipped probing; the catalog was still refreshed.',
      tone: 'neutral',
    }
  }
  const maybeSkipped = outcome as { skipped?: unknown; retryAt?: unknown; message?: unknown }
  if (typeof maybeSkipped.skipped === 'string') {
    const skipped = maybeSkipped as { skipped: string; retryAt?: number; message?: string }
    const retry = skipped.retryAt ? new Date(skipped.retryAt).toLocaleTimeString() : ''
    return {
      title: lang === 'zh' ? '本轮探测已跳过' : 'Probe skipped',
      detail: skipped.message || (skipped.skipped === 'quota' && retry
        ? (lang === 'zh' ? `配额冷却中，${retry} 后可重试。` : `Quota cooling down; retry after ${retry}.`)
        : skipped.skipped === 'locked'
          ? (lang === 'zh' ? '当前渠道已锁定，需要先完成授权。' : 'The channel is locked and needs authorization first.')
          : (lang === 'zh' ? `原因：${skipped.skipped}` : `Reason: ${skipped.skipped}`)),
      tone: 'warning',
    }
  }
  const entries = Object.entries(outcome).filter(([, row]) => row && typeof row.state === 'string')
  if (entries.length === 0) {
    return {
      title: lang === 'zh' ? '本轮没有可探测模型' : 'No models were probed',
      detail: lang === 'zh' ? '请确认目录中存在可路由模型。' : 'Make sure the catalog contains routable models.',
      tone: 'warning',
    }
  }
  const ok = entries.filter(([, row]) => row.state === 'available').length
  const details = entries.map(([model, row]) => `${model}: ${row.state}${row.latencyMs ? ` · ${Math.round(row.latencyMs)} ms` : ''}${row.detail ? ` · ${row.detail}` : ''}`).join('\n')
  return {
    title: lang === 'zh' ? `已探测 ${entries.length} 个模型，${ok} 个可用` : `Probed ${entries.length} models; ${ok} available`,
    detail: details,
    tone: ok === entries.length ? 'success' : 'warning',
  }
}

export function ConsoleView({
  summary,
  loading,
  refreshing,
  error,
  hardError,
  onRefresh,
  onSummaryUpdated,
  onNavigate,
  onOpenClassic,
}: ConsoleProps) {
  const runtime = useMobileRuntime()
  const lang = runtime.lang
  const [serviceBusy, setServiceBusy] = useState(false)
  const [serviceError, setServiceError] = useState('')
  const [serviceNotice, setServiceNotice] = useState('')
  const [operation, setOperation] = useState<CatalogOp>(null)
  const [operationElapsed, setOperationElapsed] = useState(0)
  const [operationNotice, setOperationNotice] = useState('')
  const [operationError, setOperationError] = useState('')
  const [confirmProbe, setConfirmProbe] = useState(false)
  const [confirmPause, setConfirmPause] = useState(false)
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({ workspace: true, channels: false, manage: false, local: false, plugins: true })
  const [expandedStudio, setExpandedStudio] = useState<Record<string, boolean>>({ '模型与生成': false, '智能与路由': false, '运行与设置': false })
  const [copied, setCopied] = useState('')
  const operationOwner = useRef<AbortController | null>(null)

  useEffect(() => () => operationOwner.current?.abort(), [])

  useEffect(() => {
    if (!operation) return
    setOperationElapsed(0)
    const timer = window.setInterval(() => setOperationElapsed(value => value + 1), 1000)
    return () => window.clearInterval(timer)
  }, [operation])

  const pluginPages = useMemo(() => {
    const pages = summary?.plugins?.pages ?? []
    const seen = new Set<string>()
    return pages.filter(page => {
      if (!page.id || seen.has(page.id)) return false
      seen.add(page.id)
      return true
    })
  }, [summary?.plugins?.pages])

  const copy = async (id: string, value: string, notice?: string) => {
    try {
      await copyText(value)
      setCopied(id)
      window.setTimeout(() => setCopied(current => current === id ? '' : current), 1600)
      if (notice) setServiceNotice(notice)
    } catch {
      setServiceError(lang === 'zh' ? '复制失败，请长按文本手动复制' : 'Copy failed; press and hold the text to copy it')
    }
  }

  const setServiceEnabled = async (next: boolean) => {
    if (serviceBusy) return
    setServiceBusy(true)
    setServiceError('')
    setServiceNotice('')
    try {
      await runtime.saveServiceSettings({ enabled: next })
      setConfirmPause(false)
      setServiceNotice(next
        ? (lang === 'zh' ? '模型转发服务已启用。' : 'Model forwarding is enabled.')
        : (lang === 'zh' ? '模型转发服务已暂停。' : 'Model forwarding is paused.'))
      haptic(12)
      onRefresh()
    } catch (reason) {
      setServiceError(reason instanceof Error ? reason.message : (lang === 'zh' ? '服务状态更新失败' : 'Could not update the service'))
    } finally {
      setServiceBusy(false)
    }
  }

  const runCatalogOperation = async (kind: Exclude<CatalogOp, null>) => {
    if (operation) return
    operationOwner.current?.abort()
    const controller = new AbortController()
    operationOwner.current = controller
    setOperation(kind)
    setOperationError('')
    setOperationNotice('')
    setConfirmProbe(false)
    try {
      const value = await mobileApi.refreshModels(kind === 'probe', controller.signal)
      if (controller.signal.aborted) return
      if (value && Array.isArray(value.catalog)) onSummaryUpdated(value)
      if (kind === 'probe') {
        const result = describeProbe(value.probe, lang)
        setOperationNotice(`${result.title}\n${result.detail}`)
      } else {
        setOperationNotice(lang === 'zh' ? '模型目录已刷新。' : 'Model catalog refreshed.')
      }
      haptic(10)
    } catch (reason) {
      if (!controller.signal.aborted) {
        setOperationError(reason instanceof Error ? reason.message : (lang === 'zh' ? '目录操作失败' : 'Catalog operation failed'))
      }
    } finally {
      if (!controller.signal.aborted) setOperation(null)
    }
  }

  const cancelOperation = () => {
    operationOwner.current?.abort()
    setOperation(null)
    setOperationNotice(lang === 'zh' ? '已停止等待；服务端请求可能仍在后台完成。' : 'Stopped waiting; the server request may still finish in the background.')
  }

  const openClassic = (page: string, title: string, subtitle?: string, subpage?: string) => {
    haptic(5)
    onOpenClassic(page, title, subtitle, subpage)
  }

  const toggleGroup = (id: string) => setExpandedGroups(current => ({ ...current, [id]: !current[id] }))

  if (loading && !summary) {
    return (
      <div className="m-stack ofm-view" aria-busy="true">
        <Skeleton height={190} radius={22} />
        <Skeleton height={72} radius={18} />
        <Skeleton height={300} radius={22} />
      </div>
    )
  }

  if (hardError && !summary) return <ErrorState message={hardError} onRetry={onRefresh} />

  const enabled = summary?.settings.enabled !== false
  const channelState = summary?.channels?.state
  const channelLabel = channelState === 'ready'
    ? (lang === 'zh' ? '运行正常' : 'Operational')
    : channelState === 'failed'
      ? (lang === 'zh' ? '异常' : 'Failed')
      : (lang === 'zh' ? '初始化中' : 'Starting')
  const channelTone = channelState === 'ready' ? 'success' : channelState === 'failed' ? 'danger' : 'warning'
  const apiUrl = `${summary?.baseUrl ?? location.origin}/v1`
  const syncedAt = summary?.catalogSyncedAt ? relativeTime(summary.catalogSyncedAt, lang) : (lang === 'zh' ? '尚未同步' : 'Not synced yet')

  return (
    <div className="m-stack ofm-view">
      {serviceNotice ? <div className="ofm-inline-banner is-success" role="status"><Check size={16} /><span>{serviceNotice}</span></div> : null}
      {serviceError || error ? <div className="ofm-inline-banner is-danger" role="alert"><CircleAlert size={16} /><span>{serviceError || error}</span></div> : null}

      <Card className={cx('ofm-console-status', !enabled && 'is-paused')} tone="elevated">
        <div className="ofm-console-status-head">
          <span className={cx('ofm-console-orbit', enabled && 'is-on')} aria-hidden="true">
            <span />
            <Cpu size={22} />
          </span>
          <div className="m-grow">
            <span className="ofm-eyebrow">{lang === 'zh' ? '服务控制台' : 'Service console'}</span>
            <h3>{enabled ? (lang === 'zh' ? 'OFM 服务运行中' : 'OFM service is running') : (lang === 'zh' ? 'OFM 服务已暂停' : 'OFM service is paused')}</h3>
            <p>{lang === 'zh' ? `版本 ${summary?.version ?? '—'} · 最近同步 ${syncedAt}` : `Version ${summary?.version ?? '—'} · synced ${syncedAt}`}</p>
          </div>
          <Badge tone={enabled ? 'success' : 'warning'} dot>{enabled ? (lang === 'zh' ? '在线' : 'Online') : (lang === 'zh' ? '暂停' : 'Paused')}</Badge>
        </div>

        <div className="ofm-console-facts">
          <div><span>{lang === 'zh' ? '渠道模块' : 'Channels'}</span><strong>{channelLabel}</strong></div>
          <div><span>{lang === 'zh' ? '模型目录' : 'Catalog'}</span><strong>{summary?.catalog.length ?? 0}</strong></div>
          <div><span>{lang === 'zh' ? '自动探测' : 'Auto probe'}</span><strong>{summary?.automaticRefresh ? (lang === 'zh' ? '开启' : 'On') : (lang === 'zh' ? '关闭' : 'Off')}</strong></div>
        </div>

        <div className="ofm-console-actions">
          <Button
            variant={enabled ? 'secondary' : 'primary'}
            busy={serviceBusy}
            icon={enabled ? <Square size={15} /> : <CloudCog size={15} />}
            onClick={() => { if (enabled) setConfirmPause(true); else void setServiceEnabled(true) }}
          >
            {enabled ? (lang === 'zh' ? '暂停服务' : 'Pause service') : (lang === 'zh' ? '启用服务' : 'Enable service')}
          </Button>
          <Button
            variant="secondary"
            busy={operation === 'refresh'}
            disabled={Boolean(operation)}
            icon={<RefreshCw size={15} />}
            onClick={() => { void runCatalogOperation('refresh') }}
          >
            {lang === 'zh' ? '刷新目录' : 'Refresh catalog'}
          </Button>
          <Button
            variant="secondary"
            disabled={Boolean(operation)}
            icon={<ListChecks size={15} />}
            onClick={() => setConfirmProbe(true)}
          >
            {lang === 'zh' ? '探测模型' : 'Probe models'}
          </Button>
          <Button
            variant="secondary"
            icon={copied === 'api' ? <Check size={15} /> : <Copy size={15} />}
            onClick={() => { void copy('api', apiUrl, lang === 'zh' ? '已复制 API 地址' : 'API base URL copied') }}
          >
            {copied === 'api' ? (lang === 'zh' ? '已复制 API 地址' : 'API URL copied') : (lang === 'zh' ? '复制 API 地址' : 'Copy API URL')}
          </Button>
          <Button
            variant="ghost"
            icon={<Smartphone size={15} />}
            onClick={() => onNavigate('connect')}
          >
            {lang === 'zh' ? '打开手机连接' : 'Open phone connection'}
          </Button>
        </div>

        {operation ? (
          <div className="ofm-operation" role="status" aria-live="polite">
            <div className="ofm-operation-head">
              <span><RefreshCw size={15} className="ofm-spin" />{operation === 'probe'
                ? (lang === 'zh' ? `正在逐个探测模型，已等待 ${operationElapsed}s` : `Probing models, ${operationElapsed}s elapsed`)
                : (lang === 'zh' ? `正在刷新目录，已等待 ${operationElapsed}s` : `Refreshing catalog, ${operationElapsed}s elapsed`)}</span>
              <button type="button" onClick={cancelOperation}>{lang === 'zh' ? '停止等待' : 'Stop waiting'}</button>
            </div>
            <ProgressBar value={Math.min(0.92, 0.08 + operationElapsed / (operation === 'probe' ? 150 : 45))} label={lang === 'zh' ? '目录操作进行中' : 'Catalog operation in progress'} />
            <p>{operation === 'probe'
              ? (lang === 'zh' ? '真实探测可能耗时数分钟，期间可继续使用其他页面。' : 'Real probes can take several minutes; you can keep using other pages.')
              : (lang === 'zh' ? '正在重新读取渠道与模型清单。' : 'Reloading channel and model listings.')}</p>
          </div>
        ) : null}

        {operationNotice ? (
          <div className="ofm-operation-result" role="status">
            <Check size={16} />
            <pre>{operationNotice}</pre>
          </div>
        ) : null}
        {operationError ? <div className="ofm-inline-banner is-danger" role="alert"><CircleAlert size={16} /><span>{operationError}</span></div> : null}
      </Card>

      <div className="ofm-console-address">
        <span><LinkIcon />API Base URL</span>
        <code>{apiUrl}</code>
      </div>

      {CORE_GROUPS.map(group => {
        const open = expandedGroups[group.id] !== false
        return (
          <section className="ofm-catalog-group" key={group.id}>
            <button
              type="button"
              className="ofm-catalog-group-head"
              aria-expanded={open}
              onClick={() => toggleGroup(group.id)}
            >
              <span className="ofm-catalog-group-icon" aria-hidden="true"><Layers3 size={18} /></span>
              <span className="m-grow">
                <strong>{lang === 'zh' ? group.title : group.titleEn}</strong>
                <small>{lang === 'zh' ? group.subtitle : group.subtitleEn}</small>
              </span>
              <span className="ofm-group-count">{group.features.length}</span>
              <ChevronDown size={18} className={cx('ofm-chevron', open && 'is-open')} aria-hidden="true" />
            </button>
            {open ? (
              <Card className="ofm-feature-list" tone="elevated">
                {group.features.map(feature => (
                  <button
                    type="button"
                    className="ofm-feature-row"
                    key={feature.page}
                    onClick={() => {
                      if (feature.page === 'models') onNavigate('models')
                      else if (feature.page === 'usage') onNavigate('usage')
                      else openClassic(feature.page, lang === 'zh' ? feature.title : feature.titleEn, lang === 'zh' ? feature.description : feature.descriptionEn)
                    }}
                  >
                    <span className="ofm-feature-icon" aria-hidden="true">{feature.icon}</span>
                    <span className="ofm-feature-copy">
                      <span>
                        <strong>{lang === 'zh' ? feature.title : feature.titleEn}</strong>
                        {feature.badge ? <Badge tone={feature.page === 'updates' ? 'neutral' : 'accent'}>{lang === 'zh' ? feature.badge : feature.badgeEn}</Badge> : null}
                      </span>
                      <small>{lang === 'zh' ? feature.description : feature.descriptionEn}</small>
                    </span>
                    {feature.page === 'models' || feature.page === 'usage'
                      ? <span className="ofm-native-tag">{lang === 'zh' ? '原生页' : 'Native'}</span>
                      : <ArrowUpRight size={16} className="ofm-feature-arrow" aria-hidden="true" />}
                  </button>
                ))}
              </Card>
            ) : null}
          </section>
        )
      })}

      <section className="ofm-catalog-group">
        <button
          type="button"
          className="ofm-catalog-group-head"
          aria-expanded={expandedGroups.local !== false}
          onClick={() => toggleGroup('local')}
        >
          <span className="ofm-catalog-group-icon is-violet" aria-hidden="true"><Sparkles size={18} /></span>
          <span className="m-grow">
            <strong>{lang === 'zh' ? 'Local Studio 全部功能' : 'All Local Studio tools'}</strong>
            <small>{lang === 'zh' ? '18 个子功能，按分类展开' : '18 tools grouped by category'}</small>
          </span>
          <span className="ofm-group-count">18</span>
          <ChevronDown size={18} className={cx('ofm-chevron', expandedGroups.local !== false && 'is-open')} aria-hidden="true" />
        </button>
        {expandedGroups.local !== false ? (
          <Card className="ofm-studio-card" tone="elevated">
            <div className="ofm-studio-intro">
              <p>{lang === 'zh' ? '所有 Local Studio 工具均已接入直达入口；打开后仍可在 Studio 内切换其它工具。' : 'Every Local Studio tool has a direct entry; you can still switch tools inside Studio.'}</p>
              <Button
                variant="secondary"
                size="sm"
                icon={<Sparkles size={15} />}
                onClick={() => openClassic('local-hub', 'Local Studio', lang === 'zh' ? '概览与全部本地工具' : 'Overview and all local tools', 'overview')}
              >
                {lang === 'zh' ? '打开 Local Studio' : 'Open Local Studio'}
              </Button>
            </div>
            {LOCAL_STUDIO_GROUPS.map(group => {
              const key = group.title
              const open = expandedStudio[key] === true
              return (
                <div className="ofm-studio-group" key={key}>
                  <button
                    type="button"
                    className="ofm-studio-group-head"
                    aria-expanded={open}
                    onClick={() => setExpandedStudio(current => ({ ...current, [key]: !current[key] }))}
                  >
                    <strong>{lang === 'zh' ? group.title : group.titleEn}</strong>
                    <small>{group.pages.length} {lang === 'zh' ? '项' : 'tools'}</small>
                    <ChevronDown size={16} className={cx('ofm-chevron', open && 'is-open')} aria-hidden="true" />
                  </button>
                  {open ? (
                    <div className="ofm-studio-chips">
                      {group.pages.map(page => {
                        const label = lang === 'zh' ? page.zh : page.en
                        return (
                          <button
                            type="button"
                            key={page.id}
                            onClick={() => openClassic('local-hub', `Local Studio · ${label}`, lang === 'zh' ? '直达 Local Studio 对应工具' : 'Open this Local Studio tool directly', page.id)}
                          >
                            {label}
                            <ArrowUpRight size={13} />
                          </button>
                        )
                      })}
                    </div>
                  ) : null}
                </div>
              )
            })}
            <p className="ofm-detail-footnote">
              <CircleAlert size={14} />
              {lang === 'zh' ? '每个入口都会直接打开对应工具；复杂的长任务与专业参数保留在经典 Studio 页面中。' : 'Each entry opens its tool directly; long-running jobs and expert parameters remain in the classic Studio page.'}
            </p>
          </Card>
        ) : null}
      </section>

      <section className="ofm-catalog-group">
        <button
          type="button"
          className="ofm-catalog-group-head"
          aria-expanded={expandedGroups.plugins !== false}
          onClick={() => toggleGroup('plugins')}
        >
          <span className="ofm-catalog-group-icon is-cyan" aria-hidden="true"><Puzzle size={18} /></span>
          <span className="m-grow">
            <strong>{lang === 'zh' ? '动态插件页面' : 'Dynamic plugin pages'}</strong>
            <small>{pluginPages.length > 0
              ? (lang === 'zh' ? `来自当前已安装扩展 · ${pluginPages.length} 页` : `From installed extensions · ${pluginPages.length} pages`)
              : (lang === 'zh' ? '当前没有插件注册页面' : 'No plugin pages registered')}</small>
          </span>
          <span className="ofm-group-count">{pluginPages.length}</span>
          <ChevronDown size={18} className={cx('ofm-chevron', expandedGroups.plugins !== false && 'is-open')} aria-hidden="true" />
        </button>
        {expandedGroups.plugins !== false ? (
          <Card className="ofm-feature-list" tone="elevated">
            {pluginPages.length === 0 ? (
              <div className="ofm-catalog-empty">
                <Puzzle size={20} />
                <div>
                  <strong>{lang === 'zh' ? '没有动态页面' : 'No dynamic pages'}</strong>
                  <p>{lang === 'zh' ? '安装带有页面的扩展后，它们会自动出现在这里。' : 'Install extensions with pages and they appear here automatically.'}</p>
                </div>
              </div>
            ) : pluginPages.map(page => (
              <button
                type="button"
                className="ofm-feature-row"
                key={page.id}
                onClick={() => openClassic(page.id, page.title, page.description || (lang === 'zh' ? `插件 ${page.pluginId}` : `Plugin ${page.pluginId}`))}
              >
                <span className="ofm-feature-icon" aria-hidden="true"><Plug size={18} /></span>
                <span className="ofm-feature-copy">
                  <span><strong>{page.title}</strong>{page.group ? <Badge tone="neutral">{page.group}</Badge> : null}</span>
                  <small>{page.description || `${page.pluginId} · ${page.id}`}</small>
                </span>
                <ArrowUpRight size={16} className="ofm-feature-arrow" aria-hidden="true" />
              </button>
            ))}
            <button type="button" className="ofm-feature-row is-secondary" onClick={() => openClassic('plugins', lang === 'zh' ? '插件与扩展市场' : 'Plugins & market')}>
              <span className="ofm-feature-icon" aria-hidden="true"><Wrench size={18} /></span>
              <span className="ofm-feature-copy">
                <span><strong>{lang === 'zh' ? '管理已安装插件' : 'Manage installed plugins'}</strong></span>
                <small>{lang === 'zh' ? '启用、配置、更新或安装更多扩展' : 'Enable, configure, update, or install more extensions'}</small>
              </span>
              <ArrowUpRight size={16} className="ofm-feature-arrow" aria-hidden="true" />
            </button>
          </Card>
        ) : null}
      </section>

      <Sheet
        open={confirmProbe}
        onClose={() => setConfirmProbe(false)}
        title={lang === 'zh' ? '探测模型连接？' : 'Probe model connections?'}
        size="auto"
        footer={
          <div className="ofm-sheet-actions">
            <Button variant="secondary" full onClick={() => setConfirmProbe(false)}>{lang === 'zh' ? '取消' : 'Cancel'}</Button>
            <Button variant="primary" full icon={<Gauge size={15} />} onClick={() => { void runCatalogOperation('probe') }}>
              {lang === 'zh' ? '开始探测' : 'Start probing'}
            </Button>
          </div>
        }
      >
        <p className="ofm-confirm-copy">
          {lang === 'zh'
            ? '探测会向模型发送真实请求，可能消耗免费额度、订阅配额或产生少量费用，并可能需要数分钟。探测期间请保持服务在线。'
            : 'Probing sends real requests to models, may use free quotas, subscription allowance, or incur small costs, and can take several minutes. Keep the service online while it runs.'}
        </p>
      </Sheet>

      <Sheet
        open={confirmPause}
        onClose={() => setConfirmPause(false)}
        title={lang === 'zh' ? '暂停模型转发服务？' : 'Pause model forwarding?'}
        size="auto"
        footer={
          <div className="ofm-sheet-actions">
            <Button variant="secondary" full onClick={() => setConfirmPause(false)}>{lang === 'zh' ? '取消' : 'Cancel'}</Button>
            <Button variant="danger" full busy={serviceBusy} icon={<Square size={15} />} onClick={() => { void setServiceEnabled(false) }}>
              {lang === 'zh' ? '确认暂停' : 'Pause service'}
            </Button>
          </div>
        }
      >
        <p className="ofm-confirm-copy">
          {lang === 'zh'
            ? '正在处理的请求可能会中断，客户端与手机端将暂时无法调用模型。已保存的渠道、模型与设置不会丢失，可以随时重新启用。'
            : 'In-flight requests may be interrupted, and clients and phones cannot call models until re-enabled. Saved channels, models, and settings remain intact.'}
        </p>
      </Sheet>
    </div>
  )
}

function LinkIcon() {
  return <Globe size={15} />
}
