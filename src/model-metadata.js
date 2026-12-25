// Only public capability fields cross the discovery / persistence boundary.
export function effortId(value) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,48}$/.test(value)) return undefined
  return ['disabled', 'off'].includes(value) ? 'none' : value
}

export function listingRows(payload) {
  return [payload, payload?.data, payload?.models, payload?.data?.models].find(Array.isArray)
}

const positive = (...values) => values.find(n => Number.isSafeInteger(n) && n > 0)
export function modelMetadata(row) {
  const id = (typeof row === 'string' ? [row] : [row?.id, row?.slug, row?.model, row?.modelId, row?.model_id, row?.model_name, row?.name])
    .find(v => typeof v === 'string' && v.trim())?.trim()
  if (!id || id.length > 4096 || /[\r\n\0]/.test(id)) return null
  const m = { id }
  if (typeof row === 'string') return m
  if (typeof row.slug === 'string' && row.slug.length <= 4096) m.slug = row.slug
  const max = positive(row.max_context_window, row.maxContextWindow)
  const context = positive(row.context_window, row.contextWindow, row.context_length, row.limit?.context, max)
  const output = positive(row.max_output_tokens, row.max_output, row.max_completion_tokens, row.maxOutput, row.limit?.output)
  if (context) m.contextWindow = context
  if (max) m.maxContextWindow = max
  if (output) m.maxOutput = output
  const input = [row.input_modalities, row.inputModalities, row.modalities?.input, row.architecture?.input_modalities]
    .find(value => Array.isArray(value) && value.some(item => typeof item === 'string' && item.trim() !== ''))
  if (input) {
    const modes = input.map(value => {
      if (typeof value !== 'string') return ''
      const mode = value.trim().toLowerCase()
      // A MIME type needs a non-empty, syntactically valid subtype. Do not
      // turn a malformed listing or a capability-like label into evidence.
      const mime = /^([a-z]+)\/[a-z0-9][a-z0-9_.+!-]*$/.exec(mode)
      return mime ? mime[1] : mode
    })
    m.inputModalities = [...new Set(modes.filter(v => ['image','text','audio','video','file'].includes(v)))]
    if (!m.inputModalities.length) delete m.inputModalities
  }
  const levels = row.supported_reasoning_levels ?? row.efforts ?? row.reasoning_efforts ?? row.capabilities?.reasoning?.effort
  if (Array.isArray(levels)) {
    m.efforts = [...new Set(levels.map(v => effortId(v?.effort ?? v?.id ?? v)).filter(Boolean))].slice(0, 32)
    const def = effortId(row.default_reasoning_level ?? row.effortDefault)
    if (m.efforts.includes(def)) m.effortDefault = def
    if (m.efforts.length === 1 && m.efforts[0] === 'none') m.reasoning = false
  }
  if (typeof row.reasoning === 'boolean') m.reasoning = row.reasoning
  if (m.reasoning === false && m.efforts) {
    m.efforts = m.efforts.filter(id => id === 'none')
    if (m.effortDefault !== 'none') delete m.effortDefault
  }
  return m
}

export function menuFields(meta) {
  const efforts = (meta.efforts ?? []).filter(id => meta.reasoning !== false || id === 'none')
  return {
    ...meta, efforts, effortDefault: efforts.includes(meta.effortDefault) ? meta.effortDefault : undefined,
    declaredMetadata: true,
    effortPatch: { reasoning_effort: '$effort' },
    effortOffPatch: efforts.includes('none') ? { reasoning_effort: 'none' } : undefined,
  }
}

export function mergeMetadata(rows, previous = []) {
  const old = new Map(previous.map(row => [row.id, row]))
  const next = new Map()
  for (const raw of rows) {
    const row = modelMetadata(raw)
    if (!row) return null
    if (next.has(row.id)) continue
    const merged = { ...old.get(row.id), ...row }
    if (row.efforts && !row.effortDefault) delete merged.effortDefault
    if (row.efforts?.some(id => id !== 'none') && row.reasoning === undefined && old.get(row.id)?.reasoning === false) delete merged.reasoning
    next.set(row.id, modelMetadata(merged))
  }
  return [...next.values()]
}

// Public projection shared by SDK extensions, DSH discovery and management.
export function modelFeatures(row) {
  const { reasoning, efforts, effortDefault, maxContextWindow } = row
  return Object.fromEntries(Object.entries({ reasoning, efforts, effortDefault, maxContextWindow })
    .filter(([, value]) => value !== undefined))
}
