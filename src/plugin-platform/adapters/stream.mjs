import { WireDecoder } from '../transport/wires.mjs'
import { mapAdapterError } from './errors.mjs'
import { decodeAnthropic, decodeJsonl, decodeOpenAI } from './sse.mjs'

const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)

function finishReason(value) {
  const reason = String(value ?? '').toLowerCase()
  if (['length', 'max_tokens', 'max_output_tokens', 'max_tokens_reached', 'incomplete'].includes(reason)) return 'length'
  if (['tool_calls', 'tool_use', 'function_call'].includes(reason)) return 'tool_calls'
  return 'stop'
}

function providerError(payload) {
  if (!record(payload)) return null
  if (payload.error !== undefined && payload.error !== null) return payload.error
  if (payload.type === 'response.failed' || payload.response?.status === 'failed') return payload.response?.error ?? payload
  if (payload.type === 'error') return payload
  return null
}

function contentFilterReason(payload, wire, eventName) {
  if (wire === 'openai-chat') {
    return payload.choices?.some(choice => String(choice?.finish_reason ?? '').toLowerCase() === 'content_filter') === true
  }
  if (wire !== 'openai-responses') return false
  const type = payload.type ?? eventName
  if (eventName && payload.type && eventName !== payload.type) return false
  const incompleteEvent = type === 'response.incomplete'
    || (type === 'response.done' && payload.response?.status === 'incomplete')
  const response = incompleteEvent ? payload.response
    : payload.object === 'response' && payload.status === 'incomplete' ? payload : null
  return String(response?.incomplete_details?.reason ?? '').toLowerCase() === 'content_filter'
}

function errorCode(error) {
  if (!record(error)) return undefined
  return error.code ?? error.type
}

/** Bridge SSE/JSONL wire frames through the shared transport decoder into ordered ExecuteEvents. */
export function createStreamAdapter({ now = Date.now } = {}) {
  async function* bridge(source, {
    format = 'sse', wire = 'openai-chat', requestId, accountRef, signal, maxBufferBytes,
  } = {}) {
    if (typeof requestId !== 'string' || !requestId || !record(accountRef)) throw mapAdapterError(new Error('stream binding invalid'), { code: 'client_error' })
    if (!['sse', 'jsonl'].includes(format)) throw mapAdapterError(new Error('stream format invalid'), { code: 'client_error' })
    const decoder = new WireDecoder(wire, structuredClone(accountRef), { now })
    let sequence = 0
    const deferredFinishes = []

    const emit = function* (events) {
      for (const event of events) {
        if (event.type === 'finish') { deferredFinishes.push(event); continue }
        yield {
          requestId,
          sequence: sequence++,
          ...event,
        }
      }
    }
    const emitFinishes = function* () {
      for (const event of deferredFinishes) {
        yield { requestId, sequence: sequence++, ...event, reason: finishReason(event.reason) }
      }
      deferredFinishes.length = 0
    }

    try {
      const frames = format === 'jsonl'
        ? decodeJsonl(source, { signal, maxBufferBytes })
        : (wire === 'anthropic-messages' ? decodeAnthropic(source, { signal, maxBufferBytes }) : decodeOpenAI(source, { signal, maxBufferBytes }))
      for await (const frame of frames) {
        const raw = format === 'jsonl' ? frame : frame.data
        if (raw === '[DONE]') {
          if (wire !== 'openai-chat') throw mapAdapterError(new Error('unexpected stream terminator'), { code: 'invalid_response' })
          yield* emit(decoder.feed('[DONE]'))
          break
        }
        let payload
        try { payload = format === 'jsonl' ? raw : JSON.parse(raw) }
        catch (error) { throw mapAdapterError(error, { code: 'invalid_response' }) }
        const eventName = format === 'sse' ? frame.event : undefined
        const upstreamError = providerError(payload)
        if (upstreamError) {
          throw mapAdapterError(new Error('provider stream error'), {
            status: payload.status ?? upstreamError.status,
            code: errorCode(upstreamError) ?? errorCode(payload),
            body: payload,
          })
        }
        if (contentFilterReason(payload, wire, eventName)) {
          throw mapAdapterError(new Error('content blocked'), { code: 'content_blocked' })
        }
        let events
        try { events = decoder.feed(payload, eventName) }
        catch (error) {
          if (error.code === 'TRUNCATED_STREAM') throw error
          throw mapAdapterError(error, { code: error.code === 'UPSTREAM_ERROR' ? undefined : 'invalid_response' })
        }
        yield* emit(events)
      }
      try { decoder.end() }
      catch (error) { throw mapAdapterError(error, { interrupted: error.code === 'TRUNCATED_STREAM' }) }
      yield* emitFinishes()
    } catch (error) {
      if (error?.code === 'TRUNCATED_STREAM') throw mapAdapterError(error, { interrupted: true })
      if (signal?.aborted) throw mapAdapterError(error, { code: 'aborted' })
      if (typeof error?.code === 'string' && error.code.startsWith('SSE_')) throw mapAdapterError(error, { code: 'invalid_response' })
      throw mapAdapterError(error)
    }
  }

  return Object.freeze({
    bridge,
    fromSse: (source, options = {}) => bridge(source, { ...options, format: 'sse' }),
    fromJsonl: (source, options = {}) => bridge(source, { ...options, format: 'jsonl' }),
  })
}
