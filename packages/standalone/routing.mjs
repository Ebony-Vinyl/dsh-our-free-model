import { visibleModelRows } from '../../src/aggregate.js'
import { comboSettingsView, COMBO_STAYS, COMBO_STRATEGIES, hasComboCycle, isComboEntry, normalizeCombos, previewCombo } from '../../src/combos.js'

const EN = {
  '路由组配置无效': 'Invalid routing group configuration',
  '请输入有效的路由组名称': 'Enter a valid routing group name',
  '路由组 ID 无效': 'Invalid routing group ID',
  '路由组 ID 已存在': 'A routing group with this ID already exists',
  '路由组不存在': 'Routing group not found',
  '已有同名路由组': 'A routing group with this name already exists',
  '请选择 1 到 100 个不重复的模型或路由组': 'Choose 1 to 100 unique models or routing groups',
  '路由组不能引用自身': 'A routing group cannot reference itself',
  '请选择有效的路由策略': 'Choose a valid routing strategy',
  '轮询粘滞轮数必须为 1 到 100': 'Sticky turns must be between 1 and 100',
  'enabled 必须为布尔值': 'enabled must be a boolean',
  '所选模型或路由组已不存在，请刷新模型清单': 'The selected model or routing group no longer exists; refresh the model catalog',
  '嵌套路由组形成循环引用': 'Nested routing groups form a cycle',
  '其他路由组仍在引用此组，请先修改引用': 'Other routing groups still reference this one; change those references first',
  '预览参数无效': 'Invalid preview parameters',
}
const fail = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode, en: EN[message] })
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const nameKey = name => name.normalize('NFKC').trim().toLowerCase()
const capacity = entry => entry ? {
  contextWindow: entry.contextWindow, maxOutput: entry.maxOutput,
  vision: entry.vision, reasoning: entry.reasoning,
} : null

export function createRoutingManagement({ stores, runtime, persist, readAccess }) {
  const snapshot = () => runtime.state()
  const list = () => ({
    ...comboSettingsView(stores.settings.get().combos, snapshot().routing?.paused),
    suggestion: runtime.suggestCombo?.() ?? null,
    models: visibleModelRows(runtime.catalog, readAccess?.()).map(row => ({
      id: row.id, name: row.name, channel: row.channel ?? 'free',
      ...(isComboEntry(row) ? { available: row.available !== false, stays: row.stays ?? 'off', listed: row.listed !== false } : {}),
    })),
    strategies: [...COMBO_STRATEGIES],
  })
  function validateIdentity(value) {
    if (!object(value) || Object.keys(value).some(key => !['id', 'name', 'models', 'strategy', 'stickyLimit', 'weights', 'enabled', 'stays', 'listed', 'context', 'compact'].includes(key))) throw fail('路由组配置无效')
    if (typeof value.name !== 'string' || !value.name.trim() || value.name.length > 120 || /[\0\r\n]/.test(value.name)) throw fail('请输入有效的路由组名称')
    if (value.id !== undefined && (typeof value.id !== 'string' || !/^combo:[a-z0-9][a-z0-9_-]{0,95}$/.test(value.id))) throw fail('路由组 ID 无效')
  }
  function validateCombo(value, id, known, oldMembers = []) {
    if (!Array.isArray(value.models) || value.models.length < 1 || value.models.length > 100
      || value.models.some(model => typeof model !== 'string' || !model || model.length > 300)
      || new Set(value.models).size !== value.models.length) throw fail('请选择 1 到 100 个不重复的模型或路由组')
    if (value.models.includes(id)) throw fail('路由组不能引用自身')
    if (!COMBO_STRATEGIES.includes(value.strategy)) throw fail('请选择有效的路由策略')
    if (!Number.isInteger(value.stickyLimit) || value.stickyLimit < 1 || value.stickyLimit > 100) throw fail('轮询粘滞轮数必须为 1 到 100')
    if (value.weights !== undefined && (!object(value.weights) || Object.keys(value.weights).some(id => !value.models.includes(id))
      || Object.values(value.weights).some(weight => !Number.isFinite(weight) || weight < 0 || weight > 1000))) throw fail('权重必须是所选模型的 0 到 1000 数值')
    if (typeof value.enabled !== 'boolean') throw fail('enabled 必须为布尔值')
    if (value.stays !== undefined && !COMBO_STAYS.includes(value.stays)) throw fail('请选择有效的会话保持策略')
    if (value.listed !== undefined && typeof value.listed !== 'boolean') throw fail('listed 必须为布尔值')
    for (const field of ['context', 'compact']) {
      if (value[field] === undefined) continue
      if (!Number.isSafeInteger(value[field]) || value[field] < 1 || value[field] > 100_000_000) throw fail('长度上限必须是 1 到 100000000 的整数')
    }
    if (value.models.some(model => !known.has(model) && !oldMembers.includes(model))) throw fail('所选模型或路由组已不存在，请刷新模型清单')
    return { id, name: value.name.trim(), models: [...value.models], strategy: value.strategy, stickyLimit: value.stickyLimit,
      ...(value.weights ? { weights: { ...value.weights } } : {}),
      ...(value.stays && value.stays !== 'off' ? { stays: value.stays } : {}),
      ...(value.listed === false ? { listed: false } : {}),
      ...(value.context ? { context: value.context } : {}),
      ...(value.compact ? { compact: value.compact } : {}),
      enabled: value.enabled }
  }
  function appendGroups(previous, groups) {
    if (!Array.isArray(groups) || !groups.length) throw fail('路由组配置无效')
    const ids = new Set(previous.map(row => row.id))
    const names = new Set(previous.map(row => nameKey(row.name)))
    const reservations = groups.map(group => {
      validateIdentity(group)
      if (ids.has(group.id)) throw fail('路由组 ID 已存在', 409)
      if (group.id !== undefined) ids.add(group.id)
      const key = nameKey(group.name)
      if (names.has(key)) throw Object.assign(fail('已有同名路由组', 409), { code: 'ROUTING_NAME_EXISTS' })
      names.add(key)
      return { id: group.id, name: group.name, models: ['routing-id-reservation'] }
    })
    // Reserve every ID before validating references so nested groups can be
    // imported in either order. Validate the original fields, not coerced rows.
    const assigned = normalizeCombos([...previous, ...reservations]).slice(previous.length)
    if (assigned.length !== groups.length) throw fail('路由组配置无效')
    const known = new Set([...runtime.catalog.map(row => row.id), ...ids, ...assigned.map(row => row.id)])
    const additions = groups.map((value, index) => validateCombo(value, assigned[index].id, known))
    return write([...previous, ...additions])
  }
  function write(combos) {
    if (hasComboCycle(combos)) throw fail('嵌套路由组形成循环引用')
    try { persist({ combos }) } catch (error) {
      throw Object.assign(error, { code: 'ROUTING_PERSIST_FAILED' })
    }
    runtime.syncAggregateCatalog()
    return { combos, usable: runtime.catalog.filter(isComboEntry).map(row => ({ id: row.id, models: row.combo, available: row.available !== false, missingModels: row.missingModels ?? [], ...capacity(row) })) }
  }
  return {
    list,
    save({ combo } = {}) {
      const rows = normalizeCombos(stores.settings.get().combos)
      if (combo?.id === undefined) return appendGroups(rows, [combo])
      validateIdentity(combo)
      const previous = rows.find(row => row.id === combo.id)
      if (!previous) throw fail('路由组不存在')
      if (rows.some(row => row.id !== combo.id && nameKey(row.name) === nameKey(combo.name))) {
        throw Object.assign(fail('已有同名路由组', 409), { code: 'ROUTING_NAME_EXISTS' })
      }
      const known = new Set([...runtime.catalog.map(row => row.id), ...rows.map(row => row.id)])
      const next = validateCombo(combo, combo.id, known, previous.models)
      return write(rows.map(row => row.id === next.id ? next : row))
    },
    import(body) {
      return appendGroups(normalizeCombos(stores.settings.get().combos), body?.combos)
    },
    remove({ id } = {}) {
      const rows = normalizeCombos(stores.settings.get().combos)
      if (!rows.some(row => row.id === id)) throw fail('路由组不存在')
      if (rows.some(row => row.id !== id && row.models.includes(id))) throw fail('其他路由组仍在引用此组，请先修改引用')
      return write(rows.filter(row => row.id !== id))
    },
    preview({ models, strategy = 'fallback', weights } = {}) {
      // Preview accepts only what the editor could save: an empty or duplicated
      // member list, and weights that do not describe the selected members,
      // were silently clamped or ignored here before.
      if (!Array.isArray(models) || models.length < 1 || models.length > 100
        || new Set(models).size !== models.length
        || models.some(id => typeof id !== 'string' || id.trim() === '' || id.length > 300)
        || !COMBO_STRATEGIES.includes(strategy)
        || (weights !== undefined && (!object(weights) || Object.keys(weights).some(id => !models.includes(id))
          || Object.values(weights).some(weight => !Number.isFinite(weight) || weight < 0 || weight > 1000)))) throw fail('预览参数无效')
      const state = snapshot()
      if (models.some(id => state.routing?.paused?.has(id))) return { capacity: null, order: [] }
      const previous = normalizeCombos(stores.settings.get().combos)
      const { entry, order } = previewCombo(previous, models, strategy, {
        ...state, catalog: state.catalog ?? runtime.catalog,
      }, weights)
      return { capacity: capacity(entry), order }
    },
  }
}
