import assert from 'node:assert/strict'
import test from 'node:test'
import { createProviderManagement } from '../packages/standalone/providers.mjs'
import { filterProviderDirectory, providerDirectoryState } from '../packages/standalone/frontend/models-data.mjs'

const storesFor = settings => ({ settings: { get: () => settings } })

test('provider directory projection includes static model facts and never returns saved credentials', () => {
  const secret = 'private-test-credential-do-not-return'
  const management = createProviderManagement({
    stores: storesFor({ aggregate: { enabled: true, providers: { groq: { enabled: true, apiKey: secret } } } }),
    runtime: { syncAggregateCatalog() {} },
    persist() {},
  })
  const view = management.list()
  const provider = view.registry.find(row => row.id === 'groq')

  assert.ok(provider)
  assert.ok(provider.modelCatalog.length > 0)
  assert.deepEqual(Object.keys(provider.modelCatalog[0]).sort(), ['contextWindow', 'id', 'name', 'reasoning', 'vision'])
  assert.equal(provider.models[0], provider.modelCatalog[0].id, 'existing string ids remain compatible')
  assert.equal(view.configured.groq.hasKey, true)
  assert.equal(JSON.stringify(view.registry).includes(secret), false)
  assert.equal(JSON.stringify(view).includes(secret), false)
})

test('provider discovery filters provider names and model ids without changing the source registry', () => {
  const registry = [
    { id: 'alpha', name: 'Alpha Cloud', models: [{ id: 'alpha/vision', name: 'Alpha Vision', vision: true }] },
    { id: 'beta', name: 'Beta Cloud', modelCatalog: [{ id: 'beta/text', name: 'Beta Text' }] },
  ]
  const byModel = filterProviderDirectory(registry, 'vision')
  const byProvider = filterProviderDirectory(registry, 'beta')

  assert.deepEqual(byModel.map(row => [row.provider.id, row.models.map(model => model.id)]), [['alpha', ['alpha/vision']]])
  assert.deepEqual(byProvider.map(row => row.provider.id), ['beta'])
  const legacy = [{ id: 'old', models: ['one', 'two', 'three', 'four', 'five'] }]
  assert.equal(filterProviderDirectory(legacy)[0].models.length, 5)
  assert.deepEqual(filterProviderDirectory(legacy, 'FIVE')[0].models, [{ id: 'five', name: 'five' }])
  assert.equal(registry[0].models.length, 1)
})

test('provider availability stays distinct from configuration and Star authorization', () => {
  const provider = { id: 'groq' }
  assert.equal(providerDirectoryState(provider, undefined, 0), 'unconfigured')
  assert.equal(providerDirectoryState(provider, { enabled: true }, 0), 'configured')
  assert.equal(providerDirectoryState(provider, { enabled: false }, 3), 'disabled')
  assert.equal(providerDirectoryState(provider, { enabled: true }, 2), 'available')
  assert.equal(providerDirectoryState({ id: 'groq', authKind: 'apiKey' }, { enabled: true, hasKey: false }, 2), 'unconfigured')
  assert.equal(providerDirectoryState({ id: 'nvidia_nim' }, { enabled: true }, 2, { authorized: true, starred: false }), 'star-required')
  assert.equal(providerDirectoryState({ id: 'nvidia_nim' }, { enabled: true }, 2, { authorized: true, starred: true, unverified: true }), 'star-required')
  assert.equal(providerDirectoryState({ id: 'nvidia_nim' }, { enabled: true }, 2, { authorized: true, starred: true }), 'available')
})
