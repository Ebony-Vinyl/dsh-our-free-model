import path from 'node:path'
import { createMarketStatsClient, createMarketStatsService, unknownStats, validateItemId, MARKET_STATS_CONTRACT } from '../../packages/market-service/index.mjs'

export { createMarketStatsClient, createMarketStatsService, unknownStats, validateItemId, MARKET_STATS_CONTRACT }

/** Host-owned adapter: endpoint and state are selected by the host, never by a package. */
export async function openMarketStats({ dataDir, endpoint, fetchImpl, timeoutMs, now } = {}) {
  const root = typeof dataDir === 'string' && dataDir.trim() !== '' ? path.resolve(dataDir) : null
  const options = { endpoint, fetchImpl, timeoutMs: timeoutMs ?? 3000, now, identityPath: root === null ? undefined : path.join(root, 'market-stats', 'identity.json') }
  try {
    return await createMarketStatsClient(options)
  } catch (error) {
    // The shared market service is optional; a malformed endpoint must leave
    // the local provider host available and make market counts visibly unknown.
    if (error?.message !== 'MARKET_STATS_ENDPOINT_INVALID') throw error
    return createMarketStatsClient({ ...options, endpoint: '' })
  }
}
