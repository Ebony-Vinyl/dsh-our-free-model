import type { Capability, Evidence, Job } from './types'

export function realEvidence(value?: Evidence | null): boolean {
  return value?.level === 'VERIFIED-REAL' && typeof value.ref === 'string' && value.ref.length > 0
    && !/^(?:[a-z]+:|[\\/])|(?:^|[\\/])\.\.(?:[\\/]|$)/i.test(value.ref)
    && typeof value.at === 'string' && Number.isFinite(Date.parse(value.at))
}
export function capabilityState(capability?: Capability): 'hidden' | 'experimental' | 'available' {
  if (!capability || capability.state === 'hidden') return 'hidden'
  return capability.state === 'available' && realEvidence(capability.evidence) ? 'available' : 'experimental'
}
export function capabilityUsable(capability?: Capability): boolean {
  return capabilityState(capability) !== 'hidden'
}
export const terminal = (job: Job) => ['succeeded', 'failed', 'cancelled'].includes(job.state)
export function progressFraction(progress: Job['progress']): number | undefined {
  return progress && progress.total !== null && progress.total > 0 && Number.isFinite(progress.done) && Number.isFinite(progress.total)
    ? Math.min(1, Math.max(0, progress.done / progress.total)) : undefined
}
export function mergeJob(rows: Job[], job: Job): Job[] {
  const previous = rows.find(row => row.id === job.id)
  if (previous && (Date.parse(previous.updatedAt) > Date.parse(job.updatedAt) || (terminal(previous) && !terminal(job)))) return rows
  return [job, ...rows.filter(row => row.id !== job.id)].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 100)
}
