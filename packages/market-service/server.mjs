import { createServer } from 'node:http'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { createMarketStatsHttpHandler, createMarketStatsService } from './index.mjs'

export async function startMarketStatsServer({
  host = process.env.OFM_MARKET_STATS_HOST ?? '127.0.0.1',
  port = Number(process.env.OFM_MARKET_STATS_PORT ?? 4281),
  directory = process.env.OFM_MARKET_STATS_DATA ?? path.resolve('var/ofm-market-stats'),
  secret = process.env.OFM_MARKET_STATS_SECRET,
  knownItems = (process.env.OFM_MARKET_STATS_ITEMS ?? '').split(',').filter(Boolean),
  allowedOrigins = (process.env.OFM_MARKET_STATS_ORIGINS ?? '').split(',').filter(Boolean),
} = {}) {
  if (typeof secret !== 'string' || secret.length < 64 || !/^[a-f0-9]{64}$/i.test(secret)) throw new Error('OFM_MARKET_STATS_SECRET_MUST_BE_32_BYTE_HEX')
  const service = await createMarketStatsService({ directory, secret: Buffer.from(secret, 'hex'), knownItems })
  const handler = createMarketStatsHttpHandler({ service, allowedOrigins })
  const server = createServer((req, res) => { void handler(req, res) })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => { server.removeListener('error', reject); resolve() })
  })
  let closing
  return Object.freeze({
    address: server.address(),
    async close() {
      if (closing) return closing
      closing = (async () => {
        await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
        await service.close()
      })()
      return closing
    },
  })
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const running = await startMarketStatsServer()
  console.log(`OFM market stats listening on ${JSON.stringify(running.address)}`)
  const shutdown = () => { void running.close().finally(() => process.exit(0)) }
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
}
