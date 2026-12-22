export const WORKFLOW_SCHEMA = 'ofm.workflow/1'
export const MAX_NODES = 100
export const MAX_EDGES = 300
export const MAX_TASKS = 80
export const MAX_WORKFLOWS = 200
export const MAX_RUNS = 100
export const MAX_TEXT = 32000
export const MAX_DOCUMENT_BYTES = 256 * 1024
export const MAX_OUTPUT_BYTES = 256 * 1024
export const MAX_STORED_OUTPUT_BYTES = 24 * 1024
export const MAX_STORED_LOG_BYTES = 8 * 1024
export const MAX_RUN_STORE_BYTES = 8 * 1024 * 1024 - 64 * 1024
export const MAX_ACTIVE_RUNS = 8
export const DEFAULT_RUN_TIMEOUT_MS = 30 * 60 * 1000
export const MAX_RUN_TIMEOUT_MS = 2 * 60 * 60 * 1000
export const DEFAULT_CONCURRENCY = 4
export const MAX_CONCURRENCY = 8

export const TASK_DIFFICULTIES = Object.freeze(['easy', 'medium', 'hard', 'expert'])
export const TASK_STATUSES = Object.freeze(['todo', 'in_progress', 'pending_acceptance', 'done', 'blocked'])
export const TASK_SOURCES = Object.freeze(['ai', 'markdown', 'manual', 'derived'])
export const TASK_ID = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/

export const NODE_TYPES = Object.freeze({
  trigger: { inputs: [], outputs: ['out'] },
  prompt: { inputs: ['in'], outputs: ['out'] },
  llm: { inputs: ['in'], outputs: ['out'] },
  agent: { inputs: ['in'], outputs: ['out'] },
  knowledge: { inputs: ['in'], outputs: ['out'] },
  memory: { inputs: ['in'], outputs: ['out'] },
  tool: { inputs: ['in'], outputs: ['out'] },
  web_fetch: { inputs: ['in'], outputs: ['out'] },
  code: { inputs: ['in'], outputs: ['out'] },
  parallel: { inputs: ['in'], outputs: ['out'] },
  condition: { inputs: ['in'], outputs: ['true', 'false'] },
  switch: { inputs: ['in'], outputs: ['default'] },
  loop: { inputs: ['in'], outputs: ['out'] },
  approval: { inputs: ['in'], outputs: ['approved', 'rejected'] },
  code_review: { inputs: ['in'], outputs: ['out'] },
  output: { inputs: ['in'], outputs: [] },
})

export const NODE_TYPE_LIST = Object.freeze(Object.keys(NODE_TYPES))

export function nodePorts(node) {
  const spec = NODE_TYPES[node?.type]
  if (!spec) return { inputs: [], outputs: [] }
  if (node.type === 'switch') {
    const cases = Array.isArray(node.config?.cases) ? node.config.cases : []
    const ids = cases.map(row => row?.id).filter(id => typeof id === 'string' && /^[a-zA-Z][a-zA-Z0-9_-]{0,31}$/.test(id))
    return { inputs: spec.inputs, outputs: [...ids.map(id => `case:${id}`), 'default'] }
  }
  return { inputs: [...spec.inputs], outputs: [...spec.outputs] }
}

export const TABLE_OF_SECRET_KEYS = new Set([
  '__proto__', 'prototype', 'constructor', 'baseUrl', 'endpoint', 'headers', 'authorization', 'cookie',
  'token', 'apiKey', 'credential', 'secret', 'password', 'port', 'pid', 'dataDir', 'executable', 'env',
])

export function jsonByteLength(value) {
  let encoded
  try { encoded = JSON.stringify(value ?? null) } catch { encoded = 'null' }
  if (encoded === undefined) encoded = 'null'
  return Buffer.byteLength(encoded, 'utf8')
}

function sliceBoundary(value, end) {
  if (end <= 0) return ''
  if (end >= value.length) return value
  const last = value.charCodeAt(end - 1)
  if (last >= 0xd800 && last <= 0xdbff) {
    const next = value.charCodeAt(end)
    if (next >= 0xdc00 && next <= 0xdfff) return value.slice(0, end - 1)
  }
  return value.slice(0, end)
}

export function boundedText(value, maxBytes) {
  if (typeof value !== 'string' || Buffer.byteLength(value, 'utf8') <= maxBytes) return value
  let low = 0, high = value.length
  while (low < high) {
    const middle = Math.ceil((low + high) / 2)
    if (Buffer.byteLength(sliceBoundary(value, middle), 'utf8') <= maxBytes) low = middle
    else high = middle - 1
  }
  return sliceBoundary(value, low)
}

export function boundedJson(value, maxBytes) {
  let encoded
  try { encoded = JSON.stringify(value ?? null) } catch { encoded = 'null' }
  if (encoded === undefined) encoded = 'null'
  if (Buffer.byteLength(encoded, 'utf8') <= maxBytes) return JSON.parse(encoded)
  const wrap = preview => JSON.stringify({ truncated: true, preview })
  if (Buffer.byteLength(wrap(''), 'utf8') > maxBytes) return { truncated: true, preview: '' }
  let low = 0, high = encoded.length
  while (low < high) {
    const middle = Math.ceil((low + high) / 2)
    if (Buffer.byteLength(wrap(sliceBoundary(encoded, middle)), 'utf8') <= maxBytes) low = middle
    else high = middle - 1
  }
  return { truncated: true, preview: sliceBoundary(encoded, low) }
}
