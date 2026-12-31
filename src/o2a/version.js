/** Wire contract constants for the free lane. See SYNC.md for the replacement status.
 * @module src/o2a/version.js
 */

/**
 * The released client whose wire contract this lane follows.
 *
 * The asset snapshot also supplies the fallback if the version lookup fails.
 */
export const V2_CLIENT_VERSION = '2.2.3'
export const CLIENT_UA = `opencode/latest/${V2_CLIENT_VERSION}/cli`
export const V2_COMPLETION_LIMIT = 32000
export const ANONYMOUS_CREDENTIAL = 'public'

let nextVersionCheck = 0
let cliAgent = CLIENT_UA
export function currentCliAgent(fetcher = fetch, now = Date.now()) {
  if (!fetcher || process.env.OFM_OFFLINE === '1') return cliAgent
  if (now >= nextVersionCheck) {
    nextVersionCheck = now + 6 * 3600000
    void (async () => {
      const response = await fetcher('https://opencode.ai/update/api/latest/cli/npm', {
        signal: AbortSignal.timeout(1500), redirect: 'error',
      })
      if (!response.ok) return
      const value = await response.json()
      const version = value?.version ?? value?.latest ?? value
      if (typeof version === 'string' && /^(?:0|[1-9]\d{0,4})(?:\.(?:0|[1-9]\d{0,4})){2}$/.test(version)) {
        cliAgent = 'opencode/latest/' + version + '/cli'
      }
    })().catch(() => {})
  }
  return cliAgent
}
