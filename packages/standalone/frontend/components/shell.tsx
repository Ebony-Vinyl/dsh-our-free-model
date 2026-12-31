import { Coffee, Activity, BarChart3, BookOpen, Boxes, Cable, ChevronRight, Globe, Handshake, Image, LayoutDashboard, LogOut, MessageSquareWarning, Moon, Network, Palette, PanelsTopLeft, Puzzle, Route, RotateCw, Scissors, Settings2, ShieldCheck, Sparkles, Sun, Terminal, Monitor, LibraryBig, Wrench, Waves, Server, Workflow, GitPullRequest, Trophy, UsersRound } from '../system/icons'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { ComponentType, KeyboardEvent, RefObject } from 'react'
import { flushSync } from 'react-dom'
import brandMark from '../../../../icon.svg?inline'
import { t, getLocale as locale, switchLocale } from '../i18n.mjs'
import { Badge, Button } from './ui'
import { motionAllowed } from '../motion'
import { useMotionSetting } from '../motion/hooks'
import { useMotionField } from '../motion/field'
import { useAgentGraphSummary } from '../agent-graph'
import type { AppIconProps } from '../system/icons'
import type { Host, Page, PluginPage, Summary } from '../types'
import { hasDesktopBridge, type UpdateSignal } from '../desktop-update-types'
import { preloadPage } from '../runtime/pages'

type NavIcon = ComponentType<AppIconProps>
interface NavItem { id: Page; name: string; icon: NavIcon }
interface NavGroup { label: string; items: NavItem[] }

/** 滑块只标记当前页。悬停用普通底色，否则当前页的高亮会被带走。 */
function useNavGlider(navRef: RefObject<HTMLElement | null>, page: Page, pluginCount: number) {
  const gliderRef = useRef<HTMLSpanElement | null>(null)
  const mountedRef = useRef(false)

  const moveToSelected = useCallback((instant = false) => {
    const nav = navRef.current
    const glider = gliderRef.current
    if (!nav || !glider) return
    const item = nav.querySelector<HTMLElement>('.console-nav-item.selected')
    if (!item) {
      glider.style.opacity = '0'
      return
    }
    const target = nav.querySelector<HTMLElement>('.console-nav-item:focus-visible') ?? item
    const targetRect = target.getBoundingClientRect()
    if (!glider.getClientRects().length) {
      const navRect = nav.getBoundingClientRect()
      nav.scrollLeft += targetRect.left - navRect.left - (nav.clientWidth - targetRect.width) / 2
      return
    }
    const sidebar = nav.closest<HTMLElement>('.sidebar')
    if (sidebar) {
      const bounds = sidebar.getBoundingClientRect()
      if (targetRect.top < bounds.top) sidebar.scrollTop += targetRect.top - bounds.top - 4
      else if (targetRect.bottom > bounds.bottom) sidebar.scrollTop += targetRect.bottom - bounds.bottom + 4
    }
    const navRect = nav.getBoundingClientRect()
    const itemRect = item.getBoundingClientRect()
    if (!itemRect.width || !itemRect.height) {
      glider.style.opacity = '0'
      return
    }
    if (instant) glider.classList.add('is-instant')
    glider.style.setProperty('--glider-x', `${itemRect.left - navRect.left + nav.scrollLeft}px`)
    glider.style.setProperty('--glider-y', `${itemRect.top - navRect.top + nav.scrollTop}px`)
    glider.style.setProperty('--glider-w', `${itemRect.width}px`)
    glider.style.setProperty('--glider-h', `${itemRect.height}px`)
    glider.style.opacity = '1'
    if (instant) {
      void glider.offsetWidth
      glider.classList.remove('is-instant')
    }
  }, [navRef])

  useLayoutEffect(() => {
    moveToSelected(!mountedRef.current)
    mountedRef.current = true
  }, [page, pluginCount, moveToSelected])

  useEffect(() => {
    const nav = navRef.current
    if (!nav || typeof ResizeObserver !== 'function') return
    const observer = new ResizeObserver(() => moveToSelected(true))
    observer.observe(nav)
    if (nav.parentElement) observer.observe(nav.parentElement)
    nav.querySelectorAll('.nav-group').forEach(group => observer.observe(group))
    return () => observer.disconnect()
  }, [navRef, pluginCount, moveToSelected])

  return gliderRef
}

// The collector runs on the replacement gateway host and its certificate is
// pinned by the server half, so the entry can be advertised again. Keep the
// switch: a build without a reachable collector can hide the entry.
export const FEEDBACK_ENABLED = true
const FEEDBACK_NAV: NavItem[] = FEEDBACK_ENABLED
  ? [{ id: 'feedback', name: '反馈与许愿', icon: MessageSquareWarning }]
  : []

const CORE_NAVIGATION: NavGroup[] = [
  { label: t('nav.workspace'), items: [
    { id: 'overview', name: t('nav.overview'), icon: LayoutDashboard },
  ] },
  { label: locale() === 'en' ? 'Models & providers' : '模型与供应商', items: [
    { id: 'models', name: t('nav.models'), icon: Boxes },
    { id: 'providers', name: t('nav.providers'), icon: PanelsTopLeft },
    { id: 'native', name: locale() === 'en' ? 'Native accounts' : '原生账户', icon: ShieldCheck },
    { id: 'channels', name: t('nav.channels'), icon: Network },
    { id: 'eac', name: t('nav.eac'), icon: Handshake },
    { id: 'guide', name: t('guide.title'), icon: BookOpen },
  ] },
  { label: locale() === 'en' ? 'Quota & usage' : '额度与统计', items: [
    { id: 'quota', name: locale() === 'en' ? 'Quota center' : '额度中心', icon: BarChart3 },
    { id: 'usage', name: t('nav.usage'), icon: Activity },
    { id: 'leaderboard', name: t('lb.nav'), icon: Trophy },
  ] },
  { label: locale() === 'en' ? 'Routing & gateway' : '路由与网关', items: [
    { id: 'routing', name: t('nav.routing'), icon: Route },
    { id: 'connection', name: t('nav.connection'), icon: Cable },
  ] },
  { label: locale() === 'en' ? 'Agent workspace' : 'Agent 工作区', items: [
    { id: 'agents', name: t('nav.agents'), icon: Monitor },
    { id: 'workspace', name: t('nav.workbench'), icon: PanelsTopLeft },
    { id: 'workflows', name: locale() === 'en' ? 'Workflows' : '工作流', icon: Workflow },
    { id: 'code-review', name: locale() === 'en' ? 'Code Review' : '代码审查', icon: GitPullRequest },
    { id: 'local-hub', name: t('lh.nav.title'), icon: Waves },
    { id: 'saver', name: t('nav.saver'), icon: Scissors },
  ] },
  { label: locale() === 'en' ? 'Extensions' : '扩展中心', items: [
    { id: 'plugins', name: t('nav.plugins'), icon: Puzzle },
  ] },
  { label: locale() === 'en' ? 'System' : '系统', items: [
    { id: 'settings', name: t('nav.settings'), icon: Settings2 },
    { id: 'updates', name: t('nav.updates'), icon: RotateCw },
    { id: 'library', name: t('nav.library'), icon: LibraryBig },
  ] },
  { label: locale() === 'en' ? 'About' : '关于', items: [
    ...FEEDBACK_NAV,
    { id: 'sponsor', name: t('nav.sponsor'), icon: Coffee },
  ] },
]

const PAGE_ICONS: Record<string, NavIcon> = {
  puzzle: Puzzle,
  sparkles: Sparkles,
  chart: BarChart3,
  tool: Wrench,
  image: Image,
  globe: Globe,
  terminal: Terminal,
  book: BookOpen,
  palette: Palette,
  activity: Activity,
  boxes: Boxes,
  route: Route,
}

export const pageIcon = (name: string): NavIcon => PAGE_ICONS[name] ?? Puzzle

/**
 * The sidebar is the only list of pages — nothing may restate it.
 *
 * `navigationPages` is the core whitelist (`App` derives it from the sidebar),
 * and `pageIdsFor` appends the plugin pages the console learned from
 * `/summary`. A page that is not in either list is silently unreachable, so
 * both the shell and the host must read the same source.
 *
 * 此前 `app.tsx` 自己又写了一份同样的数组，两份一漂移就出了「模型工作台」
 * 点了没反应 —— 侧边栏有这一项、白名单里没有，`navigate('workspace')` 直接被
 * `includes` 短路（#678）。从侧边栏**推导**而不是重述，是让两份永远不可能再
 * 漂移的唯一办法。
 */
export const navigationPages: Page[] = CORE_NAVIGATION.flatMap(group => group.items.map(item => item.id))

export function filterPluginPages(pages: PluginPage[]): PluginPage[] {
  const reserved = new Set(navigationPages)
  return pages.filter(page => {
    if (reserved.has(page.id)) return false
    reserved.add(page.id)
    return true
  })
}

export function pageIdsFor(pluginPages: PluginPage[] = []): Page[] {
  return [...navigationPages, ...pluginPages.map(page => page.id)]
}

type Origin = { x: number; y: number }

function useTheme() {
  const [theme, setTheme] = useState(() => document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light')
  const apply = (next: 'light' | 'dark') => {
    document.documentElement.dataset.theme = next
    try { localStorage.setItem('ofm-theme', next) } catch { /* 存储不可用时仅本次会话生效 */ }
    setTheme(next)
  }
  const toggle = (origin?: Origin) => {
    const next = theme === 'dark' ? 'light' : 'dark'
    // 没有 View Transition、或用户在系统或侧栏关闭了动效时直接切换，不做扩散。
    if (!origin || typeof document.startViewTransition !== 'function' || !motionAllowed()) { apply(next); return }
    const root = document.documentElement
    // 半径取按钮中心到视口最远角的距离，保证圆盘一定盖满整屏。
    const radius = Math.hypot(Math.max(origin.x, window.innerWidth - origin.x), Math.max(origin.y, window.innerHeight - origin.y))
    root.style.setProperty('--theme-reveal-x', `${origin.x}px`)
    root.style.setProperty('--theme-reveal-y', `${origin.y}px`)
    root.style.setProperty('--theme-reveal-r', `${radius}px`)
    // 扩散期间关掉 300ms 的底色过渡，否则"新主题"快照会抓到过渡中间色。
    root.classList.add('theme-transitioning')
    const transition = document.startViewTransition(() => { flushSync(() => apply(next)) })
    // 扩散期间页面是快照，点击只会落到根元素上。按下时立即结束扩散，
    // 再把这次点击转给指针下的控件，否则用户的操作会丢失。
    const forward = (event: MouseEvent) => {
      if (event.target !== root) return
      const { clientX, clientY } = event
      void transition.finished.then(() => {
        const hit = document.elementFromPoint(clientX, clientY)
        hit?.closest<HTMLElement>('a, button, input, select, textarea')?.focus({ preventScroll: true })
        hit?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, clientX, clientY }))
      })
    }
    const interrupt = () => {
      document.addEventListener('click', forward, { capture: true, once: true })
      transition.skipTransition()
    }
    document.addEventListener('pointerdown', interrupt, { capture: true, once: true })
    const finish = () => {
      document.removeEventListener('pointerdown', interrupt, true)
      root.classList.remove('theme-transitioning')
      root.style.removeProperty('--theme-reveal-x')
      root.style.removeProperty('--theme-reveal-y')
      root.style.removeProperty('--theme-reveal-r')
    }
    transition.finished.then(finish, finish)
  }
  return { theme, toggle }
}

export function ThemeToggle() {
  const { theme, toggle } = useTheme()
  const label = theme === 'dark' ? t('nav.themeLight') : t('nav.themeDark')
  return <Button variant="ghost" className="theme-toggle" aria-label={label} title={theme === 'dark' ? t('nav.light') : t('nav.dark')}
    onClick={event => { const rect = event.currentTarget.getBoundingClientRect(); toggle({ x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }) }}>
    <span className="theme-toggle-track" data-theme={theme}>
      <span className="theme-toggle-icon theme-toggle-sun" aria-hidden="true"><Sun size={13} /></span>
      <span className="theme-toggle-icon theme-toggle-moon" aria-hidden="true"><Moon size={13} /></span>
    </span>
  </Button>
}

/** 语言随 localStorage 持久化并由 switchLocale 重载页面，无需响应式状态。 */
export function LangToggle() {
  const next = locale() === 'zh' ? 'en' : 'zh'
  const label = next === 'en' ? t('nav.switchToEnglish') : t('nav.switchToChinese')
  return <Button variant="ghost" className="lang-toggle" aria-label={label} title={label} onClick={() => switchLocale(next)}>
    <span className={next === 'en' ? undefined : 'lang-toggle-cn'} aria-hidden="true">{next === 'en' ? 'EN' : '中'}</span>
  </Button>
}

/**
 * 动效开关。写 `data-motion` 到 <html>，motion.css 里的闸门立刻生效；
 * 偏好存 localStorage['ofm-motion']，与 theme.mjs 的主题键同一命名空间。
 */
function MotionToggle() {
  const [on, setOn] = useMotionSetting()
  return <Button variant="ghost" aria-label={on ? t('motion.disable') : t('motion.enable')} title={on ? t('motion.on') : t('motion.off')}
    onClick={() => setOn(!on)}>
    <Waves size={16} weight="duotone" style={{ opacity: on ? 1 : .4 }} />
  </Button>
}

export const pageNames: Record<string, string> = Object.fromEntries(CORE_NAVIGATION.flatMap(group => group.items.map(item => [item.id, item.name])))

export function pageLabel(page: Page, pluginPages: PluginPage[] = []): string {
  return pluginPages.find(entry => entry.id === page)?.title ?? pageNames[page] ?? t('nav.pluginPage')
}

export function Sidebar({ page, summary, host, onDisclaimer, pluginPages = [], desktopUpdate, engineAvailable = false }: { page: Page; summary?: Summary; host: Host; onDisclaimer(): void; pluginPages?: PluginPage[]; desktopUpdate?: UpdateSignal; engineAvailable?: boolean }) {
  // 装饰层挂到 document.body（见 motion/field.tsx 里的理由：外壳的
  // backdrop-filter 与 overflow 会成为 fixed 后代的裁剪容器）。
  useMotionField()
  const navRef = useRef<HTMLElement | null>(null)
  const gliderRef = useNavGlider(navRef, page, pluginPages.length)
  useEffect(() => {
    const onNavigate = (event: Event) => {
      const target = (event as CustomEvent<{ page?: Page }>).detail?.page
      if (target) host.navigate(target)
    }
    window.addEventListener('ofm:navigate', onNavigate)
    return () => window.removeEventListener('ofm:navigate', onNavigate)
  }, [host])
  const [roving, setRoving] = useState(page)
  const [collapsed, setCollapsed] = useState<string[]>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem('ofm-nav-collapsed') ?? 'null')
      if (Array.isArray(saved)) return saved.filter(value => typeof value === 'string')
    } catch { /* storage unavailable: keep the default */ }
    return CORE_NAVIGATION.slice(-3).map(group => group.label)
  })
  useEffect(() => {
    try { localStorage.setItem('ofm-nav-collapsed', JSON.stringify(collapsed)) } catch { /* best-effort preference */ }
  }, [collapsed])
  useEffect(() => {
    const group = CORE_NAVIGATION.find(entry => entry.items.some(item => item.id === page))
    if (group) setCollapsed(current => current.includes(group.label) ? current.filter(value => value !== group.label) : current)
  }, [page])
  const toggleGroup = (label: string) => setCollapsed(current => current.includes(label) ? current.filter(value => value !== label) : [...current, label])
  useEffect(() => setRoving(page), [page])
  const moveFocus = (event: KeyboardEvent<HTMLElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.defaultPrevented) return
    if (!['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
    const buttons = Array.from(navRef.current?.querySelectorAll<HTMLButtonElement>('.console-nav-item') ?? [])
    const current = buttons.indexOf(document.activeElement as HTMLButtonElement)
    if (current < 0) return
    event.preventDefault()
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1
      : (current + (event.key === 'ArrowDown' || event.key === 'ArrowRight' ? 1 : -1) + buttons.length) % buttons.length
    buttons[next]?.focus()
  }
  const groups: NavGroup[] = (pluginPages.length === 0 ? CORE_NAVIGATION : [...CORE_NAVIGATION, {
    label: t('nav.pluginsGroup'),
    items: pluginPages.map(entry => ({ id: entry.id, name: entry.title, icon: pageIcon(entry.icon) })),
  }]).map(group => ({ ...group, items: group.items.filter(item => item.id !== 'workspace' || engineAvailable) }))
    .filter(group => group.items.length > 0)
  const shownPages = groups.flatMap(group => group.items).filter(item => item.id !== 'updates' || hasDesktopBridge())
  const focusPage = shownPages.some(item => item.id === roving) ? roving : shownPages[0]?.id
  return <>
    <a className="console-brand" href="/" aria-label={t('nav.home')}>
      <img className="console-mark" src={brandMark} alt="" width={32} height={34} />
      <span>Our Free Model<small>{t('nav.subtitle')}</small></span>
    </a>
    <div className="workspace-switch"><span className="workspace-avatar"><ShieldCheck size={16} weight="duotone" /></span>
      <span>{t('nav.personalWorkspace')}<small>{t('nav.standaloneService')}</small></span><Badge>{t('nav.localBadge')}</Badge>
    </div>
    <nav className="console-nav has-glider" aria-label={t('nav.management')} ref={navRef} onKeyDown={moveFocus}>
      <span ref={gliderRef} className="console-nav-glider" aria-hidden="true" />
      {groups.map(group => <div className="nav-group" key={group.label} data-collapsed={collapsed.includes(group.label) ? 'true' : undefined}>
      <button type="button" className="nav-group-label" aria-expanded={!collapsed.includes(group.label)} onClick={() => toggleGroup(group.label)}>
        <span>{group.label}</span><ChevronRight size={12} aria-hidden="true" />
      </button>
      {collapsed.includes(group.label) ? null : group.items.filter(item => item.id !== 'updates' || hasDesktopBridge()).map(item => <button key={item.id} id={item.id === 'sponsor' ? 'ofm-sponsor-menu-desktop' : undefined} className={`console-nav-item ofm-icon-host ${item.id === 'sponsor' ? 'ofm-sponsor-nav' : ''} ${page === item.id ? 'selected' : ''}`}
        type="button" tabIndex={focusPage === item.id ? 0 : -1} aria-current={page === item.id ? 'page' : undefined}
        onFocus={() => { setRoving(item.id); preloadPage(item.id) }} onPointerEnter={() => preloadPage(item.id)} onClick={() => host.navigate(item.id)}>
        <item.icon size={17} weight="duotone" /><span>{item.name}</span>
        {item.id === 'models' && <span className="count-badge">{summary?.catalog.length ?? '—'}</span>}
        {item.id === 'updates' && desktopUpdate?.available && <span className="count-badge update-badge">{desktopUpdate.version ? `v${desktopUpdate.version}` : 'NEW'}</span>}
      </button>)}
    </div>)}</nav>
    <div className="sidebar-support"><ShieldCheck size={16} weight="duotone" /><div><strong>{t('nav.localStorage')}</strong><p>{t('nav.localNote')}</p></div></div>
    <div className="console-sidebar-footer"><div title={t('nav.serviceOnline')}><span className="status-dot" /><span className="console-sidebar-state">{t('nav.serviceOnline')}</span><small>v{summary?.version ?? '—'}</small></div>
      <MotionToggle /><ThemeToggle /><LangToggle /><Button variant="ghost" aria-label={t('nav.logout')} title={t('nav.logout')} onClick={() => { void host.logout().catch(host.error) }}><LogOut size={16} weight="duotone" /></Button></div>
    <button type="button" className="sidebar-disclaimer" onClick={onDisclaimer}>{t('nav.disclaimer')}</button>
  </>
}
function TopbarAgentBadge({ page }: { page: Page }) {
  const { counts } = useAgentGraphSummary(true)
  const running = (counts?.running ?? 0) + (counts?.waiting ?? 0)
  const failed = counts?.failed ?? 0
  if (running <= 0 && failed <= 0) return null
  const open = () => {
    try { sessionStorage.setItem('ofm-open-agent-graph', '1') } catch { /* Hand-off is best-effort. */ }
    window.dispatchEvent(new CustomEvent('ofm:open-agent-graph'))
    if (page !== 'agents') window.dispatchEvent(new CustomEvent('ofm:navigate', { detail: { page: 'agents' } }))
  }
  return <button type="button" className={`topbar-agent-badge${failed > 0 ? ' is-error' : ''}`} onClick={open}
    title={t('topbar.agentsTitle')} aria-label={t('topbar.agentsTitle')}>
    <span className="topbar-agent-dot" aria-hidden="true" />
    <span>{running > 0 ? t.format('topbar.agentsRunning', { n: running }) : t.format('topbar.agentsFailed', { n: failed })}</span>
    {running > 0 && failed > 0 && <small>{t.format('topbar.agentsFailedShort', { n: failed })}</small>}
  </button>
}

export function Topbar({ page, summary, pluginPages = [], onCommunity }: { onCommunity(): void; page: Page; summary?: Summary; pluginPages?: PluginPage[] }) {
  return <><div className="console-breadcrumb"><span>{t('nav.workspace')}</span><ChevronRight size={13} /><strong key={page} className="console-breadcrumb-current">{pageLabel(page, pluginPages)}</strong></div>
    <div className="console-topbar-status"><TopbarAgentBadge page={page} /><span className="status-dot" /><span>{summary?.settings.enabled === false ? t('nav.paused') : t('nav.localService')}</span><span className="topbar-divider" /><span>LOCAL</span></div>
    <button type="button" className="community-trigger" aria-haspopup="dialog" title={t('community.title')} aria-label={t('nav.community')} onClick={onCommunity}>
      <UsersRound size={15} aria-hidden="true" /><span>{t('nav.community')}</span>
    </button></>
}
