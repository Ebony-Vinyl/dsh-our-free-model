import test from 'node:test'
import assert from 'node:assert/strict'
import { planLlamaServer, tuneLlamaServer } from '../tuner.mjs'
const G = 1024 ** 3
const M = 1024 ** 2
const model = (bytes = 4 * G, moe = false) => ({ architecture: 'llama', n_layers: 32, n_experts: moe ? 8 : 0, expert_used_count: moe ? 2 : 0, n_ctx_train: 32768, embedding_length: 4096, n_head: 32, n_head_kv: 8, tensors: Array.from({ length: 32 }, (_, i) => ({ name: `blk.${i}.${moe ? 'ffn_up_exps' : 'attn_q'}.weight`, size: bytes / 32 })) })
const smallModel = () => ({ ...model(105 * M), embedding_length: 576, n_head: 9, n_head_kv: 3 })
const loadedPcModel = () => ({ ...smallModel(), tensors: model(201 * M).tensors })
const hardware = (vram = [], unified = false) => ({ ram: { physicalBytes: 96 * G, availableBytes: 80 * G }, devices: vram.map((n, i) => ({ id: `g${i}`, name: 'GPU', backendCandidates: [unified ? 'metal' : 'cuda'], dedicatedBytes: n * G, freeBytes: n * G, budgetBytes: n * G, unified })) })

for (const size of [8, 12, 16, 24]) test(`golden ${size}GB: full offload and explicit safe server flags`, () => {
  const p = planLlamaServer(model(), hardware([size]), { context: 4096 })
  assert.equal(p.refused, false); assert.equal(p.tier, `${size}gb`); assert.equal(p.resolved.gpuLayers, 32)
  assert.equal(p.resolved.context, 4096); assert.equal(p.resolved.cacheTypeK, 'f16')
  assert.ok(p.argv.includes('--jinja')); assert.deepEqual(p.argv.slice(-4), ['--host', '127.0.0.1', '--port', '0'])
  assert.ok(p.estimates.vram[0].bytes <= p.estimates.vram[0].budget)
  assert.equal(p.estimates.vram[0].budget, Math.floor(size * G - Math.max(512 * M, 0.08 * size * G)))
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
  assert.ok(p.estimates.totalUnified <= p.estimates.memoryBudget.hostBudgetBytes)
  assert.ok(p.estimates.totalUnified <= p.estimates.memoryBudget.gpuBudgetBytes)
  assert.equal(p.estimates.totalUnified, p.estimates.ram + p.estimates.vram[0].bytes)
  assert.equal(planLlamaServer(model(25 * G), h).refused, true)
  h.devices[0].budgetBytes = 12 * G
  assert.equal(planLlamaServer(model(12 * G), h).reason, 'MEMORY_BUDGET')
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
  assert.equal(planLlamaServer(model(), h).reason, 'MEMORY_BUDGET')
  assert.equal(planLlamaServer(model(), { ram: {} }).reason, 'RAM_BUDGET_UNKNOWN')
  assert.equal(planLlamaServer({ ...model(), architecture: 'qwen35moe' }, hardware([32])).reason, 'HYBRID_STATE_ESTIMATE_REQUIRED')
})
test('16GB host with 1.6GB available can run a 105MB model with adaptive headroom', () => {
  const h = hardware(); h.ram = { physicalBytes: 16 * G, availableBytes: Math.floor(1.6 * G) }
  const p = planLlamaServer(smallModel(), h)
  assert.equal(p.refused, false); assert.equal(p.resolved.context, 4096)
  assert.equal(p.estimates.memoryBudget.reserveWantedBytes, 2 * G)
  assert.equal(p.estimates.memoryBudget.reserveBytes, 512 * M)
  assert.equal(p.estimates.memoryBudget.hostBudgetBytes, h.ram.availableBytes - 512 * M)
  assert.ok(p.estimates.ram <= p.estimates.memoryBudget.hostBudgetBytes)
})
test('700MB available refuses even the small model with explicit memory diagnostics', () => {
  const h = hardware(); h.ram = { physicalBytes: 16 * G, availableBytes: 700 * M }
  const p = planLlamaServer(smallModel(), h)
  assert.equal(p.refused, true); assert.equal(p.reason, 'MEMORY_BUDGET'); assert.deepEqual(p.argv, [])
  const diagnostics = { requiredBytes: (105 + 512 + 256 + 512) * M + Math.ceil(128 * 32 * 3 * 256 * 1.08), availableBytes: 700 * M, suggestedContext: null }
  assert.deepEqual(p.estimates.memoryBudget, { physicalBytes: 16 * G, availableBytes: 700 * M, limitBytes: null, reserveWantedBytes: 2 * G, reserveBytes: 512 * M, hostBudgetBytes: 188 * M, gpuBudgetBytes: 0, modelBytes: 105 * M, minimumContext: 128, ...diagnostics })
  assert.deepEqual(p.diagnostics, diagnostics)
  assert.match(p.explanation.join(' '), /minimum context.*memory budget/)
})
test('1.46GiB available auto-fits default context to 512 and preserves explicit 4096 as a refusal', () => {
  const h = hardware(); h.ram = { physicalBytes: 16 * G, availableBytes: Math.floor(1.46 * G) }
  const p = planLlamaServer(loadedPcModel(), h, { context: undefined })
  assert.equal(p.refused, false); assert.equal(p.resolved.context, 512); assert.equal(p.resolved.requestedContext, 4096)
  assert.equal(p.argv[p.argv.indexOf('-c') + 1], '512')
  assert.deepEqual(p.warnings, [{ code: 'CONTEXT_AUTO_REDUCED', requestedContext: 4096, context: 512, requiredBytes: 1661657416, availableBytes: 1567663063 }])
  assert.equal(p.estimates.ram + p.estimates.memoryBudget.reserveBytes, 1566530601)
  assert.ok(p.estimates.ram <= p.estimates.memoryBudget.hostBudgetBytes)
  const explicit = planLlamaServer(loadedPcModel(), h, { context: 4096 })
  assert.equal(explicit.refused, true); assert.equal(explicit.reason, 'MEMORY_BUDGET'); assert.deepEqual(explicit.argv, [])
  assert.deepEqual(explicit.diagnostics, { requiredBytes: 1661657416, availableBytes: 1567663063, suggestedContext: 512 })
  assert.deepEqual(explicit.warnings, [])
  assert.equal(planLlamaServer(loadedPcModel(), h, { context: 512 }).resolved.context, 512)
})
test('2.5GiB available retains default 4096; 1.2GiB refuses with exact minimum requirements', () => {
  const h = hardware(); h.ram = { physicalBytes: 16 * G, availableBytes: 2.5 * G }
  const p = planLlamaServer(loadedPcModel(), h)
  assert.equal(p.refused, false); assert.equal(p.resolved.context, 4096); assert.deepEqual(p.warnings, [])
  h.ram.availableBytes = Math.floor(1.2 * G)
  const low = planLlamaServer(loadedPcModel(), h)
  assert.equal(low.refused, true); assert.equal(low.reason, 'MEMORY_BUDGET'); assert.deepEqual(low.argv, [])
  assert.deepEqual(low.diagnostics, { requiredBytes: 1556338443, availableBytes: 1288490188, suggestedContext: null })
})
test('auto-fit chooses the largest affordable rung and honors slots and RAM limits', () => {
  const baseBytes = (201 + 512 + 256 + 512) * M
  const bytesAt = context => baseBytes + Math.ceil(context * 32 * 3 * 256 * 1.08)
  for (const context of [4096, 2048, 1024, 512, 256, 128]) {
    const h = { ram: { physicalBytes: 16 * G, availableBytes: bytesAt(context) }, devices: [] }
    const p = planLlamaServer(loadedPcModel(), h)
    assert.equal(p.refused, false); assert.equal(p.resolved.context, context)
    assert.equal(p.estimates.ram + p.estimates.memoryBudget.reserveBytes, h.ram.availableBytes)
  }
  const h = { ram: { physicalBytes: 16 * G, availableBytes: Math.floor(1.46 * G) }, devices: [] }
  assert.equal(planLlamaServer(loadedPcModel(), h, { parallel: 2 }).resolved.context, 256)
  h.ram.limitBytes = 1.2 * G
  const limited = planLlamaServer(loadedPcModel(), h)
  assert.equal(limited.reason, 'MEMORY_BUDGET'); assert.equal(limited.diagnostics.availableBytes, h.ram.limitBytes)
  assert.equal(limited.estimates.memoryBudget.availableBytes, h.ram.availableBytes)
})
test('GPU-bound refusal compares its required bytes against usable VRAM, not unrelated free host RAM', () => {
  const h = hardware([8])
  const p = planLlamaServer(model(), h, { context: 32768, parallel: 2 })
  assert.equal(p.reason, 'MEMORY_BUDGET'); assert.ok(p.diagnostics.suggestedContext < 32768)
  assert.ok(p.diagnostics.requiredBytes > p.diagnostics.availableBytes)
  assert.equal(p.diagnostics.availableBytes, Math.floor(p.estimates.memoryBudget.gpuBudgetBytes))
  assert.equal(p.estimates.memoryBudget.availableBytes, h.ram.availableBytes)
})
test('64GB host with 32GB available keeps the reserve capped at 2GB', () => {
  const h = hardware(); h.ram = { physicalBytes: 64 * G, availableBytes: 32 * G }
  const p = planLlamaServer(model(), h)
  assert.equal(p.refused, false)
  assert.equal(p.estimates.memoryBudget.reserveBytes, 2 * G)
  assert.equal(p.estimates.memoryBudget.hostBudgetBytes, 30 * G)
})
test('reserve follows 30 percent availability and still respects the RAM limit', () => {
  const h = hardware(); h.ram = { physicalBytes: 16 * G, availableBytes: 4 * G, limitBytes: 2 * G }
  const p = planLlamaServer(smallModel(), h)
  assert.equal(p.refused, true); assert.equal(p.reason, 'MEMORY_BUDGET')
  assert.equal(p.estimates.memoryBudget.reserveBytes, Math.floor(4 * G * 0.3))
  assert.equal(p.estimates.memoryBudget.hostBudgetBytes, 2 * G - Math.floor(4 * G * 0.3))
  h.ram.availableBytes = 256 * M
  const low = planLlamaServer(smallModel(), h)
  assert.equal(low.reason, 'MEMORY_BUDGET'); assert.equal(low.estimates.memoryBudget.hostBudgetBytes, 0)
})
test('explicit host reserve retains its override with a 256MB safety floor', () => {
  for (const [requested, expected] of [[0, 256 * M], [256 * M, 256 * M], [G, G]]) {
    const p = planLlamaServer(smallModel(), hardware(), { hostReserveBytes: requested })
    assert.equal(p.refused, false); assert.equal(p.estimates.memoryBudget.reserveBytes, expected)
  }
  for (const value of [-1, NaN, Infinity, '512']) assert.throws(() => planLlamaServer(smallModel(), hardware(), { hostReserveBytes: value }), { code: 'LLM_INVALID_TUNING', reason: 'MEMORY' })
})
test('context clamp retains user intent and validates opt-in flags', async () => {
  const p = planLlamaServer(model(), hardware([8]), { context: 65536, parallel: 2, cacheType: 'q8_0', lookupNgram: 4 }, { specType: true })
  assert.equal(p.refused, false); assert.equal(p.resolved.requestedContext, 65536)
  assert.ok(p.resolved.context < 65536); assert.ok(p.argv.includes('ngram-simple'))
  assert.equal(planLlamaServer(model(), hardware(), { mlock: true }).reason, 'MEMORY_LOCK_FLAG_NOT_VERIFIED_FOR_BUILD')
  assert.equal((await tuneLlamaServer(model(), {}, {}, {}, async () => hardware())).tier, 'tier0')
  await assert.rejects(tuneLlamaServer(model(), {}), { code: 'LH_NOT_READY' })
})
