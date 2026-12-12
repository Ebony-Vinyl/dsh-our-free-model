import { fail, isRecord } from '../contracts.mjs'

const PROFESSIONAL_TERMS = [
  /\b(?:algorithm|complexity|recursion|distributed|cryptography|eigenvalue|integral|derivative|quantum|optimization|database|architecture)\b/gi,
  /算法|复杂度|递归|分布式|密码学|特征值|积分|微分|量子|优化|数据库|架构/gu,
]

export function estimatePromptTokens(prompt) {
  return (prompt.match(/[\p{L}\p{N}_]+/gu)?.filter(word => !/\p{Script=Han}/u.test(word)).length ?? 0)
    + Math.ceil((prompt.match(/\p{Script=Han}/gu)?.length ?? 0) / 2)
}

export function difficultyBand(score) {
  return score < 0.35 ? 'easy' : score <= 0.7 ? 'moderate' : score <= 0.9 ? 'hard' : 'expert'
}

export function classifyDifficultyLocally(prompt) {
  const tokens = estimatePromptTokens(prompt)
  let score = 0.12
  const reasons = [`LOCAL_HEURISTIC: approximately ${tokens} prompt tokens.`]
  if (tokens >= 300) { score += 0.48; reasons.push('Long prompt adds substantial context.') }
  else if (tokens >= 100) { score += 0.36; reasons.push('Extended prompt requires more context.') }
  else if (tokens >= 30) { score += 0.24; reasons.push('Medium-length prompt requires some context.') }
  if (/```|~~~/u.test(prompt)) { score += 0.64; reasons.push('Code block requires structured code understanding.') }
  const steps = prompt.match(/(?:^|\n)\s*(?:\d+[.)、]|[一二三四五六七八九十]+[、.])/gu)?.length ?? 0
  if (steps >= 2 || /\bstep[- ]by[- ]step\b|\bmulti[- ]step\b|\bfirst\b[\s\S]{0,1000}\b(?:then|next|finally)\b|(?:首先|第一步)[\s\S]{0,1000}(?:然后|其次|最后|第二步)|逐步(?:推导|分析|推理|证明|求解)|多步(?:推理|分析|求解)/iu.test(prompt)) {
    score += 0.64; reasons.push('Multiple dependent steps require sustained reasoning.')
  }
  const instructions = prompt.match(/\b(?:analy[sz]e|compare|explain|summari[sz]e|evaluate|design|implement|translate|rewrite)\b|分析|比较|对比|解释|总结|评估|设计|实现|翻译|改写/giu)?.length ?? 0
  if (instructions >= 2) { score += 0.16; reasons.push('Several instructions must be satisfied together.') }
  if (/\b(?:prove|derive|proof|reasoning|theorem)\b|证明|推导|推理|定理/iu.test(prompt)) {
    score += 0.18; reasons.push('Explicit derivation or proof adds reasoning difficulty.')
  }
  if (/[∑∫∂√∞≈≠≤≥∀∃]|\b\d+(?:\.\d+)?\s*[+*/^=]\s*\d|\\(?:frac|sum|int|sqrt)\b/u.test(prompt)) {
    score += 0.18; reasons.push('Mathematical notation adds symbolic reasoning.')
  }
  const professional = PROFESSIONAL_TERMS.reduce((count, pattern) => count + (prompt.match(pattern)?.length ?? 0), 0)
  if (professional) { score += Math.min(0.24, professional * 0.08); reasons.push('Professional terminology adds domain complexity.') }
  score = Number(Math.min(1, score).toFixed(2))
  return { score, band: difficultyBand(score), reasons }
}

export function validateDifficulty(value) {
  if (!isRecord(value) || !Number.isFinite(value.score) || value.score < 0 || value.score > 1
    || !['easy', 'moderate', 'hard', 'expert'].includes(value.band)
    || !Array.isArray(value.reasons) || !value.reasons.length || value.reasons.length > 8
    || value.reasons.some(reason => typeof reason !== 'string' || !reason.trim() || reason.length > 240)
    || (value.score > 0.7) !== ['hard', 'expert'].includes(value.band)) fail('LH_OPERATION_FAILED', 502, { reason: 'INVALID_DIFFICULTY_RESPONSE' })
  return { score: value.score, band: value.band, reasons: [...value.reasons] }
}

export function intentForPrompt(prompt) {
  if (/```|~~~|\b(?:code|debug|implement|function|program)\b|代码|编程|调试|实现/iu.test(prompt)) return 'coding'
  if (/\b(?:prove|derive|reasoning|theorem)\b|证明|推导|推理|定理/iu.test(prompt)) return 'reasoning'
  if (/\b(?:analy[sz]e|compare|evaluate)\b|分析|比较|对比|评估/iu.test(prompt)) return 'analysis'
  if (/\b(?:write|rewrite|translate|summari[sz]e)\b|写作|改写|翻译|总结/iu.test(prompt)) return 'writing'
  return 'question'
}
