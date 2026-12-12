import { GEMINI_ALTERNATE_MODEL_IDS, geminiCanonicalModelId } from './gemini.js'

export const GEMINI_FALLBACK_MODEL_IDS = GEMINI_ALTERNATE_MODEL_IDS
export const GEMINI_MODEL_CHAIN_ENV = 'DSH_GEMINI_MODEL_CHAIN'
export const GEMINI_MODEL_COOLDOWN_MS = 45_000

export function isModelUnavailable(status: number, text: string): boolean {
  if (status === 404) return false
  if (status === 429 || status === 503) return true
  const lower = text.toLowerCase()
  return lower.includes('no capacity available') || lower.includes('resource_exhausted')
}

export class GeminiModelHealth {
  private readonly until = new Map<string, number>()

  constructor(private readonly cooldownMs: number = GEMINI_MODEL_COOLDOWN_MS) {}

  penalise(id: string, now: number = Date.now()): void {
    this.until.set(id, now + this.cooldownMs)
  }

  clear(id: string): void {
    this.until.delete(id)
  }

  isCoolingDown(id: string, now: number = Date.now()): boolean {
    const at = this.until.get(id)
    if (at === undefined) return false
    if (now >= at) {
      this.until.delete(id)
      return false
    }
    return true
  }

  cooling(): readonly string[] {
    const now = Date.now()
    return [...this.until.entries()].filter(([, at]) => at > now).map(([id]) => id)
  }
}

export const geminiModelHealth = new GeminiModelHealth()

export function buildModelChain(
  preferred: string,
  health: GeminiModelHealth = geminiModelHealth,
  extra: readonly string[] = [],
): string[] {
  const override = process.env[GEMINI_MODEL_CHAIN_ENV]
  const chain = override !== undefined && override.trim() !== ''
    ? override.split(',').map(id => id.trim()).filter(id => id !== '')
    : [...GEMINI_FALLBACK_MODEL_IDS]
  const ordered = [...new Set([preferred, ...chain, ...extra].map(geminiCanonicalModelId).filter(id => id !== ''))]
  return [
    ...ordered.filter(id => !health.isCoolingDown(id)),
    ...ordered.filter(id => health.isCoolingDown(id)),
  ]
}
