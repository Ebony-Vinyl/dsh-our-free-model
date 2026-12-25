import { open } from 'node:fs/promises'

/** GGUF v2/v3 directory reader. Reads metadata only; never maps tensor payloads. */
export const GGUF_TYPES = Object.freeze({ UINT8: 0, INT8: 1, UINT16: 2, INT16: 3, UINT32: 4, INT32: 5, FLOAT32: 6, BOOL: 7, STRING: 8, ARRAY: 9, UINT64: 10, INT64: 11, FLOAT64: 12 })
// ggml_type -> [name, elements per block, stored bytes per block]. Unknown types
// remain unknown rather than assuming a bits-per-weight approximation.
export const TENSOR_TYPES = Object.freeze(Object.fromEntries([
  [0, 'F32', 1, 4], [1, 'F16', 1, 2], [2, 'Q4_0', 32, 18], [3, 'Q4_1', 32, 20],
  [6, 'Q5_0', 32, 22], [7, 'Q5_1', 32, 24], [8, 'Q8_0', 32, 34], [9, 'Q8_1', 32, 40],
  [10, 'Q2_K', 256, 84], [11, 'Q3_K', 256, 110], [12, 'Q4_K', 256, 144],
  [13, 'Q5_K', 256, 176], [14, 'Q6_K', 256, 210], [15, 'Q8_K', 256, 292],
  [16, 'IQ2_XXS', 256, 66], [17, 'IQ2_XS', 256, 74], [18, 'IQ3_XXS', 256, 98],
  [19, 'IQ1_S', 256, 50], [20, 'IQ4_NL', 32, 18], [21, 'IQ3_S', 256, 110],
  [22, 'IQ2_S', 256, 82], [23, 'IQ4_XS', 256, 136], [24, 'I8', 1, 1],
  [25, 'I16', 1, 2], [26, 'I32', 1, 4], [27, 'I64', 1, 8], [28, 'F64', 1, 8],
  [29, 'IQ1_M', 256, 56], [30, 'BF16', 1, 2], [34, 'TQ1_0', 256, 54], [35, 'TQ2_0', 256, 66],
].map(([id, name, block, bytes]) => [id, Object.freeze({ name, block, bytes })])))
const widths = { 0: 1, 1: 1, 2: 2, 3: 2, 4: 4, 5: 4, 6: 4, 7: 1, 10: 8, 11: 8, 12: 8 }
const invalid = code => { const error = new Error(code); error.code = code; throw error }
const safe = value => {
  if (value > BigInt(Number.MAX_SAFE_INTEGER) || value < 0n) invalid('GGUF_RANGE')
  return Number(value)
}

export function tensorBytes(shape, type) {
  const info = TENSOR_TYPES[type]
  if (!info) return null
  if (!shape.length || shape.some(n => !Number.isSafeInteger(n) || n <= 0)) invalid('GGUF_SHAPE')
  const rows = shape.slice(1).reduce((n, d) => n * BigInt(d), 1n)
  return safe(((BigInt(shape[0]) + BigInt(info.block) - 1n) / BigInt(info.block)) * BigInt(info.bytes) * rows)
}

/** source: Buffer/Uint8Array or an explicitly chosen filename. Arrays and strings
 * above the capture bounds are skipped, not allocated. Offsets remain exact. */
export async function readGguf(source, { maxStringBytes = 1024 * 1024, maxArrayItems = 4096, maxEntries = 2_000_000, signal } = {}) {
  const memory = source instanceof Uint8Array ? Buffer.from(source.buffer, source.byteOffset, source.byteLength) : null
  const file = memory ? null : await open(source, 'r')
  const length = memory?.length ?? (await file.stat()).size
  let offset = 0, pageStart = -1, page = Buffer.alloc(0), bigEndian = false
  const check = count => {
    signal?.throwIfAborted()
    if (!Number.isSafeInteger(count) || count < 0 || offset + count > length) invalid('GGUF_TRUNCATED')
  }
  async function bytes(count) {
    check(count)
    if (memory) { const b = memory.subarray(offset, offset + count); offset += count; return b }
    if (offset < pageStart || offset + count > pageStart + page.length) {
      const buffer = Buffer.alloc(Math.min(Math.max(65536, count), length - offset))
      let done = 0
      while (done < buffer.length) {
        const result = await file.read(buffer, done, buffer.length - done, offset + done)
        if (!result.bytesRead) invalid('GGUF_TRUNCATED')
        done += result.bytesRead
      }
      pageStart = offset; page = buffer
    }
    const result = page.subarray(offset - pageStart, offset - pageStart + count)
    offset += count; return result
  }
  const skip = count => { check(count); offset += count }
  const u32 = async () => (await bytes(4))[bigEndian ? 'readUInt32BE' : 'readUInt32LE']()
  const u64 = async () => (await bytes(8))[bigEndian ? 'readBigUInt64BE' : 'readBigUInt64LE']()
  async function string(capture = true, key = false) {
    const size = safe(await u64())
    if (key && size > 4096) invalid('GGUF_KEY_TOO_LONG')
    if (!capture || size > maxStringBytes) { skip(size); return { omitted: true, bytes: size } }
    return (await bytes(size)).toString('utf8')
  }
  async function value(type, capture = true, depth = 0) {
    if (depth > 8) invalid('GGUF_DEPTH')
    if (type === 8) return string(capture)
    if (type === 9) {
      const elementType = await u32(), count = safe(await u64())
      if (!(elementType in widths) && ![8, 9].includes(elementType)) invalid('GGUF_VALUE_TYPE')
      const keep = capture && count <= maxArrayItems
      if (!keep && widths[elementType]) {
        skip(safe(BigInt(count) * BigInt(widths[elementType])))
      } else {
        const result = keep ? [] : null
        for (let i = 0; i < count; i++) { const item = await value(elementType, keep, depth + 1); if (keep) result.push(item) }
        if (keep) return result
      }
      return { omitted: true, elementType, length: count }
    }
    const width = widths[type]
    if (!width) invalid('GGUF_VALUE_TYPE')
    if (!capture) { skip(width); return null }
    const buffer = await bytes(width), suffix = bigEndian ? 'BE' : 'LE'
    if (type === 0) return buffer.readUInt8()
    if (type === 1) return buffer.readInt8()
    if (type === 7) return buffer.readUInt8() !== 0
    if ([10, 11].includes(type)) {
      const n = buffer[`${type === 10 ? 'readBigUInt64' : 'readBigInt64'}${suffix}`]()
      return n >= BigInt(Number.MIN_SAFE_INTEGER) && n <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(n) : n.toString()
    }
    const method = { 2: 'readUInt16', 3: 'readInt16', 4: 'readUInt32', 5: 'readInt32', 6: 'readFloat', 12: 'readDouble' }[type]
    return buffer[method + suffix]()
  }
  try {
    const magic = (await bytes(4)).toString('ascii')
    if (!['GGUF', 'FUGG'].includes(magic)) invalid('GGUF_MAGIC')
    const versionBytes = await bytes(4)
    bigEndian = magic === 'FUGG' || versionBytes.readUInt32LE() > 3
    const version = versionBytes[bigEndian ? 'readUInt32BE' : 'readUInt32LE']()
    if (![2, 3].includes(version)) invalid('GGUF_VERSION')
    const tensorCount = safe(await u64()), metadataCount = safe(await u64())
    if (tensorCount > maxEntries || metadataCount > maxEntries) invalid('GGUF_ENTRY_LIMIT')
    const metadata = Object.create(null)
    for (let i = 0; i < metadataCount; i++) {
      const key = await string(true, true)
      if (Object.hasOwn(metadata, key)) invalid('GGUF_DUPLICATE_KEY')
      metadata[key] = await value(await u32())
    }
    const tensors = []
    for (let i = 0; i < tensorCount; i++) {
      const name = await string(true, true), dimensions = await u32()
      if (dimensions < 1 || dimensions > 4) invalid('GGUF_SHAPE')
      const shape = []
      for (let d = 0; d < dimensions; d++) shape.push(safe(await u64()))
      const typeId = await u32(), tensorOffset = safe(await u64())
      tensors.push({ name, shape, typeId, type: TENSOR_TYPES[typeId]?.name ?? 'UNKNOWN', offset: tensorOffset, size: tensorBytes(shape, typeId) })
    }
    const alignment = metadata['general.alignment'] ?? 32
    if (!Number.isInteger(alignment) || alignment < 1 || alignment > 65536 || (alignment & (alignment - 1))) invalid('GGUF_ALIGNMENT')
    const architecture = metadata['general.architecture'] ?? null
    const field = key => typeof architecture === 'string' ? metadata[`${architecture}.${key}`] ?? null : null
    return {
      version, bigEndian, architecture, n_layers: field('block_count'), n_experts: field('expert_count'),
      expert_used_count: field('expert_used_count'), n_ctx_train: field('context_length'),
      embedding_length: field('embedding_length'), tokenizer_model: metadata['tokenizer.ggml.model'] ?? null,
      n_head: field('attention.head_count'), n_head_kv: field('attention.head_count_kv'),
      head_dim_k: field('attention.key_length'), head_dim_v: field('attention.value_length'),
      metadata, tensors, tensorBytes: tensors.some(t => t.size === null) ? null : tensors.reduce((n, t) => n + t.size, 0),
      metadataBytes: offset, dataOffset: Math.ceil(offset / alignment) * alignment, fileBytes: length,
    }
  } finally { await file?.close() }
}
export const parseGguf = readGguf
