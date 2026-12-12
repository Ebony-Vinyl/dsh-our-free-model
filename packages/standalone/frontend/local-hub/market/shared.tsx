import { Badge, Button, Spinner } from '../../components/ui'
import { t } from '../../i18n.mjs'
import { Notice, Time } from '../components'
import { needsToken } from './model'
import type { Freshness, MarketModel } from '../../../../local-hub/market/ui-dtos'

export function CommercialBadge({ value }: { value: boolean | null }) {
  return <Badge tone={value === false ? 'warning' : 'neutral'}>{t('lh.market.commercial')}: {t(`lh.market.commercial${value === true ? 'Yes' : value === false ? 'No' : 'Unknown'}`)}</Badge>
}
export function GatedBadge({ model }: { model: Pick<MarketModel, 'gated'> }) {
  return needsToken(model.gated) ? <Badge tone="warning">{t('lh.market.gated')}</Badge> : model.gated == null ? <Badge>{t('lh.market.gatedUnknown')}</Badge> : null
}
export function FreshnessNotice({ value }: { value?: Freshness }) {
  return value ? <>{value.stale && <Notice warning>{t('lh.market.stale')}</Notice>}<p className="lh-help">{t('lh.market.updated')}: <Time at={value.fetchedAt} /></p></> : null
}
export function MarketResourceState({ resource }: { resource: { error: string; loading: boolean; reload(): void } }) {
  return <>{resource.loading && <div className="lh-market-loading" role="status" aria-busy="true"><Spinner />{t('lh.state.loading')}</div>}{resource.error && <Notice error><p>{t('lh.market.offline')}</p><p>{resource.error}</p><Button variant="outline" size="sm" onClick={resource.reload}>{t('lh.action.retry')}</Button></Notice>}</>
}
export function PlanWarnings({ codes }: { codes: string[] }) {
  if (!codes.length) return null
  return <Notice warning><ul className="lh-market-warnings">{[...new Set(codes)].map(code => {
    const key = `lh.market.warning.${code}`
    return <li key={code}>{t(key) !== key ? t(key) : t('lh.state.unverified')} <code>{code}</code></li>
  })}</ul></Notice>
}
