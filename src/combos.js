/**
 * Combos: one model name that is really an ordered chain.
 *
 * The failure this exists for is not exotic. A quota wall, a region refusal, an
 * expired credential or a 5xx from one upstream all arrive as "your turn died",
 * even though three other lanes on this machine were idle and would have
 * answered. A combo turns that into a retry the user never sees: the chain is
 * walked in order, and the first candidate that produces output wins.
 *
 * A combo is a *virtual catalog entry*. It carries `channel: 'combo'` and a
 * `combo` list of real model ids, so the picker advertises it beside the real
 * models and the forward gateway dials it by name. `combo:` is the prefix, and
 * it is deliberately not a valid provider id — `parseProviderModelId` refuses
 * it, so an aggregate row can never be mistaken for a combo.
 *
 * Strategies:
 *
 * - `smart` ranks by observed health then reset time. `usage` and `pace`
 *   retain their metrics. All three defer cooling members and honour
 *   exhausted quota. Smart can also hold the first choice for several turns.
 * - `fallback` — always start at the head of the list. Predictable, and the
 *   right choice when the list is a quality ladder.
 * - `round-robin` — start at the next candidate each turn (sticky for
 *   `stickyLimit` consecutive turns), so a chain of equivalent models spreads
 *   its load. The rotation cursor lives in memory: a restart losing it costs
 *   nothing but a different starting point.
 *
 * Token capacities remain the intersection: a 1M head must not overrun a 128K
 * fallback. Vision is available when at least one member supports it, because
 * image turns filter explicit text-only candidates before dispatch. Advertising
 * that route is also necessary to stop the host projecting images away first.
 *
 * @module src/combos.js
 */

import { createHash } from 'node:crypto'
import { pausedEntry, pausedRouteIds } from './eac-compat.js'

export const COMBO_CHANNEL = 'combo'
export const COMBO_PREFIX = 'combo:'
export const COMBO_STRATEGIES = ['fallback', 'round-robin', 'smart', 'usage', 'pace', 'weight', 'fast']
export const COMBO_STAYS = ['off', 'turn', 'session', 'strict']

/** Rotation cursors, keyed by combo id. In-memory on purpose (see the header). */
const rotation = new Map()
const smartStarts = new Map()
const weightStates = new Map()
// Conversation affinity (`stays`): which member answered the latest turn of a
// session. Keys are `${comboId}\n${sessionId}`; entries expire after 30 min.
const sessionStays = new Map()
const SESSION_STAY_TTL_MS = 30 * 60_000
const SESSION_STAY_LIMIT = 2048

export function isComboEntry(entry) {
  return entry?.channel === COMBO_CHANNEL && Array.isArray(entry.combo)
}

/** `My Fast Chain` -> `combo:my-fast-chain`. */
export function comboId(name) {
  const normalized = String(name ?? '').trim().toLowerCase()
  if (normalized === '') return ''
  const slug = normalized
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
  // Non-Latin names still need a stable, URL-safe identity after a reload.
  const identity = slug && !/[^\x20-\x7e]/.test(normalized) ? slug
    : `${slug || 'u'}-${createHash('sha256').update(normalized).digest('hex').slice(0, 16)}`
  return `${COMBO_PREFIX}${identity}`
}

/**
 * Coerce the stored settings value into a list of well-formed combos.
 *
 * A stored combo is user input that survived a JSON file, so every field is
 * treated as untrusted: a non-array `models` becomes empty (and the combo is
 * then dropped, because a chain with no links is a model that cannot answer),
 * a non-string id is dropped, and an unknown strategy falls back to `fallback`
 * rather than being honoured as a typo.
 */
export function normalizeCombos(raw) {
  const rows = Array.isArray(raw) ? raw : []
  const reserved = new Set(rows.filter(row => typeof row?.id === 'string' && row.id.startsWith(COMBO_PREFIX)
    && Array.isArray(row.models) && row.models.some(value => String(value ?? '').trim() !== '' && String(value ?? '').trim() !== row.id))
    .map(row => row.id))
  const seen = new Set()
  const out = []
  for (const row of rows) {
    if (row === null || typeof row !== 'object') continue
    const explicit = typeof row.id === 'string' && row.id.startsWith(COMBO_PREFIX)
    let id = explicit ? row.id : comboId(row.name ?? row.id)
    if (id === '' || (explicit && seen.has(id))) continue
    if (!explicit && (seen.has(id) || reserved.has(id))) {
      const base = id
      const hash = createHash('sha256').update(String(row.name ?? row.id ?? '').trim().toLowerCase()).digest('hex').slice(0, 8)
      for (let collision = 0; seen.has(id) || reserved.has(id); collision++) {
        id = `${base}-${hash}${collision === 0 ? '' : `-${collision + 1}`}`
      }
    }
    const models = [...new Set((Array.isArray(row.models) ? row.models : [])
      .map(value => String(value ?? '').trim())
      .filter(value => value !== '' && value !== id))]
    if (models.length === 0) continue
    seen.add(id)
    const weights = row.weights && typeof row.weights === 'object' && !Array.isArray(row.weights)
      ? Object.fromEntries(Object.entries(row.weights).flatMap(([member, value]) => {
        const weight = Number(value)
        return models.includes(member) && Number.isFinite(weight) && weight >= 0 && weight <= 1000 ? [[member, weight]] : []
      }))
      : {}
    out.push({
      id,
      name: String(row.name ?? '').trim() || id.slice(COMBO_PREFIX.length),
      models,
      strategy: COMBO_STRATEGIES.includes(row.strategy) ? row.strategy : 'fallback',
      stickyLimit: Number.isFinite(Number(row.stickyLimit)) && Number(row.stickyLimit) > 0 ? Math.min(100, Math.trunc(Number(row.stickyLimit))) : 1,
      ...(Object.keys(weights).length ? { weights } : {}),
      ...(COMBO_STAYS.includes(row.stays) && row.stays !== 'off' ? { stays: row.stays } : {}),
      ...(row.listed === false ? { listed: false } : {}),
      ...(positiveSize(row.context) === undefined ? {} : { context: positiveSize(row.context) }),
      ...(positiveSize(row.compact) === undefined ? {} : { compact: positiveSize(row.compact) }),
      enabled: row.enabled !== false,
    })
  }
  return out
}

function positiveSize(value) {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 && parsed <= 100_000_000 ? Math.trunc(parsed) : undefined
}

// Status is derived, never persisted with a group. Only report identifiers
// already present in the user's settings, not the hidden provider catalog.
export function comboSettingsView(raw, paused) {
  const combos = normalizeCombos(raw)
  const blocked = paused ?? pausedRouteIds(combos)
  const stored = new Set(combos.flatMap(group => [group.id, ...group.models]))
  return { combos, paused: [...stored].filter(id => blocked.has(id)) }
}

/**
 * Build the virtual catalog rows for every enabled combo.
 *
 * Models that are not in the catalog *right now* are dropped from the chain
 * rather than kept as a hopeful entry: a chain whose second link does not exist
 * would report "tried 2 candidates" for a turn that only ever had one. The
 * combo remains advertised as unavailable when no candidate survives, so its
 * saved identity stays visible until its members return.
 *
 * @param {Array<object>} combos - from `normalizeCombos`
 * @param {Array<object>} catalog - every real catalog entry
 * @param {Set<string>} [paused] - computed during the same catalog rebuild
 */
export function buildComboCatalog(combos, catalog, paused = pausedRouteIds(combos, catalog)) {
  const byId = new Map()
  for (const entry of catalog) if (!isComboEntry(entry) && entry.kind !== 'embedding') byId.set(entry.id, entry)
  const definitions = new Map(combos.map(combo => [combo.id, combo]))
  const visits = new Map()
  const invalid = new Set()
  const cycle = id => {
    if (visits.get(id) === 1) return true
    if (visits.get(id) === 2) return invalid.has(id)
    const row = definitions.get(id)
    if (!row || row.enabled === false) return false
    visits.set(id, 1)
    const bad = row.models.filter(model => definitions.has(model)).some(model => cycle(model))
    visits.set(id, 2)
    if (bad) invalid.add(id)
    return bad
  }
  for (const combo of combos) cycle(combo.id)
  const built = new Map()
  const resolve = (combo, path = new Set()) => {
    if (built.has(combo.id)) return built.get(combo.id)
    if (combo.enabled === false || paused.has(combo.id) || invalid.has(combo.id) || path.has(combo.id)) return null
    const branch = new Set([...path, combo.id])
    let cycle = false
    const members = combo.models.map(id => {
      if (byId.has(id)) return byId.get(id)
      const nested = definitions.get(id)
      if (!nested) return null
      if (branch.has(id)) { cycle = true; return null }
      const child = resolve(nested, branch)
      if (child === null && nested.enabled !== false && nested.models.some(model => branch.has(model))) cycle = true
      return child
    }).filter(member => member && (!isComboEntry(member) || member.available !== false))
    if (cycle) return null
    const entry = {
      id: combo.id, name: combo.name, channel: COMBO_CHANNEL,
      combo: members.map(member => member.id), strategy: combo.strategy, stickyLimit: combo.stickyLimit,
      weights: combo.weights ?? {},
      stays: combo.stays ?? 'off', listed: combo.listed !== false,
      ...(combo.compact ? { compact: combo.compact } : {}),
      available: members.length > 0,
      missingModels: combo.models.filter(id => !members.some(member => member.id === id)),
      vision: members.some(member => member.vision === true),
      reasoning: members.some(member => member.reasoning === true),
      contextWindow: combo.context ?? (members.length ? Math.min(...members.map(member => number(member.contextWindow) ?? 131072)) : undefined),
      maxOutput: members.length ? Math.min(...members.map(member => number(member.maxOutput) ?? 32768)) : undefined,
      canDisableThinking: members.length > 0 && members.every(member => member.canDisableThinking !== false),
      regionSensitive: false, wire: 'chat',
      lanes: [...new Set(members.flatMap(member => member.lanes ?? [member.channel ?? 'free']))],
    }
    built.set(combo.id, entry)
    return entry
  }
  const out = []
  for (const combo of combos) {
    const entry = resolve(combo)
    if (entry) out.push(entry)
  }
  return out
}

/** Preview against the same nested definitions as a real request, without moving rotation cursors. */
export function previewCombo(previous, models, strategy, state, weights = {}) {
  const ids = new Set(previous.map(row => row.id))
  let id = 'combo:preview'
  while (ids.has(id)) id += '-next'
  const definitions = [...previous, { id, name: 'preview', models, strategy, stickyLimit: 1, weights, enabled: true }]
  const base = Array.isArray(state.catalog) ? state.catalog : []
  const catalog = [...base.filter(row => !isComboEntry(row)), ...buildComboCatalog(definitions, base)]
  const entry = catalog.find(row => row.id === id && row.available !== false)
  const order = entry ? explainCombo(entry, catalog, { ...state.routing, peek: true }) : []
  return { entry, order }
}

export function hasComboCycle(combos) {
  const byId = new Map(combos.map(row => [row.id, row]))
  const active = new Set(), checked = new Set()
  function visit(id) {
    if (active.has(id)) return true
    if (checked.has(id) || !byId.has(id)) return false
    active.add(id)
    if (byId.get(id).models.some(visit)) return true
    active.delete(id)
    checked.add(id)
    return false
  }
  return combos.some(row => visit(row.id))
}

function number(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.trunc(value) : undefined
}

function quotaReadings(quota, now) {
  const checked = Date.parse(quota?.checkedAt ?? '')
  if (!quota || !['ok', 'available'].includes(quota.status) || !Number.isFinite(checked) || now - checked > 15 * 60_000 || checked > now + 60_000) return []
  return (quota.windows ?? []).filter(window => {
    const reset = Date.parse(window.resetsAt ?? '')
    return typeof window.remainingPercent === 'number' && window.remainingPercent >= 0 && window.remainingPercent <= 100
      && (!Number.isFinite(reset) || reset > now)
  })
}

// One shared, read-only suggestion for the DSH and standalone editors. Never
// add a member just because it appears in an unauthenticated static catalog.
export function autoComboDraft(snapshot, existing = [], now = Date.now()) {
  const options = snapshot?.routing
  if (!options || !Array.isArray(options.eligible)) return null
  const eligible = new Set(options.eligible)
  const groups = new Map()
  for (const row of snapshot.catalog ?? []) {
    if (!eligible.has(row.id) || pausedEntry(row) || row.needsReauth || isComboEntry(row) || row.id.length > 300) continue
    if (row.id.includes('\n') || row.id.includes('\r')) continue
    const health = options.health?.[row.id]
    if (health?.blockedUntil > now || quotaReadings(options.quota?.[row.id], now).some(w => w.remainingPercent === 0)) continue
    const source = row.accountProvider ?? row.providerId ?? row.subscriptionId
    if (!source) continue
    const levels = (Array.isArray(row.efforts) ? row.efforts : []).filter(level => typeof level === 'string' && !['', 'off', 'none', 'disabled'].includes(level))
    const member = { id: row.id, source, context: number(row.contextWindow) ?? 0, penalty: health?.penalty ?? 0, suffix: modelSuffix(row) }
    // Explicit effort menus outrank a generic reasoning flag. Group only by
    // features all members advertise, never by the model's spelling.
    const axes = ['', ...(row.reasoning ? ['reasoning'] : []), ...levels.map(level => 'effort:' + level)]
    for (const vision of row.vision ? [true, false] : [false]) {
      for (const axis of new Set(axes)) {
        const key = String(vision) + '/' + axis
        if (!groups.has(key)) groups.set(key, { vision, axis, members: [] })
        groups.get(key).members.push(member)
      }
    }
  }

  let best
  for (const { vision, axis, members } of groups.values()) {
    if (members.length < 2) continue
    members.sort((a, b) => a.penalty - b.penalty || b.context - a.context || a.id.localeCompare(b.id, 'en'))
    const sources = new Set()
    const distinct = members.filter(row => {
      if (sources.has(row.source)) return false
      sources.add(row.source)
      return true
    })
    // A model two providers serve under the same name is the strongest
    // fallback pair: failover stays on the same model, only the provider moves.
    const bySuffix = new Map()
    for (const row of members) {
      if (!row.suffix) continue
      if (!bySuffix.has(row.suffix)) bySuffix.set(row.suffix, [])
      bySuffix.get(row.suffix).push(row)
    }
    let samePair
    for (const list of bySuffix.values()) {
      if (list.length < 2) continue
      const bySource = new Set()
      const distinctSuffix = list.filter(row => {
        if (bySource.has(row.source)) return false
        bySource.add(row.source)
        return true
      })
      if (distinctSuffix.length > 1) { samePair = distinctSuffix.slice(0, 2); break }
    }
    const pair = samePair ?? (distinct.length > 1 ? distinct : members).slice(0, 2)
    const common = Math.min(...pair.map(row => row.context))
    // One independent provider matters more than any feature. Within that
    // tier avoid degraded members, then maximize shared vision, effort and
    // the smaller of the two context windows. A pair stays easy to edit.
    const score = Number(distinct.length > 1) * 100 + Number(vision) * 10
      + (axis.startsWith('effort:') ? 6 : axis ? 3 : 0)
      + Number(common >= 32000) + Number(common >= 128000) + Number(common >= 200000)
      + (samePair ? 40 : 0)
      - 20 * (pair[0].penalty + pair[1].penalty)
    if (!best || score > best.score) best = { pair, score }
  }
  if (!best) return null
  const taken = new Set(existing.flatMap(row => [row.id, comboId(row.name)]))
  let n = 1
  while (taken.has(comboId('Auto-' + n))) n++
  return { name: 'Auto-' + n, models: best.pair.map(row => row.id), strategy: 'smart', stickyLimit: 3, enabled: true }
}

function modelSuffix(row) {
  const raw = typeof row?.modelId === 'string' && row.modelId !== '' ? row.modelId : String(row?.id ?? '')
  const cut = raw.lastIndexOf('/')
  return (cut >= 0 ? raw.slice(cut + 1) : raw).trim().toLowerCase()
}

/**
 * Resolve a combo row into the ordered candidate entries for one turn.
 *
 * `fallback` returns the list as stored. `round-robin` rotates the starting
 * point and then keeps it for `stickyLimit` turns, which is the behaviour the
 * upstream router settled on: a strict per-turn rotation defeats prompt caching
 * on every provider in the chain, and a strictly sticky cursor makes the other
 * candidates decoration.
 *
 * @param {object} entry - a combo catalog row
 * @param {Array<object>} catalog
 * @param {{peek?: boolean, paused?: Set<string>}} [options] - `peek` computes the order without consuming a turn
 */
function sessionStayKey(entryId, sessionId) { return `${entryId}\n${sessionId}` }

function readSessionStay(key, now) {
  const row = sessionStays.get(key)
  if (!row) return null
  if (!Number.isFinite(row.at) || row.at > now + 60_000 || now - row.at > SESSION_STAY_TTL_MS) {
    sessionStays.delete(key)
    return null
  }
  return row
}

function writeSessionStay(key, id, now) {
  sessionStays.delete(key)
  sessionStays.set(key, { id, at: now })
  while (sessionStays.size > SESSION_STAY_LIMIT) sessionStays.delete(sessionStays.keys().next().value)
}

function restingMember(id, options) {
  const now = Number.isFinite(options.now) ? options.now : Date.now()
  if ((options.health?.[id]?.blockedUntil ?? 0) > now) return true
  return quotaReadings(options.quota?.[id], now).some(window => window.remainingPercent <= 0)
}

function orderComboMembers(entry, members, options) {
  const now = Number.isFinite(options.now) ? options.now : Date.now()
  if (['smart', 'usage', 'pace', 'weight', 'fast'].includes(entry.strategy)) {
    const score = (row, index) => {
      const windows = quotaReadings(options.quota?.[row.id], now)
      const health = options.health?.[row.id]
      const cooling = health?.blockedUntil > now
      const penalty = health?.penalty ?? 0
      const exhausted = windows.some(window => window.remainingPercent <= 0)
      const reset = Math.min(...windows.filter(window => window.remainingPercent > 0)
        .map(window => Date.parse(window.resetsAt ?? '')).filter(Number.isFinite))
      const weekly = windows.find(window => window.kind === 'weekly' || window.windowSeconds === 604800)
      const hours = weekly ? (Date.parse(weekly.resetsAt ?? '') - now) / 3600000 : NaN
      const pace = weekly && Number.isFinite(hours) && hours > 0 ? weekly.remainingPercent / Math.max(hours, 1 / 60) : null
      const use = options.usage?.[row.id]
      const usage = typeof use === 'number' && Number.isFinite(use) && use >= 0 ? use : null
      const measured = options.latency?.[row.id]
      const latency = typeof measured === 'number' && Number.isFinite(measured) && measured > 0 ? measured : null
      const weight = Number.isFinite(Number(entry.weights?.[row.id])) ? Math.max(0, Number(entry.weights[row.id]))
        : Number.isFinite(Number(row.weight)) ? Math.max(0, Number(row.weight)) : 1
      return { row, index, exhausted, cooling, penalty, known: windows.length > 0, reset, pace, usage, weight, latency }
    }
    const eligible = members.map(score).filter(value => !value.exhausted)
    if (!eligible.length) return []
    if (entry.strategy === 'weight') {
      const ready = eligible.filter(value => !value.cooling)
      const ordered = [...ready].sort((left, right) => left.index - right.index)
      if (!ordered.length) return [...eligible].sort((left, right) => left.index - right.index).map(value => value.row)
      const prior = weightStates.get(entry.id)?.weights ?? {}
      const weights = ordered.map(value => value.weight)
      const total = weights.reduce((sum, weight) => sum + weight, 0)
      const steps = total > 0 ? weights : ordered.map(() => 1)
      const denominator = total > 0 ? total : ordered.length
      const current = ordered.map((value, index) => {
        const previous = Number.isFinite(prior[value.row.id]) ? prior[value.row.id] : 0
        return previous + steps[index]
      })
      let best = 0
      for (let index = 1; index < current.length; index += 1) if (current[index] > current[best]) best = index
      current[best] -= denominator
      if (options.peek !== true) weightStates.set(entry.id, { weights: Object.fromEntries(ordered.map((value, index) => [value.row.id, current[index]])) })
      return [ordered[best].row, ...ordered.filter((_, index) => index !== best).map(value => value.row)]
    }
    const sorted = eligible.sort((left, right) => {
      if (left.cooling !== right.cooling) return left.cooling ? 1 : -1
      if (entry.strategy === 'smart' && left.penalty !== right.penalty) return left.penalty - right.penalty
      if (entry.strategy === 'usage') {
        if ((left.usage !== null) !== (right.usage !== null)) return left.usage !== null ? -1 : 1
        if (left.usage !== null && right.usage !== null && left.usage !== right.usage) return left.usage - right.usage
      } else if (entry.strategy === 'pace') {
        if ((left.pace !== null) !== (right.pace !== null)) return left.pace !== null ? -1 : 1
        if (left.pace !== null && right.pace !== null && left.pace !== right.pace) return right.pace - left.pace
      } else if (entry.strategy === 'fast') {
        if ((left.latency !== null) !== (right.latency !== null)) return left.latency !== null ? -1 : 1
        if (left.latency !== null && right.latency !== null && left.latency !== right.latency) return left.latency - right.latency
      } else {
        if (left.known !== right.known) return left.known ? -1 : 1
        if (left.reset !== right.reset) return left.reset - right.reset
      }
      return left.penalty - right.penalty || left.index - right.index
    })
    // A healthy first choice may keep the prompt cache warm even when a
    // new reading changes the preferred order. Exhaustion and cooldown win.
    if (entry.strategy === 'smart' && entry.stickyLimit > 1 && sorted.length) {
      const cursor = smartStarts.get(entry.id)
      const composition = JSON.stringify(entry.combo ?? [])
      const hold = cursor?.used < entry.stickyLimit && cursor.members === composition
        ? sorted.findIndex(item => !item.cooling && item.row.id === cursor.id) : -1
      if (hold > 0) sorted.unshift(...sorted.splice(hold, 1))
      if (options.peek !== true) {
        smartStarts.set(entry.id, {
          id: sorted[0].row.id, members: composition, used: hold >= 0 ? cursor.used + 1 : 1,
        })
      }
    }
    return sorted.map(item => item.row)
  }
  if (entry.strategy !== 'round-robin') return members
  const limit = Number.isFinite(Number(entry.stickyLimit)) && Number(entry.stickyLimit) > 0 ? Math.trunc(Number(entry.stickyLimit)) : 1
  const cursor = rotation.get(entry.id) ?? { index: 0, used: 0 }
  const index = Math.min(Math.max(cursor.index, 0), members.length - 1)
  const ordered = [...members.slice(index), ...members.slice(0, index)]
  if (options.peek !== true) {
    const used = cursor.used + 1
    rotation.set(entry.id, used >= limit ? { index: (index + 1) % members.length, used: 0 } : { index, used })
  }
  return ordered
}

export function comboChain(entry, catalog, options = {}) {
  const ids = Array.isArray(entry?.combo) ? entry.combo : []
  // A cached chain can still name a retired member. Check the whole graph
  // before flattening it or allowing a sticky cursor to choose a replacement.
  if (!ids.length) return []
  const paused = options.paused ?? pausedRouteIds([{ id: entry.id, models: ids }], catalog)
  if (paused.has(entry.id) || ids.some(id => paused.has(id))) {
    if (options.peek !== true) {
      smartStarts.delete(entry.id)
      rotation.delete(entry.id)
    }
    return []
  }
  const byId = new Map()
  for (const row of catalog) byId.set(row.id, row)
  const path = new Set(options.path ?? [])
  if (path.has(entry?.id)) return []
  path.add(entry?.id)
  const dedup = new Set()
  const members = ids.flatMap(id => {
    const row = byId.get(id)
    return row ? isComboEntry(row) ? comboChain(row, catalog, { ...options, paused, path }) : [row] : []
  }).filter(row => { if (dedup.has(row.id)) return false; dedup.add(row.id); return true })
  // A one-member chain has nothing to reorder. Returning it even when its
  // quota is exhausted lets the upstream report the real reason instead of a
  // generic "no model" derived from an empty chain.
  if (members.length === 1) return [members[0]]
  const stays = COMBO_STAYS.includes(entry?.stays) ? entry.stays : 'off'
  const now = Number.isFinite(options.now) ? options.now : Date.now()
  const sessionId = typeof options.sessionId === 'string' && options.sessionId.trim() !== '' ? options.sessionId : ''
  const key = sessionId && (stays === 'session' || stays === 'strict') ? sessionStayKey(entry.id, sessionId) : ''
  if (key) {
    const held = readSessionStay(key, now)
    if (held) {
      const row = members.find(member => member.id === held.id)
      if (row) {
        if (stays === 'strict') return [row]
        if (!restingMember(row.id, options)) {
          if (options.peek !== true) writeSessionStay(key, row.id, now)
          const rest = orderComboMembers(entry, members.filter(member => member.id !== row.id), { ...options, peek: true })
          return [row, ...rest]
        }
      }
    }
  }
  const ordered = orderComboMembers(entry, members, options)
  if (key) {
    const pick = ordered.find(row => !restingMember(row.id, options)) ?? ordered[0]
    if (pick && options.peek !== true) writeSessionStay(key, pick.id, now)
    if (pick) return stays === 'strict' ? [pick] : [pick, ...ordered.filter(row => row !== pick)]
  }
  return ordered
}

const REASON_SMART_UNKNOWN = 'quota-unknown'

/**
 * Explain an order the way `comboChain` would compute it, without consuming
 * any cursor. Each row gains a short reason code the UI and logs can translate.
 */
export function explainCombo(entry, catalog, options = {}) {
  const ordered = comboChain(entry, catalog, { ...options, peek: true })
  if (!ordered.length) return []
  const now = Number.isFinite(options.now) ? options.now : Date.now()
  const stays = COMBO_STAYS.includes(entry?.stays) ? entry.stays : 'off'
  const sessionId = typeof options.sessionId === 'string' && options.sessionId.trim() !== '' ? options.sessionId : ''
  const held = sessionId && (stays === 'session' || stays === 'strict')
    ? readSessionStay(sessionStayKey(entry.id, sessionId), now)?.id ?? null : null
  const sticky = entry.strategy === 'smart' && entry.stickyLimit > 1 ? smartStarts.get(entry.id)?.id ?? null : null
  return ordered.map((row, index) => {
    let reason = 'order'
    const windows = quotaReadings(options.quota?.[row.id], now)
    const cooling = (options.health?.[row.id]?.blockedUntil ?? 0) > now
    const exhausted = windows.some(window => window.remainingPercent <= 0)
    if (index === 0 && held === row.id && stays === 'strict') reason = 'strict-session'
    else if (index === 0 && held === row.id && stays === 'session') reason = 'sticky-session'
    else if (index === 0 && sticky === row.id) reason = 'sticky'
    else if (cooling) reason = 'cooling'
    else if (exhausted) reason = 'exhausted'
    else if (entry.strategy === 'fast') {
      const measured = options.latency?.[row.id]
      const known = typeof measured === 'number' && Number.isFinite(measured) && measured > 0
      reason = known ? (index === 0 ? 'fastest' : 'latency-order') : 'latency-unknown'
    } else if (entry.strategy === 'usage') reason = 'used-least'
    else if (entry.strategy === 'pace') reason = 'pace-first'
    else if (entry.strategy === 'smart') {
      if ((options.health?.[row.id]?.penalty ?? 0) > 0) reason = 'health'
      else reason = windows.length > 0 ? 'reset-soonest' : REASON_SMART_UNKNOWN
    } else if (entry.strategy === 'weight') reason = 'weighted'
    else if (entry.strategy === 'round-robin') reason = 'rotation'
    return { id: row.id, name: row.name ?? row.id, reason }
  })
}

/**
 * Real model ids hidden from listings because an enabled group names them and
 * sets `listed: false`. A nested group keeps its own setting; a model another
 * enabled group lists stays visible.
 */
export function listedComboMembers(raw) {
  const combos = normalizeCombos(raw)
  const byId = new Map(combos.map(combo => [combo.id, combo]))
  const hidden = new Set()
  const visible = new Set()
  for (const combo of combos) {
    if (combo.enabled === false) continue
    for (const id of combo.models) {
      const nested = byId.get(id)
      if (nested) continue
      if (combo.listed === false) hidden.add(id)
      else visible.add(id)
    }
  }
  for (const id of visible) hidden.delete(id)
  return hidden
}

/** Drop rotation cursors for combos that no longer exist, so the map cannot grow forever. */
export function pruneRotation(combos) {
  const live = new Set(combos.map(combo => combo.id))
  for (const key of rotation.keys()) if (!live.has(key)) rotation.delete(key)
  for (const key of sessionStays.keys()) if (!live.has(key.split('\n')[0])) sessionStays.delete(key)
  const sticky = new Set(combos.filter(row => row.strategy === 'smart' && row.stickyLimit > 1).map(row => row.id))
  for (const key of smartStarts.keys()) if (!sticky.has(key)) smartStarts.delete(key)
  const weighted = new Set(combos.filter(row => row.strategy === 'weight').map(row => row.id))
  for (const key of weightStates.keys()) if (!weighted.has(key)) weightStates.delete(key)
}

/** Test seam: the rotation map is process state. */
export function resetRotation() {
  rotation.clear()
  smartStarts.clear()
  weightStates.clear()
  sessionStays.clear()
}
