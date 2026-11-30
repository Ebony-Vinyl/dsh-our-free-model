import { decodeAnthropic, decodeJsonl, decodeOpenAI } from './sse.mjs'
import { AdapterError, mapAdapterError } from './errors.mjs'
import { createHttpAdapter } from './http.mjs'

export { decodeAnthropic, decodeJsonl, decodeOpenAI, AdapterError, mapAdapterError, createHttpAdapter }

/** Build the first shared adapter surface from host-owned, authorized ports. */
export function createAdapterKit({ fetch, allowedOrigins = [], now = Date.now } = {}) {
  const http = createHttpAdapter({ fetch, allowedOrigins, now })
  return Object.freeze({
    sse: Object.freeze({ decodeOpenAI, decodeAnthropic, decodeJsonl }),
    errors: Object.freeze({ AdapterError, map: mapAdapterError, mapAdapterError }),
    http,
  })
}
