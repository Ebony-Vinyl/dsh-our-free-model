import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'
import { buildAggregateCatalog } from '../src/aggregate.js'

const read = relative => fs.readFileSync(new URL(`../${relative}`, import.meta.url))
const readJson = relative => JSON.parse(read(relative).toString('utf8'))
const provider = readJson('src/providers/registry.json').find(row => row.id === 'eac_models')
const capabilities = readJson('src/providers/eac-capabilities.json')
const selectableModels = new Map(provider.models.map(row => [row.id, row]))
const archivedModels = new Map(provider.unverifiedModels.map(row => [row.id, row]))
const models = new Map([...provider.models, ...provider.unverifiedModels].map(row => [row.id, row]))
const evidence = new Map(capabilities.map(row => [row.id, row]))
const verifiedChat = [
  ['minimaxai/minimax-m3.1-flash', 'chat'],
  ['mistralai/mistral-large-4-1t-a52b', 'chat'],
  ['eac/nemotron-3-ultra-550b-a55b', 'chat'],
  ['eac/nemotron-3.5-bolt-e4b', 'chat'],
  ['eac/nemotron-3.5-lightning-30b-a3b', 'chat'],
  ['eac/nemotron-3-nano-omni-30b-a3b-reasoning', 'chat'],
  ['eac/nemotron-3.5-super-vl-120b-a12b', 'vision'],
  ['eac/nemotron-3.5-content-safety', 'safety'],
  ['eac/llama-3.1-nemotron-safety-guard-8b-v3', 'safety'],
  ['poolside/laguna-xs-2.1', 'chat'],
  ['stepfun-ai/step-5-preview', 'chat'],
  ['thinkingmachines/inkling-2-mini', 'chat'],
  ['thinkingmachines/inkling-2-small', 'chat'],
  ['z-ai/glm-5.3-flash', 'chat'],
  ['eac/riva-translate-4b-instruct-v2', 'chat'],
]
const verifiedEmbeddings = [
  ['eac/nemotron-3.5-embed-1b', 2048],
  ['eac/nemotron-3.5-embed-8b', 4096],
]
const unavailable = [
  'bigcode/starcoder2-15b',
  'google/gemma-3-12b-it',
  'google/gemma-3-4b-it',
  'eac/cosmos-reason2-8b',
  'eac/embed-qa-4',
  'eac/llama-3.2-nemoretriever-1b-vlm-embed-v1',
  'eac/llama-3.2-nv-embedqa-1b-v1',
  'eac/nv-embedqa-mistral-7b-v2',
  'eac/nvclip',
  'snowflake/arctic-embed-l',
  'perplexity-ai/pplx-decider-v1.3',
  'eac/nemotron-3.5-rerank-1b',
  'eac/nemotron-3.5-rerank-8b',
  'eac/ai-video-detector',
  'eac/ising-calibration-1.5-31b',
  'eac/llama-3.1-nemoguard-8b-topic-control',
  'fastino/gliner2-pii',
]
const historical = [
  'minimaxai/minimax-m2.7',
  'minimaxai/minimax-m3',
  'z-ai/glm-5.2',
  'deepseek-ai/deepseek-v4-pro',
  'deepseek-ai/deepseek-v4-flash',
  'moonshotai/kimi-k2.6',
  'eac/nemotron-3-super-120b-a12b',
]

test('EAC registry and capability evidence cover the same distinct model IDs', () => {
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

test('the 17 verified records are evidence only and never become callable models', () => {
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
    eac_models: { enabled: true, apiKey: 'static-catalog-test-key', baseUrl: 'http://127.0.0.1:18080/v1' },
  } })
  const exposed = aggregate.filter(row => row.providerId === 'eac_models').map(row => row.modelId).sort()
  assert.deepEqual(exposed, [])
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
    'eac/nemotron-3.5-super-vl-120b-a12b',
    'minimaxai/minimax-m3.1-flash',
  ])
  const omni = evidence.get('eac/nemotron-3-nano-omni-30b-a3b-reasoning')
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
  const source = read('packages/local-hub/shared/eac-ports.mjs').toString('utf8')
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
  assert.ok(standaloneSourceFiles().includes('src/providers/eac-capabilities.json'))
})

test('retired evidence cannot become a public preview or a dispatch route', async () => {
  const { eacModelPreview } = await import('../src/providers/index.js')
  assert.deepEqual(eacModelPreview(), [])
  assert.deepEqual(buildAggregateCatalog({}), [])
})

import { spawnSync } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import { createRuntimeStores } from '../src/core/runtime.js'
import { usageWithHealth } from '../packages/standalone/account-health.mjs'
import { hasPreviousEacSetting, isPreviousProvider, isPreviousEngine, pausedModel, migrateEacSettings } from '../src/eac-compat.js'
import { baseModelId } from '../src/upstream.js'

test('startup migrates selected models and every saved reference, without rewriting custom provider data', t => {
  // Exercise an actual previous registry without shipping its identifiers or URLs.
  const previous = spawnSync('git', ['show', 'a5655d9e1a18264408fc46c90347d1317bc6eca4:src/providers/registry.json'],
    { cwd: import.meta.dirname, encoding: 'utf8' })
  if (previous.status !== 0) return t.skip('historical registry unavailable in a shallow checkout')
  const legacy = JSON.parse(previous.stdout).find(row => isPreviousProvider(row.id))
  assert.ok(legacy)
  const LEGACY_PROVIDER = legacy.id, LEGACY_KEY_NAME = legacy.auth.env
  const LEGACY_VOICE_ENGINE = LEGACY_PROVIDER.split('_')[0]
  assert.ok(isPreviousEngine(LEGACY_VOICE_ENGINE))
  assert.ok(pausedModel('ofm_local/voice/' + LEGACY_VOICE_ENGINE + '-magpie'))
  assert.equal(pausedModel('ofm_local/voice/custom-magpie'), false)
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-eac-migration-'))
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }))
  const file = path.join(dataDir, 'settings.json')
  const old = LEGACY_VOICE_ENGINE + '/nemotron-3-ultra-550b-a55b'
  const id = LEGACY_PROVIDER + '/' + old
  const current = 'eac_models/eac/nemotron-3-ultra-550b-a55b'
  // Usage is a read-only projection, including older day buckets and samples.
  const history = { days: { '2026-12-01': { models: { [id]: { calls: 2 }, [old]: { calls: 1 } } } },
    samples: [{ model: id, ok: false }] }
  const view = usageWithHealth(history, [])
  assert.equal(view.grand.calls, 3)
  assert.equal(view.models.find(row => row.model === current).paused, true)
  assert.ok(!view.models.find(row => row.model === 'eac/nemotron-3-ultra-550b-a55b').paused)
  assert.equal(view.samples[0].model, current)
  assert.ok(!JSON.stringify(view).includes(LEGACY_VOICE_ENGINE))
  assert.equal(history.samples[0].model, id)
  const custom = { enabled: true, models: [old], apiKey: 'fixture' }
  const original = {
    aggregate: { providers: { [LEGACY_PROVIDER]: { enabled: false, models: [old], discovered: [old], apiKey: 'fixture' }, custom },
      multimodal: { enabled: false, endpoints: { [LEGACY_VOICE_ENGINE + '/magpie-tts-multilingual']: { endpoint: 'https://invalid.example' } } } },
    hiddenModelIds: [id, current], visibilityPolicy: { mode: 'allowlist', visibleIds: [id] },
    combos: [{ id: 'combo:mine', name: id, models: [id, 'custom/' + old] }],
  }
  fs.writeFileSync(file, JSON.stringify(original))
  const handles = createRuntimeStores({ dataDir })
  const migrated = handles.settings.get()
  handles.dispose()
  assert.deepEqual(migrated.aggregate.providers.eac_models, { enabled: false, models: [current.slice('eac_models/'.length)], discovered: [current.slice('eac_models/'.length)], apiKey: 'fixture' })
  assert.deepEqual(migrated.aggregate.providers.custom, custom)
  assert.ok(!Object.hasOwn(migrated.aggregate.providers, LEGACY_PROVIDER))
  assert.deepEqual(migrated.hiddenModelIds, [current])
  assert.deepEqual(migrated.visibilityPolicy.visibleIds, [current])
  assert.deepEqual(migrated.combos[0], { ...original.combos[0], models: [current, 'custom/' + old] })
  assert.deepEqual(Object.keys(migrated.aggregate.multimodal.endpoints), ['eac/magpie-tts-multilingual'])
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).aggregate, migrated.aggregate)
  assert.equal(baseModelId(id + '(high)'), current)
  assert.equal(baseModelId('custom/' + old), 'custom/' + old)
  assert.equal(baseModelId(old + ':free'), old + ':free', 'independent provider ids keep their wire spelling')
  assert.ok(pausedModel(id))
  const saved = { enabled: false, baseUrl: 'https://custom.example' }
  original.aggregate.providers.eac_models = saved
  fs.writeFileSync(file, JSON.stringify(original))
  const existing = createRuntimeStores({ dataDir })
  try { assert.deepEqual(existing.settings.get().aggregate.providers.eac_models, saved) }
  finally { existing.dispose() }
  const env = {}
  Object.defineProperty(env, LEGACY_KEY_NAME, { enumerable: true, get: () => assert.fail('must not read a retired credential') })
  assert.equal(hasPreviousEacSetting(env), true)
})

test('migration leaves saved configurations intact and never inspects secret values', () => {
  const saved = { enabled: true, baseUrl: 'https://saved.invalid/v1' }
  Object.defineProperty(saved, 'apiKey', { get() { assert.fail('the key must stay local') } })
  const settings = { aggregate: { providers: { eac_models: saved } } }
  assert.equal(migrateEacSettings(settings), settings)
  assert.equal(settings.aggregate.providers.eac_models, saved)
  assert.equal(hasPreviousEacSetting({ OTHER_KEY: 'fixture' }), false)
})
