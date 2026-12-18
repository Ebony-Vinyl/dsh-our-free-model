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
 * Two strategies:
 *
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

export const COMBO_CHANNEL = 'combo'
export const COMBO_PREFIX = 'combo:'
export const COMBO_STRATEGIES = ['fallback', 'round-robin', 'smart', 'usage', 'pace']

/** Rotation cursors, keyed by combo id. In-memory on purpose (see the header). */
const rotation = new Map()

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
    out.push({
      id,
      name: String(row.name ?? '').trim() || id.slice(COMBO_PREFIX.length),
      models,
      strategy: COMBO_STRATEGIES.includes(row.strategy) ? row.strategy : 'fallback',
      stickyLimit: Number.isFinite(Number(row.stickyLimit)) && Number(row.stickyLimit) > 0 ? Math.trunc(Number(row.stickyLimit)) : 1,
      enabled: row.enabled !== false,
    })
  }
  return out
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
 */
export function buildComboCatalog(combos, catalog) {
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
    if (combo.enabled === false || invalid.has(combo.id) || path.has(combo.id)) return null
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
      available: members.length > 0,
      missingModels: combo.models.filter(id => !members.some(member => member.id === id)),
      vision: members.some(member => member.vision === true),
      reasoning: members.some(member => member.reasoning === true),
      contextWindow: members.length ? Math.min(...members.map(member => number(member.contextWindow) ?? 131072)) : undefined,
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
export function previewCombo(previous, models, strategy, state) {
  const ids = new Set(previous.map(row => row.id))
  let id = 'combo:preview'
  while (ids.has(id)) id += '-next'
  const definitions = [...previous, { id, name: 'preview', models, strategy, stickyLimit: 1, enabled: true }]
  const catalog = [...state.catalog.filter(row => !isComboEntry(row)), ...buildComboCatalog(definitions, state.catalog)]
  const entry = catalog.find(row => row.id === id && row.available !== false)
  const order = entry ? comboChain(entry, catalog, { ...state.routing, peek: true }).map(row => ({ id: row.id, name: row.name })) : []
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
 * @param {{peek?: boolean}} [options] - `peek` computes the order without consuming a turn
 */
export function comboChain(entry, catalog, options = {}) {
  const ids = Array.isArray(entry?.combo) ? entry.combo : []
  const byId = new Map()
  for (const row of catalog) byId.set(row.id, row)
  const path = new Set(options.path ?? [])
  if (path.has(entry?.id)) return []
  path.add(entry?.id)
  const dedup = new Set()
  const members = ids.flatMap(id => {
    const row = byId.get(id)
    return row ? isComboEntry(row) ? comboChain(row, catalog, { ...options, path }) : [row] : []
  }).filter(row => { if (dedup.has(row.id)) return false; dedup.add(row.id); return true })
  if (members.length <= 1) return members
  if (['smart', 'usage', 'pace'].includes(entry.strategy)) {
    const now = Number.isFinite(options.now) ? options.now : Date.now()
    const readings = row => {
      const quota = options.quota?.[row.id]
      const checked = Date.parse(quota?.checkedAt ?? '')
      if (!quota || !['ok', 'available'].includes(quota.status) || !Number.isFinite(checked) || now - checked > 15 * 60_000 || checked > now + 60_000) return []
      return (quota.windows ?? []).filter(window => {
        const reset = Date.parse(window.resetsAt ?? '')
        return typeof window.remainingPercent === 'number' && window.remainingPercent >= 0 && window.remainingPercent <= 100
          && (!Number.isFinite(reset) || reset > now)
      })
    }
    const score = (row, index) => {
      const windows = readings(row)
      const exhausted = windows.some(window => window.remainingPercent <= 0)
      const reset = Math.min(...windows.filter(window => window.remainingPercent > 0)
        .map(window => Date.parse(window.resetsAt ?? '')).filter(Number.isFinite))
      const weekly = windows.find(window => window.kind === 'weekly' || window.windowSeconds === 604800)
      const hours = weekly ? (Date.parse(weekly.resetsAt ?? '') - now) / 3600000 : NaN
      const pace = weekly && Number.isFinite(hours) && hours > 0 ? weekly.remainingPercent / Math.max(hours, 1 / 60) : null
      const use = options.usage?.[row.id]
      const usage = typeof use === 'number' && Number.isFinite(use) && use >= 0 ? use : null
      return { row, index, exhausted, known: windows.length > 0, reset, pace, usage }
    }
    return members.map(score).sort((left, right) => {
      if (left.exhausted !== right.exhausted) return left.exhausted ? 1 : -1
      if (entry.strategy === 'usage') {
        if ((left.usage !== null) !== (right.usage !== null)) return left.usage !== null ? -1 : 1
        if (left.usage !== null && right.usage !== null && left.usage !== right.usage) return left.usage - right.usage
      } else if (entry.strategy === 'pace') {
        if ((left.pace !== null) !== (right.pace !== null)) return left.pace !== null ? -1 : 1
        if (left.pace !== null && right.pace !== null && left.pace !== right.pace) return right.pace - left.pace
      } else {
        if (left.known !== right.known) return left.known ? -1 : 1
        if (left.reset !== right.reset) return left.reset - right.reset
      }
      return left.index - right.index
    }).filter(value => !value.exhausted).map(value => value.row)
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

/** Drop rotation cursors for combos that no longer exist, so the map cannot grow forever. */
export function pruneRotation(combos) {
  const live = new Set(combos.map(combo => combo.id))
  for (const key of rotation.keys()) if (!live.has(key)) rotation.delete(key)
}

/** Test seam: the rotation map is process state. */
export function resetRotation() {
  rotation.clear()
}
