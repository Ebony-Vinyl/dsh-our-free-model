/**
 * Release a fetch response that the caller is about to abandon. A reader in
 * progress owns its stream. Do not wait for a transport (or the other branch
 * of a tee) to finish cancelling before returning the original result.
 */
export function discardResponseBody(response) {
  try {
    const body = response?.body
    if (!body || body.locked || response.bodyUsed) return
    void Promise.resolve(body.cancel()).catch(() => {})
  } catch { /* A closed/custom stream must not replace the original error. */ }
}
