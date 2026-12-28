import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { createProviderManagement } from '../packages/standalone/providers.mjs'
import { discoveryAccessStatus, filterProviderDirectory, providerCredentialUrl, providerDirectoryState } from '../packages/standalone/frontend/models-data.mjs'

const storesFor = settings => ({ settings: { get: () => settings } })

test('desktop joins manual and foreground checks, renews fresh Star verdicts and cancels on teardown', async () => {
  const source = readFileSync(new URL('../packages/standalone/frontend/use-eac-status.ts', import.meta.url), 'utf8')
  const code = stripTypeScriptTypes(source.replace(/^import .*$/gm, '').replace('export function', 'function'))
  const document = Object.assign(new EventTarget(), { hidden: false })
  const timers = new Map(), cleanup = []
  const window = {
    setTimeout(callback, delay) { const id = Symbol(); timers.set(id, { callback, delay }); return id },
    clearTimeout(id) { timers.delete(id) },
  }
  const useEacStatus = runInNewContext(`${code}\nuseEacStatus`, {
    window, document, AbortController, discoveryAccessStatus,
    useCallback: callback => callback, useRef: current => ({ current }),
    useState: value => [value, () => {}], useEffect: effect => cleanup.push(effect()),
  })
  const flush = () => new Promise(resolve => setImmediate(resolve))
  const requests = []
  let summaries = 0
  const host = {
    request(path, body, timeout, signal) {
      assert.equal(path, '/eac/status')
      return new Promise(resolve => requests.push({ resolve, signal }))
    },
    refresh: async () => { summaries++ },
  }
  const { refresh } = useEacStatus(host, { active: true, poll: true, refreshSummary: true })
  const manual = refresh()
  assert.equal(requests.length, 1)
  requests[0].resolve({ available: true, authorized: true, starred: true, mode: 'worker', checkedAt: Date.now() })
  await manual
  assert.equal(summaries, 1)
  const [renewal] = timers.values()
  assert.ok(renewal.delay > 0 && renewal.delay <= 20_000)
  renewal.callback()
  assert.equal(requests.length, 2)
  document.hidden = true
  document.dispatchEvent(new Event('visibilitychange'))
  requests[1].resolve({ available: true, authorized: false, starred: false })
  await flush()
  assert.equal(timers.size, 0)
  document.hidden = false
  document.dispatchEvent(new Event('visibilitychange'))
  const pending = refresh()
  assert.equal(requests.length, 3)
  cleanup.forEach(dispose => dispose?.())
  assert.ok(requests[2].signal.aborted)
  requests[2].resolve({ available: true, authorized: true })
  await pending
  document.dispatchEvent(new Event('visibilitychange'))
  assert.equal(requests.length, 3)
  assert.equal(summaries, 2)
  assert.equal(timers.size, 0)
})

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
  assert.deepEqual(provider.formats, [provider.format])
  const xindu = view.registry.find(row => row.id === 'xindu')
  assert.deepEqual(xindu.formats, ['openai-chat', 'openai-responses'])
  assert.equal(providerCredentialUrl(xindu), 'https://xindu.xyz')
  assert.ok(provider.modelCatalog.length > 0)
  assert.deepEqual(Object.keys(provider.modelCatalog[0]).sort(), ['contextWindow', 'id', 'name', 'reasoning', 'vision'])
  assert.equal(provider.models[0], provider.modelCatalog[0].id, 'existing string ids remain compatible')
  assert.equal(view.configured.groq.hasKey, true)
  assert.equal(JSON.stringify(view.registry).includes(secret), false)
  assert.equal(JSON.stringify(view).includes(secret), false)
})

test('API key links use the registry credential page only, never an editable endpoint', () => {
  const provider = { id: 'example', authKind: 'apiKey', credentialUrl: 'https://console.example.org/keys',
    baseUrl: 'https://edited.example.org/v1', website: 'https://www.example.org/' }
  assert.equal(providerCredentialUrl(provider), provider.credentialUrl)
  const home = 'https://provider.example'
  assert.equal(providerCredentialUrl({ ...provider, credentialUrl: home }), home)
  for (const credentialUrl of [undefined, '', 'not a URL', '/keys', 'javascript:alert(1)', 'http://localhost/keys',
    'http://example.org/keys', 'https://user:password@example.org/keys']) {
    assert.equal(providerCredentialUrl({ ...provider, credentialUrl }), null)
  }
  for (const overrides of [{ authKind: 'none' }, { authKind: 'oauth' }, { authKind: 'adc' },
    { local: true }, { category: 'local' }, { id: 'eac_models' }]) {
    assert.equal(providerCredentialUrl({ ...provider, ...overrides }), null)
  }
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

test('directory search covers secondary protocols and legacy single-format rows', () => {
  const registry = [
    { id: 'dual', format: 'openai-chat', formats: ['openai-chat', 'openai-responses'] },
    { id: 'legacy', format: 'openai-chat' },
    { id: 'other', format: 'anthropic-messages' },
  ]
  const matches = query => filterProviderDirectory(registry, query).map(row => row.provider.id)
  assert.deepEqual(matches('RESPONSES'), ['dual'])
  assert.deepEqual(matches('openai-chat'), ['dual', 'legacy'])
  assert.deepEqual(matches('anthropic-messages'), ['other'])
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
  const auth = { available: true, mode: 'worker', authorized: true, starred: true, checkedAt: Date.now() }
  assert.equal(providerDirectoryState({ id: 'nvidia_nim' }, { enabled: true }, 2, auth), 'available')
  assert.equal(providerDirectoryState({ id: 'nvidia_nim' }, { enabled: true }, 2, { ...auth, checkedAt: auth.checkedAt - 30_001 }), 'star-required')
})

test('both discovery pages report only a fresh verified worker response as authorized', () => {
  const roster = readFileSync(new URL('../client/src/60-pages/01-roster.js', import.meta.url), 'utf8')
  const pluginStatus = runInNewContext(`${roster}\ndiscoveryAccessStatus`)
  const now = 1_800_000_000_000
  const fresh = { available: true, mode: 'worker', authorized: true, starred: true, checkedAt: now }
  const cases = [
    [fresh, 'verified'],
    [{ ...fresh, checkedAt: now - 30_000 }, 'verified'],
    [{ ...fresh, checkedAt: now - 30_001 }, 'unverified'],
    [{ ...fresh, checkedAt: now + 1 }, 'unverified'],
    [{ ...fresh, checkedAt: undefined }, 'unverified'],
    [{ ...fresh, unverified: true }, 'unverified'],
    [{ ...fresh, verificationFailure: 'temporary' }, 'unverified'],
    [{ ...fresh, verificationFailure: 'gateway-unreachable' }, 'unreachable'],
    [{ ...fresh, network: { gateway: 'unreachable' } }, 'unreachable'],
    [{ available: false, authorized: false, mode: null }, 'noLane'],
    [{ ...fresh, mode: 'direct' }, 'noLane'],
    [{ authorized: false, local: false, starred: false }, 'loginRequired'],
    [{ authorized: false, local: true, reason: 'missing' }, 'loginRequired'],
    [{ authorized: false, reason: 'unstarred' }, 'needStar'],
    [{ authorized: false, local: true, starred: false }, 'needStar'],
    [{ authorized: true, starred: false }, 'needStar'],
    [{ authorized: true, starred: null }, 'unverified'],
    [undefined, 'unverified'],
  ]
  for (const [auth, expected] of cases) {
    assert.equal(discoveryAccessStatus(auth, now), expected)
    assert.equal(pluginStatus(auth, now), expected)
  }
})
