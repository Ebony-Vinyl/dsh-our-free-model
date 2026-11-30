import { decodeAnthropic, decodeJsonl, decodeOpenAI } from './sse.mjs'
import { AdapterError, mapAdapterError } from './errors.mjs'
import { createHttpAdapter } from './http.mjs'
import { normalizeModels } from './models.mjs'
import { createStreamAdapter } from './stream.mjs'

export { decodeAnthropic, decodeJsonl, decodeOpenAI, AdapterError, mapAdapterError, createHttpAdapter, normalizeModels, createStreamAdapter }

/** Build the first shared adapter surface from host-owned, authorized ports. */
export function createAdapterKit({ fetch, allowedOrigins = [], now = Date.now } = {}) {
  const http = createHttpAdapter({ fetch, allowedOrigins, now })
  const stream = createStreamAdapter({ now })
  return Object.freeze({
    sse: Object.freeze({ decodeOpenAI, decodeAnthropic, decodeJsonl }),
    errors: Object.freeze({ AdapterError, map: mapAdapterError, mapAdapterError }),
    http,
    models: Object.freeze({ normalize: normalizeModels }),
    stream,
  })
}
