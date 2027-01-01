import assert from 'node:assert/strict'
import {
  customProvidersOf, getProvider, listProviders, mergeCustomProviderUpdate, normalizeCustomProvider, normalizeKeyPool,
  parseProviderModelId, providerModelId, publicKeyList,
} from '../src/providers/index.js'
import { buildAggregateCatalog, pickAggregateKey, resolveProvider } from '../src/aggregate.js'
import { createProviderManagement } from '../packages/standalone/providers.mjs'

let checks = 0
const check = (name, action) => { action(); checks += 1; console.log(`ok ${name}`) }

const base = {
  id: 'my-relay', name: 'My Relay', format: 'openai-chat',
  baseUrl: 'https://relay.test/v1/', models: ['alpha', 'beta'],
  headers: { 'X-Custom': 'yes' },
}

check('normalizeCustomProvider keeps a valid record', () => {
  const record = normalizeCustomProvider(base)
  assert.equal(record.id, 'my-relay')
  assert.equal(record.baseUrl, 'https://relay.test/v1')
  assert.deepEqual(record.models, [{ id: 'alpha' }, { id: 'beta' }])
  assert.equal(record.modelsUrl, 'https://relay.test/v1/models')
  assert.equal(record.auth.kind, 'apiKey')
  assert.deepEqual(record.headers, { 'x-custom': 'yes' })
  assert.equal(record.category, 'custom')
  const named = normalizeCustomProvider({ ...base, id: 'named', models: [{ id: 'gamma', name: 'Gamma' }], authKind: 'none' })
  assert.deepEqual(named.models, [{ id: 'gamma', name: 'Gamma' }])
  assert.equal(named.auth.kind, 'none')
})

check('normalizeCustomProvider rejects invalid records', () => {
  assert.throws(() => normalizeCustomProvider({ ...base, id: 'openai' }), /invalid or reserved/)
  assert.throws(() => normalizeCustomProvider({ ...base, id: 'ofm_local' }), /invalid or reserved/)
  assert.throws(() => normalizeCustomProvider({ ...base, id: 'Bad Id' }), /invalid or reserved/)
  assert.throws(() => normalizeCustomProvider({ ...base, id: 'workbuddy', name: 'WorkBuddy' }), /invalid or reserved/)
  assert.throws(() => normalizeCustomProvider({ ...base, id: 'my-huawei', name: '华为云' }), /invalid or reserved/)
  assert.throws(() => normalizeCustomProvider({ ...base, id: 'eac' }), /invalid or reserved/)
  assert.throws(() => normalizeCustomProvider({ ...base, id: 'my-relay', notes: 'CodeBuddy relay' }), /invalid or reserved/)
  assert.throws(() => normalizeCustomProvider({ ...base, id: 'my-relay', website: 'https://huaweicloud.example' }), /invalid or reserved/)
  assert.throws(() => normalizeCustomProvider({ ...base, format: 'grpc' }), /format/)
  assert.throws(() => normalizeCustomProvider({ ...base, baseUrl: 'ftp://relay.test' }), /baseUrl/)
  assert.throws(() => normalizeCustomProvider({ ...base, baseUrl: 'https://user:pass@relay.test/v1' }), /baseUrl/)
  assert.throws(() => normalizeCustomProvider({ ...base, baseUrl: 'https://relay.test/v1?x=1' }), /baseUrl/)
  assert.throws(() => normalizeCustomProvider({ ...base, authKind: 'oauth' }), /auth kind/)
  assert.throws(() => normalizeCustomProvider({ ...base, models: [] }), /models/)
  assert.throws(() => normalizeCustomProvider({ ...base, models: ['alpha', 'alpha'] }), /model/)
  assert.throws(() => normalizeCustomProvider({ ...base, headers: { host: 'evil.test' } }), /header/)
  assert.throws(() => normalizeCustomProvider({ ...base, headers: { authorization: 'Bearer x' } }), /header/)
})

check('custom provider edits retain fields the form does not send', () => {
  const previous = normalizeCustomProvider({
    ...base, id: 'relay-edit', baseUrl: 'https://relay.test/v1',
    headers: { 'x-custom': 'yes' }, website: 'https://relay.test',
  })
  const edited = normalizeCustomProvider(mergeCustomProviderUpdate({
    id: 'relay-edit', name: 'Relay Renamed', format: 'openai-chat', baseUrl: 'https://relay-new.test/v1',
    authKind: 'apiKey', models: ['gamma'],
  }, previous))
  assert.deepEqual(edited.headers, { 'x-custom': 'yes' })
  assert.equal(edited.website, 'https://relay.test')
  assert.equal(edited.modelsUrl, 'https://relay-new.test/v1/models')

  const customUrl = normalizeCustomProvider({ ...base, id: 'relay-custom-url', modelsUrl: 'https://relay.test/custom/models' })
  const kept = mergeCustomProviderUpdate({ ...base, id: 'relay-custom-url', baseUrl: 'https://relay-new.test/v1' }, customUrl)
  assert.equal(kept.modelsUrl, 'https://relay.test/custom/models')
})

check('custom providers look like registry providers', () => {
  const custom = customProvidersOf({ customProviders: { 'my-relay': base } })
  assert.equal(custom.length, 1)
  assert.equal(getProvider('my-relay', custom).name, 'My Relay')
  assert.equal(getProvider('my-relay'), null)
  assert.ok(listProviders({ search: 'my relay' }, custom).some(provider => provider.id === 'my-relay'))
  assert.ok(!listProviders({ search: 'my relay' }).some(provider => provider.id === 'my-relay'))
  assert.deepEqual(parseProviderModelId('my-relay/alpha', custom), { providerId: 'my-relay', modelId: 'alpha' })
  assert.equal(parseProviderModelId('my-relay/alpha'), null)
  assert.equal(providerModelId('my-relay', 'alpha', custom), 'my-relay/alpha')
  assert.equal(providerModelId('my-relay', 'alpha'), null)
  assert.equal(providerModelId('unknown', 'x'), null)
})

const aggregate = {
  enabled: true,
  customProviders: { 'my-relay': base },
  providers: { 'my-relay': { enabled: true, apiKey: 'sk-one' } },
}

check('buildAggregateCatalog includes custom provider models', () => {
  const rows = buildAggregateCatalog(aggregate)
  assert.deepEqual(rows.map(row => row.id).sort(), ['my-relay/alpha', 'my-relay/beta'])
  assert.ok(rows.every(row => row.channel === 'aggregate' && row.providerId === 'my-relay'))
  assert.equal(buildAggregateCatalog({ ...aggregate, providers: { 'my-relay': { enabled: false, apiKey: 'sk-one' } } }).length, 0)
  assert.equal(buildAggregateCatalog({ ...aggregate, providers: { 'my-relay': { enabled: true } } }).length, 0)
})

check('resolveProvider uses the custom base URL and headers', () => {
  const resolved = resolveProvider(aggregate, 'my-relay')
  assert.equal(resolved.baseUrl, 'https://relay.test/v1')
  assert.equal(resolved.chatUrl, 'https://relay.test/v1/chat/completions')
  assert.equal(resolved.modelsUrl, 'https://relay.test/v1/models')
  assert.equal(resolved.wire, 'chat')
  assert.equal(resolved.apiKey, 'sk-one')
  assert.equal(resolved.headers.authorization, 'Bearer sk-one')
  assert.equal(resolved.headers['x-custom'], 'yes')
})

check('anthropic-messages custom providers send x-api-key', () => {
  const anthropic = {
    enabled: true,
    customProviders: {
      'my-claude': { id: 'my-claude', name: 'My Claude', format: 'anthropic-messages', baseUrl: 'https://claude.test/v1', models: ['c1'] },
    },
    providers: { 'my-claude': { enabled: true, apiKey: 'sk-ant' } },
  }
  const resolved = resolveProvider(anthropic, 'my-claude')
  assert.equal(resolved.chatUrl, 'https://claude.test/v1/messages')
  assert.equal(resolved.headers['x-api-key'], 'sk-ant')
  assert.equal(resolved.headers['anthropic-version'], '2023-06-01')
  assert.equal(resolved.headers.authorization, undefined)
})

check('multi-key pools rotate by weight and fall back to apiKey', () => {
  const rotate = {
    enabled: true,
    customProviders: { 'relay-rotate': { ...base, id: 'relay-rotate' } },
    providers: { 'relay-rotate': { enabled: true, keys: [{ id: 'a', apiKey: 'key-a', weight: 1 }, { id: 'b', apiKey: 'key-b', weight: 1 }] } },
  }
  const first = resolveProvider(rotate, 'relay-rotate').apiKey
  const second = resolveProvider(rotate, 'relay-rotate').apiKey
  const third = resolveProvider(rotate, 'relay-rotate').apiKey
  assert.equal(first, 'key-a')
  assert.equal(second, 'key-b')
  assert.equal(third, 'key-a')
  assert.equal(pickAggregateKey('legacy-only', { apiKey: 'plain' }), 'plain')
  assert.equal(pickAggregateKey('disabled-pool', { apiKey: 'plain', keys: [{ apiKey: 'x', enabled: false }] }), 'plain')
  assert.equal(pickAggregateKey('weighted', {
    keys: [{ id: 'a', apiKey: 'a', weight: 0 }, { id: 'b', apiKey: 'b', weight: 5 }],
  }), 'b')
})

check('normalizeKeyPool keeps untouched secrets and drops emptied ones', () => {
  const keyA = ['sk', 'test', 'aaaa', '1111'].join('-')
  const keyB = ['sk', 'test', 'bbbb', '2222'].join('-')
  const prior = [{ id: 'a', name: 'first', apiKey: keyA, enabled: true, weight: 1 }]
  const kept = normalizeKeyPool([{ id: 'a', name: 'first' }, { name: 'second', apiKey: keyB, weight: 3 }], prior)
  assert.deepEqual(kept, [
    { id: 'a', name: 'first', apiKey: keyA, enabled: true, weight: 1 },
    { id: 'key-2', name: 'second', apiKey: keyB, enabled: true, weight: 3 },
  ])
  assert.deepEqual(normalizeKeyPool([{ id: 'a', apiKey: '' }], prior), [])
  assert.throws(() => normalizeKeyPool([{ apiKey: 'x', weight: 1001 }], prior), /weight/)
  assert.throws(() => normalizeKeyPool('nope', prior), /array/)
  const masked = publicKeyList(prior)
  assert.deepEqual(masked, [{ id: 'a', name: 'first', hasKey: true, keyHint: '…1111', enabled: true, weight: 1 }])
  assert.equal(JSON.stringify(masked).includes(keyA), false)
})

check('provider management saves, lists and removes custom providers with keys', () => {
  let state = { aggregate: { enabled: true, providers: {}, customProviders: {} } }
  let syncs = 0
  const providers = createProviderManagement({
    stores: { settings: { get: () => state } },
    runtime: { syncAggregateCatalog() { syncs += 1 } },
    persist(patch) { state = { ...state, ...patch } },
  })
  providers.saveCustom({
    customProvider: {
      id: 'relay-x', name: 'Relay X', format: 'openai-chat', baseUrl: 'https://relay-x.test/v1',
      models: ['m1', 'm2'], headers: { 'x-relay': 'yes' }, website: 'https://relay-x.test',
    },
  })
  assert.equal(state.aggregate.customProviders['relay-x'].baseUrl, 'https://relay-x.test/v1')
  assert.equal(state.aggregate.providers['relay-x'].enabled, true)
  assert.equal(syncs, 1)
  state.aggregate.providers['relay-x'].baseUrl = 'https://stale-override.test/v1'
  state.aggregate.providers['relay-x'].models = ['stale-model']
  state.aggregate.providers['relay-x'].lastTest = { ok: true }
  providers.saveCustom({
    customProvider: {
      id: 'relay-x', name: 'Relay X', format: 'openai-chat', baseUrl: 'https://relay-new.test/v1',
      authKind: 'apiKey', models: ['m3'], notes: 'renamed',
    },
  })
  assert.equal(state.aggregate.providers['relay-x'].baseUrl, undefined)
  assert.equal(state.aggregate.providers['relay-x'].models, undefined)
  assert.equal(state.aggregate.providers['relay-x'].lastTest, undefined)
  assert.deepEqual(state.aggregate.customProviders['relay-x'].headers, { 'x-relay': 'yes' })
  assert.equal(state.aggregate.customProviders['relay-x'].website, 'https://relay-x.test')
  assert.equal(state.aggregate.customProviders['relay-x'].modelsUrl, 'https://relay-new.test/v1/models')
  const listed = providers.list()
  assert.ok(listed.registry.some(row => row.id === 'relay-x' && row.custom === true))
  assert.equal(listed.configured['relay-x'].enabled, true)
  assert.equal(listed.configured['relay-x'].hasKey, false)
  const keyA = ['sk', 'test', 'aaaa', '1111'].join('-')
  const keyB = ['sk', 'test', 'bbbb', '2222'].join('-')
  providers.save({ providerId: 'relay-x', keys: [{ name: 'one', apiKey: keyA }, { name: 'two', apiKey: keyB, weight: 2 }] })
  const after = providers.list().configured['relay-x']
  assert.equal(after.keys.length, 2)
  assert.equal(after.keys[0].hasKey, true)
  assert.equal(JSON.stringify(providers.list()).includes(keyA), false)
  providers.save({ providerId: 'relay-x', keys: [{ id: after.keys[0].id, name: 'one' }] })
  assert.equal(state.aggregate.providers['relay-x'].keys.length, 1)
  assert.equal(state.aggregate.providers['relay-x'].keys[0].apiKey, keyA)
  providers.save({ providerId: 'relay-x', keys: [{ id: after.keys[0].id, apiKey: '' }] })
  assert.equal(state.aggregate.providers['relay-x'].keys.length, 0)
  providers.removeCustom({ providerId: 'relay-x' })
  assert.equal(state.aggregate.customProviders['relay-x'], undefined)
  assert.equal(state.aggregate.providers['relay-x'], undefined)
  assert.throws(() => providers.saveCustom({ customProvider: { ...base, id: 'openai' } }), /invalid or reserved/)
  assert.throws(() => providers.save({ providerId: 'relay-x', enabled: true }), /未知供应商/)
})

console.log(`custom-provider-test: ${checks} checks OK`)
