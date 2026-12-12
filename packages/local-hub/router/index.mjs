import { randomUUID } from 'node:crypto'
import { LocalHubError, assertId, assertKeys, fail, isRecord, publicJson } from '../contracts.mjs'
import { classifyDifficultyLocally, estimatePromptTokens, intentForPrompt, validateDifficulty } from './difficulty.mjs'
import { ROUTING_PROFILES, selectTier } from './tiers.mjs'

const PLAN_KEYS = ['prompt', 'tierHint', 'budget']
const USAGE_KEYS = ['prompt_tokens', 'completion_tokens', 'total_tokens', 'input_tokens', 'output_tokens',
  'inputTokens', 'outputTokens', 'totalTokens', 'cachedTokens', 'reasoningTokens']
const HISTORY_LIMIT = 200

function validatePlanRequest(body, route = false) {
  assertKeys(body, route ? [...PLAN_KEYS, 'execute'] : PLAN_KEYS)
  if (typeof body.prompt !== 'string' || !body.prompt.trim() || body.prompt.length > 16000 || /\0/u.test(body.prompt)
    || body.tierHint !== undefined && !['cheap', 'balanced', 'strong'].includes(body.tierHint)
    || body.budget !== undefined && (!Number.isFinite(body.budget) || body.budget < 0)
    || route && body.execute !== undefined && typeof body.execute !== 'boolean') fail('LH_INVALID_INPUT', 400, { reason: 'INVALID_ROUTING_REQUEST' })
  return body
}

function normalizeExecution(value) {
  if (!isRecord(value) || typeof value.answer !== 'string' || !value.answer.trim() || value.answer.length > 16000
    || value.usage !== undefined && value.usage !== null && !isRecord(value.usage)) fail('LH_OPERATION_FAILED', 502, { reason: 'INVALID_MODEL_RESPONSE' })
  const usage = value.usage == null ? null : {}
  if (usage) for (const key of USAGE_KEYS) {
    if (value.usage[key] === undefined) continue
    if (!Number.isSafeInteger(value.usage[key]) || value.usage[key] < 0) fail('LH_OPERATION_FAILED', 502, { reason: 'INVALID_MODEL_USAGE' })
    usage[key] = value.usage[key]
  }
  try { return publicJson({ answer: value.answer, usage }) }
  catch { fail('LH_OPERATION_FAILED', 502, { reason: 'INVALID_MODEL_RESPONSE' }) }
}

export function createRouterModule(ctx, options = {}) {
  if (!isRecord(options) || ['classifyDifficulty', 'execute'].some(key => options[key] !== undefined && typeof options[key] !== 'function')) fail('LH_INVALID_INPUT', 400)
  const timeoutMs = options.timeoutMs ?? 30000
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 300000) fail('LH_INVALID_INPUT', 400)
  const plans = new Map(), history = []
  const shutdown = new AbortController()
  const clock = typeof ctx?.clock === 'function' ? ctx.clock : Date.now
  let closed = false

  function assertOpen(signal) {
    if (closed || ctx?.signal?.aborted) fail('LH_CLOSED', 503, { reason: 'MODULE_CLOSED' })
    if (signal !== undefined && !(signal instanceof AbortSignal)) fail('LH_INVALID_INPUT', 400)
    if (signal?.aborted) fail('LH_CANCELLED', 499, { reason: 'REQUEST_CANCELLED' })
  }

  async function callPort(port, input, signal) {
    assertOpen(signal)
    const deadline = new AbortController()
    const combined = AbortSignal.any([shutdown.signal, deadline.signal, ...[ctx?.signal, signal].filter(Boolean)])
    const timer = setTimeout(() => deadline.abort(), timeoutMs)
    const abortFailure = () => {
      assertOpen(signal)
      if (deadline.signal.aborted) fail('LH_OPERATION_FAILED', 504, { reason: 'MODEL_TIMEOUT' })
      fail('LH_CANCELLED', 499, { reason: 'REQUEST_CANCELLED' })
    }
    let onAbort
    try {
      const value = await new Promise((resolve, reject) => {
        onAbort = () => { try { abortFailure() } catch (error) { reject(error) } }
        combined.addEventListener('abort', onAbort, { once: true })
        if (combined.aborted) { onAbort(); return }
        Promise.resolve().then(() => {
          if (combined.aborted) abortFailure()
          return port({ ...input, signal: combined })
        }).then(resolve, reject)
      })
      if (combined.aborted) abortFailure()
      return value
    } catch (error) {
      if (combined.aborted) abortFailure()
      if (error instanceof LocalHubError) throw error
      fail('LH_OPERATION_FAILED', 502, { reason: 'MODEL_CALL_FAILED' })
    } finally {
      clearTimeout(timer)
      combined.removeEventListener('abort', onAbort)
    }
  }

  async function plan(body, signal, localOnly = false) {
    assertOpen(signal)
    let difficulty
    if (typeof options.classifyDifficulty === 'function' && !localOnly) {
      try { difficulty = validateDifficulty(await callPort(options.classifyDifficulty, { prompt: body.prompt }, signal)) }
      catch (error) {
        if (error instanceof LocalHubError && ['LH_CANCELLED', 'LH_CLOSED', 'LH_FORBIDDEN', 'LH_NOT_READY'].includes(error.code)) throw error
        fail('LH_OPERATION_FAILED', 502, { reason: error?.details?.reason ?? 'CLASSIFICATION_FAILED', stage: 'classify' })
      }
    } else difficulty = classifyDifficultyLocally(body.prompt)
    assertOpen(signal)
    const selection = selectTier(difficulty, body)
    const { selected, candidates, explanation, reasons } = selection
    const result = { planId: randomUUID(), prompt: body.prompt, intent: intentForPrompt(body.prompt), difficulty,
      tier: selected.tier, modelId: selected.modelId, candidates,
      estimatedCost: Number(((estimatePromptTokens(body.prompt) + 512) / 1000 * selected.estimatedCostPer1k).toFixed(4)),
      estimatedLatencyMs: selected.estimatedLatencyMs, explanation, reasons }
    const entry = { id: result.planId, at: new Date(clock()).toISOString(), prompt: body.prompt.slice(0, 200),
      intent: result.intent, difficulty: { score: difficulty.score, band: difficulty.band, reasons: [difficulty.reasons[0].slice(0, 40)] },
      tier: result.tier, modelId: result.modelId, outcome: 'planned', reviewScore: null }
    plans.set(result.planId, { plan: result, entry, running: false, result: null })
    history.push(entry)
    if (history.length > HISTORY_LIMIT) plans.delete(history.shift().id)
    return structuredClone(result)
  }

  async function execute(planId, signal) {
    assertOpen(signal)
    assertId(planId)
    const record = plans.get(planId)
    if (!record) fail('LH_NOT_FOUND', 404, { reason: 'PLAN_NOT_FOUND' })
    if (typeof options.execute !== 'function') fail('LH_NOT_READY', 503, { reason: 'MODEL_NOT_INJECTED' })
    if (record.running) fail('LH_BUSY', 409, { reason: 'PLAN_EXECUTING' })
    if (record.result) return structuredClone(record.result)
    record.running = true
    const started = clock()
    try {
      const response = normalizeExecution(await callPort(options.execute,
        { modelId: record.plan.modelId, messages: [{ role: 'user', content: record.plan.prompt }] }, signal))
      assertOpen(signal)
      const result = { planId, modelId: record.plan.modelId, ...response, elapsedMs: Math.max(0, clock() - started) }
      record.result = result
      record.entry.outcome = 'succeeded'
      return structuredClone(result)
    } catch (error) {
      record.entry.outcome = error.code === 'LH_CANCELLED' || error.code === 'LH_CLOSED' ? 'cancelled' : 'failed'
      throw error
    } finally { record.running = false }
  }

  const routes = [
    { method: 'GET', path: '/router/profiles', handle: () => { assertOpen(); return { profiles: structuredClone(ROUTING_PROFILES) } } },
    { method: 'POST', path: '/router/plan', bodyKeys: [...PLAN_KEYS], handle: ({ body, signal }) => plan(validatePlanRequest(body), signal) },
    { method: 'POST', path: '/router/execute', bodyKeys: ['planId'], handle: ({ body, signal }) => {
      assertKeys(body, ['planId'])
      return execute(body.planId, signal)
    } },
    { method: 'POST', path: '/router/route', bodyKeys: [...PLAN_KEYS, 'execute'], handle: async ({ body, signal }) => {
      validatePlanRequest(body, true)
      assertOpen(signal)
      if (body.execute === true && typeof options.execute !== 'function') fail('LH_NOT_READY', 503, { reason: 'MODEL_NOT_INJECTED' })
      const planned = await plan(body, signal, body.execute !== true)
      return body.execute === true ? { ...planned, result: await execute(planned.planId, signal) } : planned
    } },
    { method: 'GET', path: '/router/history', handle: () => { assertOpen(); return { entries: structuredClone([...history].reverse()) } } },
  ]
  return { id: 'router', routes, engines: [],
    capabilities: ['routing.route', 'routing.escalate'].map(id => ({ id, state: 'experimental', evidence: { level: 'TESTED' } })),
    snapshot: () => ({ closed, classifier: typeof options.classifyDifficulty === 'function' ? 'injected' : 'local-heuristic',
      executionReady: typeof options.execute === 'function', historyCount: history.length, historyLimit: HISTORY_LIMIT,
      activeExecutions: [...plans.values()].filter(record => record.running).length }),
    close: () => { if (closed) return; closed = true; shutdown.abort(); plans.clear(); history.length = 0 },
  }
}
