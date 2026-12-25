import { Badge } from './components/ui'
import { t } from './i18n.mjs'
import { healthView } from './health-data.mjs'
import type { AccountHealth } from './types'
import './health.css'

// Usage, subscription details and channel account rows share one readout.
export function renderHealth(row?: AccountHealth | null, caption?: string) {
  const health = healthView(row)
  if (!health) return <p className="health-note">{t('health.none')}</p>
  return <>
    <div className="health-caption">{caption && <strong>{caption}</strong>}<Badge tone={health.cooling ? 'warning' : 'neutral'} dot>{health.status}</Badge></div>
    <dl className="health-metrics">{health.metrics.map(([name, value]) =>
      <div key={name}><dt>{name}</dt><dd>{value}</dd></div>)}</dl>
    <div className="health-failures"><strong>{t('health.errors')}</strong>
      {health.breakdown.length ? health.breakdown.map(([name, value]) =>
        <span key={name}>{name} <b>{value}</b></span>) : <span>{t('health.noErrors')}</span>}
    </div>
    <p className="health-note">{t('health.note')}</p>
  </>
}
