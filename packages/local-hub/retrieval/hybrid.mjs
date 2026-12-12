import { LocalHubError } from '../contracts.mjs'

const invalid = () => { throw new LocalHubError('LH_INVALID_INPUT', 400) }

export function validateVector(value, dimension = null) {
  if (!Array.isArray(value) || !value.length || value.length > 8192
    || value.some(number => typeof number !== 'number' || !Number.isFinite(number))
    || dimension !== null && value.length !== dimension || !value.some(number => number !== 0)) invalid()
  return value.slice()
}

export function embeddingVectors(result, count, dimension = null) {
  let vectors = Array.isArray(result) ? result : result?.vectors
  if (vectors === undefined && Array.isArray(result?.data)) {
    const rows = result.data.slice().sort((left, right) => left.index - right.index)
    if (rows.some((row, index) => row.index !== index)) invalid()
    vectors = rows.map(row => row.embedding)
  }
  if (!Array.isArray(vectors) || vectors.length !== count) invalid()
  let expected = dimension
  return vectors.map(vector => {
    const checked = validateVector(vector, expected)
    expected ??= checked.length
    return checked
  })
}

export function cosineSimilarity(left, right) {
  validateVector(left)
  validateVector(right, left.length)
  const leftScale = Math.max(...left.map(Math.abs)), rightScale = Math.max(...right.map(Math.abs))
  let product = 0, leftNorm = 0, rightNorm = 0
  for (let index = 0; index < left.length; index++) {
    const leftValue = left[index] / leftScale, rightValue = right[index] / rightScale
    product += leftValue * rightValue
    leftNorm += leftValue * leftValue
    rightNorm += rightValue * rightValue
  }
  return Math.max(-1, Math.min(1, product / Math.sqrt(leftNorm * rightNorm)))
}

export function reciprocalRankFusion(keyword, vector = [], { keywordWeight = 1, vectorWeight = 1, k = 60 } = {}) {
  if (!Array.isArray(keyword) || !Array.isArray(vector) || !Number.isFinite(k) || k <= 0
    || [keywordWeight, vectorWeight].some(weight => !Number.isFinite(weight) || weight < 0 || weight > 1000)
    || keywordWeight + vectorWeight === 0) invalid()
  const hits = new Map()
  for (const [ranking, weight, key] of [[keyword, keywordWeight, 'keywordScore'], [vector, vectorWeight, 'vectorScore']]) {
    const seen = new Set()
    for (const [index, hit] of ranking.entries()) {
      if (typeof hit?.chunkId !== 'string' || !Number.isFinite(hit.score) || seen.has(hit.chunkId)) invalid()
      seen.add(hit.chunkId)
      if (weight === 0) continue
      const row = hits.get(hit.chunkId) ?? { chunkId: hit.chunkId, score: 0, keywordScore: 0, vectorScore: null }
      row.score += weight / (k + index + 1)
      row[key] = hit.score
      hits.set(hit.chunkId, row)
    }
  }
  return [...hits.values()].sort((left, right) => right.score - left.score || left.chunkId.localeCompare(right.chunkId))
}
