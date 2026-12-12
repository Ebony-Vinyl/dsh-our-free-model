import type { Job } from './types'

export type RouterTier = 'cheap' | 'balanced' | 'strong'
export type RouterProfile = { id: string; name: string; description: string; defaultTier: RouterTier; tiers: { tier: RouterTier; modelId: string; description: string; estimatedCostPer1k: number; estimatedLatencyMs: number }[] }
export type RouterPlanInput = { prompt: string; tierHint?: RouterTier; budget?: number }
export type RouterPlan = { planId: string; prompt: string; intent: string; difficulty: { score: number; band: 'easy' | 'moderate' | 'hard' | 'expert'; reasons: string[] }; tier: RouterTier; modelId: string; candidates: { modelId: string; tier: RouterTier; score: number; reason: string; reasonCode?: 'selected' | 'alternative' }[]; estimatedCost: number; estimatedLatencyMs: number; explanation: string; reasons?: { code: string; values: Record<string, string | number> }[] }
export type ModelUsage = Record<string, unknown> | null
export type RouterResult = { planId: string; modelId: string; answer: string; usage: ModelUsage; elapsedMs: number }
export type ReviewVerdict = 'pass' | 'revise' | 'fail'
export type ReviewRubric = { id: string; name: string; description: string; criteria: { id: string; label: string; weight: number; guidance: string }[] }
export type ReviewResult = { id: string; task: string; answer: string; rubricId: string; score: number; verdict: ReviewVerdict; criteria: { id: string; label: string; weight: number; score: number; reason: string }[]; issues: { severity: string; message: string; hint: string }[]; judgeModel: string; elapsedMs: number }
export type ReviewRound = { round: number; answer: string; score: number; verdict: ReviewVerdict }
export type ReviewImprovement = { reviewId: string; rounds: ReviewRound[]; final: { answer: string; score: number; verdict: ReviewVerdict }; escalated: boolean; modelId: string }
export type ResearchSource = { url: string; title: string; host: string }
export type ResearchPlan = { planId: string; question: string; subqueries: { id: string; query: string; rationale: string }[]; sources: ResearchSource[] }
export type ResearchReport = { id: string; question: string; summary: string; sections: { heading: string; body: string; citations: number[] }[]; citations: { id: string; index: number; url: string; title: string; host: string; excerpt: string }[]; sources: ResearchSource[]; model: string; createdAt: string }
export type ResearchJob = Job
export type VisionImage = { imageBase64: string; mime: 'image/png' | 'image/jpeg' | 'image/webp' }
export type VisionDescription = { description: string; model: string; elapsedMs: number; usage: ModelUsage }
export type VisionExtraction = { fields: { name: string; value: unknown; confidence: number }[]; raw: unknown; model: string }
export type VisionComparison = { answer: string; differences: { region: string; description: string }[]; model: string }
export type GuardStage = 'input' | 'output'
export type GuardAction = 'allow' | 'block' | 'redact' | 'review'
export type GuardPolicy = { id: string; rules: { category: string; action: GuardAction; threshold: number }[] }
export type GuardDecision = { allowed: boolean; action: GuardAction; categories: string[]; scores: Record<string, number>;
  policyId: string; model: string; requestId: string;
  fastScreen: { used: boolean; latencyMs: number | null; model: string | null }; escalated: boolean;
  audit: { at: string; stage: GuardStage; decision: GuardAction } }
export type GuardAudit = { entries: { at: string; requestId: string; stage: GuardStage; action: GuardAction;
  categories: string[]; policyId: string; model: string }[]; total: number }
export type GuardDecideRequest = { input: string; options: string[]; threshold?: number; fallback?: string }
export type GuardDecideResult = { decision: string | null; confidence: number; confidenceKind: 'model-reported';
  threshold: number; reason: string; fallbackUsed: boolean; model: string }
export type RetrievalCitation = { chunkId: string; documentId: string; title: string; sourceUri: string | null;
  charStart: number; charEnd: number; pageStart: number | null; pageEnd: number | null }
export type RetrievalDocument = { id: string; title: string; sourceUri: string | null; metadata: Record<string, unknown>;
  bytes: number; charLength: number; contentHash: string; chunkCount: number; createdAt: string; updatedAt: string }
export type RetrievalSearchHit = { chunkId: string; documentId: string; title: string; text: string; score: number;
  keywordScore: number; vectorScore: number | null; citation: RetrievalCitation }
export type RetrievalAnswer = { answer: string; citations: RetrievalCitation[]; usedChunks: number }
export type StructuredModel = { id: string; tasks: string[]; verified: false }
export type StructuredValidationError = { path: string; code: string; message: string }
export type StructuredValidation = { valid: boolean; errors: StructuredValidationError[]; normalized: Record<string, unknown> | null }
export type StructuredPrediction = { rows: Record<string, unknown>[]; warnings: string[]; modelInfo: { id: string; task: string; verified: false } }
export type RouterHistoryEntry = { id: string; at: string; prompt: string; intent: string;
  difficulty: { score: number; band: 'easy' | 'moderate' | 'hard' | 'expert'; reasons: string[] };
  tier: RouterTier; modelId: string; outcome: string; reviewScore: number | null }
export type ReviewHistoryEntry = { id: string; at: string; task: string; answer: string; rubricId: string;
  score: number; verdict: ReviewVerdict; judgeModel: string; escalated: boolean }
export type ResearchReportSummary = { id: string; question: string; createdAt: string; status: string; sourceCount: number; citationCount: number }
