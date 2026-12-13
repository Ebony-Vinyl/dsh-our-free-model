import fs from 'node:fs'
import { postAggregateJson } from '../../src/aggregate.js'
import { getProvider, parseProviderModelId } from '../../src/providers/index.js'

const MAX_INPUT_ITEMS = 2048
const MAX_INPUT_CHARS = 8192
const CAPABILITIES = new URL('../../src/providers/nvidia-capabilities.json', import.meta.url)

let capabilityIndex = null
let capabilityFailure = ''
function verifiedEmbeddings() {
  if (capabilityIndex) return capabilityIndex
  try {
    const rows = JSON.parse(fs.readFileSync(CAPABILITIES, 'utf8'))
    capabilityIndex = new Map(rows.filter(row => row?.kind === 'embedding').map(row => [row.id, {
      kind: row.kind,
      verified: row.verified === true,
      dimensions: Number.isSafeInteger(row.dimensions) && row.dimensions > 0 ? row.dimensions : null,
    }]))
  } catch (error) {
    // 读取失败不能缓存成空表：那样一次瞬时错误会让本进程此后永远把所有模型
    // 判成"不是 embeddings 模型"，且错误信息完全不指向真实原因。
    if (capabilityFailure !== String(error?.message ?? error)) {
      capabilityFailure = String(error?.message ?? error)
      console.warn(`our-free-model: embeddings capability table is unreadable (${capabilityFailure})`)
    }
    return new Map()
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
  const capability = parsed.providerId === 'nvidia_nim' ? verifiedEmbeddings().get(parsed.modelId) : undefined
  return {
    providerId: parsed.providerId,
    modelId: parsed.modelId,
    kind: declared?.kind ?? capability?.kind ?? 'chat',
    verified: capability?.verified === true,
    dimensions: capability?.dimensions ?? null,
  }
}

function embeddingResponseMatchesDimensions(text, dimensions, encodingFormat) {
  let payload
  try { payload = JSON.parse(text) } catch { return false }
  if (!Array.isArray(payload?.data) || payload.data.length === 0) return false
  return payload.data.every(row => {
    const embedding = row?.embedding
    if (Array.isArray(embedding)) return embedding.length === dimensions
    if (encodingFormat === 'base64' && typeof embedding === 'string') {
      return Buffer.from(embedding, 'base64').byteLength === dimensions * Float32Array.BYTES_PER_ELEMENT
    }
    return false
  })
}

function invalidEmbeddingResponse() {
  return {
    status: 502,
    headers: { 'content-type': 'application/json' },
    text: JSON.stringify({ error: { type: 'server_error', message: 'The upstream embedding dimensions did not match the verified model.' } }),
  }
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

function validateDimensions(dimensions) {
  if (dimensions === undefined) return null
  return Number.isSafeInteger(dimensions) && dimensions > 0 ? null : '`dimensions` must be a positive integer'
}

export function createEmbeddingsForward({ aggregate, catalog, access, log = console } = {}) {
  if (typeof aggregate !== 'function' || typeof catalog !== 'function') throw new TypeError('embeddings forward needs aggregate and catalog readers')
  return async function embeddings(body, { signal } = {}) {
    const problem = validateInput(body?.input) ?? validateDimensions(body?.dimensions)
    if (problem) return { status: 400, text: JSON.stringify({ error: { type: 'invalid_request_error', message: problem } }) }
    const target = resolveTarget(catalog(), body.model)
    if (target.kind !== 'embedding' || target.verified !== true || target.dimensions === null) {
      return { status: 400, text: JSON.stringify({ error: { type: 'invalid_request_error', message: `model "${body.model}" is not an embeddings model` } }) }
    }
    const result = await postAggregateJson({
      config: aggregate(),
      providerId: target.providerId,
      modelId: target.modelId,
      path: '/embeddings',
      body: { ...body, model: target.modelId },
      signal,
      access,
    })
    if (result.status >= 200 && result.status < 300) {
      const dimensions = body.dimensions ?? target.dimensions
      if (!Number.isSafeInteger(dimensions) || dimensions <= 0
        || !embeddingResponseMatchesDimensions(result.text, dimensions, body.encoding_format)) return invalidEmbeddingResponse()
    }
    return { status: result.status, headers: result.headers, text: result.text }
  }
}
