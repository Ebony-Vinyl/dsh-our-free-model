import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'
import { buildAggregateCatalog } from '../src/aggregate.js'

const read = relative => fs.readFileSync(new URL(`../${relative}`, import.meta.url))
const readJson = relative => JSON.parse(read(relative).toString('utf8'))
const provider = readJson('src/providers/registry.json').find(row => row.id === 'nvidia_nim')
const capabilities = readJson('src/providers/nvidia-capabilities.json')
const selectableModels = new Map(provider.models.map(row => [row.id, row]))
const archivedModels = new Map(provider.unverifiedModels.map(row => [row.id, row]))
const models = new Map([...provider.models, ...provider.unverifiedModels].map(row => [row.id, row]))
const evidence = new Map(capabilities.map(row => [row.id, row]))
const verifiedChat = [
  ['minimaxai/minimax-m3.1-flash', 'chat'],
  ['mistralai/mistral-large-4-1t-a52b', 'chat'],
  ['nvidia/nemotron-3-ultra-550b-a55b', 'chat'],
  ['nvidia/nemotron-3.5-bolt-e4b', 'chat'],
  ['nvidia/nemotron-3.5-lightning-30b-a3b', 'chat'],
  ['nvidia/nemotron-3-nano-omni-30b-a3b-reasoning', 'chat'],
  ['nvidia/nemotron-3.5-super-vl-120b-a12b', 'vision'],
  ['nvidia/nemotron-3.5-content-safety', 'safety'],
  ['nvidia/llama-3.1-nemotron-safety-guard-8b-v3', 'safety'],
  ['poolside/laguna-xs-2.1', 'chat'],
  ['stepfun-ai/step-5-preview', 'chat'],
  ['thinkingmachines/inkling-2-mini', 'chat'],
  ['thinkingmachines/inkling-2-small', 'chat'],
  ['z-ai/glm-5.3-flash', 'chat'],
  ['nvidia/riva-translate-4b-instruct-v2', 'chat'],
]
const verifiedEmbeddings = [
  ['nvidia/nemotron-3.5-embed-1b', 2048],
  ['nvidia/nemotron-3.5-embed-8b', 4096],
]
const unavailable = [
  'bigcode/starcoder2-15b',
  'google/gemma-3-12b-it',
  'google/gemma-3-4b-it',
  'nvidia/cosmos-reason2-8b',
  'nvidia/embed-qa-4',
  'nvidia/llama-3.2-nemoretriever-1b-vlm-embed-v1',
  'nvidia/llama-3.2-nv-embedqa-1b-v1',
  'nvidia/nv-embedqa-mistral-7b-v2',
  'nvidia/nvclip',
  'snowflake/arctic-embed-l',
  'perplexity-ai/pplx-decider-v1.3',
  'nvidia/nemotron-3.5-rerank-1b',
  'nvidia/nemotron-3.5-rerank-8b',
  'nvidia/ai-video-detector',
  'nvidia/ising-calibration-1.5-31b',
  'nvidia/llama-3.1-nemoguard-8b-topic-control',
  'fastino/gliner2-pii',
]
const historical = [
  'minimaxai/minimax-m2.7',
  'minimaxai/minimax-m3',
  'z-ai/glm-5.2',
  'deepseek-ai/deepseek-v4-pro',
  'deepseek-ai/deepseek-v4-flash',
  'moonshotai/kimi-k2.6',
  'nvidia/nemotron-3-super-120b-a12b',
]

test('NVIDIA registry and capability evidence cover the same distinct model IDs', () => {
  assert.equal(selectableModels.size, provider.models.length)
  assert.equal(archivedModels.size, provider.unverifiedModels.length)
  assert.equal(models.size, provider.models.length + provider.unverifiedModels.length)
  assert.equal(evidence.size, capabilities.length)
  assert.deepEqual([...models.keys()].sort(), [...evidence.keys()].sort())
  assert.deepEqual([...models.keys()].sort(), [
    ...verifiedChat.map(([id]) => id),
    ...verifiedEmbeddings.map(([id]) => id),
    ...unavailable,
    ...historical,
    'moonshotai/kimi-k3.1-pro',
  ].sort())
  const kinds = new Set(['chat', 'embedding', 'vision', 'safety', 'rerank', 'audio'])
  for (const model of provider.models) {
    assert.ok(kinds.has(model.kind), model.id)
    const capability = evidence.get(model.id)
    assert.equal(capability.kind, model.kind, model.id)
    assert.equal(capability.evidence, 'live-probe-2026-12-12', model.id)
    assert.equal(typeof capability.verified, 'boolean', model.id)
  }
})

test('the static provider and aggregate catalog expose only the 17 verified models', () => {
  assert.equal(provider.models.length, 17)
  assert.equal(provider.unverifiedModels.length, 25)
  assert.equal(provider.modelsUrl, undefined, 'unverified live-listing rows must not re-enter through discovery')
  for (const model of provider.models) assert.equal(evidence.get(model.id)?.verified, true, model.id)
  for (const model of provider.unverifiedModels) {
    const capability = evidence.get(model.id)
    assert.equal(capability?.verified, false, model.id)
    assert.equal(model.verified, false, model.id)
    assert.equal(model.note, capability?.note, model.id)
  }

  const aggregate = buildAggregateCatalog({ enabled: true, providers: {
    nvidia_nim: { enabled: true, apiKey: 'static-catalog-test-key', baseUrl: 'http://127.0.0.1:18080/v1' },
  } })
  const exposed = aggregate.filter(row => row.providerId === 'nvidia_nim').map(row => row.modelId).sort()
  assert.deepEqual(exposed, [...verifiedChat, ...verifiedEmbeddings].map(([id]) => id).sort())
  assert.ok(exposed.every(id => evidence.get(id)?.verified === true))
  assert.ok([...archivedModels.keys()].every(id => !exposed.includes(id)))
})

test('every successfully probed chat model has its correct kind and verification', () => {
  for (const [id, kind] of verifiedChat) {
    assert.equal(models.get(id)?.kind, kind, id)
    assert.equal(evidence.get(id)?.kind, kind, id)
    assert.equal(evidence.get(id)?.verified, true, id)
  }
  assert.deepEqual(capabilities.filter(row => row.verified).map(row => row.id).sort(),
    [...verifiedChat, ...verifiedEmbeddings].map(([id]) => id).sort())
})

test('visual flags and audio input claims only reflect the provided probe evidence', () => {
  assert.deepEqual(provider.models.filter(row => row.vision === true).map(row => row.id).sort(), [
    'minimaxai/minimax-m3.1-flash',
    'nvidia/nemotron-3.5-super-vl-120b-a12b',
  ])
  const omni = evidence.get('nvidia/nemotron-3-nano-omni-30b-a3b-reasoning')
  assert.equal(omni.kind, 'chat')
  assert.match(omni.note, /audio input/)
})

test('successfully probed embeddings retain their exact dimensions', () => {
  for (const [id, dimensions] of verifiedEmbeddings) {
    assert.equal(models.get(id)?.kind, 'embedding', id)
    assert.equal(evidence.get(id)?.kind, 'embedding', id)
    assert.equal(evidence.get(id)?.dimensions, dimensions, id)
    assert.equal(evidence.get(id)?.verified, true, id)
  }
})

test('Local Hub fixed chat, safety, vision, and embedding ports use verified models', () => {
  const source = read('packages/local-hub/shared/nvidia-ports.mjs').toString('utf8')
  const fixed = new Map([...source.matchAll(/const (EMBED|SAFETY|CHAT|VISION)_MODEL = '([^']+)'/g)]
    .map(([, port, id]) => [port, id]))
  assert.deepEqual([...fixed.keys()].sort(), ['CHAT', 'EMBED', 'SAFETY', 'VISION'])
  const expectedKinds = { CHAT: 'chat', SAFETY: 'safety', VISION: 'vision', EMBED: 'embedding' }
  for (const [port, id] of fixed) {
    assert.equal(evidence.get(id)?.kind, expectedKinds[port], `${port}: ${id}`)
    assert.equal(evidence.get(id)?.verified, true, `${port}: ${id}`)
  }
})

test('404 models remain unverified and Kimi overload remains a temporary failure', () => {
  for (const id of unavailable) {
    assert.ok(models.has(id), id)
    assert.equal(evidence.get(id)?.verified, false, id)
    assert.equal(evidence.get(id)?.note, '404 on 2026-12-12 probe', id)
  }
  assert.ok(models.has('moonshotai/kimi-k3.1-pro'))
  const kimi = evidence.get('moonshotai/kimi-k3.1-pro')
  assert.equal(kimi.verified, false)
  assert.match(kimi.note, /503 Overloaded/)
  assert.match(kimi.note, /temporarily unavailable/)
  for (const id of historical) {
    assert.ok(models.has(id), id)
    assert.equal(evidence.get(id)?.verified, false, id)
    assert.equal(evidence.get(id)?.note, 'Not included in the 2026-12-12 probe', id)
  }
})

test('catalog integrity exists and declares SHA-256', () => {
  assert.equal(readJson('catalog/integrity.json').algorithm, 'sha256')
})

test('standalone ships the same capability evidence used by the preview and embedding verifier', async () => {
  const { standaloneSourceFiles } = await import('./pack-standalone.mjs')
  assert.ok(standaloneSourceFiles().includes('src/providers/nvidia-capabilities.json'))
})

test('NVIDIA discovery is static, verified and distinct from a routable catalog', async () => {
  const { nvidiaModelPreview } = await import('../src/providers/index.js')
  const preview = nvidiaModelPreview()
  assert.deepEqual(preview.map(row => row.id), provider.models.filter(row => evidence.get(row.id)?.verified).map(row => row.id))
  for (const row of preview) {
    assert.deepEqual(Object.keys(row).sort(), ['audioInput', 'id', 'kind', 'vision'])
    assert.equal(row.kind, evidence.get(row.id).kind)
    assert.equal(row.vision, selectableModels.get(row.id).vision === true)
    assert.ok(!archivedModels.has(row.id))
  }
  assert.deepEqual(preview.filter(row => row.audioInput).map(row => row.id), ['nvidia/nemotron-3-nano-omni-30b-a3b-reasoning'])
  assert.deepEqual(preview.filter(row => row.kind === 'embedding').map(row => row.id).sort(), verifiedEmbeddings.map(([id]) => id).sort())
  assert.ok(!buildAggregateCatalog({}).some(row => row.providerId === 'nvidia_nim'))
})
