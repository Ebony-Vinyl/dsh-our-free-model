import { createRoot } from 'react-dom/client'
import { useEffect, useMemo, useState } from 'react'
import { Boxes, Database, Moon, Sun, UsersRound, Languages } from 'lucide-react'
import './theme.mjs'
import './app.css'
import './workbench.css'
import './workspace.css'
import { getLocale, switchLocale, t } from './i18n.mjs'
import { management } from './management'
import { NativeAccounts } from './native'
import { Library } from './library'
import LocalStudio from './local-hub'
import type { Host, LocalStudioPage, ModelTestResult, Page } from './types'
import './studio-entry.css'

const localPages = new Set<LocalStudioPage>([
  'overview', 'models', 'chat', 'router', 'review', 'guard', 'research', 'vision', 'retrieval', 'structured',
  'image', 'video', 'voice', 'agents', 'channels', 'monitor', 'benchmarks', 'settings',
])
type StudioSection = 'studio' | 'native' | 'library'

const requestedPage = new URL(window.location.href).searchParams.get('page')
const initialPage = localPages.has(requestedPage as LocalStudioPage) ? requestedPage as LocalStudioPage : 'overview'
function notifyHost(type: string) {
  window.parent.postMessage({ type }, window.location.origin)
}

function StudioApp() {
  const [section, setSection] = useState<StudioSection>(requestedPage === 'native' || requestedPage === 'library' ? requestedPage : 'studio')
  const [theme, setTheme] = useState<'light' | 'dark'>(() => document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light')
  const [error, setError] = useState('')
  const locale = getLocale()

  useEffect(() => {
    const updateTheme = (event: StorageEvent) => {
      if (event.key !== 'ofm-theme') return
      const next = event.newValue === 'dark' ? 'dark' : 'light'
      document.documentElement.dataset.theme = next
      setTheme(next)
    }
    window.addEventListener('storage', updateTheme)
    return () => window.removeEventListener('storage', updateTheme)
  }, [])

  const host = useMemo<Host>(() => ({
    navigate: (target: Page) => {
      if (target === 'eac') notifyHost('ofm:open-eac')
      if (target === 'plugins') notifyHost('ofm:open-extensions')
      if (target === 'models') notifyHost('ofm:open-models')
    },
    refresh: async () => notifyHost('ofm:refresh-models'),
    copy: async (value: string) => { await navigator.clipboard.writeText(value) },
    getApiKey: async () => { throw new Error('API_KEYS_UNAVAILABLE') },
    rotateKey: async () => { throw new Error('API_KEYS_UNAVAILABLE') },
    logout: async () => {},
    error: reason => setError(reason.message),
    testModel: (model, signal) => management<ModelTestResult>('/models/test', { model }, signal, { timeoutMs: 330_000 }),
    refreshModels: async () => notifyHost('ofm:refresh-models'),
    saveSettings: async () => { throw new Error('SETTINGS_UNAVAILABLE') },
    clearLaneExits: async () => 0,
    request: (path, body, timeoutMs, signal) => management(path, body, signal, { timeoutMs }),
  }), [])

  const changeTheme = () => {
    const next = theme === 'dark' ? 'light' : 'dark'
    document.documentElement.dataset.theme = next
    setTheme(next)
    try { localStorage.setItem('ofm-theme', next) } catch { /* 本页主题仍立即切换。 */ }
  }

  const changeLocale = () => switchLocale(locale === 'en' ? 'zh' : 'en')
  return <div className="studio-portal">
    <a className="studio-portal-skip" href="#studio-main">{locale === 'en' ? 'Skip to content' : '跳到主要内容'}</a>
    <header className="studio-portal-header">
      <div className="studio-portal-brand"><h1>Our Free Model</h1><p>{locale === 'en' ? 'Local model workspace' : '本地模型工作空间'}</p></div>
      <div className="studio-portal-controls">
        <nav className="studio-portal-nav" aria-label={locale === 'en' ? 'Studio sections' : '工作室页面'}>
          <button type="button" aria-pressed={section === 'studio'} onClick={() => setSection('studio')}><Boxes size={16} />{t('lh.nav.title')}</button>
          <button type="button" aria-pressed={section === 'native'} onClick={() => setSection('native')}><UsersRound size={16} />{locale === 'en' ? 'Accounts' : '原生账户'}</button>
          <button type="button" aria-pressed={section === 'library'} onClick={() => setSection('library')}><Database size={16} />{locale === 'en' ? 'Library' : '资料库'}</button>
        </nav>
        <button className="studio-portal-tool" type="button" onClick={changeLocale} aria-label={locale === 'en' ? '切换到中文' : 'Switch to English'} title={locale === 'en' ? '切换到中文' : 'Switch to English'}><Languages size={16} />{locale === 'en' ? '中文' : 'EN'}</button>
        <button className="studio-portal-tool" type="button" onClick={changeTheme} aria-label={theme === 'dark' ? (locale === 'en' ? 'Use light theme' : '切换到浅色主题') : (locale === 'en' ? 'Use dark theme' : '切换到深色主题')} title={theme === 'dark' ? (locale === 'en' ? 'Light theme' : '浅色主题') : (locale === 'en' ? 'Dark theme' : '深色主题')}>{theme === 'dark' ? <Sun size={16} /> : <Moon size={16} />}</button>
      </div>
    </header>
    <main className="studio-portal-main" id="studio-main" tabIndex={-1}>
      {error && <div className="studio-portal-error" role="alert"><span>{error}</span><button className="studio-portal-tool" type="button" onClick={() => setError('')}>{locale === 'en' ? 'Dismiss' : '关闭'}</button></div>}
      {section === 'studio' && <LocalStudio host={host} initialPage={initialPage} />}
      {section === 'native' && <NativeAccounts host={host} />}
      {section === 'library' && <Library active />}
    </main>
  </div>
}

const root = document.getElementById('studio-root')
if (root) createRoot(root).render(<StudioApp />)
