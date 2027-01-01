/** Qoder catalog: source modules, signed fixture transport, real RPC and shared UI, no network. */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { registerHooks } from 'node:module'
import ts from 'typescript'

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-qoder-catalog-'))
const sourceRoot = new URL('../vendor/channel-pack/src/', import.meta.url).href
const kernel = new URL('./lib/channel-pack-kernel.mjs', import.meta.url).href
const savedFetch = globalThis.fetch
const savedStateDir = process.env.DSH_CHANNEL_PACK_STATE_DIR
const savedHome = process.env.DSH_HOME
const savedCatalogTtl = process.env.DSH_QODER_CATALOG_TTL_MS
let fetches = 0, credentialReads = 0, claims = 0
const cleanups = []
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith('@deepseek-ai/')) return { url: kernel, shortCircuit: true }
    if (context.parentURL?.startsWith(sourceRoot) && specifier.endsWith('.js')) {
      const url = new URL(specifier.replace(/\.js$/, '.ts'), context.parentURL).href
      if (fs.existsSync(fileURLToPath(url))) return { url, shortCircuit: true }
    }
    return next(specifier, context)
  },
  load(url, context, next) {
    if (url.startsWith(sourceRoot) && url.endsWith('.ts')) {
      return { format: 'module', shortCircuit: true, source: ts.transpileModule(fs.readFileSync(fileURLToPath(url), 'utf8'), {
        fileName: fileURLToPath(url), compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
      }).outputText }
    }
    return next(url, context)
  },
})
process.env.DSH_CHANNEL_PACK_STATE_DIR = scratch
process.env.DSH_HOME = scratch
delete process.env.DSH_QODER_CATALOG_TTL_MS
globalThis.fetch = async () => { fetches++; throw new Error('catalog tests forbid upstream requests') }

try {
  const { QoderAdapter, qoderDisplayName } = await import('../vendor/channel-pack/src/qoder-adapter.ts')
  const { parseQoderCatalog, fetchQoderLiveCatalog } = await import('../vendor/channel-pack/src/qoder-catalog.ts')
  const { QODER, QODER_CN, qoderCatalogInfo } = await import('../vendor/channel-pack/src/qoder-product.ts')
  const { registerChannelPackRpc } = await import('../vendor/channel-pack/src/channel-pack-rpc.ts')
  const { withDeadModelPruning } = await import('../vendor/channel-pack/src/dead-model-store.ts')
  const disabled = new Set(['qfmodel'])
  const pool = {
    disabledModelsFor: () => disabled,
    listDisabledModels: () => Object.fromEntries([...disabled].map(id => [id, true])),
    listAllAccounts: async () => [], listAccountsByProvider: () => [],
  }
  const adapters = new Map()
  for (const product of [QODER, QODER_CN]) {
    const before = JSON.stringify(product.fallbackModels)
    const adapter = new QoderAdapter({
      product, accountPool: pool, credentialRef: 'UNUSED_FIXTURE',
      resolveCredential: async () => { credentialReads++; throw new Error('fixture has no credentials') },
      refresh: async () => { throw new Error('listing must not refresh identity') },
    })
    adapters.set(product.id, withDeadModelPruning([product.id], adapter))
    const all = adapter.listAllModels()
    assert.equal(all.length, product.fallbackModels.length)
    assert.equal(all.some(row => row.id === 'qfmodel'), true, 'hidden entries remain recoverable')
    const listed = await adapter.listModels(product.id)
    assert.equal(listed.some(row => row.id === 'qfmodel'), false, 'blacklist is still applied')
    for (const row of listed) {
      assert.ok(row.name.includes(product.catalogSnapshotDate))
      assert.ok(row.name.includes('快照'))
      assert.match(row.description, /不代表当前价格或实际扣费/)
      const metadata = await adapter.resolveModel(product.id, row.id)
      const original = product.fallbackModels.find(model => model.id === row.id)
      assert.equal(metadata.context.contextWindow, original.contextWindow)
      assert.deepEqual(metadata.inputModalities, original.supportsImage ? ['text', 'image'] : ['text'])
      assert.equal(metadata.name, row.name, 'selector and resolved name share the same snapshot label')
      if (original.defaultEffort) assert.equal(metadata.reasoning.defaultEffort, original.defaultEffort)
    }
    const historicFree = all.find(row => row.id === 'qfmodel')
    assert.match(historicFree.name, /快照 x0/)
    assert.doesNotMatch(historicFree.name, /免费/, 'historical x0 cannot promise current free use')
    const promo = product.fallbackModels.find(model => model.id === 'qmodel_38max')
    assert.ok(qoderDisplayName(promo, product.catalogSnapshotDate).includes(`x${promo.priceFactor}`))
    assert.doesNotMatch(qoderDisplayName(promo), /→/, 'never project an old discount into today')
    assert.equal(JSON.stringify(product.fallbackModels), before, 'full fallback metadata is preserved')
    const provenance = qoderCatalogInfo(product)
    assert.deepEqual(provenance, { source: 'static-snapshot', snapshotDate: product.catalogSnapshotDate,
      pricing: 'reference-only', refreshSupported: false, refreshUnavailableReason: 'missing-authorized-catalog-contract' })
    provenance.snapshotDate = 'not-persisted'
    assert.equal(qoderCatalogInfo(product).snapshotDate, product.catalogSnapshotDate)
  }
  assert.equal(QODER.catalogSnapshotDate, '2026-09-21')
  assert.equal(QODER_CN.catalogSnapshotDate, '2026-09-27')
  assert.equal(qoderDisplayName({ id: 'unknown', name: 'Unknown', contextWindow: 200_000 }), 'Unknown · 快照（仅参考）',
    'missing prices remain unknown rather than zero/free')
  assert.equal(adapters.get('qoder').listAllModels().some(row => row.id === 'smodel'), true)
  assert.equal(adapters.get('qodercn').listAllModels().some(row => row.id === 'smodel'), false, 'regional catalogs remain separate')

  const routes = []
  const auth = { claimDailyQuota: async () => { claims++; throw new Error('listing must not claim') } }
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    connection: { fetch: { register: route => routes.push(route) } },
    llm: { listModels: async provider => adapters.get(provider)?.listModels(provider) ?? [{ id: 'other', name: 'Other' }] },
    credentials: { resolve: async () => { credentialReads++; throw new Error('catalog RPC must not read credentials') } },
    get(name) { return this[name] },
    inject(_names, callback) { callback(this) },
    effect(callback) { const cleanup = callback(); if (typeof cleanup === 'function') cleanups.push(cleanup) },
  }
  const rpcAdapters = Object.fromEntries(adapters)
  registerChannelPackRpc(ctx, pool, auth, auth, auth, auth, auth, auth, auth, auth, auth, auth, auth,
    rpcAdapters, { disableOpencode: true })
  const route = routes.find(item => item.path === '/api/channel-pack')
  assert.ok(route)
  const call = async (method, payload) => {
    const response = await route.fetch(new Request('http://localhost/api/channel-pack', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId: 'fixture', method: 'channel-pack', payload: { method, payload } }),
    }))
    return (await response.json()).result
  }
  for (const product of [QODER, QODER_CN]) {
    const result = await call('model.list', { provider: product.id })
    assert.equal(result.ok, true)
    assert.deepEqual(result.value.catalog, qoderCatalogInfo(product), 'registered RPC exposes source and collection date')
    assert.equal(result.value.models.find(model => model.id === 'qfmodel').disabled, true)
    assert.equal((await call('model.refresh', { provider: product.id })).ok, false, 'unsupported refresh cannot report success')
  }
  assert.equal((await call('model.list', { provider: 'lobsterai' })).value.catalog, undefined)
  assert.deepEqual({ fetches, credentialReads, claims }, { fetches: 0, credentialReads: 2, claims: 0 })
  console.log('ok Qoder source/RPC: dated snapshots, metadata and regional/hidden models preserved, no network/claims')

  const fixtureCatalog = {
    chat: [
      {
        key: 'jmodel', enable: true, display_name: 'Step-5', is_vl: true, is_reasoning: true,
        price_factor: 0.18, max_input_tokens: 1_000_000,
        context_config: { '1M': { token_count: 1_000_000 }, '200K': { token_count: 200_000 } },
        thinking_config: { disabled: {}, enabled: { efforts: { xhigh: {}, high: { is_default: true }, low: {} } } },
      },
      {
        key: 'auto', enable: true, display_name: 'Auto', is_vl: true, is_reasoning: true,
        price_factor: 0.3, max_input_tokens: 200_000,
      },
      {
        key: 'qmodel_latest', enable: true, display_name: 'Qwen4-Max', is_vl: true, is_reasoning: true,
        price_factor: 0.4, max_input_tokens: 1_000_000,
        context_config: { '1M': { token_count: 1_000_000 } },
      },
      { key: 'disabled_model', enable: false, display_name: 'Disabled' },
      { key: 'jmodel', enable: true, display_name: 'Duplicate Step-5' },
    ],
    developer: [{ key: 'dev_only', enable: true, display_name: 'Dev Only' }],
  }
  const parsed = parseQoderCatalog(fixtureCatalog)
  assert.deepEqual(parsed.map(model => model.id), ['jmodel', 'auto', 'qmodel_latest'],
    'chat scene only; enable=false skipped; duplicate keys keep the first entry')
  const stepModel = parsed[0]
  assert.equal(stepModel.contextWindow, 1_000_000)
  assert.deepEqual(stepModel.efforts, ['xhigh', 'high', 'low'])
  assert.equal(stepModel.defaultEffort, 'high')
  assert.equal(stepModel.supportsDisable, true)
  assert.equal(stepModel.supportsImage, true)
  assert.equal(stepModel.priceFactor, 0.18)
  assert.equal(parsed[1].contextWindow, 200_000)
  for (const invalid of [undefined, null, [], {}, { chat: {} }, { chat: [null, {}, { key: 'missing-name' }] }]) {
    assert.deepEqual(parseQoderCatalog(invalid), [])
  }
  const billingEdgeCases = parseQoderCatalog({
    chat: [
      {
        key: 'paid_marked_free', enable: true, display_name: 'Paid Marked Free',
        is_free: true, price_factor: 0.1,
      },
      {
        key: 'promo_zero_typo', enable: true, display_name: 'Promo Zero',
        isFree: true, priceFactor: 0,
        prommotion: {
          active: true, discountFactor: 0, beforePromotionPriceFactor: 0.1,
          windowStart: '22:00', windowEnd: '08:00', badge: { zh: '限时免费' },
        },
      },
      {
        key: 'promo_camel', enable: true, display_name: 'Promo Camel',
        isFree: true, priceFactor: 0.2,
        prommotion: {
          active: true, discountFactor: 0.4, beforePromotionPriceFactor: 0.5,
          windowStart: '22:00', windowEnd: '08:00',
        },
      },
      {
        key: 'promo_zero_top_snake', enable: true, display_name: 'Promo Zero Top Snake',
        price_factor: 0, before_promotion_price_factor: 0.1,
        promotion: { active: true },
      },
      {
        key: 'promo_zero_top_camel', enable: true, display_name: 'Promo Zero Top Camel',
        price_factor: 0, beforePromotionPriceFactor: 0.1,
        prommotion: { active: true },
      },
      {
        key: 'promo_zero_nested_snake', enable: true, display_name: 'Promo Zero Nested Snake',
        price_factor: 0,
        promotion: { active: true, before_promotion_price_factor: 0.1 },
      },
      {
        key: 'promo_zero_nested_zero_overrides_top', enable: true, display_name: 'Promo Zero Nested Zero',
        price_factor: 0, before_promotion_price_factor: 0.1,
        promotion: { active: true, before_promotion_price_factor: 0 },
      },
      {
        key: 'true_zero_with_original', enable: true, display_name: 'True Zero With Original',
        price_factor: 0, original_price_factor: 0.1,
      },
      {
        key: 'true_zero', enable: true, display_name: 'True Zero',
        price_factor: 0,
      },
      {
        key: 'missing_price_free', enable: true, display_name: 'Missing Price Free',
        isFree: true,
      },
    ],
  })
  assert.equal(billingEdgeCases.find(model => model.id === 'paid_marked_free').isFree, undefined,
    'positive price_factor overrides contradictory is_free flag')
  assert.equal(billingEdgeCases.find(model => model.id === 'paid_marked_free').priceFactor, 0.1)
  const promoZero = billingEdgeCases.find(model => model.id === 'promo_zero_typo')
  assert.equal(promoZero.isFree, undefined, 'active promotion over paid base must not be marked permanently free')
  assert.equal(promoZero.originalPriceFactor, 0.1, 'originalPriceFactor falls back to promotion.beforePromotionPriceFactor')
  assert.equal(promoZero.promotion.badgeZh, '限时免费', 'prommotion spelling alias is parsed')
  const promoCamel = billingEdgeCases.find(model => model.id === 'promo_camel')
  assert.equal(promoCamel.priceFactor, 0.2)
  assert.equal(promoCamel.originalPriceFactor, 0.5)
  assert.equal(promoCamel.isFree, undefined)
  assert.deepEqual(promoCamel.promotion, {
    active: true, discountFactor: 0.4, beforePromotionPriceFactor: 0.5, windowStart: '22:00', windowEnd: '08:00',
  })
  for (const id of ['promo_zero_top_snake', 'promo_zero_top_camel', 'promo_zero_nested_snake']) {
    const model = billingEdgeCases.find(row => row.id === id)
    assert.equal(model.originalPriceFactor, 0.1, `${id} keeps before-promotion base price`)
    assert.equal(model.isFree, undefined, `${id} matches nested/top-level active promotion free rule`)
  }
  assert.equal(billingEdgeCases.find(model => model.id === 'promo_zero_nested_zero_overrides_top').isFree, true,
    'explicit nested zero promotion base takes precedence over top-level base')
  assert.equal(billingEdgeCases.find(model => model.id === 'true_zero_with_original').isFree, true,
    'plain original_price_factor without promotion does not suppress zero-price free flag')
  assert.equal(billingEdgeCases.find(model => model.id === 'true_zero').isFree, true,
    'explicit zero price_factor without active paid promotion is free')
  assert.equal(billingEdgeCases.find(model => model.id === 'missing_price_free').isFree, true,
    'isFree flag is preserved when priceFactor is absent')

  const liveCredential = {
    uid: 'fixture-uid', security_oauth_token: 'fixture-token', access_token: 'fixture-token',
    machine_id: 'fixture-machine-id',
  }
  for (const credential of [undefined, {}, { ...liveCredential, uid: '' }, { ...liveCredential, machine_id: '' }]) {
    assert.equal(await fetchQoderLiveCatalog(credential, QODER_CN), undefined,
      'missing signing identity must return before any upstream request')
  }
  let liveNow = Date.parse('2026-12-05T00:00:00.000Z')
  let liveFails = false
  const liveRequests = []
  const liveAdapter = new QoderAdapter({
    product: QODER_CN,
    accountPool: { disabledModelsFor: () => new Set(['auto']) },
    credentialRef: 'LIVE_FIXTURE',
    resolveCredential: async () => ({ ...liveCredential }),
    refresh: async () => { throw new Error('listing must not refresh identity') },
    now: () => liveNow,
    fetchImpl: async (url, init) => {
      liveRequests.push({ url: String(url), init })
      if (liveFails) throw new Error('fixture transport unavailable')
      return new Response(JSON.stringify(fixtureCatalog), { status: 200, headers: { 'content-type': 'application/json' } })
    },
  })
  const [liveListed, liveResolved] = await Promise.all([
    liveAdapter.listModels(QODER_CN.id), liveAdapter.resolveModel(QODER_CN.id, 'jmodel'),
  ])
  assert.deepEqual(liveListed.map(model => model.id), ['jmodel', 'qmodel_latest'])
  assert.equal(liveListed[0].name, 'Step-5 · x0.18')
  assert.equal(liveRequests.length, 1, 'concurrent callers share one signed fetch')
  assert.equal(liveRequests[0].url, `${QODER_CN.encryptedInferBase}/algo/api/v2/model/list`)
  assert.equal(liveRequests[0].init.method, 'GET')
  assert.match(liveRequests[0].init.headers.Authorization, /^Bearer COSY\./)
  assert.ok(liveRequests[0].init.headers['Cosy-Key'])
  assert.equal(liveAdapter.catalogInfo().source, 'live')
  assert.equal(liveAdapter.catalogInfo().refreshSupported, true)
  assert.equal(liveAdapter.catalogInfo().refreshedAt, new Date(liveNow).toISOString())
  assert.equal(liveResolved.name, 'Step-5 · x0.18')
  assert.equal(liveResolved.context.contextWindow, 1_000_000)
  assert.deepEqual(liveResolved.reasoning.efforts.map(effort => effort.id), ['none', 'low', 'high', 'xhigh'])
  await liveAdapter.listModels(QODER_CN.id)
  assert.equal(liveRequests.length, 1, 'the default TTL cache prevents a second fetch')
  assert.ok(liveAdapter.listAllModels().some(model => model.id === 'auto'), 'hidden live models remain recoverable')
  adapters.set(QODER_CN.id, withDeadModelPruning([QODER_CN.id], liveAdapter))
  rpcAdapters[QODER_CN.id] = adapters.get(QODER_CN.id)
  const liveRpc = await call('model.list', { provider: QODER_CN.id })
  assert.equal(liveRpc.ok, true)
  assert.deepEqual(liveRpc.value.catalog, { ...liveAdapter.catalogInfo(), cached: true },
    'the actual RPC publishes live provenance and marks a reused cache explicitly')
  assert.ok(liveRpc.value.models.some(model => model.id === 'auto'))

  const fetchedAt = liveAdapter.catalogInfo().refreshedAt
  liveNow += 30 * 60_000
  liveFails = true
  const staleRpc = await call('model.list', { provider: QODER_CN.id })
  assert.equal(liveRequests.length, 2, 'TTL expiry triggers a refresh')
  assert.equal(liveAdapter.catalogInfo().refreshedAt, fetchedAt, 'failed refresh preserves the last successful fetch time')
  assert.equal(staleRpc.ok, true)
  assert.deepEqual(staleRpc.value.catalog, { ...liveAdapter.catalogInfo(), cached: true },
    'a failed background refresh is surfaced as cached rather than freshly fetched')
  assert.equal(staleRpc.value.models.find(model => model.id === 'jmodel').name, 'Step-5 · x0.18',
    'the stale cached price stays visible with its old time instead of inventing a new price')
  await liveAdapter.listModels(QODER_CN.id)
  assert.equal(liveRequests.length, 2, 'failed refresh backs off for one minute')
  liveNow += 60_000
  liveFails = false
  const freshRpc = await call('model.list', { provider: QODER_CN.id })
  assert.equal(liveRequests.length, 3, 'retry resumes after the backoff')
  assert.equal(liveAdapter.catalogInfo().refreshedAt, new Date(liveNow).toISOString())
  assert.equal(freshRpc.value.catalog.refreshedAt, new Date(liveNow).toISOString())
  assert.equal(freshRpc.value.catalog.cached, undefined, 'a fetch performed by this listing call is fresh')
  process.env.DSH_QODER_CATALOG_TTL_MS = '0'
  await liveAdapter.listModels(QODER_CN.id)
  assert.equal(liveRequests.length, 4, 'an explicit zero TTL remains valid')
  delete process.env.DSH_QODER_CATALOG_TTL_MS

  const failingAdapter = new QoderAdapter({
    product: QODER_CN,
    credentialRef: 'FAIL_FIXTURE',
    resolveCredential: async () => ({ ...liveCredential }),
    refresh: async () => {},
    fetchImpl: async () => { throw new Error('fixture transport unavailable') },
  })
  const failingListed = await failingAdapter.listModels(QODER_CN.id)
  assert.equal(failingListed.length, QODER_CN.fallbackModels.length)
  assert.equal(failingAdapter.catalogInfo().source, 'static-snapshot')
  assert.equal(failingAdapter.catalogInfo().refreshSupported, false)
  assert.ok(failingListed.every(model => model.name.includes('快照')))
  assert.equal(fetches, 0, 'all catalog requests stay inside fixture transports')
  console.log('ok Qoder live catalog: scene mapping, WASM signing, concurrent fetch, TTL expiry/override, retry, live RPC, fallback')

  await verifyUi()
} finally {
  for (const cleanup of cleanups.reverse()) cleanup()
  hooks.deregister()
  globalThis.fetch = savedFetch
  for (const [name, value] of [['DSH_HOME', savedHome], ['DSH_CHANNEL_PACK_STATE_DIR', savedStateDir],
    ['DSH_QODER_CATALOG_TTL_MS', savedCatalogTtl]]) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
  fs.rmSync(scratch, { recursive: true, force: true })
}

async function verifyUi() {
  const source = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')
    .replace('exports.__test = {', 'exports.__test = { ChannelCard,')
  const settle = () => new Promise(resolve => setImmediate(resolve))
  function mount(provider, locale = 'zh') {
    let bundle, cursor = 0, release
    const cells = [], calls = [], resolutions = []
    const window = { __ModuleLoader__: { load: value => { bundle = value } } }
    new Function('window', source)(window)
    const react = {
      createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }), Fragment: 'fragment',
      useState(initial) {
        const index = cursor++
        if (!(index in cells)) cells[index] = typeof initial === 'function' ? initial() : initial
        return [cells[index], value => { cells[index] = typeof value === 'function' ? value(cells[index]) : value }]
      },
      useRef(initial) { return cells[cursor++] ??= { current: initial } },
      useEffect() {}, useMemo: fn => fn(), useCallback: fn => fn,
    }
    const { ChannelCard, DICT } = bundle.factory(() => react).__test
    const props = { channel: { id: provider, name: provider }, status: { accounts: { total: 0, enabled: 0 } },
      t: key => DICT[locale][key], onChanged() {}, onError(_channel, error) { throw error },
      rpc: async (method, payload) => {
        calls.push({ method, payload })
        assert.equal(method, 'model.list', 'opening models must never claim or infer')
        return new Promise(resolve => { release = resolve; resolutions.push(resolve) })
      },
    }
    const render = () => { cursor = 0; return ChannelCard(props) }
    const nodes = () => {
      const result = []
      const visit = node => {
        if (Array.isArray(node)) return node.forEach(visit)
        if (!node || typeof node !== 'object') return
        result.push(node); visit(node.children)
      }
      visit(render()); return result
    }
    const button = label => nodes().find(node => node.type === 'button' && node.children.includes(label))
    const text = () => JSON.stringify(render())
    return { props, cells, calls, resolutions, button, text, release: value => release(value) }
  }
  for (const [provider, date] of [['qoder', '2026-09-21'], ['qodercn', '2026-09-27']]) {
    for (const locale of ['zh', 'en']) {
      const app = mount(provider, locale)
      assert.ok(app.text().includes(date), 'collection date is visible even with an older backend')
      assert.ok(app.text().includes(locale === 'zh' ? '不代表当前价格或实际扣费' : 'not current prices or actual charges'))
      app.button(locale === 'zh' ? '模型' : 'Models').props.onClick()
      app.release({ models: [{ id: 'qfmodel', name: 'Qwen3.8-Flash · 免费', isFree: true }] })
      await settle()
      assert.ok(app.text().includes(locale === 'zh' ? '远端目录刷新暂不可用' : 'Remote catalog refresh is unavailable'))
      assert.ok(app.text().includes(locale === 'zh' ? '快照参考：Qwen3.8-Flash' : 'Snapshot reference: Qwen3.8-Flash'))
      assert.ok(!app.text().includes('"ofm_tagpill free"'), 'old backend free metadata cannot become a current-free badge')
      assert.deepEqual(app.calls.map(call => call.method), ['model.list'])
    }
  }
  const app = mount('qoder')
  app.button('模型').props.onClick()
  const pending = app.release
  app.props.channel = { id: 'qodercn', name: 'qodercn' }
  assert.ok(app.text().includes('2026-09-27'))
  pending({ catalog: { source: 'static-snapshot', snapshotDate: '2026-09-21' }, models: [{ id: 'wrong-region', name: 'Stale' }] })
  await settle()
  assert.equal(app.cells[2], undefined, 'a previous provider request cannot overwrite the next provider catalog')
  assert.ok(!app.text().includes('2026-09-21'))
  const transport = mount('qoder')
  transport.button('模型').props.onClick()
  const oldReply = transport.resolutions[0]
  transport.props.rpc = async () => ({ models: [{ id: 'current', name: 'Current transport' }] })
  transport.text()
  transport.button('模型').props.onClick()
  transport.button('模型').props.onClick()
  await settle()
  oldReply({ models: [{ id: 'wrong-transport', name: 'Stale transport' }] })
  await settle()
  assert.equal(transport.cells[2][0].id, 'current', 'a replaced host transport cannot overwrite the active catalog')
  const other = mount('lobsterai')
  assert.ok(!other.text().includes('static-snapshot'), 'unrelated channels retain their current presentation')
  for (const locale of ['zh', 'en']) {
    const live = mount('qodercn', locale)
    live.button(locale === 'zh' ? '模型' : 'Models').props.onClick()
    live.release({
      catalog: { source: 'live', refreshedAt: '2026-12-03T04:50:00.000Z', pricing: 'reference-only', refreshSupported: true },
      models: [{ id: 'jmodel', name: 'Step-5 · x0.18' }],
    })
    await settle()
    assert.ok(live.text().includes(locale === 'zh' ? '官方实时目录' : 'live official catalog'))
    assert.ok(live.text().includes('"data-model-catalog":"live"'))
    assert.ok(!live.text().includes(locale === 'zh' ? '远端目录刷新暂不可用' : 'Remote catalog refresh is unavailable'))
    assert.ok(!live.text().includes('2026-09-27'), 'live catalogs never borrow the static snapshot date')

    const cached = mount('qodercn', locale)
    cached.button(locale === 'zh' ? '模型' : 'Models').props.onClick()
    cached.release({
      canRefresh: true,
      catalog: { source: 'live', refreshedAt: '2026-12-03T04:50:00.000Z', pricing: 'reference-only', refreshSupported: true, cached: true },
      models: [{ id: 'jmodel', name: 'Step-5 · x0.18' }],
    })
    await settle()
    assert.ok(cached.text().includes(locale === 'zh' ? '缓存目录' : 'cached catalog'))
    assert.ok(cached.text().includes('"data-model-catalog":"cached"'))
    assert.ok(cached.text().includes(locale === 'zh' ? '缓存目录参考：Step-5 · x0.18' : 'Cached catalog reference: Step-5 · x0.18'))
    assert.ok(!cached.text().includes(locale === 'zh' ? '官方实时目录' : 'live official catalog'),
      'a cached catalog is never labelled as freshly fetched live')
    assert.ok(cached.button(locale === 'zh' ? '刷新模型目录' : 'Refresh models'), 'cached notice keeps the refresh entry visible')
    assert.ok(cached.text().includes('"data-model-refresh-guide":"true"'), 'refresh entry guidance is shown with the button')
  }
  console.log('ok Qoder shared UI: zh/en snapshot/live notices, old-backend fallback, provider/transport races rejected')
}
