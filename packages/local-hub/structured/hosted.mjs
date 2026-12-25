import { EAC_PAUSED } from '../../../src/eac-compat.js'
import { fail } from '../contracts.mjs'

// Local table validation remains available. Hosted prediction has no network
// transport until a supported service is explicitly enabled.
export function structuredHost() {
  return { paused: true, invoke: async () => fail(EAC_PAUSED.code, 503) }
}
