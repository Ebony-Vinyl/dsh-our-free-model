/** 账号渠道测试使用带来源的 ID，允许同名模型并列显示。 */
export const testModelIdFor = model => model.testModelId ?? model.id

/**
 * #1249：一轮只探 1 个模型（#708），提示要点名探了谁、结论是什么，或者为什么一个都没探。
 * 旧后端不回 `probe` 字段，客户端不能推断这次是否进行了探测。
 */
export function describeProbe(outcome, t, stateName) {
  if (outcome == null) return t('mdl.probeMissing')
  if (typeof outcome.skipped === 'string') {
    if (outcome.skipped === 'quota' && Number.isFinite(outcome.retryAt)) {
      return t.format('mdl.probeSkippedQuota', { time: new Date(outcome.retryAt).toLocaleTimeString() })
    }
    const message = typeof outcome.message === 'string' ? outcome.message.trim() : ''
    if (message) return t.format('mdl.probeSkipped', { detail: message })
    return t(outcome.skipped === 'locked' ? 'mdl.probeLocked' : 'mdl.probeSkippedOther')
  }
  const rows = Object.entries(outcome).filter(([, row]) => typeof row?.state === 'string')
  if (rows.length === 0) return t('mdl.probeNone')
  return rows.map(([model, row]) => {
    const latency = Number.isFinite(row.latencyMs) ? t.format('mdl.probeLatency', { seconds: (row.latencyMs / 1000).toFixed(1) }) : ''
    const verdict = t.format('mdl.probeResult', { model, state: stateName(row.state), latency })
    const detail = row.state === 'unknown' && typeof row.detail === 'string' ? row.detail.trim() : ''
    return detail ? `${verdict} — ${detail}` : verdict
  }).join('; ')
}

/** 同一个证据状态同时供筛选和徽标使用，不发起任何探测。 */
export function modelAvailabilityState(model, eacRegionUnavailable = false) {
  if (eacRegionUnavailable && model.channel === 'eac') return 'region-blocked'
  if (model.availabilitySource === 'listing') return 'listed'
  return model.availability ?? 'unknown'
}

/** 筛选只影响当前视图，不改变模型开关或服务端目录。 */
export function filterModels(catalog, { search = '', channel = 'all', capability = 'all', availability = 'all', access = 'all' }, eacRegionUnavailable = false) {
  const query = search.trim().toLocaleLowerCase()
  return catalog.filter(model =>
    (channel === 'all' || model.channel === channel)
    && (capability === 'all' || (capability === 'vision' ? model.vision : capability === 'reasoning' ? model.reasoning : !model.vision))
    && (availability === 'all' || modelAvailabilityState(model, eacRegionUnavailable) === availability)
    && (access === 'all' || (access === 'routable' ? model.routable : !model.routable))
    && `${model.name} ${model.id}`.toLocaleLowerCase().includes(query))
}
