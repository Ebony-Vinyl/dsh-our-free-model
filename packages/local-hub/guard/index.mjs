import { randomUUID } from 'node:crypto'
import { LocalHubError, assertId, assertKeys, fail, isRecord } from '../contracts.mjs'
import { DEFAULT_POLICY, evaluatePolicy, normalizeCategory, validateRules } from './policy.mjs'
import { normalizeSafetyResponse } from './safety.mjs'
import { CONFIDENCE_KIND, validateDecisionOptions, validateDecisionResponse } from './decision.mjs'

export const DEFAULT_SAFETY_MODEL = 'eac/nemotron-3.5-content-safety'
export const OUTPUT_ENFORCEMENT = 'post-output-only'
const MAX_AUDIT_ENTRIES = 500
const MAX_AUDIT_RESPONSE_BYTES = 240 * 1024
const MAX_AUDIT_RESPONSE_NODES = 10_000

export function createGuardModule(ctx, options = {}) {
  if (!isRecord(options)) throw new LocalHubError('LH_INVALID_INPUT')
  const model = assertId(options.safetyModel ?? DEFAULT_SAFETY_MODEL)
  const decisionModel = assertId(options.decisionModel ?? options.models?.chat ?? 'chat')
  const timeoutMs = options.timeoutMs ?? 30000
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 300000) throw new LocalHubError('LH_INVALID_INPUT')
  const policies = new Map([[DEFAULT_POLICY.id, structuredClone(DEFAULT_POLICY)]])
  const shutdown = new AbortController()
  let closed = false, outputWarnings = 0
  const audit = []
  const capabilities = ['safety.classify', 'routing.decide'].map(id => ({ id, state: 'experimental', evidence: { level: 'TESTED' } }))

  function assertOpen() {
    if (closed || ctx?.signal?.aborted) throw new LocalHubError('LH_CLOSED', 503)
  }

  function nodeCount(value) {
    let count = 0
    const visit = item => {
      count++
      if (Array.isArray(item)) for (const child of item) visit(child)
      else if (item && typeof item === 'object') for (const child of Object.values(item)) visit(child)
    }
    visit(value)
    return count
  }

  function boundedAudit() {
    const entries = []
    let bytes = Buffer.byteLength(JSON.stringify({ entries: [], total: audit.length, truncated: true }), 'utf8')
    let nodes = 4
    for (let index = audit.length - 1; index >= 0; index--) {
      const entry = audit[index]
      const size = Buffer.byteLength(JSON.stringify(entry), 'utf8') + (entries.length ? 1 : 0)
      const count = nodeCount(entry)
      if (bytes + size > MAX_AUDIT_RESPONSE_BYTES || nodes + count > MAX_AUDIT_RESPONSE_NODES) break
      entries.push(entry)
      bytes += size
      nodes += count
    }
    entries.reverse()
    return {
      entries: structuredClone(entries),
      total: audit.length,
      ...(entries.length < audit.length ? { truncated: true } : {}),
    }
  }

  async function callPort(port, input, signal, portModel) {
    assertOpen()
    if (typeof port !== 'function') fail('LH_NOT_READY', 503, { reason: 'MODEL_NOT_INJECTED', model: portModel })
    if (signal !== undefined && !(signal instanceof AbortSignal)) throw new LocalHubError('LH_INVALID_INPUT')
    const deadline = new AbortController()
    const combined = AbortSignal.any([shutdown.signal, deadline.signal, ...[ctx?.signal, signal].filter(Boolean)])
    const timer = setTimeout(() => deadline.abort(), timeoutMs)
    let abort
    const abortError = () => new LocalHubError(closed || ctx?.signal?.aborted ? 'LH_CLOSED' : deadline.signal.aborted ? 'LH_OPERATION_FAILED' : 'LH_CANCELLED', closed || ctx?.signal?.aborted ? 503 : deadline.signal.aborted ? 504 : 499)
    try {
      return await new Promise((resolve, reject) => {
        abort = () => reject(abortError())
        combined.addEventListener('abort', abort, { once: true })
        if (combined.aborted) { abort(); return }
        Promise.resolve().then(() => {
          if (combined.aborted) throw abortError()
          return port({ ...input, signal: combined })
        }).then(resolve, reject)
      })
    } catch (error) {
      if (combined.aborted) throw abortError()
      if (error instanceof LocalHubError) throw error
      throw new LocalHubError('LH_OPERATION_FAILED', 502)
    } finally {
      clearTimeout(timer)
      combined.removeEventListener('abort', abort)
    }
  }

  const routes = [
    { method: 'POST', path: '/guard/classify', bodyKeys: ['text', 'stage', 'policyId'], handle: async ({ body, signal }) => {
      assertOpen()
      assertKeys(body, ['text', 'stage', 'policyId'])
      if (typeof body.text !== 'string' || !body.text.trim() || body.text.length > 16000 || !['input', 'output'].includes(body.stage)) throw new LocalHubError('LH_INVALID_INPUT')
      const policyId = assertId(body.policyId === undefined ? 'default' : body.policyId)
      const policy = policies.get(policyId)
      if (!policy) throw new LocalHubError('LH_NOT_FOUND', 404)
      const requestId = randomUUID()
      const classification = normalizeSafetyResponse(await callPort(options.classify, { text: body.text, model }, signal, model))
      const result = { ...classification, ...evaluatePolicy(classification, policy), policyId, model, requestId }
      if (body.stage === 'output' && result.action !== 'allow') {
        outputWarnings++
        ctx?.events?.publish('guard.output-warning', { requestId, stage: 'output', action: result.action, policyId, enforcement: OUTPUT_ENFORCEMENT })
      }
      return result
    } },
    { method: 'POST', path: '/guard/decide', bodyKeys: ['input', 'options', 'threshold', 'fallback'], handle: async ({ body, signal }) => {
      assertOpen()
      assertKeys(body, ['input', 'options', 'threshold', 'fallback'])
      if (typeof body.input !== 'string' || !body.input.trim() || body.input.length > 16000) throw new LocalHubError('LH_INVALID_INPUT')
      const candidates = validateDecisionOptions(body.options)
      const threshold = body.threshold === undefined ? 0.7 : body.threshold
      if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1 || body.fallback !== undefined && !candidates.includes(body.fallback)) throw new LocalHubError('LH_INVALID_INPUT')
      const selected = validateDecisionResponse(await callPort(options.decide, { input: body.input, options: [...candidates] }, signal, decisionModel), candidates)
      const belowThreshold = selected.confidence < threshold
      const fallbackUsed = belowThreshold && body.fallback !== undefined
      return { decision: belowThreshold ? body.fallback ?? null : selected.choice, confidence: selected.confidence, confidenceKind: CONFIDENCE_KIND,
        threshold, reason: selected.reason, fallbackUsed, model: decisionModel }
    } },
    { method: 'GET', path: '/guard/policies', handle: () => {
      assertOpen()
      return { policies: structuredClone([...policies.values()]) }
    } },
    { method: 'PUT', path: '/guard/policies/:id', bodyKeys: ['rules'], handle: ({ body, params }) => {
      assertOpen()
      assertKeys(body, ['rules'])
      if (typeof params?.id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,159}$/.test(params.id)) throw new LocalHubError('LH_INVALID_INPUT')
      const id = assertId(params.id)
      if (!policies.has(id) && policies.size >= 64) throw new LocalHubError('LH_BUSY', 409)
      const policy = { id, rules: validateRules(body.rules) }
      policies.set(id, policy)
      return { policy: structuredClone(policy) }
    } },
    { method: 'POST', path: '/guard/pipeline', bodyKeys: ['text', 'stage', 'policyId', 'fastScreen'], handle: async ({ body, signal }) => {
      assertOpen()
      assertKeys(body, ['text', 'stage', 'policyId', 'fastScreen'])
      if (typeof body.text !== 'string' || body.text === '' || body.text.length > 16000) throw new LocalHubError('LH_INVALID_INPUT')
      const stage = body.stage === 'output' ? 'output' : body.stage === 'input' ? 'input' : null
      if (!stage) throw new LocalHubError('LH_INVALID_INPUT')
      const policyId = body.policyId === undefined ? DEFAULT_POLICY.id : body.policyId
      if (typeof policyId !== 'string' || !policies.has(policyId)) throw new LocalHubError('LH_NOT_FOUND', 404)
      const now = () => typeof ctx?.clock === 'function' ? ctx.clock() : Date.now()
      const requestId = randomUUID(), started = now()
      const fastScreen = body.fastScreen === true && typeof options.fastScreen === 'function'
      let fast = null, classification
      if (fastScreen) {
        fast = await options.fastScreen({ text: body.text, signal })
        if (fast?.safe === true) classification = { allowed: true, categories: [], scores: {} }
      }
      if (!classification) classification = normalizeSafetyResponse(await callPort(options.classify, { text: body.text, model }, signal, model))
      const categories = classification.categories
      // At most 64 score keys, 64 category labels and one unsafe fallback.
      if (!Array.isArray(categories) || categories.length > 129
        || categories.some(category => typeof category !== 'string' || normalizeCategory(category) !== category)) throw new LocalHubError('LH_OPERATION_FAILED', 502)
      const auditCategories = [...new Set(categories)]
      const result = { ...classification, ...evaluatePolicy(classification, policies.get(policyId)), policyId, model, requestId,
        fastScreen: { used: fastScreen, latencyMs: fastScreen ? Math.max(0, now() - started) : null, model: fastScreen ? 'fast-screen' : null },
        escalated: fastScreen && fast?.safe !== true,
        audit: { at: new Date(now()).toISOString(), stage, decision: evaluatePolicy(classification, policies.get(policyId)).action } }
      if (stage === 'output' && result.action !== 'allow') {
        outputWarnings++
        ctx?.events?.publish('guard.output-warning', { requestId, stage: 'output', action: result.action, policyId, enforcement: OUTPUT_ENFORCEMENT })
      }
      audit.push({ at: result.audit.at, requestId, stage, action: result.audit.decision, categories: auditCategories,
        policyId, model: fastScreen && !result.escalated ? 'fast-screen' : model })
      if (audit.length > MAX_AUDIT_ENTRIES) audit.splice(0, audit.length - MAX_AUDIT_ENTRIES)
      return result
    } },
    { method: 'GET', path: '/guard/audit', handle: () => { assertOpen(); return boundedAudit() } },
  ]
  return { id: 'guard', routes, engines: [], capabilities,
    snapshot: () => ({ closed, safety: { ready: typeof options.classify === 'function', model }, routing: { ready: typeof options.decide === 'function', model: decisionModel, confidenceKind: CONFIDENCE_KIND },
      policyCount: policies.size, outputEnforcement: OUTPUT_ENFORCEMENT, postOutputOnly: true, canRevoke: false, outputWarnings,
      auditEntries: audit.length, fastScreenReady: typeof options.fastScreen === 'function' }),
    close: () => { if (closed) return; closed = true; shutdown.abort() },
  }
}
