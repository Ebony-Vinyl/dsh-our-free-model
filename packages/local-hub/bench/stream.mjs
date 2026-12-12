import { createHash } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import { decodeOpenAI } from '../../../src/plugin-platform/adapters/sse.mjs'
import { openAiUsage } from '../inference/provider.mjs'

const rate = (tokens, ms) => Number.isFinite(tokens) && tokens > 0 && Number.isFinite(ms) && ms > 0 ? tokens * 1000 / ms : null
export function computeStreamMetrics({ sent, firstSemantic, firstContent, lastSemantic, ended, usage, timings }) {
  const output = usage?.completion_tokens ?? null
  const promptMs = timings?.prompt_ms ?? null, decodeMs = timings?.predicted_ms ?? null
  const promptTokens = timings?.prompt_n ?? (usage?.prompt_tokens === null ? null : usage?.prompt_tokens === undefined ? null : usage.prompt_tokens - (usage.prompt_tokens_details?.cached_tokens ?? 0))
  return {
    timingMs: { ttft: firstSemantic === null ? null : firstSemantic - sent, ttfc: firstContent === null ? null : firstContent - sent, prefill: promptMs, decode: decodeMs, total: ended - sent, load: null, queue: null, gateway: null },
    rates: { serverPrefillTokS: rate(promptTokens, promptMs), serverDecodeTokS: rate(timings?.predicted_n ?? output, decodeMs),
      clientDecodeTokS: output !== null && output >= 2 && firstSemantic !== null && lastSemantic > firstSemantic ? (output - 1) * 1000 / (lastSemantic - firstSemantic) : null,
      aggregateTokS: rate(output, ended - sent) },
  }
}

/** Monotonic OpenAI client; TCP chunks and SSE events are never token counts. */
export async function measureOpenAiStream({ fetch, url, headers, body, signal, now = () => performance.now(), onFrame, timeoutMs = 120000 }) {
  const combined = signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs)
  const sent = now(), hash = createHash('sha256')
  let firstSemantic = null, firstContent = null, lastSemantic = null, usage = null, timings = null, finish = null, done = false
  const response = await fetch(url, { method: 'POST', headers: { ...headers, 'content-type': 'application/json', accept: 'text/event-stream' }, body: JSON.stringify({ ...body, stream: true, stream_options: { ...body.stream_options, include_usage: true } }), signal: combined, redirect: 'error' })
  if (!response.ok || !response.body) { await response.body?.cancel(); throw Object.assign(new Error('BENCH_UPSTREAM_FAILED'), { code: 'BENCH_UPSTREAM_FAILED' }) }
  for await (const frame of decodeOpenAI(response.body, { signal: combined, maxBufferBytes: 1024 * 1024 })) {
    if (frame.data === '[DONE]') { done = true; break }
    const payload = JSON.parse(frame.data)
    if (payload.error) throw Object.assign(new Error('BENCH_STREAM_ERROR'), { code: 'BENCH_STREAM_ERROR' })
    const t = now()
    for (const choice of payload.choices ?? []) {
      const d = choice.delta ?? {}
      const visible = typeof d.content === 'string' && d.content.length > 0
      const semantic = visible || Boolean(d.reasoning_content || d.reasoning) || d.tool_calls?.some(c => c.function?.arguments || c.function?.name)
      if (semantic) { firstSemantic ??= t; lastSemantic = t; hash.update(JSON.stringify(d)) }
      if (visible) firstContent ??= t
      if (choice.finish_reason !== undefined && choice.finish_reason !== null) finish = choice.finish_reason
    }
    if (payload.usage) usage = openAiUsage(payload.usage)
    if (payload.timings) timings = payload.timings
    await onFrame?.(payload)
  }
  const ended = now()
  if (!done || finish === null) throw Object.assign(new Error('BENCH_TRUNCATED_STREAM'), { code: 'BENCH_TRUNCATED_STREAM' })
  return { ...computeStreamMetrics({ sent, firstSemantic, firstContent, lastSemantic, ended, usage, timings }), usage,
    quality: { complete: !['length', 'content_filter'].includes(finish), finishReason: finish, schemaValid: null, toolsValid: null, retrievalCorrect: null },
    cache: { cachedTokens: usage?.prompt_tokens_details?.cached_tokens ?? null, draftProposed: null, draftAccepted: null },
    raw: { serverCounters: timings ?? {}, outputSha256: hash.digest('hex') } }
}
