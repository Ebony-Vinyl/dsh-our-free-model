import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { readGguf, tensorBytes } from '../gguf.mjs'

export function fixture(entries = [], tensors = []) {
  const chunks = []
  const u32 = n => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b }
  const u64 = n => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b }
  const str = s => Buffer.concat([u64(Buffer.byteLength(s)), Buffer.from(s)])
  const val = (t, v) => t === 8 ? str(v) : t === 9 ? Buffer.concat([u32(v.type), u64(v.items.length), ...v.items.map(x => val(v.type, x))]) : t === 10 ? u64(v) : u32(v)
  chunks.push(Buffer.from('GGUF'), u32(3), u64(tensors.length), u64(entries.length))
  for (const [key, type, v] of entries) chunks.push(str(key), u32(type), val(type, v))
  for (const t of tensors) chunks.push(str(t.name), u32(t.shape.length), ...t.shape.map(u64), u32(t.type), u64(t.offset ?? 0))
  return Buffer.concat(chunks)
}

test('metadata and quantized tensor rows are exact without tensor payload', async () => {
  const b = fixture([
    ['general.architecture', 8, 'llama'], ['llama.block_count', 4, 12], ['llama.expert_count', 4, 8],
    ['llama.expert_used_count', 4, 2], ['llama.context_length', 4, 8192], ['llama.embedding_length', 4, 768],
    ['tokenizer.ggml.model', 8, 'gpt2'], ['huge.number', 10, 18446744073709551615n],
  ], [{ name: 'blk.0.attn_q.weight', shape: [256, 8], type: 12 }])
  const meta = await readGguf(b)
  assert.equal(meta.architecture, 'llama'); assert.equal(meta.n_layers, 12)
  assert.equal(meta.expert_used_count, 2); assert.equal(meta.n_ctx_train, 8192)
  assert.equal(meta.tokenizer_model, 'gpt2'); assert.equal(meta.tensors[0].size, 144 * 8)
  assert.equal(meta.metadata['huge.number'], '18446744073709551615')
  assert.equal(tensorBytes([33, 3], 8), 2 * 34 * 3)
  assert.equal(meta.dataOffset % 32, 0)
})

test('large arrays and strings are skipped and subsequent fields still parse', async () => {
  const b = fixture([
    ['tokenizer.ggml.tokens', 9, { type: 8, items: Array(20000).fill('abcdefgh') }],
    ['large', 8, 'z'.repeat(10000)], ['general.architecture', 8, 'llama'],
  ])
  const dir = await mkdtemp(join(tmpdir(), 'ofm-gguf-'))
  try {
    await writeFile(join(dir, 'test.gguf'), b)
    const m = await readGguf(join(dir, 'test.gguf'), { maxArrayItems: 20, maxStringBytes: 1000 })
    assert.deepEqual(m.metadata['tokenizer.ggml.tokens'], { omitted: true, elementType: 8, length: 20000 })
    assert.equal(m.metadata.large.bytes, 10000); assert.equal(m.architecture, 'llama')
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('rejects truncated, unknown kv, duplicate and unsafe tensor dimensions', async () => {
  await assert.rejects(readGguf(Buffer.from('GGUF')), { code: 'GGUF_TRUNCATED' })
  await assert.rejects(readGguf(fixture([['a', 4, 1], ['a', 4, 2]])), { code: 'GGUF_DUPLICATE_KEY' })
  await assert.rejects(readGguf(fixture([], [{ name: 'bad', shape: [0], type: 1 }])) , { code: 'GGUF_SHAPE' })
  const meta = await readGguf(fixture([], [{ name: 'new-format', shape: [32], type: 999 }]))
  assert.equal(meta.tensorBytes, null)
})
