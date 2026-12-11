import { useState } from 'react'
import { LayoutDashboard, Boxes, Activity, Settings2 } from 'lucide-react'
import { t } from '../i18n.mjs'
import { Card } from '../components/ui'
import type { Host, LocalStudioPage } from '../types'
import './studio.css'

export default function LocalStudio({ host: _host }: { host: Host }) {
  const [page, setPage] = useState<LocalStudioPage>('overview')
  return <div className="lh-studio" data-testid="local-studio">
    <nav className="lh-navigation" aria-label={t('lh.nav.title')}>
      {([['overview', LayoutDashboard], ['models', Boxes], ['monitor', Activity], ['settings', Settings2]] as const).map(([id, Icon]) =>
        <button key={id} className={page === id ? 'is-active' : ''} aria-current={page === id ? 'page' : undefined} onClick={() => setPage(id)}><Icon size={17} /><span>{t(`lh.nav.${id}`)}</span></button>)}
    </nav>
    <div className="lh-content" tabIndex={-1}>
      <header className="lh-heading"><span className="lh-overline">LOCAL STUDIO</span><h1>{page === 'overview' ? t('lh.overview.title') : t(`lh.nav.${page}`)}</h1><p>{t('lh.overview.description')}</p></header>
      <Card className="lh-card"><p>{t('lh.state.unavailable')}</p></Card>
    </div>
  </div>
}
