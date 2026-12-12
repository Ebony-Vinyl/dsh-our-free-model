import { LocalHubError } from '../contracts.mjs'
import { validateChannel } from './contracts.mjs'

export class ChannelRegistry {
  #channels = new Map()
  #closed = false
  add(channel) {
    validateChannel(channel)
    if (this.#closed) throw new LocalHubError('LH_CLOSED', 503)
    if (this.#channels.has(channel.id)) throw new LocalHubError('LH_DUPLICATE_ID')
    this.#channels.set(channel.id, channel)
    return channel
  }
  get(id) { return this.#channels.get(id) ?? null }
  snapshot() { return { state: this.#closed ? 'closed' : 'ready', channels: [...this.#channels.values()].map(channel => channel.status()) } }
  async close() {
    if (this.#closed) return
    this.#closed = true
    const results = await Promise.allSettled([...this.#channels.values()].map(channel => channel.close()))
    if (results.some(result => result.status === 'rejected')) throw new LocalHubError('LH_OPERATION_FAILED', 500)
  }
}

/** Explicit instances: no file scanning, constructor network or auto-start. */
export async function createConnectorsModule(ctx, { channels = [], routes = [] } = {}) {
  const registry = new ChannelRegistry()
  try { for (const channel of channels) registry.add(channel) }
  catch (error) { await registry.close(); throw error }
  return {
    id: 'connectors', routes, engines: [],
    capabilities: [{ id: 'connectors.qq.official', state: 'experimental', evidence: { level: 'SOURCE' } }],
    snapshot: () => registry.snapshot(), close: () => registry.close(),
  }
}
