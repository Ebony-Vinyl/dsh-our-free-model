import { LocalHubError } from '../contracts.mjs'

export function tokenize(text) {
  if (typeof text !== 'string') throw new LocalHubError('LH_INVALID_INPUT', 400)
  const tokens = []
  for (const match of text.normalize('NFKC').toLowerCase().matchAll(/[\p{Script=Han}]+|(?:(?!\p{Script=Han})[\p{L}\p{N}])+/gu)) {
    const word = match[0]
    if (/^\p{Script=Han}/u.test(word)) {
      const characters = Array.from(word)
      if (characters.length === 1) tokens.push(word)
      else for (let index = 0; index < characters.length - 1; index++) tokens.push(characters[index] + characters[index + 1])
    } else tokens.push(word)
  }
  return tokens
}

export function createBM25Index(chunks, { k1 = 1.5, b = 0.75 } = {}) {
  if (!Array.isArray(chunks) || !Number.isFinite(k1) || k1 <= 0 || !Number.isFinite(b) || b < 0 || b > 1) throw new LocalHubError('LH_INVALID_INPUT', 400)
  const rows = [], frequencies = new Map()
  let totalLength = 0
  for (const chunk of chunks) {
    const terms = tokenize(chunk.text), counts = new Map()
    for (const term of terms) counts.set(term, (counts.get(term) ?? 0) + 1)
    for (const term of counts.keys()) frequencies.set(term, (frequencies.get(term) ?? 0) + 1)
    rows.push({ chunkId: chunk.chunkId, counts, length: terms.length })
    totalLength += terms.length
  }
  const averageLength = totalLength / Math.max(rows.length, 1) || 1
  return Object.freeze({
    search(query) {
      const terms = [...new Set(tokenize(query))], hits = []
      for (const row of rows) {
        let score = 0
        for (const term of terms) {
          const frequency = row.counts.get(term) ?? 0
          if (!frequency) continue
          const documentFrequency = frequencies.get(term)
          const idf = Math.log1p((rows.length - documentFrequency + 0.5) / (documentFrequency + 0.5))
          score += idf * frequency * (k1 + 1) / (frequency + k1 * (1 - b + b * row.length / averageLength))
        }
        if (score > 0) hits.push({ chunkId: row.chunkId, score })
      }
      return hits.sort((left, right) => right.score - left.score || left.chunkId.localeCompare(right.chunkId))
    },
  })
}
