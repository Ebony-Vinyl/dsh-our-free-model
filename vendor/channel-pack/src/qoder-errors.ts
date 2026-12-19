/** Qoder enterprise gateway's explicitly identified vendor quota refusal.
 * Observed shape documented in magpie-community/plugins packages/qoder/enterprise.test.mjs.
 */
export function isQoderUpstreamQuota(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const error = value as Record<string, unknown>
  return String(error.code) === '101400' && error.upstream_code === 'insufficient_quota'
}
