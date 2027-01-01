import { t } from './i18n.mjs'

const FORMAT = 'ofm-combos/v1'
const MAX_BYTES = 2 * 1024 * 1024
const nameKey = name => name.normalize('NFKC').trim().toLowerCase()

// Use only the fields common to the two hosts. Neither model metadata nor
// unrelated settings in a file should travel with a group definition.
function definition({ id, name, models, strategy = 'fallback', stickyLimit = 1, enabled = true, weights, stays, listed, context, compact }) {
  return {
    id, name, models, strategy, stickyLimit, enabled,
    ...(weights !== undefined ? { weights } : {}),
    ...(stays && stays !== 'off' ? { stays } : {}),
    ...(listed === false ? { listed: false } : {}),
    ...(context ? { context } : {}),
    ...(compact ? { compact } : {}),
  }
}

export function routingFile(combos) {
  const json = JSON.stringify({ format: FORMAT, combos: combos.map(definition) }, null, 2)
  const file = new Blob([json], { type: 'application/json' })
  return file.size > MAX_BYTES ? null : file
}

export async function readRoutingFile(file, existing, strategies) {
  if (file.size > MAX_BYTES) throw new Error(t('rt.ioTooBig'))
  let body
  try { body = JSON.parse((await file.text()).replace(/^\uFEFF/, '')) }
  catch { throw new Error(t('rt.ioInvalid')) }
  const rows = Array.isArray(body) ? body : body?.format === FORMAT && body.combos
  if (!Array.isArray(rows) || rows.length === 0) throw new Error(t('rt.ioInvalid'))
  const ids = new Set(existing.map(row => row.id))
  const names = new Set(existing.map(row => nameKey(row.name)))
  return rows.map(row => {
    if (!row || typeof row !== 'object') throw new Error(t('rt.ioInvalid'))
    const group = definition(row)
    const { id, name, models, strategy, stickyLimit, enabled, weights, stays, listed, context, compact } = group
    if (id !== undefined && (typeof id !== 'string' || !/^combo:[a-z0-9][a-z0-9_-]{0,95}$/.test(id))) throw new Error(t('rt.ioInvalid'))
    if (typeof name !== 'string' || !name.trim() || name.length > 120 || /[\0\r\n]/.test(name)) throw new Error(t('rt.nameInvalid'))
    if (!Array.isArray(models) || !models.length || models.length > 100) throw new Error(t('rt.membersRange'))
    if (models.some(model => typeof model !== 'string' || !model.trim() || model.length > 300 || model === id)) throw new Error(t('rt.invalidMembers'))
    if (new Set(models).size !== models.length) throw new Error(t('rt.duplicate'))
    if (!strategies.includes(strategy)) throw new Error(t('rt.strategyUnavailable'))
    if (!Number.isInteger(stickyLimit) || stickyLimit < 1 || stickyLimit > 100) throw new Error(t('rt.stickyInvalid'))
    if (typeof enabled !== 'boolean') throw new Error(t('rt.ioInvalid'))
    if (weights !== undefined && (weights === null || typeof weights !== 'object' || Array.isArray(weights)
      || Object.keys(weights).some(model => !models.includes(model))
      || Object.values(weights).some(weight => typeof weight !== 'number' || !Number.isFinite(weight) || weight < 0 || weight > 1000))) throw new Error(t('rt.weightsInvalid'))
    if (stays !== undefined && !['off', 'turn', 'session', 'strict'].includes(stays)) throw new Error(t('rt.ioInvalid'))
    if (listed !== undefined && typeof listed !== 'boolean') throw new Error(t('rt.ioInvalid'))
    for (const value of [context, compact]) {
      if (value !== undefined && (!Number.isSafeInteger(value) || value < 1 || value > 100_000_000)) throw new Error(t('rt.ioInvalid'))
    }
    const key = nameKey(name)
    if (names.has(key) || ids.has(id)) throw new Error(t('rt.ioConflict'))
    names.add(key)
    if (id !== undefined) ids.add(id)
    return group
  })
}
