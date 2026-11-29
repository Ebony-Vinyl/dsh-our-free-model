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
    const cached = known.some(row => marketFreshness(snapshot, row) === 'stale')
    return {
      state: cached ? 'cached' : 'connected',
      title: cached ? '正在显示缓存的市场统计' : '市场统计已连接',
      detail: `${known.length} / ${items.length} 项有统计数据。${cached ? '服务恢复后点击刷新可重新获取；缓存数字不代表当前实时值。' : '点赞状态由本机匿名安装身份持久化，不含渠道账户信息。'}`,
    }
  }
  const unconfigured = items.length > 0 && items.every(row => ['endpoint-unconfigured', 'endpoint-unavailable'].includes(row.reason))
  return unconfigured
    ? { state: 'unconfigured', title: '尚未配置市场统计服务', detail: '在启动独立服务或桌面服务时配置 OFM_MARKET_STATS_ENDPOINT，并重启服务。统计未连接不影响本地模型与插件运行。' }
    : { state: 'unknown', title: '市场统计状态未知', detail: '服务未返回可确认的数据；可点击刷新重试。未知数字与点赞状态不会按零处理。' }
}
