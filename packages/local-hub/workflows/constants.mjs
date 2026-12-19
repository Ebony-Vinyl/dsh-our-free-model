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
