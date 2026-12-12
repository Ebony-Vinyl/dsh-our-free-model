export function formatNumber(value, locale) {
  return new Intl.NumberFormat(locale).format(value)
}

export function formatCompact(value, locale, { trimTrailingZero = true, maxUnit = 'M' } = {}) {
  const unit = value >= 1e6 && maxUnit !== 'K' ? { divisor: 1e6, suffix: 'M' }
    : value >= 1e3 ? { divisor: 1e3, suffix: 'K' } : undefined
  if (!unit) return formatNumber(value, locale)
  const scaled = (value / unit.divisor).toFixed(1)
  return `${trimTrailingZero ? Number(scaled) : scaled}${unit.suffix}`
}
