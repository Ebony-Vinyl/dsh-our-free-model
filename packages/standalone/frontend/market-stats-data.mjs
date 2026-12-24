import { t } from './i18n.mjs'

/** A successful vote refreshes one item, not the whole cached marketplace snapshot. */
export function withMarketStat(snapshot, stat) {
  return {
    ...snapshot,
    items: [...(snapshot?.items ?? []).filter(row => row.itemId !== stat.itemId), { ...stat, freshness: 'fresh' }],
    freshness: snapshot?.freshness ?? 'unknown',
    sampledAt: snapshot?.sampledAt ?? null,
  }
}

export const marketFreshness = (snapshot, stat) => stat?.freshness ?? snapshot?.freshness ?? 'unknown'

export function marketConnection(snapshot) {
  const items = snapshot?.items ?? []
  const known = items.filter(row => row.known === true)
  if (known.length > 0) {
    const state = known.some(row => marketFreshness(snapshot, row) === 'stale') ? 'cached' : 'connected'
    return { state, title: t(`plugins.market.${state}Title`), detail: t.format(`plugins.market.${state}Detail`, { known: known.length, total: items.length }) }
  }
  const unconfigured = items.length > 0 && items.every(row => ['endpoint-unconfigured', 'endpoint-unavailable'].includes(row.reason))
  const state = unconfigured ? 'unconfigured' : 'unknown'
  return { state, title: t(`plugins.market.${state}Title`), detail: t(`plugins.market.${state}Detail`) }
}
