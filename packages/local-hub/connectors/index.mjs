import { createConnectorsModule as registryModule } from './registry.mjs'
import { createQqChannel } from './qq/channel.mjs'
import { qqRoutes } from './qq/routes.mjs'

/** B0 explicitly imports this factory. All optional capabilities fail closed. */
export async function createConnectorsModule(ctx, options = ctx.connectors ?? {}) {
  const channel = createQqChannel(ctx, { ...options, id: 'qq-official' })
  const module = await registryModule(ctx, { channels: [channel], routes: qqRoutes(ctx, channel) })
  module.capabilities = ['text', 'image', 'voice', 'stream', 'guild'].map(kind => ({
    id: `connectors.qq.${kind}`, state: 'experimental', evidence: { level: 'TESTED' },
  }))
  return module
}
