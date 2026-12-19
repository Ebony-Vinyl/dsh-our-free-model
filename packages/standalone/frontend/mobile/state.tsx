import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import type { ReactNode } from 'react'
import { mobileApi, MobileApiError, mobileRequest } from './api'
import { useToast } from './ui'
import type {
  MobileLibrarySnapshot,
  MobileSettings,
  MobileStats,
  MobileSummary,
  MobileTab,
} from './types'

type ConnectMode = 'gateway' | 'local'
type ThemePreference = 'auto' | 'light' | 'dark'
type Language = 'zh' | 'en'

export interface ClassicTarget {
  page: string
  title: string
  subtitle?: string
  subpage?: string
}

export interface ChatIntent {
  nonce: number
  characterId?: string | null
  chatId?: string | null
  prompt?: string
  create?: boolean
}

interface MobileRuntimeValue {
  status: 'loading' | 'connect' | 'ready'
  connectMode: ConnectMode
  summary?: MobileSummary
  stats?: MobileStats
  library?: MobileLibrarySnapshot
  libraryLoading: boolean
  libraryError: string
  settings?: MobileSettings
  error: string
  online: boolean
  tab: MobileTab
  tabBarHidden: boolean
  classic?: ClassicTarget
  chatIntent?: ChatIntent
  pairCode: string
  theme: ThemePreference
  lang: Language
  setTab(tab: MobileTab): void
  setTabBarHidden(hidden: boolean): void
  openClassic(target: ClassicTarget): void
  closeClassic(): void
  launchChat(intent: Omit<ChatIntent, 'nonce'>): void
  consumeChatIntent(): void
  connectWithCode(code: string, deviceName: string): Promise<void>
  connectWithKey(key: string): Promise<void>
  logout(): Promise<void>
  refreshAll(): Promise<void>
  refreshSummary(): Promise<void>
  refreshStats(): Promise<void>
  refreshLibrary(): Promise<void>
  saveMobileSettings(patch: Partial<MobileSettings>): Promise<MobileSettings>
  saveServiceSettings(patch: Record<string, unknown>): Promise<void>
  setTheme(mode: ThemePreference): void
  setLang(lang: Language): void
  text(zh: string, en: string): string
  clearError(): void
}

const MobileRuntimeContext = createContext<MobileRuntimeValue | null>(null)

export function useMobileRuntime() {
  const value = useContext(MobileRuntimeContext)
  if (!value) throw new Error('MobileRuntimeProvider missing')
  return value
}

const initialPairCode = () => {
  const hash = new URLSearchParams(location.hash.replace(/^#/, ''))
  const direct = hash.get('pair') ?? new URLSearchParams(location.search).get('pair') ?? ''
  return direct.replace(/[^a-zA-Z0-9]/g, '').slice(0, 12).toUpperCase()
}

const initialTab = (): MobileTab => {
  const value = new URLSearchParams(location.search).get('tab')
  return value === 'tavern' || value === 'ofm' || value === 'me' ? value : 'chat'
}

const deviceLabel = () => {
  const ua = navigator.userAgent
  if (/iPad/i.test(ua)) return 'iPad'
  if (/iPhone/i.test(ua)) return 'iPhone'
  if (/Android/i.test(ua)) return 'Android 手机'
  if (/Macintosh/i.test(ua)) return 'Mac 浏览器'
  if (/Windows/i.test(ua)) return 'Windows 浏览器'
  return '移动设备'
}

function resolvedTheme(mode: ThemePreference): 'light' | 'dark' {
  if (mode !== 'auto') return mode
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
}

function readTheme(): ThemePreference {
  try {
    const saved = localStorage.getItem('ofm-theme')
    return saved === 'light' || saved === 'dark' || saved === 'auto' ? saved : 'auto'
  } catch {
    return 'auto'
  }
}

function readLang(): Language {
  try {
    return localStorage.getItem('ofm-lang') === 'en' ? 'en' : 'zh'
  } catch {
    return document.documentElement.lang.startsWith('en') ? 'en' : 'zh'
  }
}

export function MobileRuntimeProvider({ children }: { children: ReactNode }) {
  const toast = useToast()
  const [status, setStatus] = useState<MobileRuntimeValue['status']>('loading')
  const [connectMode, setConnectMode] = useState<ConnectMode>('local')
  const [summary, setSummary] = useState<MobileSummary>()
  const [stats, setStats] = useState<MobileStats>()
  const [library, setLibrary] = useState<MobileLibrarySnapshot>()
  const [libraryLoading, setLibraryLoading] = useState(false)
  const [libraryError, setLibraryError] = useState('')
  const [error, setError] = useState('')
  const [online, setOnline] = useState(() => navigator.onLine !== false)
  const [tab, setTabState] = useState<MobileTab>(initialTab)
  const [tabBarHidden, setTabBarHidden] = useState(false)
  const [classic, setClassic] = useState<ClassicTarget>()
  const [chatIntent, setChatIntent] = useState<ChatIntent>()
  const [pairCode, setPairCode] = useState(initialPairCode)
  const [theme, setThemeState] = useState<ThemePreference>(readTheme)
  const [lang, setLangState] = useState<Language>(readLang)
  const [hapticsEnabled, setHapticsEnabled] = useState(true)
  const generation = useRef(0)
  const booted = useRef(false)
  const lastPair = useRef('')
  const statusRef = useRef(status)
  statusRef.current = status

  const text = useCallback((zh: string, en: string) => lang === 'en' ? en : zh, [lang])

  const applyTheme = useCallback((mode: ThemePreference) => {
    const value = resolvedTheme(mode)
    document.documentElement.dataset.theme = value
    document.documentElement.style.colorScheme = value
    const metas = document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')
    metas.forEach(meta => {
      const isLight = meta.media.includes('light')
      meta.content = isLight ? '#f2f2f7' : '#000000'
    })
  }, [])

  useEffect(() => {
    applyTheme(theme)
    const media = window.matchMedia('(prefers-color-scheme: dark)')
    const change = () => { if (theme === 'auto') applyTheme('auto') }
    media.addEventListener('change', change)
    return () => media.removeEventListener('change', change)
  }, [applyTheme, theme])

  useEffect(() => {
    document.documentElement.lang = lang === 'en' ? 'en' : 'zh-CN'
  }, [lang])

  useEffect(() => {
    setHapticsEnabled(library?.settings.haptics !== false)
  }, [library?.settings.haptics])

  useEffect(() => {
    document.documentElement.dataset.haptics = hapticsEnabled ? '1' : '0'
  }, [hapticsEnabled])

  const setTheme = useCallback((mode: ThemePreference) => {
    try { localStorage.setItem('ofm-theme', mode) } catch { /* session-only preference */ }
    setThemeState(mode)
    applyTheme(mode)
  }, [applyTheme])

  const setLang = useCallback((next: Language) => {
    try { localStorage.setItem('ofm-lang', next) } catch { /* session-only preference */ }
    setLangState(next)
  }, [])

  const resetData = useCallback(() => {
    generation.current++
    setSummary(undefined)
    setStats(undefined)
    setLibrary(undefined)
    setClassic(undefined)
    setChatIntent(undefined)
    setTabBarHidden(false)
    setError('')
  }, [])

  const loadLibrary = useCallback(async (quiet = false) => {
    if (!quiet) setLibraryLoading(true)
    try {
      const value = await mobileApi.library()
      setLibrary(value)
      setLibraryError('')
    } catch (reason) {
      setLibraryError(reason instanceof Error ? reason.message : '无法读取角色与记忆')
    } finally {
      setLibraryLoading(false)
    }
  }, [])

  const refreshStats = useCallback(async () => {
    try {
      const value = await mobileApi.stats()
      setStats(value)
      setError('')
    } catch (reason) {
      if (reason instanceof MobileApiError && reason.status === 401) return
      if (navigator.onLine !== false) setError(reason instanceof Error ? reason.message : '无法读取统计数据')
    }
  }, [])

  const refreshSummary = useCallback(async () => {
    try {
      const value = await mobileApi.summary()
      setSummary(value)
      setError('')
    } catch (reason) {
      if (reason instanceof MobileApiError && reason.status === 401) return
      if (navigator.onLine !== false) setError(reason instanceof Error ? reason.message : '无法读取服务状态')
    }
  }, [])

  const enterConnect = useCallback(async (message = '') => {
    resetData()
    setError(message)
    try {
      const session = await mobileApi.mobileSession()
      setConnectMode(session.gateway ? 'gateway' : 'local')
    } catch {
      setConnectMode('local')
    }
    setStatus('connect')
  }, [resetData])

  const boot = useCallback(async () => {
    if (booted.current) return
    booted.current = true
    const current = ++generation.current
    setStatus('loading')
    try {
      const value = await mobileApi.summary(undefined, true)
      if (current !== generation.current) return
      setSummary(value)
      setStatus('ready')
      booted.current = true
      setError('')
      if (pairCode) {
        history.replaceState(history.state, '', location.pathname + location.search)
      }
    } catch (reason) {
      if (current !== generation.current) return
      booted.current = false
      if (reason instanceof MobileApiError && reason.status === 401) {
        await enterConnect()
      } else {
        setError(reason instanceof Error ? reason.message : '无法连接到 Our Free Model 服务')
        setStatus('connect')
        try {
          const session = await mobileApi.mobileSession()
          setConnectMode(session.gateway ? 'gateway' : 'local')
        } catch { setConnectMode('local') }
      }
    }
  }, [enterConnect, pairCode])

  useEffect(() => {
    void boot()
    const unauthorized = () => { booted.current = false; void enterConnect('登录状态已失效，请重新连接') }
    const onlineEvent = () => { setOnline(true); if (statusRef.current === 'ready') void refreshSummary() }
    const offlineEvent = () => setOnline(false)
    window.addEventListener('ofm-mobile:unauthorized', unauthorized)
    window.addEventListener('online', onlineEvent)
    window.addEventListener('offline', offlineEvent)
    return () => {
      window.removeEventListener('ofm-mobile:unauthorized', unauthorized)
      window.removeEventListener('online', onlineEvent)
      window.removeEventListener('offline', offlineEvent)
    }
  }, [boot, enterConnect, refreshSummary])

  useEffect(() => {
    if (status !== 'ready') return
    setLibraryLoading(true)
    void mobileApi.library().then(value => {
      setLibrary(value)
      setLibraryError('')
    }).catch(reason => {
      setLibraryError(reason instanceof Error ? reason.message : '无法读取角色与记忆')
    }).finally(() => setLibraryLoading(false))
    void mobileApi.stats().then(setStats).catch(() => {})
    const summaryTimer = window.setInterval(() => {
      if (document.visibilityState === 'visible' && navigator.onLine !== false) void refreshSummary()
    }, 30_000)
    const statsTimer = window.setInterval(() => {
      if (document.visibilityState === 'visible' && navigator.onLine !== false) void refreshStats()
    }, 15_000)
    const visible = () => {
      if (document.visibilityState === 'visible' && navigator.onLine !== false) {
        void refreshSummary()
        void loadLibrary(true)
      }
    }
    document.addEventListener('visibilitychange', visible)
    return () => {
      window.clearInterval(summaryTimer)
      window.clearInterval(statsTimer)
      document.removeEventListener('visibilitychange', visible)
    }
  }, [loadLibrary, refreshStats, refreshSummary, status])

  const connectWithCode = useCallback(async (codeInput: string, deviceNameInput: string) => {
    const cleaned = codeInput.replace(/[^a-zA-Z0-9]/g, '').toUpperCase()
    if (cleaned.length < 6) throw new Error(text('请输入完整的配对码', 'Enter the full pairing code'))
    const deviceName = deviceNameInput.trim() || deviceLabel()
    await mobileApi.pair(cleaned, deviceName)
    setPairCode('')
    history.replaceState(history.state, '', location.pathname + location.search)
    booted.current = false
    const current = ++generation.current
    try {
      const value = await mobileApi.summary(undefined, true)
      if (current !== generation.current) return
      setSummary(value)
      setClassic(undefined)
      setError('')
      setStatus('ready')
      booted.current = true
    } catch (reason) {
      booted.current = false
      throw reason
    }
  }, [text])

  const connectWithKey = useCallback(async (key: string) => {
    if (!key.trim()) throw new Error(text('请输入管理令牌', 'Enter the management token'))
    await mobileRequest('/session', { body: { key: key.trim() } })
    booted.current = false
    const current = ++generation.current
    try {
      const value = await mobileApi.summary(undefined, true)
      if (current !== generation.current) return
      setSummary(value)
      setClassic(undefined)
      setError('')
      setStatus('ready')
      booted.current = true
    } catch (reason) {
      booted.current = false
      throw reason
    }
  }, [text])

  const logout = useCallback(async () => {
    try {
      if (connectMode === 'gateway') await mobileApi.logoutDevice()
      else await mobileApi.logout()
    } catch { /* signing out locally still clears this view */ }
    booted.current = false
    await enterConnect()
  }, [connectMode, enterConnect])

  const refreshAll = useCallback(async () => {
    await Promise.all([refreshSummary(), refreshStats(), loadLibrary(true)])
  }, [loadLibrary, refreshStats, refreshSummary])

  const saveMobileSettings = useCallback(async (patch: Partial<MobileSettings>) => {
    const value = await mobileApi.saveMobileSettings(patch)
    setLibrary(previous => previous ? { ...previous, settings: value } : previous)
    return value
  }, [])

  const saveServiceSettings = useCallback(async (patch: Record<string, unknown>) => {
    const result = await mobileApi.saveServiceSettings(patch)
    setSummary(previous => previous ? {
      ...previous,
      settings: { ...previous.settings, ...(result.settings as Partial<MobileSummary['settings']>) },
    } : previous)
    void refreshSummary()
  }, [refreshSummary])

  const setTab = useCallback((next: MobileTab) => {
    setTabState(next)
    setTabBarHidden(false)
    const url = new URL(location.href)
    if (next === 'chat') url.searchParams.delete('tab')
    else url.searchParams.set('tab', next)
    history.replaceState(history.state, '', url)
  }, [])

  const launchChat = useCallback((intent: Omit<ChatIntent, 'nonce'>) => {
    setChatIntent({ ...intent, nonce: Date.now() })
    setTab('chat')
  }, [setTab])

  const consumeChatIntent = useCallback(() => setChatIntent(undefined), [])
  const openClassic = useCallback((target: ClassicTarget) => {
    setClassic(target)
    setTabBarHidden(true)
  }, [])
  const closeClassic = useCallback(() => {
    setClassic(undefined)
    setTabBarHidden(false)
  }, [])

  useEffect(() => {
    if (!pairCode || status !== 'connect' || connectMode !== 'gateway' || lastPair.current === pairCode) return
    lastPair.current = pairCode
    void connectWithCode(pairCode, deviceLabel()).then(() => toast.show(text('已连接 Our Free Model', 'Connected to Our Free Model'), 'success'))
      .catch(reason => toast.show(reason instanceof Error ? reason.message : text('配对失败', 'Pairing failed'), 'danger'))
  }, [connectMode, connectWithCode, pairCode, status, text, toast])

  useEffect(() => {
    if (status !== 'ready') return
    const controller = new AbortController()
    // Warm the chat list after the first tab paints, so it never delays login.
    const timer = window.setTimeout(() => {
      if (!controller.signal.aborted) void mobileApi.chats({ archived: false }, controller.signal).catch(() => {})
    }, 900)
    return () => { controller.abort(); window.clearTimeout(timer) }
  }, [status])

  const value = useMemo<MobileRuntimeValue>(() => ({
    status,
    connectMode,
    summary,
    stats,
    library,
    libraryLoading,
    libraryError,
    settings: library?.settings,
    error,
    online,
    tab,
    tabBarHidden,
    classic,
    chatIntent,
    pairCode,
    theme,
    lang,
    setTab,
    setTabBarHidden,
    openClassic,
    closeClassic,
    launchChat,
    consumeChatIntent,
    connectWithCode,
    connectWithKey,
    logout,
    refreshAll,
    refreshSummary,
    refreshStats,
    refreshLibrary: () => loadLibrary(true),
    saveMobileSettings,
    saveServiceSettings,
    setTheme,
    setLang,
    text,
    clearError: () => setError(''),
  }), [
    chatIntent, classic, closeClassic, connectMode, connectWithCode, connectWithKey, error, lang,
    launchChat, library, libraryError, libraryLoading, loadLibrary, logout, online, openClassic, pairCode,
    refreshAll, refreshStats, refreshSummary, saveMobileSettings, saveServiceSettings, setLang, setTab,
    setTheme, settingsKey(library), status, summary, stats, tab, tabBarHidden, text, theme, toast,
    consumeChatIntent,
  ])

  return <MobileRuntimeContext.Provider value={value}>{children}</MobileRuntimeContext.Provider>
}

function settingsKey(library?: MobileLibrarySnapshot) {
  return library?.settings.updatedAt ?? ''
}

export function useHistoryLayer(open: boolean, onClose: () => void, id: string) {
  const closeRef = useRef(onClose)
  closeRef.current = onClose
  useEffect(() => {
    if (!open) return
    const marker = `ofm-mobile-layer:${id}`
    const before = history.state
    const state = before && typeof before === 'object' ? before : {}
    history.pushState({ ...state, __ofmMobileLayer: marker }, '')
    const pop = () => closeRef.current()
    window.addEventListener('popstate', pop)
    return () => {
      window.removeEventListener('popstate', pop)
      if (history.state?.__ofmMobileLayer === marker) history.back()
    }
  }, [id, open])
}

export function useKeyboardInset() {
  useEffect(() => {
    const viewport = window.visualViewport
    const focusedEditable = () => {
      const active = document.activeElement
      return active instanceof HTMLElement && (
        active.matches('textarea, input:not([type="checkbox"]):not([type="radio"]):not([type="button"]), [contenteditable="true"]')
      )
    }
    const update = () => {
      const root = document.documentElement
      const focused = focusedEditable()
      const inset = viewport ? Math.max(0, window.innerHeight - viewport.height - viewport.offsetTop) : 0
      const open = focused && inset > 110
      root.dataset.keyboard = open ? '1' : '0'
      root.style.setProperty('--m-keyboard-height', `${Math.round(inset)}px`)
    }
    update()
    document.addEventListener('focusin', update)
    document.addEventListener('focusout', update)
    viewport?.addEventListener('resize', update)
    viewport?.addEventListener('scroll', update)
    window.addEventListener('resize', update)
    window.addEventListener('orientationchange', update)
    return () => {
      document.removeEventListener('focusin', update)
      document.removeEventListener('focusout', update)
      viewport?.removeEventListener('resize', update)
      viewport?.removeEventListener('scroll', update)
      window.removeEventListener('resize', update)
      window.removeEventListener('orientationchange', update)
      document.documentElement.dataset.keyboard = '0'
      document.documentElement.style.removeProperty('--m-keyboard-height')
    }
  }, [])
}

export function useOnlineState() {
  const [online, setOnline] = useState(() => navigator.onLine !== false)
  useEffect(() => {
    const up = () => setOnline(true)
    const down = () => setOnline(false)
    window.addEventListener('online', up)
    window.addEventListener('offline', down)
    return () => {
      window.removeEventListener('online', up)
      window.removeEventListener('offline', down)
    }
  }, [])
  return online
}
