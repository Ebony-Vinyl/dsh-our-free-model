import { useCallback, useEffect, useRef, useState } from 'react'
import { useHub } from './state'
import { hubFailure, hubRequest } from './api'
import type { GuardDecideRequest, GuardDecideResult, GuardDecision, GuardPolicy, GuardStage, ResearchJob, ResearchPlan, ResearchReportSummary, RetrievalAnswer, RetrievalDocument, RetrievalSearchHit, ReviewHistoryEntry, ReviewImprovement, ReviewResult, RouterHistoryEntry, RouterPlan, RouterPlanInput, RouterResult, StructuredModel, StructuredPrediction, StructuredValidation, VisionComparison, VisionDescription, VisionExtraction, VisionImage } from './capability-types'

export const capabilityApi = {
  router: {
    history: (signal: AbortSignal) => hubRequest<{ entries: RouterHistoryEntry[] }>('/router/history', undefined, signal, 30000, 'GET'),
    plan: (body: RouterPlanInput, signal: AbortSignal) => hubRequest<RouterPlan>('/router/plan', body, signal),
    execute: (planId: string, signal: AbortSignal) => hubRequest<RouterResult>('/router/execute', { planId }, signal),
  },
  review: {
    history: (signal: AbortSignal) => hubRequest<{ entries: ReviewHistoryEntry[] }>('/review/history', undefined, signal, 30000, 'GET'),
    run: (body: { task: string; answer: string; rubricId: string }, signal: AbortSignal) => hubRequest<ReviewResult>('/review/run', body, signal, 90000),
    improve: (reviewId: string, signal: AbortSignal) => hubRequest<ReviewImprovement>('/review/improve', { reviewId, maxRounds: 3 }, signal, 180000),
  },
  research: {
    reports: (signal: AbortSignal) => hubRequest<{ reports: ResearchReportSummary[] }>('/research/reports', undefined, signal, 30000, 'GET'),
    plan: (question: string, signal: AbortSignal) => hubRequest<ResearchPlan>('/research/plan', { question, maxSources: 6 }, signal),
    run: (planId: string, signal: AbortSignal) => hubRequest<{ job: ResearchJob }>('/research/run', { planId }, signal),
  },
  vision: {
    describe: (body: VisionImage & { prompt?: string }, signal: AbortSignal) => hubRequest<VisionDescription>('/vision/describe', body, signal),
    extract: (body: VisionImage & { schema: string[] }, signal: AbortSignal) => hubRequest<VisionExtraction>('/vision/extract', body, signal),
    compare: (body: { images: VisionImage[]; question: string }, signal: AbortSignal) => hubRequest<VisionComparison>('/vision/compare', body, signal),
  },
  guard: {
    decide: (body: GuardDecideRequest, signal: AbortSignal) => hubRequest<GuardDecideResult>('/guard/decide', body, signal, 60000),
    updatePolicy: (id: string, rules: GuardPolicy['rules'], signal: AbortSignal) => hubRequest<{ policy: GuardPolicy }>(`/guard/policies/${encodeURIComponent(id)}`, { rules }, signal, 30000, 'PUT'),
    pipeline: (body: { text: string; stage: GuardStage; policyId?: string; fastScreen?: boolean }, signal: AbortSignal) =>
      hubRequest<GuardDecision>('/guard/pipeline', body, signal, 60000),
  },
  retrieval: {
    documents: (signal: AbortSignal, cursor = '0', limit = 100) => hubRequest<{ documents: RetrievalDocument[]; total: number; nextCursor: string | null }>(`/rag/documents?limit=${limit}&cursor=${encodeURIComponent(cursor)}`, undefined, signal, 30000, 'GET'),
    addDocument: (body: { id?: string; title?: string; sourceUri?: string; text: string; metadata?: Record<string, unknown> }, signal: AbortSignal) =>
      hubRequest<{ document: RetrievalDocument; chunks: unknown[]; totalChunks?: number; truncated?: boolean }>('/rag/documents', body, signal, 90000),
    deleteDocument: (id: string, signal: AbortSignal) => hubRequest<{ deleted: boolean }>(`/rag/documents/${encodeURIComponent(id)}`, {}, signal, 30000, 'DELETE'),
    search: (body: { query: string; topK: number; vectorWeight?: 0 }, signal: AbortSignal) => hubRequest<{ results: RetrievalSearchHit[]; truncated?: boolean }>('/rag/search', body, signal, 60000),
    answer: (body: { query: string; topK: number; model?: string }, signal: AbortSignal) => hubRequest<RetrievalAnswer>('/rag/answer', body, signal, 90000),
  },
  structured: {
    models: (signal: AbortSignal) => hubRequest<{ models: StructuredModel[] }>('/structured/models', undefined, signal, 30000, 'GET'),
    validate: (body: Record<string, unknown>, signal: AbortSignal) => hubRequest<StructuredValidation>('/structured/validate', body, signal),
    predict: (body: Record<string, unknown>, signal: AbortSignal) => hubRequest<StructuredPrediction>('/structured/predict', body, signal, 90000),
  },
}

// These operations do not dispatch a model request. Keep them usable even
// when the EAC host port is locked; new operations default to locked.
const localActions = new Set(['delete-document', 'save-policy', 'validate', 'keyword-search'])

export function useCapabilityAction(failure: (reason: unknown) => string = hubFailure) {
  const { status } = useHub()
  // A fresh login does not make the paused transport usable. Local operations
  // remain available without polling account state.
  const locked = true
  const retrieval = status?.modules.find(row => row.id === 'retrieval')?.state as { vectorEnabled?: boolean } | undefined
  const router = status?.modules.find(row => row.id === 'router')?.state as { classifier?: string } | undefined
  const blockIndex = locked && retrieval?.vectorEnabled !== false
  const blockPlan = locked && router?.classifier !== 'local-heuristic'
  const [busy, setBusy] = useState(''), [error, setError] = useState('')
  const owner = useRef<AbortController | null>(null)
  useEffect(() => () => { owner.current?.abort(); owner.current = null }, [])
  const run = useCallback(async <Value,>(name: string, request: (signal: AbortSignal) => Promise<Value>, apply: (value: Value) => void) => {
    if (owner.current) return
    if (name === 'add-document' ? blockIndex : name === 'route-plan' ? blockPlan : locked && !localActions.has(name)) return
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
  }, [failure, locked, blockIndex, blockPlan])
  return { busy, error, run, locked, blockIndex, blockPlan, clearError: () => setError('') }
}
