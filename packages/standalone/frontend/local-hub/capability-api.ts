import { useCallback, useEffect, useRef, useState } from 'react'
import { hubFailure, hubRequest } from './api'
import type { ResearchJob, ResearchPlan, ReviewImprovement, ReviewResult, RouterPlan, RouterPlanInput, RouterResult, VisionComparison, VisionDescription, VisionExtraction, VisionImage } from './capability-types'
import type { GuardDecision, GuardStage } from './capability-types'

export const capabilityApi = {
  router: {
    plan: (body: RouterPlanInput, signal: AbortSignal) => hubRequest<RouterPlan>('/router/plan', body, signal),
    execute: (planId: string, signal: AbortSignal) => hubRequest<RouterResult>('/router/execute', { planId }, signal),
  },
  review: {
    run: (body: { task: string; answer: string; rubricId: string }, signal: AbortSignal) => hubRequest<ReviewResult>('/review/run', body, signal, 90000),
    improve: (reviewId: string, signal: AbortSignal) => hubRequest<ReviewImprovement>('/review/improve', { reviewId, maxRounds: 3 }, signal, 180000),
  },
  research: {
    plan: (question: string, signal: AbortSignal) => hubRequest<ResearchPlan>('/research/plan', { question, maxSources: 6 }, signal),
    run: (planId: string, signal: AbortSignal) => hubRequest<{ job: ResearchJob }>('/research/run', { planId }, signal),
  },
  vision: {
    describe: (body: VisionImage & { prompt?: string }, signal: AbortSignal) => hubRequest<VisionDescription>('/vision/describe', body, signal),
    extract: (body: VisionImage & { schema: string[] }, signal: AbortSignal) => hubRequest<VisionExtraction>('/vision/extract', body, signal),
    compare: (body: { images: VisionImage[]; question: string }, signal: AbortSignal) => hubRequest<VisionComparison>('/vision/compare', body, signal),
  },
  guard: {
    pipeline: (body: { text: string; stage: GuardStage; policyId?: string; fastScreen?: boolean }, signal: AbortSignal) =>
      hubRequest<GuardDecision>('/guard/pipeline', body, signal, 60000),
  },
}

export function useCapabilityAction(failure: (reason: unknown) => string = hubFailure) {
  const [busy, setBusy] = useState(''), [error, setError] = useState('')
  const owner = useRef<AbortController | null>(null)
  useEffect(() => () => { owner.current?.abort(); owner.current = null }, [])
  const run = useCallback(async <Value,>(name: string, request: (signal: AbortSignal) => Promise<Value>, apply: (value: Value) => void) => {
    if (owner.current) return
    const controller = new AbortController(); owner.current = controller
    setBusy(name); setError('')
    try {
      const result = await request(controller.signal)
      if (!controller.signal.aborted) apply(result)
    } catch (reason) {
      if (!controller.signal.aborted) setError(failure(reason))
    } finally {
      if (owner.current === controller) { owner.current = null; setBusy('') }
    }
  }, [failure])
  return { busy, error, run, clearError: () => setError('') }
}
