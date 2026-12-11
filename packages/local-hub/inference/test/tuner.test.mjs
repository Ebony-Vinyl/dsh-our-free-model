import test from 'node:test'
import assert from 'node:assert/strict'
import { planLlamaServer, tuneLlamaServer } from '../tuner.mjs'
const G = 1024 ** 3
const model = (bytes = 4 * G, moe = false) => ({ architecture: 'llama', n_layers: 32, n_experts: moe ? 8 : 0, expert_used_count: moe ? 2 : 0, n_ctx_train: 32768, embedding_length: 4096, n_head: 32, n_head_kv: 8, tensors: Array.from({ length: 32 }, (_, i) => ({ name: `blk.${i}.${moe ? 'ffn_up_exps' : 'attn_q'}.weight`, size: bytes / 32 })) })
const hardware = (vram = [], unified = false) => ({ ram: { physicalBytes: 96 * G, availableBytes: 80 * G }, devices: vram.map((n, i) => ({ id: `g${i}`, name: 'GPU', backendCandidates: [unified ? 'metal' : 'cuda'], dedicatedBytes: n * G, freeBytes: n * G, budgetBytes: n * G, unified })) })

for (const size of [8, 12, 16, 24]) test(`golden ${size}GB: full offload and explicit safe server flags`, () => {
  const p = planLlamaServer(model(), hardware([size]), { context: 4096 })
  assert.equal(p.refused, false); assert.equal(p.tier, `${size}gb`); assert.equal(p.resolved.gpuLayers, 32)
  assert.equal(p.resolved.context, 4096); assert.equal(p.resolved.cacheTypeK, 'f16')
  assert.ok(p.argv.includes('--jinja')); assert.deepEqual(p.argv.slice(-4), ['--host', '127.0.0.1', '--port', '0'])
  assert.ok(p.estimates.vram[0].bytes <= p.estimates.vram[0].budget)
})
test('golden CPU tier0 uses no GPU or KV offload', () => {
  const p = planLlamaServer(model(), hardware())
  assert.equal(p.tier, 'tier0'); assert.equal(p.resolved.gpuLayers, 0)
  assert.ok(p.argv.includes('--no-kv-offload')); assert.equal(p.resolved.ubatch, 128)
})
test('golden 32GB+ MoE places reviewed experts on CPU without pruning', () => {
  const m = model(45 * G, true), p = planLlamaServer(m, hardware([32]))
  assert.equal(p.refused, false); assert.equal(p.tier, '32gb-plus')
  assert.equal(p.resolved.gpuLayers, 32); assert.ok(p.resolved.cpuExpertLayers > 0)
  assert.ok(p.argv.includes('-ot')); assert.equal(m.expert_used_count, 2)
  assert.ok(p.argv[p.argv.indexOf('-ot') + 1].startsWith('^(?:blk\\.0\\.'))
})
test('golden Apple unified uses one shared memory pool', () => {
  const h = hardware([32], true)
  h.ram = { physicalBytes: 32 * G, availableBytes: 22 * G }
  const p = planLlamaServer(model(12 * G), h)
  assert.equal(p.tier, 'unified'); assert.equal(p.refused, false)
  assert.ok(p.estimates.totalUnified < 22 * G - 4.8 * G)
  assert.equal(planLlamaServer(model(25 * G), h).refused, true)
})
test('golden 2×T4 has a layer split, no bf16/FA2 and conservative f16 KV', () => {
  const h = hardware([16, 16]); h.devices.forEach(d => { d.name = 'Tesla T4'; d.computeCapability = '7.5' })
  const p = planLlamaServer(model(20 * G), h)
  assert.equal(p.refused, false); assert.equal(p.resolved.flashAttention, 'off')
  assert.equal(p.argv[p.argv.indexOf('--tensor-split') + 1], '0.500000,0.500000')
  assert.ok(!p.argv.includes('bf16')); assert.equal(p.resolved.cacheTypeV, 'f16')
})
test('oversized/refused/unknown and hybrid cases remain explicit', () => {
  const h = hardware(); h.ram = { physicalBytes: 16 * G, availableBytes: 2 * G }
  assert.equal(planLlamaServer(model(), h).reason, 'MODEL_AND_MINIMUM_CONTEXT_EXCEED_AVAILABLE_MEMORY')
  assert.equal(planLlamaServer(model(), { ram: {} }).reason, 'RAM_BUDGET_UNKNOWN')
  assert.equal(planLlamaServer({ ...model(), architecture: 'qwen35moe' }, hardware([32])).reason, 'HYBRID_STATE_ESTIMATE_REQUIRED')
})
test('context clamp retains user intent and validates opt-in flags', async () => {
  const p = planLlamaServer(model(), hardware([8]), { context: 65536, parallel: 2, cacheType: 'q8_0', lookupNgram: 4 }, { specType: true })
  assert.equal(p.refused, false); assert.equal(p.resolved.requestedContext, 65536)
  assert.ok(p.resolved.context < 65536); assert.ok(p.argv.includes('ngram-simple'))
  assert.equal(planLlamaServer(model(), hardware(), { mlock: true }).reason, 'MEMORY_LOCK_FLAG_NOT_VERIFIED_FOR_BUILD')
  assert.equal((await tuneLlamaServer(model(), {}, {}, {}, async () => hardware())).tier, 'tier0')
  await assert.rejects(tuneLlamaServer(model(), {}), { code: 'LH_NOT_READY' })
})
