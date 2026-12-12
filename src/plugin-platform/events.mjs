import { randomUUID } from 'node:crypto'
import { assertContract } from '../../packages/plugin-sdk/src/index.mjs'
import { requireThat, validateJson } from '../agent-runtime/core/guards.mjs'

/** Bounded metadata journal; payloads and credentials are never logged here. */
export class HostEvents {
  #records = []
  constructor({ hooks, maxRecords = 4096, clock = () => Date.now() } = {}) {
    requireThat(hooks?.dispatch && Number.isSafeInteger(maxRecords) && maxRecords > 0 && maxRecords <= 65536, 'INVALID_EVENT_HOST')
    Object.assign(this, { hooks, maxRecords, clock })
  }
  async emit({ type, sessionId, turnId, toolId, accountRef, payload }, options) {
    validateJson(payload)
    const event = { eventId: randomUUID(), sessionId, type, occurredAt: this.clock(), payload }
    for (const [key, value] of Object.entries({ turnId, toolId, accountRef })) if (value !== undefined) event[key] = value
    assertContract('HostEvent', event)
    const record = { eventId: event.eventId, sessionId, type, occurredAt: event.occurredAt, ...(turnId ? { turnId } : {}), ...(toolId ? { toolId } : {}), status: 'dispatching' }
    this.#records.push(record); if (this.#records.length > this.maxRecords) this.#records.shift()
    try { const result = await this.hooks.dispatch(event, options); record.status = result.cancelled ? 'cancelled' : 'delivered'; return result }
    catch (error) { record.status = 'failed'; record.code = error.code ?? 'EVENT_FAILED'; throw error }
  }
  records() { return structuredClone(this.#records) }
}
