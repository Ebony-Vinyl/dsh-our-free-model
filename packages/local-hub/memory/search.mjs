const CJK = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]/
const TOKEN = /[a-z0-9_]+|[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]+/gi

export function tokenize(value) {
  const text = String(value ?? '').normalize('NFKC').toLowerCase()
  const tokens = []
  for (const match of text.matchAll(TOKEN)) {
    const word = match[0]
    if (CJK.test(word)) {
      const chars = [...word]
      for (let index = 0; index < chars.length; index++) {
        tokens.push(chars[index])
        if (index + 1 < chars.length) tokens.push(chars[index] + chars[index + 1])
      }
    } else tokens.push(word)
  }
  return tokens
}

export function validVector(value, dimension = null) {
  if (!Array.isArray(value) || value.length < 1 || value.length > 512
    || value.some(item => typeof item !== 'number' || !Number.isFinite(item))
    || !value.some(item => item !== 0)
    || dimension !== null && value.length !== dimension) return null
  return value
}

export function cosineSimilarity(left, right) {
  if (!validVector(left) || !validVector(right, left.length)) return null
  const leftScale = Math.max(...left.map(Math.abs)), rightScale = Math.max(...right.map(Math.abs))
  let product = 0, leftNorm = 0, rightNorm = 0
  for (let index = 0; index < left.length; index++) {
    const leftValue = left[index] / leftScale, rightValue = right[index] / rightScale
    product += leftValue * rightValue
    leftNorm += leftValue * leftValue
    rightNorm += rightValue * rightValue
  }
  if (leftNorm === 0 || rightNorm === 0) return null
  return Math.max(-1, Math.min(1, product / Math.sqrt(leftNorm * rightNorm)))
}

function prepare(memories) {
  return memories.map(memory => {
    const tokens = tokenize(`${memory.text} ${memory.tags.join(' ')}`)
    const counts = new Map()
    for (const token of tokens) counts.set(token, (counts.get(token) ?? 0) + 1)
    return { memory, counts, length: tokens.length }
  })
}

export function lexicalScore(documents, queryTokens) {
  const total = documents.length
  if (!total || !queryTokens.length) return new Map()
  const df = new Map()
  let totalLength = 0
  for (const document of documents) {
    totalLength += document.length
    for (const token of document.counts.keys()) df.set(token, (df.get(token) ?? 0) + 1)
  }
  const average = totalLength / total || 1
  const result = new Map()
  for (const document of documents) {
    let raw = 0
    for (const token of queryTokens) {
      const tf = document.counts.get(token) ?? 0
      if (!tf) continue
      const idf = Math.log(1 + (total - (df.get(token) ?? 0) + 0.5) / ((df.get(token) ?? 0) + 0.5))
      raw += idf * (tf * 2.2) / (tf + 1.2 * (0.25 + 0.75 * document.length / average))
    }
    result.set(document.memory.id, raw > 0 ? raw / (raw + 1.5) : 0)
  }
  return result
}

export function recency(updatedAt, now, halfLifeDays = 45) {
  const time = Date.parse(updatedAt)
  if (!Number.isFinite(time)) return 0
  const ageDays = Math.max(0, now - time) / 86_400_000
  return Math.exp(-ageDays / halfLifeDays)
}

/**
 * Score candidate memories with lexical, recency, importance and pinned boosts.
 * Optional vectors let callers blend cosine similarity when an embed port exists.
 * @param {Array<object>} memories
 * @param {{ query?: string, now?: number, queryVector?: number[] | null, vectors?: Map<string, number[]> }} options
 */
export function rank(memories, { query = '', now = Date.now(), queryVector = null, vectors = new Map() } = {}) {
  const queryTokens = [...new Set(tokenize(query))]
  const documents = prepare(memories)
  const lexical = lexicalScore(documents, queryTokens)
  const hasQuery = queryTokens.length > 0
  const hasVectors = hasQuery && Array.isArray(queryVector)
  const result = []
  for (const document of documents) {
    const memory = document.memory
    const lexicalValue = lexical.get(memory.id) ?? 0
    const recencyValue = recency(memory.lastUsedAt ?? memory.updatedAt, now)
    const importanceValue = memory.importance
    const pinValue = memory.pinned ? 1 : 0
    let embeddingValue
    if (hasVectors) {
      const similarity = cosineSimilarity(queryVector, vectors.get(memory.id))
      if (similarity !== null) embeddingValue = (similarity + 1) / 2
    }
    let score
    if (!hasQuery) score = recencyValue * 0.35 + importanceValue * 0.45 + pinValue * 0.2
    else if (embeddingValue !== undefined) score = lexicalValue * 0.4 + embeddingValue * 0.35 + recencyValue * 0.1 + importanceValue * 0.1 + pinValue * 0.05
    else score = lexicalValue * 0.65 + recencyValue * 0.15 + importanceValue * 0.15 + pinValue * 0.05
    result.push({
      memory,
      score: Math.round(score * 1e6) / 1e6,
      signals: {
        lexical: Math.round(lexicalValue * 1e6) / 1e6,
        recency: Math.round(recencyValue * 1e6) / 1e6,
        importance: Math.round(importanceValue * 1e6) / 1e6,
        ...(embeddingValue === undefined ? {} : { embedding: Math.round(embeddingValue * 1e6) / 1e6 }),
      },
    })
  }
  return result.sort((left, right) => right.score - left.score
    || Number(right.memory.pinned) - Number(left.memory.pinned)
    || String(right.memory.updatedAt).localeCompare(String(left.memory.updatedAt))
    || left.memory.id.localeCompare(right.memory.id))
}

export function filterMemories(memories, { scope, project, kinds, includeArchived = false } = {}) {
  return memories.filter(memory => (includeArchived || !memory.archived)
    && (scope === undefined || memory.scope === scope)
    && (project === undefined || memory.project === project)
    && (kinds === undefined || kinds.includes(memory.kind)))
}
