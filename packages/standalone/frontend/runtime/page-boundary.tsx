import { Component, Fragment, useEffect, useState } from 'react'
import type { ReactNode } from 'react'
import { t, getLocale } from '../i18n.mjs'

export function DelayedLoading({ children, delay = 0 }: { children?: ReactNode; delay?: number }) {
  const [visible, setVisible] = useState(delay <= 0)
  useEffect(() => {
    if (delay <= 0) { setVisible(true); return }
    const timer = window.setTimeout(() => setVisible(true), delay)
    return () => window.clearTimeout(timer)
  }, [delay])
  return visible ? children ?? <p className="page-loading" role="status"><span className="ui-spinner" aria-hidden="true" />{t('ui.loadingPage')}</p> : null
}

export class PageBoundary extends Component<{ children: ReactNode }, { failed: boolean; attempt: number }> {
  state = { failed: false, attempt: 0 }
  static getDerivedStateFromError() { return { failed: true } }
  render() {
    if (!this.state.failed) return <Fragment key={this.state.attempt}>{this.props.children}</Fragment>
    return <div className="page-error" role="alert"><h1 tabIndex={-1}>{getLocale() === 'en' ? 'This page could not be opened' : '此页面暂时无法打开'}</h1>
      <p>{getLocale() === 'en' ? 'Try again. Your other pages are still available.' : '请重试，仍可从导航访问其他页面。'}</p>
      <button type="button" className="ui-button ui-button-outline" onClick={() => this.setState(state => ({ failed: false, attempt: state.attempt + 1 }))}>{t('action.retry')}</button>
      <button type="button" className="text-button" onClick={() => window.location.reload()}>{getLocale() === 'en' ? 'Reload console' : '重新加载控制台'}</button></div>
  }
}
