/**
 * Deterministic account selection for the native product-models router.
 *
 * The router reads account rows from the native host once, hands them here with
 * the policy it wants, and gets back the rows ranked for its attempt loop, the
 * rows it must not use with the reason, and the state to feed the next call.
 * Selection never reads a clock, a credential, the network or the filesystem:
 * `now` and `stickyKey` are inputs, so a fixture reproduces a decision exactly.
 *
 * Policies (see `POLICIES`):
 * - `smart`  — the highest `priority` tier only, then smooth weighted round-robin.
 * - `order`  — `order` ascending, `priority` descending as the tie-break.
 * - `rotate` — plain round-robin over the eligible order, resuming after `state.last`.
 * - `usage`  — fewest `usageCalls` first, then the most remaining quota.
 * - `pace`   — most `quotaRemainingPercent` first, then the fewest `usageCalls`.
 * - `weight` — smooth weighted round-robin over the eligible order.
 *
 * Sticky sessions: pass `stickyKey` and keep `state`. While the bound account
 * stays eligible the session keeps it, and a session never inherits another
 * session's binding. A sticky hit leaves `state.last` and `state.weights` alone,
 * so long-lived sessions cannot starve the rotation.
 *
 * `state` is plain data and safe to JSON round-trip: `weights` holds the smooth
 * round-robin current values for the rows the last weighted pick saw, `last` is
 * the most recent fresh pick and doubles as the rotation cursor, and `sticky`
 * maps session keys to account keys newest-last, capped at `STICKY_LIMIT`.
 * Rows are de-duplicated by `accountKeyOf` before any check, so the first row for
 * a key wins and later copies are reported as `duplicate` skips.
 *
 * `candidates` is ranked by the policy's preference order. `selected` names the
 * row this call chose; it is `candidates[0]` for every policy except `weight` and
 * `smart`, where smooth weighted round-robin may choose a later row (see
 * `selectedIndex`).
 *
 * Every check applies to every row, including the only row in a pool: a lone
 * account that is disabled, cooling down or out of quota still yields
 * `selected: null` with a skip reason.
 *
 * @module src/route/account-selector.mjs
 */
export const POLICIES = Object.freeze(['smart', 'order', 'rotate', 'usage', 'pace', 'weight'])
export const DEFAULT_POLICY = 'smart'

export const SELECTION_REASON = Object.freeze({
  SELECTED: 'selected',
  NO_ACCOUNTS: 'no-accounts',
  ALL_SKIPPED: 'all-skipped',
})

export const SKIP_REASON = Object.freeze({
  INVALID: 'invalid',
  DUPLICATE: 'duplicate',
  DISABLED: 'disabled',
  STATE: 'state',
  COOLDOWN: 'cooldown',
  EXHAUSTED: 'exhausted',
})

/** Sticky bindings kept per state; the oldest session is evicted first. */
export const STICKY_LIMIT = 256

const REF_FIELDS = Object.freeze(['packageId', 'providerId', 'accountId'])
const NO_ORDER = Number.MAX_SAFE_INTEGER

const compareText = (left, right) => (left < right ? -1 : left > right ? 1 : 0)

function scalarOf(value) {
  if (typeof value === 'string') return value
  if (Number.isFinite(value)) return String(value)
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  return ''
}

/**
 * One key per account, stable across JSON round-trips and key order.
 *
 * Native refs collapse to `packageId/providerId/accountId` (missing parts are
 * dropped). Anything else falls back to a sorted scalar dump. A key that comes
 * out empty means the row cannot be identified and is skipped as invalid.
 */
export function accountKeyOf(accountRef) {
  if (typeof accountRef === 'string') return accountRef.trim()
  if (accountRef === null || typeof accountRef !== 'object' || Array.isArray(accountRef)) return ''
  const parts = REF_FIELDS.map(field => accountRef[field]).filter(value => typeof value === 'string' && value !== '')
  if (parts.length > 0) return parts.join('/')
  return Object.keys(accountRef).sort().map(field => `${field}=${scalarOf(accountRef[field])}`).join('&')
}

/** Unknown and missing policy names fall back to `smart`. */
export function normalizePolicy(policy) {
  const name = typeof policy === 'string' ? policy.trim().toLowerCase() : ''
  return POLICIES.includes(name) ? name : DEFAULT_POLICY
}

// Declared weight; 0 opts a row out of weighting, and a pool where every row is 0
// is still rotated equally (see smoothPick).
const weightOf = value => (Number.isFinite(value) ? (value > 0 ? value : 0) : 1)
const usageOf = value => (Number.isFinite(value) && value > 0 ? value : 0)
const quotaRank = entry => (entry.quotaRemainingPercent === null ? -1 : entry.quotaRemainingPercent)
const orderRank = entry => (entry.order === null ? NO_ORDER : entry.order)

const byOrder = (left, right) =>
  orderRank(left) - orderRank(right) || right.priority - left.priority || compareText(left.key, right.key)

const byPriority = (left, right) =>
  right.priority - left.priority || orderRank(left) - orderRank(right) || compareText(left.key, right.key)

const byUsage = (left, right) =>
  left.usageCalls - right.usageCalls
  || quotaRank(right) - quotaRank(left)
  || right.priority - left.priority
  || orderRank(left) - orderRank(right)
  || compareText(left.key, right.key)

const byPace = (left, right) =>
  quotaRank(right) - quotaRank(left)
  || left.usageCalls - right.usageCalls
  || right.priority - left.priority
  || orderRank(left) - orderRank(right)
  || compareText(left.key, right.key)

function inspectAccount(account, seen, now) {
  if (account === null || typeof account !== 'object' || Array.isArray(account)) {
    return { skip: { key: '', accountRef: null, reason: SKIP_REASON.INVALID, detail: 'not-an-object' } }
  }
  const accountRef = account.accountRef
  const key = accountKeyOf(accountRef)
  if (key === '') {
    return { skip: { key: '', accountRef: accountRef ?? null, reason: SKIP_REASON.INVALID, detail: 'missing-account-ref' } }
  }
  if (seen.has(key)) return { skip: { key, accountRef, reason: SKIP_REASON.DUPLICATE } }
  seen.add(key)
  const entry = {
    key,
    accountRef,
    account,
    order: Number.isFinite(account.order) ? account.order : null,
    priority: Number.isFinite(account.priority) ? account.priority : 0,
    weight: weightOf(account.weight),
    usageCalls: usageOf(account.usageCalls),
    quotaRemainingPercent: Number.isFinite(account.quotaRemainingPercent) ? account.quotaRemainingPercent : null,
    cooldownUntil: Number.isFinite(account.cooldownUntil) ? account.cooldownUntil : 0,
  }
  if (account.enabled === false) return { skip: { key, accountRef, reason: SKIP_REASON.DISABLED } }
  const state = typeof account.state === 'string' && account.state !== '' ? account.state : 'ready'
  if (state !== 'ready') return { skip: { key, accountRef, reason: SKIP_REASON.STATE, state } }
  if (entry.cooldownUntil > now) {
    return { skip: { key, accountRef, reason: SKIP_REASON.COOLDOWN, cooldownUntil: entry.cooldownUntil, retryAfterMs: entry.cooldownUntil - now } }
  }
  if (entry.quotaRemainingPercent !== null && entry.quotaRemainingPercent <= 0) {
    return { skip: { key, accountRef, reason: SKIP_REASON.EXHAUSTED, quotaRemainingPercent: entry.quotaRemainingPercent } }
  }
  return { entry }
}

function rankCandidates(policy, entries) {
  const ranked = [...entries]
  if (policy === 'usage') return ranked.sort(byUsage)
  if (policy === 'pace') return ranked.sort(byPace)
  if (policy === 'smart') return ranked.sort(byPriority)
  return ranked.sort(byOrder)
}

function topTier(entries) {
  let priority = -Infinity
  for (const entry of entries) if (entry.priority > priority) priority = entry.priority
  return [...entries].sort(byOrder).filter(entry => entry.priority === priority)
}

/**
 * One step of nginx-style smooth weighted round-robin.
 *
 * Everyone grows by its weight, the largest current value wins on a strict `>`
 * so ties keep the earliest row in `entries`, and the winner pays the total back.
 * A pool where every weight is 0 rotates as if all weights were 1.
 */
function smoothPick(entries, previous) {
  const weights = entries.map(entry => entry.weight)
  const total = weights.reduce((sum, weight) => sum + weight, 0)
  const step = total > 0 ? weights : entries.map(() => 1)
  const denominator = total > 0 ? total : entries.length
  const current = entries.map((entry, index) => {
    const prior = Object.hasOwn(previous, entry.key) && Number.isFinite(previous[entry.key]) ? previous[entry.key] : 0
    return prior + step[index]
  })
  let best = 0
  for (let index = 1; index < current.length; index += 1) if (current[index] > current[best]) best = index
  current[best] -= denominator
  return {
    entry: entries[best],
    weights: Object.fromEntries(entries.map((entry, index) => [entry.key, current[index]])),
  }
}

function pickByPolicy({ policy, eligible, candidates, weights, last }) {
  if (policy === 'weight') return smoothPick([...eligible].sort(byOrder), weights)
  if (policy === 'smart') return smoothPick(topTier(eligible), weights)
  if (policy === 'rotate') {
    const ordered = [...eligible].sort(byOrder)
    const index = ordered.findIndex(entry => entry.key === last)
    return { entry: ordered[(index + 1) % ordered.length], weights: null }
  }
  return { entry: candidates[0], weights: null }
}

function pruneWeights(weights, entries) {
  const next = new Map()
  for (const entry of entries) {
    const value = Object.hasOwn(weights, entry.key) ? weights[entry.key] : undefined
    if (Number.isFinite(value)) next.set(entry.key, value)
  }
  return Object.fromEntries(next)
}

function normalizeState(state) {
  const source = state !== null && typeof state === 'object' && !Array.isArray(state) ? state : {}
  const weights = new Map()
  if (source.weights !== null && typeof source.weights === 'object' && !Array.isArray(source.weights)) {
    for (const [key, value] of Object.entries(source.weights)) if (Number.isFinite(value)) weights.set(key, value)
  }
  const sticky = new Map()
  if (source.sticky !== null && typeof source.sticky === 'object' && !Array.isArray(source.sticky)) {
    for (const [session, key] of Object.entries(source.sticky)) {
      if (typeof key === 'string' && key !== '') sticky.set(session, key)
    }
  }
  while (sticky.size > STICKY_LIMIT) sticky.delete(sticky.keys().next().value)
  return {
    weights: Object.fromEntries(weights),
    last: typeof source.last === 'string' && source.last !== '' ? source.last : null,
    sticky: Object.fromEntries(sticky),
  }
}

function bindSticky(sticky, session, key) {
  const entries = new Map(Object.entries(sticky))
  entries.set(session, key)
  while (entries.size > STICKY_LIMIT) entries.delete(entries.keys().next().value)
  return Object.fromEntries(entries)
}

function publicCandidate(entry) {
  return {
    key: entry.key,
    accountRef: entry.accountRef,
    account: entry.account,
    order: entry.order,
    priority: entry.priority,
    weight: entry.weight,
    usageCalls: entry.usageCalls,
    quotaRemainingPercent: entry.quotaRemainingPercent,
  }
}

/**
 * Rank the eligible accounts and pick the one this request should try first.
 *
 * @param {Array<object>} accounts rows with `accountRef`, `order`, `priority`,
 *   `weight`, `enabled`, `state`, `cooldownUntil`, `usageCalls` and
 *   `quotaRemainingPercent`; a non-array counts as no accounts.
 * @param {object} [options]
 * @param {string} [options.policy] one of `POLICIES`; unknown names mean `smart`.
 * @param {number} [options.now] epoch milliseconds for cooldown comparisons.
 *   The default 0 treats every positive `cooldownUntil` as an active cooldown.
 * @param {string} [options.stickyKey] session key for stickiness.
 * @param {object} [options.state] value returned by the previous call.
 * @returns {object} `{ policy, reason, selected, selectedKey, selectedIndex,
 *   selectedAccount, candidates, skipped, sticky, state }`.
 */
export function selectAccount(accounts, options = {}) {
  const settings = options !== null && typeof options === 'object' ? options : {}
  const policy = normalizePolicy(settings.policy)
  const now = Number.isFinite(settings.now) ? settings.now : 0
  const stickyKey = typeof settings.stickyKey === 'string' && settings.stickyKey !== '' ? settings.stickyKey : null
  const state = normalizeState(settings.state)
  const seen = new Set()
  const eligible = []
  const skipped = []
  for (const account of Array.isArray(accounts) ? accounts : []) {
    const inspected = inspectAccount(account, seen, now)
    if (inspected.skip) skipped.push(inspected.skip)
    else eligible.push(inspected.entry)
  }
  const candidates = rankCandidates(policy, eligible)
  let selected = null
  let weights = pruneWeights(state.weights, eligible)
  let last = state.last
  let sticky = Object.fromEntries(Object.entries(state.sticky))
  let hit = false
  if (candidates.length > 0) {
    const remembered = stickyKey === null ? undefined : candidates.find(entry => entry.key === state.sticky[stickyKey])
    if (remembered) {
      selected = remembered
      hit = true
    } else {
      const picked = pickByPolicy({ policy, eligible, candidates, weights, last })
      selected = picked.entry
      if (picked.weights !== null) weights = picked.weights
      last = selected.key
      if (stickyKey !== null) sticky = bindSticky(sticky, stickyKey, selected.key)
    }
  }
  return {
    policy,
    reason: selected !== null
      ? SELECTION_REASON.SELECTED
      : eligible.length === 0 && skipped.length === 0 ? SELECTION_REASON.NO_ACCOUNTS : SELECTION_REASON.ALL_SKIPPED,
    selected: selected === null ? null : selected.accountRef,
    selectedKey: selected === null ? null : selected.key,
    selectedIndex: selected === null ? -1 : candidates.indexOf(selected),
    selectedAccount: selected === null ? null : selected.account,
    candidates: candidates.map(publicCandidate),
    skipped,
    sticky: { key: stickyKey, hit },
    state: { weights, last, sticky },
  }
}
