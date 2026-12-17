import { publicJson, LocalHubError } from '../contracts.mjs'
const nonnegative = n => n === null || typeof n === 'number' && Number.isFinite(n) && n >= 0

/** Semantic guards complement result.schema.json. Unknowns are null. */
export function validateTrial(trial) {
  if (trial.schemaVersion !== 1 || !['NOT_RUN', 'ok', 'unsupported', 'error', 'cancelled'].includes(trial.status)
    || !trial.engine?.id || !Array.isArray(trial.model?.files) || ![1, 2, 4].includes(trial.workload?.concurrency)) throw new LocalHubError('LH_INVALID_INPUT')
  for (const group of [trial.timingMs, trial.rates]) if (!group || Object.values(group).some(n => !nonnegative(n))) throw new LocalHubError('LH_INVALID_INPUT')
  for (const f of trial.model.files) if (!/^[a-f0-9]{64}$/.test(f.sha256 ?? '')) throw new LocalHubError('LH_INVALID_INPUT')
  for (const n of ['inputTokens', 'outputTokens', 'reasoningTokens']) if (!nonnegative(trial.workload[n])) throw new LocalHubError('LH_INVALID_INPUT')
  const a = trial.engine.argvRedacted ?? []
  if (a.some((arg, i) => /^(?:--api-key|--api-key-file)$/.test(arg) && a[i + 1] !== '<redacted>')) throw new LocalHubError('LH_PUBLIC_DATA_UNSAFE')
  if (trial.timingMs.ttft !== null && trial.timingMs.total !== null && trial.timingMs.ttft > trial.timingMs.total) throw new LocalHubError('LH_INVALID_INPUT')
  return publicJson(trial, { maxBytes: 512 * 1024 })
}
export function encodeTrials(trials) { return trials.map(t => JSON.stringify(validateTrial(t))).join('\n') + '\n' }
