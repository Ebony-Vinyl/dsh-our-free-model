const text = value => typeof value === 'string' && value.trim() !== '' ? value : undefined
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : 0
const list = value => Array.isArray(value) ? value : []

/**
 * Public channel directory rows. Accounts and auth method details stay in the
 * native host; the shell only needs counts and enough identity to open the
 * existing native account page.
 */
export function publicChannelRows(value) {
  const channels = list(value?.channels)
  return channels.flatMap(channel => {
    const packageId = text(channel?.packageId)
    const providerId = text(channel?.providerId)
    if (!packageId || !providerId) return []
    const accounts = list(channel.accounts)
    const authMethods = list(channel.authMethods)
    const actions = list(channel.actions)
    const state = ['ready', 'pending', 'disabled'].includes(channel.state) ? channel.state : 'pending'
    return [{
      packageId,
      providerId,
      id: `${packageId}/${providerId}`,
      name: text(channel.name) ?? providerId,
      kind: text(channel.kind) ?? 'provider',
      state,
      accounts: {
        total: count(accounts.length),
        enabled: count(accounts.filter(row => row?.enabled === true).length),
        ready: count(accounts.filter(row => row?.enabled === true && row?.state === 'ready').length),
        expired: count(accounts.filter(row => row?.state === 'expired').length),
        error: count(accounts.filter(row => row?.state === 'error' || row?.state === 'failed').length),
      },
      auth: {
        methods: count(authMethods.length),
        kinds: [...new Set(authMethods.map(row => text(row?.kind) ?? text(row?.type)).filter(Boolean))].sort(),
      },
      actions: count(actions.length),
      source: channel.source && typeof channel.source === 'object' ? {
        version: text(channel.source.version) ?? null,
        source: text(channel.source.source) ?? null,
        verifiedAt: text(channel.source.verifiedAt) ?? null,
        evidenceRef: text(channel.source.evidenceRef) ?? null,
      } : null,
    }]
  }).sort((left, right) => left.name.localeCompare(right.name) || left.id.localeCompare(right.id))
}

/**
 * Keep one bounded, replaceable view of the live native directory. A failed
 * read keeps the last complete view: the channel page must not empty itself
 * because a worker was restarting.
 */
export function startNativeChannelSnapshot(candidatePromise, { intervalMs = 60_000, logger = console } = {}) {
  let rows = []
  let candidate
  let pending
  let timer
  let closed = false
  let version = 0
  let candidateReady = Promise.resolve()
  const read = async () => {
    await candidateReady
    if (closed || !candidate) return rows
    if (pending) return pending
    const started = version
    pending = candidate.dispatch({ method: 'channels.list', params: {} }, { signal: AbortSignal.timeout(25_000) })
      .then(value => {
        if (!closed && started === version) rows = publicChannelRows(value)
        return rows
      })
      .catch(error => {
        logger.warn?.(`our-free-model: native channel directory unavailable (${error?.code ?? 'CHANNEL_DIRECTORY_FAILED'})`)
        return rows
      })
      .finally(() => { pending = undefined })
    return pending
  }
  candidateReady = Promise.resolve(candidatePromise)
  void candidateReady.then(value => {
    if (closed) return
    candidate = value
    return read().then(() => {
      if (closed) return
      timer = setInterval(() => { void read() }, Math.max(15_000, intervalMs))
      timer.unref?.()
    })
  }).catch(error => {
    logger.warn?.(`our-free-model: native channel snapshot not started (${error?.code ?? 'CANDIDATE_FAILED'})`)
  })
  return {
    list: () => rows,
    refresh() {
      version += 1
      // A manual refresh during an in-flight timed read must trigger another
      // read after it settles, not silently return the stale pending promise.
      return pending ? pending.then(() => read()) : read()
    },
    close() {
      closed = true
      version += 1
      clearInterval(timer)
    },
  }
}
