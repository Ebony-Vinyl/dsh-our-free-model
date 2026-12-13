/** 账号渠道测试使用带来源的 ID，允许同名模型并列显示。 */
export const testModelIdFor = model => model.testModelId ?? model.id

/**
 * #1249：一轮只探 1 个模型（#708），提示要点名探了谁、结论是什么，或者为什么一个都没探。
 * 旧后端不回 `probe` 字段，保留原来的笼统提示。
 */
export function describeProbe(outcome, t, stateName) {
  if (outcome === undefined || outcome === null) return t('mdl.probeDone')
  if (typeof outcome.skipped === 'string') {
    return outcome.skipped === 'quota' && Number.isFinite(outcome.retryAt)
      ? t.format('mdl.probeSkippedQuota', { time: new Date(outcome.retryAt).toLocaleTimeString() })
      : t.format('mdl.probeSkipped', { detail: outcome.message || outcome.skipped })
  }
  const rows = Object.entries(outcome).filter(([, row]) => typeof row?.state === 'string')
  if (rows.length === 0) return t('mdl.probeNone')
  return rows.map(([model, row]) => t.format('mdl.probeResult', {
    model, state: stateName(row.state),
    latency: Number.isFinite(row.latencyMs) ? t.format('mdl.probeLatency', { seconds: (row.latencyMs / 1000).toFixed(1) }) : '',
  })).join('; ')
}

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
