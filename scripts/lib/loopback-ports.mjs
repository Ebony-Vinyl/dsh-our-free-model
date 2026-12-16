import { postAggregateJson, requireEacStar } from '../../src/aggregate.js'
import { createEacHostPorts } from '../../packages/local-hub/shared/eac-ports.mjs'

// Only the fixture server can receive test payloads. No ambient provider or
// stored key is read, and no route can fall through to a remote default.
export function fixturePorts({ aggregate, access }) {
  return createEacHostPorts({ request: async input => {
    await requireEacStar('eac_models', access)
    const target = aggregate().providers.eac_models
    const url = new URL(target.baseUrl)
    if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port) throw new Error('fixture must be local')
    return postAggregateJson({ ...input, providerId: 'cerebras', config: {
      enabled: true, providers: { cerebras: { enabled: true, baseUrl: url.href, apiKey: target.apiKey } },
    } })
  } })
}
