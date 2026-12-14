/** 账号渠道测试使用带来源的 ID，允许同名模型并列显示。 */
export const testModelIdFor = model => model.testModelId ?? model.id

/** 筛选只影响当前视图，不改变模型开关或服务端目录。 */
export function filterModels(catalog, { search = '', channel = 'all', capability = 'all', availability = 'all', access = 'all' }) {
  const query = search.trim().toLocaleLowerCase()
  return catalog.filter(model =>
    (channel === 'all' || model.channel === channel)
    && (capability === 'all' || (capability === 'vision' ? model.vision : capability === 'reasoning' ? model.reasoning : !model.vision))
    && (availability === 'all' || (model.availability ?? 'unknown') === availability)
    && (access === 'all' || (access === 'routable' ? model.routable : !model.routable))
    && `${model.name} ${model.id}`.toLocaleLowerCase().includes(query))
}

/**
 * The notice for a manual probe (#1249). The button probes exactly one model
 * (quota guard #708), so the message must name it and its verdict -- the old
 * unconditional "probe finished" lied for the breaker-skipped case too.
 *
 * @param {(key: string, params?: Record<string, string>) => string} t
 * @param {object|undefined} outcome - the API's `probe` field
 * @returns {string}
 */
export function probeNotice(t, outcome) {
  if (outcome === undefined || outcome === null) return t('mdl.probeNone')
  if (outcome.skipped === 'quota') {
    return t.format('mdl.probeSkippedQuota', { at: outcome.retryAt === undefined ? '' : new Date(outcome.retryAt).toLocaleTimeString() })
  }
  if (outcome.skipped === 'locked') {
    return t.format('mdl.probeSkippedLocked', { detail: outcome.message ?? '' })
  }
  const entries = Object.entries(outcome.results ?? {}).filter(([, row]) => row && typeof row === 'object')
  if (entries.length === 0) return t('mdl.probeNone')
  const [model, row] = entries[0]
  const seconds = row.latencyMs === undefined ? '' : (row.latencyMs / 1000).toFixed(1)
  if (row.state === 'available') {
    return seconds === ''
      ? t.format('mdl.probeRow', { model })
      : t.format('mdl.probeRowTimed', { model, seconds })
  }
  return t.format('mdl.probeUnconfirmed', { model, seconds, detail: row.detail ?? '' })
}
