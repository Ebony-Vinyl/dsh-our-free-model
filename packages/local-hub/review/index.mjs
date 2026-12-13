import { randomUUID } from 'node:crypto'
import { LocalHubError, assertId, assertKeys, fail, isRecord } from '../contracts.mjs'
import { RUBRICS, getRubric } from './rubrics.mjs'
import { buildJudgePrompt, normalizeJudgeResponse, normalizeVerdictThresholds } from './judge.mjs'

export const DEFAULT_REVIEW_MODEL = 'nvidia_nim/nvidia/nemotron-3.5-lightning-30b-a3b'
export const ESCALATION_REVIEW_MODEL = 'nvidia_nim/nvidia/nemotron-3-ultra-550b-a55b'
export const MAX_IMPROVEMENT_ROUNDS = 3
export const REVIEW_HISTORY_LIMIT = 200
const MAX_TEXT_CHARS = 16000

export function createReviewModule(ctx, options = {}) {
  if (!isRecord(options) || ['judge', 'generate'].some(key => options[key] !== undefined && typeof options[key] !== 'function')) fail('LH_INVALID_INPUT', 400)
  const judgeModel = assertId(options.judgeModel ?? DEFAULT_REVIEW_MODEL)
  const generateModel = assertId(options.generateModel ?? DEFAULT_REVIEW_MODEL)
  const thresholds = normalizeVerdictThresholds(options.thresholds)
  const timeoutMs = options.timeoutMs ?? 30000
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 300000) fail('LH_INVALID_INPUT', 400)
  const shutdown = new AbortController()
  const history = new Map(), contexts = new Map(), improving = new Set()
  const clock = typeof ctx?.clock === 'function' ? ctx.clock : Date.now
  let closed = false

  function assertOpen(signal) {
    if (closed || ctx?.signal?.aborted) fail('LH_CLOSED', 503)
    if (signal !== undefined && !(signal instanceof AbortSignal)) fail('LH_INVALID_INPUT', 400)
    if (signal?.aborted) fail('LH_CANCELLED', 499)
  }

  function assertText(value) {
    if (typeof value !== 'string' || !value.trim() || value.length > MAX_TEXT_CHARS) fail('LH_INVALID_INPUT', 400)
    return value
  }

  function requirePort(port, stage) {
    if (typeof port !== 'function') fail('LH_NOT_READY', 503, { reason: 'MODEL_NOT_INJECTED', stage })
  }

  async function callPort(port, input, signal, stage) {
    assertOpen(signal)
    requirePort(port, stage)
    const deadline = new AbortController()
    const combined = AbortSignal.any([shutdown.signal, deadline.signal, ...[ctx?.signal, signal].filter(Boolean)])
    const timer = setTimeout(() => deadline.abort(), timeoutMs)
    const abortError = () => closed || ctx?.signal?.aborted ? new LocalHubError('LH_CLOSED', 503)
      : deadline.signal.aborted ? new LocalHubError('LH_OPERATION_FAILED', 504, undefined, { reason: 'MODEL_TIMEOUT', stage, retryable: true })
        : new LocalHubError('LH_CANCELLED', 499)
    let abort
    try {
      const result = await new Promise((resolve, reject) => {
        abort = () => reject(abortError())
        combined.addEventListener('abort', abort, { once: true })
        if (combined.aborted) { abort(); return }
        Promise.resolve().then(() => {
          if (combined.aborted) throw abortError()
          return port({ ...input, signal: combined })
        }).then(resolve, reject)
      })
      assertOpen(signal)
      return result
    } catch (error) {
      if (combined.aborted) throw abortError()
      if (error instanceof LocalHubError) throw error
      fail('LH_OPERATION_FAILED', 502, { reason: 'MODEL_CALL_FAILED', stage })
    } finally {
      clearTimeout(timer)
      combined.removeEventListener('abort', abort)
    }
  }

  async function judgeAnswer({ task, answer, rubric, modelId, signal }) {
    const prompt = buildJudgePrompt({ task, answer, rubric, thresholds })
    const output = await callPort(options.judge, { task, answer, rubric: structuredClone(rubric), modelId, prompt }, signal, 'judge')
    return normalizeJudgeResponse(output, rubric, thresholds)
  }

  function remember(id, context, answer, result, modelId, escalated = false) {
    contexts.delete(id)
    contexts.set(id, { task: context.task, rubricId: context.rubricId, modelId,
      feedback: { answerSummary: answer.slice(0, 200), score: result.score, verdict: result.verdict,
        criteria: structuredClone(result.criteria), issues: structuredClone(result.issues) } })
    history.delete(id)
    history.set(id, { id, at: new Date(clock()).toISOString(), task: context.task.slice(0, 200), answer: answer.slice(0, 200),
      rubricId: context.rubricId, score: result.score, verdict: result.verdict, judgeModel: modelId, escalated })
    while (history.size > REVIEW_HISTORY_LIMIT) {
      const oldest = history.keys().next().value
      history.delete(oldest)
      contexts.delete(oldest)
    }
  }

  const routes = [
    { method: 'GET', path: '/review/rubrics', handle: () => {
      assertOpen()
      return { rubrics: structuredClone(RUBRICS) }
    } },
    { method: 'POST', path: '/review/run', bodyKeys: ['task', 'answer', 'rubricId', 'modelId'], maxBodyBytes: 256 * 1024, handle: async ({ body, signal }) => {
      assertOpen(signal)
      assertKeys(body, ['task', 'answer', 'rubricId', 'modelId'])
      const task = assertText(body.task), answer = assertText(body.answer)
      const rubric = getRubric(body.rubricId)
      const selectedModel = assertId(body.modelId ?? judgeModel)
      requirePort(options.judge, 'judge')
      const started = clock()
      const result = await judgeAnswer({ task, answer, rubric, modelId: selectedModel, signal })
      assertOpen(signal)
      const id = randomUUID()
      remember(id, { task, rubricId: rubric.id }, answer, result, selectedModel)
      return { id, task, answer, rubricId: rubric.id, ...result, judgeModel: selectedModel, elapsedMs: Math.max(0, clock() - started) }
    } },
    { method: 'POST', path: '/review/improve', bodyKeys: ['reviewId', 'modelId', 'maxRounds'], handle: async ({ body, signal }) => {
      assertOpen(signal)
      assertKeys(body, ['reviewId', 'modelId', 'maxRounds'])
      const reviewId = assertId(body.reviewId)
      const context = contexts.get(reviewId)
      if (!context) fail('LH_NOT_FOUND', 404)
      const requestedRounds = body.maxRounds ?? MAX_IMPROVEMENT_ROUNDS
      if (!Number.isSafeInteger(requestedRounds) || requestedRounds < 1) fail('LH_INVALID_INPUT', 400)
      const maxRounds = Math.min(requestedRounds, MAX_IMPROVEMENT_ROUNDS)
      let modelId = assertId(body.modelId ?? generateModel)
      requirePort(options.generate, 'generate')
      requirePort(options.judge, 'judge')
      if (improving.has(reviewId)) fail('LH_BUSY', 409)
      improving.add(reviewId)
      const rubric = getRubric(context.rubricId)
      const rounds = []
      let feedback = structuredClone(context.feedback), escalated = false, previousModel = modelId, finalResult
      try {
        for (let round = 1; round <= maxRounds; round++) {
          const generated = await callPort(options.generate, { task: context.task, feedback, modelId }, signal, 'generate')
          if (!isRecord(generated) || typeof generated.answer !== 'string' || !generated.answer.trim() || generated.answer.length > MAX_TEXT_CHARS) fail('LH_OPERATION_FAILED', 502, { reason: 'INVALID_GENERATED_ANSWER', stage: 'generate' })
          if (previousModel !== modelId && modelId === ESCALATION_REVIEW_MODEL) escalated = true
          previousModel = modelId
          finalResult = await judgeAnswer({ task: context.task, answer: generated.answer, rubric, modelId, signal })
          assertOpen(signal)
          rounds.push({ round, answer: generated.answer, score: finalResult.score, verdict: finalResult.verdict })
          if (finalResult.verdict === 'pass' || round === maxRounds) break
          feedback = { answer: generated.answer, score: finalResult.score, verdict: finalResult.verdict,
            criteria: structuredClone(finalResult.criteria), issues: structuredClone(finalResult.issues) }
          modelId = ESCALATION_REVIEW_MODEL
        }
        const final = { answer: rounds.at(-1).answer, score: finalResult.score, verdict: finalResult.verdict }
        remember(reviewId, context, final.answer, finalResult, modelId, escalated)
        return { reviewId, rounds, final, escalated, modelId }
      } finally { improving.delete(reviewId) }
    } },
    { method: 'GET', path: '/review/history', handle: () => {
      assertOpen()
      const entries = []
      let bytes = Buffer.byteLength('{"entries":[]}')
      for (const entry of [...history.values()].reverse()) {
        const size = Buffer.byteLength(JSON.stringify(entry)) + (entries.length ? 1 : 0)
        if (bytes + size > 240 * 1024) break
        entries.push(structuredClone(entry))
        bytes += size
      }
      return { entries }
    } },
  ]

  return { id: 'review', routes, engines: [], capabilities: ['review.judge', 'review.escalate'].map(id => ({ id, state: 'experimental', evidence: { level: 'TESTED' } })),
    snapshot: () => ({ closed, ready: typeof options.judge === 'function', improvementReady: typeof options.judge === 'function' && typeof options.generate === 'function',
      judgeModel, generateModel, escalationModel: ESCALATION_REVIEW_MODEL, thresholds: { ...thresholds }, historyCount: history.size }),
    close() { if (closed) return; closed = true; shutdown.abort(); history.clear(); contexts.clear(); improving.clear() },
  }
}
