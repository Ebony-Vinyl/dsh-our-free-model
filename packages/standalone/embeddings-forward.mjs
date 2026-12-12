import fs from 'node:fs'
import { postAggregateJson } from '../../src/aggregate.js'
import { getProvider, parseProviderModelId } from '../../src/providers/index.js'

const MAX_INPUT_ITEMS = 2048
const MAX_INPUT_CHARS = 8192
const CAPABILITIES = new URL('../../src/providers/nvidia-capabilities.json', import.meta.url)

let capabilityIndex = null
function verifiedEmbeddings() {
  if (capabilityIndex) return capabilityIndex
  try {
    const rows = JSON.parse(fs.readFileSync(CAPABILITIES, 'utf8'))
    capabilityIndex = new Map(rows.filter(row => row?.kind === 'embedding').map(row => [row.id, row.verified === true]))
  } catch {
    capabilityIndex = new Map()
  }
  return capabilityIndex
}

/** The forward port already owns the key check; this only resolves the model
 * row to a provider and reads the registry's capability kind. */
function resolveTarget(catalog, model) {
  const row = catalog.find(entry => entry?.id === model)
  if (!row) throw Object.assign(new Error(`model "${model}" was not found`), { code: 'model_not_found' })
  const parsed = parseProviderModelId(model)
  if (!parsed) throw Object.assign(new Error('the embeddings model has no provider prefix'), { code: 'model_not_found' })
  const declared = getProvider(parsed.providerId)?.models?.find(entry => entry.id === parsed.modelId)
  const verified = verifiedEmbeddings().get(parsed.modelId)
  return { providerId: parsed.providerId, modelId: parsed.modelId, kind: declared?.kind ?? 'chat', verified }
}

function validateInput(input) {
  if (typeof input === 'string') {
    if (input.length === 0 || input.length > MAX_INPUT_CHARS) return '`input` must be 1-8192 characters'
    return null
  }
  if (!Array.isArray(input) || input.length === 0 || input.length > MAX_INPUT_ITEMS) return '`input` must be a non-empty string or array'
  for (const item of input) {
    if (typeof item === 'string') {
      if (item.length === 0 || item.length > MAX_INPUT_CHARS) return 'each `input` string must be 1-8192 characters'
      continue
    }
    if (Array.isArray(item) && item.length > 0 && item.every(value => Number.isSafeInteger(value) && value >= 0)) continue
    return '`input` arrays must contain strings or token arrays'
  }
  return null
}

export function createEmbeddingsForward({ aggregate, catalog, log = console } = {}) {
  if (typeof aggregate !== 'function' || typeof catalog !== 'function') throw new TypeError('embeddings forward needs aggregate and catalog readers')
  return async function embeddings(body, { signal } = {}) {
    const problem = validateInput(body?.input)
    if (problem) return { status: 400, text: JSON.stringify({ error: { type: 'invalid_request_error', message: problem } }) }
    const target = resolveTarget(catalog(), body.model)
    if (target.kind !== 'embedding' || target.verified === false) {
      return { status: 400, text: JSON.stringify({ error: { type: 'invalid_request_error', message: `model "${body.model}" is not an embeddings model` } }) }
    }
    const result = await postAggregateJson({
      config: aggregate(),
      providerId: target.providerId,
      modelId: target.modelId,
      path: '/embeddings',
      body: { ...body, model: target.modelId },
      signal,
    })
    return { status: result.status, headers: result.headers, text: result.text }
  }
}
