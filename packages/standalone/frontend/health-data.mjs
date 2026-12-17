import { t, numLocale } from './i18n.mjs'

export function healthView(row, now = Date.now()) {
  if (!row?.calls) return null
  const number = n => n.toLocaleString(numLocale())
  const pair = (p50, p95) => p50 == null || p95 == null ? '—' : number(p50) + ' / ' + number(p95) + ' ms'
  const metrics = [
    [t('health.requests'), number(row.calls)],
    [t('health.ok'), number(row.successPercent) + '%'],
    [t('health.limited'), number(row.failures.rate_limit ?? 0)],
    [t('health.first'), pair(row.firstP50, row.firstP95)],
    [t('health.total'), pair(row.totalP50, row.totalP95)],
  ]
  const breakdown = Object.entries(row.failures).map(([kind, n]) => [t('health.' + kind), number(n)])
  const cooling = row.cooldownUntil > now
  const status = cooling ? t.format('health.cooling', {
    n: number(row.cooling), time: new Date(row.cooldownUntil).toLocaleString(numLocale(),
      { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' }),
  }) : t('health.ready')
  return { metrics, breakdown, cooling, status }
}

export function forecastText(forecast, now = Date.now()) {
  if (!(forecast?.validUntil > now)) return t('health.unknownEta')
  if (forecast.depletedAt === null) return t('health.later')
  if (!(forecast.depletedAt >= now)) return t('health.unknownEta')
  const minutes = (forecast.depletedAt - now) / 60000
  const [unit, value] = minutes >= 1440 ? ['day', minutes / 1440]
    : minutes >= 60 ? ['hour', minutes / 60] : ['minute', Math.ceil(minutes)]
  const time = new Intl.NumberFormat(numLocale(), { style: 'unit', unit, unitDisplay: 'long', maximumFractionDigits: 1 }).format(value)
  return t.format('health.eta', { time })
}
