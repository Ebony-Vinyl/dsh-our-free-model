import { decodeJsonl } from '../../../src/plugin-platform/adapters/sse.mjs'

const geometricMean = values => values.length ? Math.exp(values.reduce((s, n) => s + Math.log(n), 0) / values.length) : null
const quantile = (values, p) => { const a = values.slice().sort((x, y) => x - y); return a.length ? a[Math.ceil((a.length - 1) * p)] : null }
const key = t => JSON.stringify([t.model.files?.map(f => [f.sha256, f.bytes ?? f.size]), t.model.quant, t.model.templateSha256, t.model.tokenizerSha256, t.model.projectorSha256 ?? null,
  t.workload.promptSha256, t.workload.context, t.workload.outputLimit, t.workload.concurrency, t.workload.cacheState, t.workload.temperature, t.workload.seed,
  t.engine.effectiveConfig?.cacheTypeK, t.engine.effectiveConfig?.cacheTypeV, t.engine.effectiveConfig?.thinking ?? null,
  t.hardware.os, t.hardware.arch, t.hardware.cpu, t.hardware.gpus ?? []])
const identityKnown = t => t.model.files?.length && t.model.files.every(f => /^[a-f0-9]{64}$/.test(f.sha256)) && /^[a-f0-9]{64}$/.test(t.model.templateSha256 ?? '') && /^[a-f0-9]{64}$/.test(t.model.tokenizerSha256 ?? '') && t.engine.effectiveConfig?.cacheTypeK && t.engine.effectiveConfig?.cacheTypeV && t.hardware.os && t.hardware.cpu

function ratioConfidence(ratios) {
  if (ratios.length < 3) return null
  let seed = 42
  const random = () => { seed = (Math.imul(1664525, seed) + 1013904223) >>> 0; return seed / 2 ** 32 }
  const estimates = []
  for (let r = 0; r < 2000; r++) estimates.push(geometricMean(ratios.map(() => ratios[Math.floor(random() * ratios.length)])))
  return { low: quantile(estimates, .025), high: quantile(estimates, .975), method: 'paired deterministic bootstrap, 2000 resamples' }
}

/** Same artifact/config, paired successful trials only, with failures disclosed.
 * A win requires 3+ pairs, >=10% geometric-mean decode improvement and <=5%
 * p95 TTFT regression. Synthetic results can never establish a product win. */
export function verdict(left, right, { leftId = 'ofm', rightId = 'ollama' } = {}) {
  const caveats = [], pairs = [], remaining = right.slice()
  const failures = { [leftId]: left.filter(t => t.status !== 'ok').length, [rightId]: right.filter(t => t.status !== 'ok').length }
  if (failures[leftId] || failures[rightId]) caveats.push('Failures/unsupported trials are included in the report; no comparative win is asserted.')
  for (const a of left) {
    if (a.status !== 'ok' || !identityKnown(a)) continue
    const i = remaining.findIndex(b => b.status === 'ok' && identityKnown(b) && key(a) === key(b))
    if (i >= 0) pairs.push([a, remaining.splice(i, 1)[0]])
  }
  if (pairs.length !== left.length || pairs.length !== right.length) caveats.push('Unpaired or incompletely identified trials; comparisons require the same GGUF/context/KV/template/tokenizer/cache workload.')
  const valid = pairs.filter(([a, b]) => a.quality.complete && b.quality.complete && a.rates.serverDecodeTokS > 0 && b.rates.serverDecodeTokS > 0 && a.timingMs.ttft >= 0 && b.timingMs.ttft >= 0)
  const decodeRatio = geometricMean(valid.map(([a, b]) => a.rates.serverDecodeTokS / b.rates.serverDecodeTokS))
  const confidence = ratioConfidence(valid.map(([a, b]) => a.rates.serverDecodeTokS / b.rates.serverDecodeTokS))
  const pp = valid.filter(([a, b]) => a.rates.serverPrefillTokS > 0 && b.rates.serverPrefillTokS > 0)
  const prefillRatio = geometricMean(pp.map(([a, b]) => a.rates.serverPrefillTokS / b.rates.serverPrefillTokS))
  const leftTtft = quantile(valid.map(([a]) => a.timingMs.ttft), .95), rightTtft = quantile(valid.map(([, b]) => b.timingMs.ttft), .95)
  const ttftRatio = rightTtft > 0 ? leftTtft / rightTtft : null
  const real = valid.every(([a, b]) => a.evidenceLevel === 'VERIFIED-REAL' && b.evidenceLevel === 'VERIFIED-REAL')
  let winner = 'unknown'
  if (!real) caveats.push('Synthetic/experimental evidence cannot establish a real performance win.')
  if (valid.length < 3) caveats.push('At least three complete matched trials are required.')
  const complete = valid.length === left.length && valid.length === right.length && valid.length >= 3 && !failures[leftId] && !failures[rightId] && real && ttftRatio !== null
  if (complete) winner = decodeRatio >= 1.10 && confidence.low > 1 && ttftRatio <= 1.05 ? leftId : decodeRatio <= 1 / 1.10 && confidence.high < 1 && ttftRatio >= 1 / 1.05 ? rightId : 'tie'
  return { winner, pairs: valid.length, failures, confidence, deltas: { decodePercent: decodeRatio === null ? null : (decodeRatio - 1) * 100, prefillPercent: prefillRatio === null ? null : (prefillRatio - 1) * 100, p95TtftPercent: ttftRatio === null ? null : (ttftRatio - 1) * 100 }, caveats }
}

export async function detectOllama(fetch, { signal } = {}) {
  try {
    const res = await fetch('http://127.0.0.1:11434/api/version', { signal: signal ?? AbortSignal.timeout(1000), redirect: 'error' })
    if (!res.ok) { await res.body?.cancel(); return { installed: false, version: null } }
    const json = await res.json()
    return { installed: typeof json.version === 'string', version: typeof json.version === 'string' ? json.version.slice(0, 80) : null }
  } catch { return { installed: false, version: null } }
}
export function ollamaTiming(payload) {
  const ms = n => Number.isFinite(n) && n >= 0 ? n / 1e6 : null
  const rate = (n, duration) => Number.isFinite(n) && n >= 0 && duration > 0 ? n * 1e9 / duration : null
  return { timingMs: { load: ms(payload.load_duration), prefill: ms(payload.prompt_eval_duration), decode: ms(payload.eval_duration), total: ms(payload.total_duration) }, rates: { serverPrefillTokS: rate(payload.prompt_eval_count, payload.prompt_eval_duration), serverDecodeTokS: rate(payload.eval_count, payload.eval_duration) } }
}

/** Explicit user-triggered import of the SAME private file through Ollama's
 * API is injected by host. Refuse unknown effective KV settings; do not silently
 * benchmark Ollama's different defaults and call it an equal-config result. */
export async function compareWithInstalledOllama({ fetch, target, runTarget, runOllama, prepareOllama, signal }) {
  const installed = await detectOllama(fetch, { signal })
  const baseline = await runTarget()
  if (!installed.installed) return { baseline, competitor: null, verdict: { winner: 'unknown', deltas: {}, caveats: ['Ollama is not reachable on its default loopback port; no competitor run.'] } }
  if (!prepareOllama || !runOllama) return { baseline, competitor: null, verdict: { winner: 'unknown', deltas: {}, caveats: ['An owner-authorized same-GGUF import/effective-KV verifier is required.'] } }
  const prepared = await prepareOllama({ target, version: installed.version, signal })
  if (!prepared?.sameGgufVerified || prepared.cacheTypeK !== target.cacheTypeK || prepared.cacheTypeV !== target.cacheTypeV || prepared.context !== target.context) return { baseline, competitor: null, verdict: { winner: 'unknown', deltas: {}, caveats: ['Ollama artifact/context/KV settings could not be verified equal.'] } }
  const competitor = await runOllama(prepared)
  return { baseline, competitor, verdict: verdict(baseline.trials, competitor.trials), caveats: ['Ollama may use a different native engine build; record its version and effective settings.', 'Model import can duplicate GGUF storage; disk admission is required before preparation.'] }
}

export async function measureOllamaStream({ fetch, model, messages, context, outputLimit = 128, signal, now = () => performance.now() }) {
  const sent = now(); let first = null, firstContent = null, final = null
  const response = await fetch('http://127.0.0.1:11434/api/chat', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model, messages, stream: true, options: { num_ctx: context, num_predict: outputLimit, temperature: 0, seed: 42 } }), signal, redirect: 'error' })
  if (!response.ok) { await response.body?.cancel(); throw new Error('BENCH_OLLAMA_FAILED') }
  for await (const row of decodeJsonl(response.body, { signal })) {
    const data = typeof row === 'string' ? JSON.parse(row) : row
    if (data.error) throw new Error('BENCH_OLLAMA_FAILED')
    if (data.message?.content || data.message?.thinking || data.message?.tool_calls?.length) first ??= now()
    if (data.message?.content) firstContent ??= now()
    if (data.done) final = data
  }
  if (!final) throw new Error('BENCH_OLLAMA_TRUNCATED')
  const metrics = ollamaTiming(final)
  return { ...metrics, timingMs: { ...metrics.timingMs, ttft: first === null ? null : first - sent, ttfc: firstContent === null ? null : firstContent - sent, clientTotal: now() - sent }, raw: final }
}

export function markdownReport({ trials = [], comparison }) {
  const lines = ['# Local inference benchmark', '', 'Measured trials are listed including failures. Unknown values are shown as —.', '', '| Engine | State | C | TTFT ms | Decode tok/s | Evidence |', '| --- | --- | ---: | ---: | ---: | --- |']
  const num = n => Number.isFinite(n) ? n.toFixed(2) : '—'
  for (const t of trials) lines.push(`| ${String(t.engine.id).replace(/[|\r\n]/g, '')} | ${t.status} | ${t.workload.concurrency} | ${num(t.timingMs.ttft)} | ${num(t.rates.serverDecodeTokS)} | ${t.evidenceLevel} |`)
  if (comparison) lines.push('', `Verdict: ${comparison.winner}.`, '', ...comparison.caveats.map(c => `- ${c}`))
  return lines.join('\n') + '\n'
}
