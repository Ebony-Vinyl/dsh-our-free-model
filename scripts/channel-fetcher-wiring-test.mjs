/**
 * Every channel must egress through the channel fetcher — issue #910 (B).
 *
 * The plugin has one egress layer (`createChannelFetch`: plugin outlet → env
 * proxy → Windows manual proxy → direct). Each channel had to be wired into it
 * explicitly and *eight* were missed: only cline and gemini got the injected
 * fetcher, while qoder, qodercn, trae, lobsterai, loomy, raccoon, minimax and
 * zcode silently fell back to the global `fetch`. On a machine that needs a
 * proxy that surfaced as `<provider>: transport error: fetch failed` with no
 * hint that the plugin's own egress configuration had been bypassed. qoder was
 * simply the one that got reported first (#910 listed only it, qodercn and
 * trae); the defect is the same in the other five.
 *
 * Both the adapter and its Auth service are checked: the adapter carries the
 * inference call, the Auth service carries login/refresh, and fixing only one
 * leaves the other on the bare global.
 *
 * The assertion is behavioural rather than structural — the injected function is
 * *invoked* with a foreign URL and the outlet has to observe it. Comparing
 * function identity would pass for any wrapper that never routes.
 */

/** @param {object} deps */
export async function verifyChannelFetcherWiring({ ctx, adapters, outletState }) {
  const PROVIDERS = [
    'lobsterai', 'qoder', 'qodercn', 'trae', 'cline', 'loomy', 'raccoon', 'minimax', 'gemini', 'zcode',
  ]
  const originalFetch = globalThis.fetch
  const probe = 'https://channel-fetcher-wiring.invalid/probe'
  let bareFetchCalls = 0
  outletState.active = true
  outletState.requests.length = 0
  outletState.respond = async () => new Response('{}', { headers: { 'content-type': 'application/json' } })
  // Any channel still on the bare global lands here instead of the outlet.
  globalThis.fetch = async input => {
    bareFetchCalls++
    throw new Error(`channel egress must not use the bare global fetch: ${String(input)}`)
  }
  try {
    /** @type {Array<[string, () => typeof fetch]>} */
    const targets = []
    for (const provider of PROVIDERS) {
      const adapter = adapters.get(provider)
      if (adapter === undefined) throw new Error(`${provider}: adapter is not registered`)
      targets.push([`${provider} adapter`, () => adapter.options?.fetchImpl])
      const service = ctx[`${provider}Auth`]
      if (service === undefined) throw new Error(`${provider}: auth service is not mounted`)
      // `trae` / `lobsterai` / `loomy` / `raccoon` spell it `fetcher`; the rest
      // use `fetchImpl`. Both are the same seam. Some services (e.g. Zcode)
      // keep options in a private parameter property rather than a public
      // `options` field, so fall back to the instance field itself, and to a
      // getter worth calling when neither is exposed.
      targets.push([`${provider} auth`, () => service.options?.fetcher ?? service.options?.fetchImpl
        ?? service.fetchImpl])
    }
    for (const [label, read] of targets) {
      const fetcher = read()
      if (typeof fetcher !== 'function') throw new Error(`${label}: no channel fetcher was injected`)
      outletState.requests.length = 0
      await fetcher(probe, { method: 'GET' })
      if (!outletState.requests.includes(probe)) {
        throw new Error(`${label}: the injected fetcher did not route through the egress layer`)
      }
    }
    if (bareFetchCalls !== 0) throw new Error(`bare global fetch was used ${bareFetchCalls} time(s)`)
    console.log(`ok  ${PROVIDERS.length} 个渠道的处理与认证都经统一出网层，裸 fetch 零调用（issue #910 B）`)
  } finally {
    outletState.active = false
    outletState.respond = undefined
    outletState.requests.length = 0
    globalThis.fetch = originalFetch
  }
}
