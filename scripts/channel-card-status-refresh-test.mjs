/** 渠道卡签到三态与单渠道模型目录刷新：真实 RPC + 共享 ChannelCard，全程离线 fixture。 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { registerHooks } from 'node:module'
import ts from 'typescript'

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-channel-card-'))
const sourceRoot = new URL('../vendor/channel-pack/src/', import.meta.url).href
const kernel = new URL('./lib/channel-pack-kernel.mjs', import.meta.url).href
const savedStateDir = process.env.DSH_CHANNEL_PACK_STATE_DIR
const savedHome = process.env.DSH_HOME
process.env.DSH_CHANNEL_PACK_STATE_DIR = scratch
process.env.DSH_HOME = scratch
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

const settle = () => new Promise(resolve => setImmediate(resolve))
try {
  const { registerChannelPackRpc } = await import('../vendor/channel-pack/src/channel-pack-rpc.ts')
  function rpcFixture({ accounts = {}, credentials = {}, adapters = {}, fetcher } = {}) {
    const routes = [], cleanups = [], changes = []
    const pool = {
      listAccountsByProvider: provider => accounts[provider] ?? [],
      listAccounts: async provider => accounts[provider] ?? [],
      listAllAccounts: async () => Object.values(accounts).flat(),
      listDisabledModels: () => ({}),
      findAccount: () => undefined,
      updateAccount: async () => {},
      addAccount: async () => {},
      removeAccount: async () => {},
      traeCheckinDeviceGenerationFor: () => 0,
      updateTraeCheckinDeviceGeneration: async () => {},
    }
    const ctx = {
      logger: { info() {}, warn() {}, error() {} },
      connection: { fetch: { register: route => routes.push(route) } },
      llm: { listModels: async provider => adapters[provider]?.listAllModels() ?? [],
        emitAdaptersUpdated: () => changes.push('picker') },
      emit(event) { changes.push(event) },
      credentials: { resolve: async ref => credentials[ref] === undefined ? undefined : { value: JSON.stringify(credentials[ref]) } },
      get(name) { return this[name] },
      inject(_names, callback) { callback(this) },
      effect(callback) { const cleanup = callback(); if (typeof cleanup === 'function') cleanups.push(cleanup) },
    }
    const auth = {}
    registerChannelPackRpc(ctx, pool, auth, auth, auth, auth, auth, auth, auth, auth, auth, auth, auth, adapters,
      { disableOpencode: true, ...fetcher === undefined ? {} : { fetcher } })
    const route = routes.find(item => item.path === '/api/channel-pack')
    assert.ok(route)
    return {
      changes,
      call: async (method, payload) => {
        const response = await route.fetch(new Request('http://localhost/api/channel-pack', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ type: 'client-request', rpcId: 'fixture', method: 'channel-pack', payload: { method, payload } }),
        }))
        return (await response.json()).result
      },
      dispose() { for (const cleanup of cleanups.reverse()) cleanup() },
    }
  }

  // ── checkin.status：三态 + 明确未签到 + 未知，不把领取尝试当成功 ──
  function traeFixture(checkedInByToken, fail = false) {
    let fetches = 0
    const entries = Object.keys(checkedInByToken).map((token, index) => ({
      id: 'trae-' + index, provider: 'trae', nickname: 'TRAE ' + index, enabled: true, credentialRef: 'TRAE_ACCOUNT_' + index,
    }))
    const credentials = Object.fromEntries(Object.keys(checkedInByToken).map((token, index) => [
      'TRAE_ACCOUNT_' + index, { access_token: token, uid: String(1000 + index) },
    ]))
    const fixture = rpcFixture({
      accounts: { trae: entries, lobsterai: [{ id: 'lob-1', provider: 'lobsterai', nickname: 'Lob', enabled: true, credentialRef: 'LOBSTERAI_ACCOUNT_1' }] },
      credentials, fetcher: async (url, init) => {
        fetches += 1
        if (fail) throw new Error('fixture network down')
        if (String(url).endsWith('/checkin_credits/claim')) {
          for (const key of Object.keys(checkedInByToken)) checkedInByToken[key] = true
          return new Response(JSON.stringify({ code: 0, message: 'success' }), {
            status: 200, headers: { 'content-type': 'application/json' },
          })
        }
        assert.match(String(url), /checkin_credits\/status$/)
        const token = String(init.headers.Authorization).replace('Cloud-IDE-JWT ', '')
        return new Response(JSON.stringify({ code: 0, checked_in: checkedInByToken[token] === true, credits: 100, enable: true }), {
          status: 200, headers: { 'content-type': 'application/json' },
        })
      },
    })
    return { ...fixture, fetches: () => fetches }
  }
  {
    const { call, dispose } = traeFixture({ a: true, b: true })
    assert.equal((await call('checkin.status', {})).error.code, 'bad-request', 'missing provider is bad-request')
    const confirmed = await call('checkin.status', { provider: 'trae' })
    assert.equal(confirmed.ok, true)
    assert.deepEqual({ state: confirmed.value.state, accounts: confirmed.value.accounts, provider: confirmed.value.provider }, {
      state: 'confirmed', accounts: { total: 2, confirmed: 2, notCheckedIn: 0, unknown: 0 }, provider: 'trae',
    })
    const unsupported = await call('checkin.status', { provider: 'lobsterai' })
    assert.equal(unsupported.ok, true)
    assert.equal(unsupported.value.state, 'unknown')
    assert.equal(unsupported.value.reason, 'unsupported')
    const empty = await call('checkin.status', { provider: 'gemini' })
    assert.equal(empty.value.state, 'unknown')
    assert.equal(empty.value.reason, 'no-accounts')
    dispose()
  }
  for (const [label, map, state] of [
    ['partial', { a: true, b: false }, 'partial'],
    ['not-checked-in', { a: false, b: false }, 'not-checked-in'],
  ]) {
    const { call, dispose } = traeFixture(map)
    const result = await call('checkin.status', { provider: 'trae' })
    assert.equal(result.value.state, state, label)
    assert.equal(result.value.accounts.confirmed, state === 'partial' ? 1 : 0)
    assert.equal(result.value.accounts.notCheckedIn, state === 'partial' ? 1 : 2)
    dispose()
  }
  {
    const { call, dispose, fetches } = traeFixture({ a: true }, true)
    const failed = await call('checkin.status', { provider: 'trae' })
    assert.equal(failed.ok, true)
    assert.equal(failed.value.state, 'unknown', 'status query failure must stay unknown, never success')
    assert.equal(failed.value.accounts.confirmed, 0)
    assert.equal(fetches(), 1)
    await call('checkin.status', { provider: 'trae' })
    assert.equal(fetches(), 2, 'unknown result is retried on the next request instead of cached as checked-in')
    dispose()
  }
  {
    // 先缓存 not-checked-in，领取成功后缓存必须失效，下一次状态查询反映 confirmed
    const states = { a: false, b: false }
    const { call, dispose } = traeFixture(states)
    const savedFetch = globalThis.fetch
    globalThis.fetch = async (url, init = {}) => {
      if (String(url).endsWith('/checkin_credits/claim')) {
        for (const key of Object.keys(states)) states[key] = true
        return new Response(JSON.stringify({ code: 0, message: 'success' }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      const token = String(init.headers?.Authorization ?? '').replace('Cloud-IDE-JWT ', '')
      return new Response(JSON.stringify({ code: 0, checked_in: states[token] === true, credits: 100, enable: true }), {
        status: 200, headers: { 'content-type': 'application/json' },
      })
    }
    try {
      const before = await call('checkin.status', { provider: 'trae' })
      assert.equal(before.value.state, 'not-checked-in')
      const claimed = await call('credits.claimAll', { provider: 'trae' })
      assert.equal(claimed.ok, true)
      const after = await call('checkin.status', { provider: 'trae' })
      assert.equal(after.value.state, 'confirmed', 'claim success invalidates cached not-checked-in')
    } finally {
      globalThis.fetch = savedFetch
      dispose()
    }
  }
  {
    // 无账号缓存 no-accounts 后，账号登录/变更成功必须让下一次状态查询重新读取
    const accounts = []
    const credentials = {}
    const { call, dispose } = rpcFixture({
      accounts: { trae: accounts }, credentials,
      fetcher: async () => new Response(JSON.stringify({ code: 0, checked_in: true, credits: 100, enable: true }), {
        status: 200, headers: { 'content-type': 'application/json' },
      }),
    })
    const empty = await call('checkin.status', { provider: 'trae' })
    assert.equal(empty.value.reason, 'no-accounts')
    accounts.push({ id: 'trae-0', provider: 'trae', nickname: 'TRAE 0', enabled: true, credentialRef: 'TRAE_ACCOUNT_0' })
    credentials.TRAE_ACCOUNT_0 = { access_token: 'fresh', uid: '1000' }
    const updated = await call('account.update', { accountId: 'trae-0', patch: {} })
    assert.equal(updated.ok, true)
    const after = await call('checkin.status', { provider: 'trae' })
    assert.equal(after.value.state, 'confirmed', 'account mutation invalidates cached no-accounts')
    assert.notEqual(after.value.reason, 'no-accounts')
    dispose()
  }

  {
    const original = Date.now
    let clock = Date.parse('2026-12-19T15:59:50Z')
    const states = { first: true }
    const api = traeFixture(states)
    try {
      Date.now = () => clock
      const status = async () => (await api.call('checkin.status', { provider: 'trae' })).value.state
      assert.equal(await status(), 'confirmed')
      states.first = false
      clock += 20000
      assert.equal(await status(), 'not-checked-in', 'yesterday must not survive the UTC+8 boundary')
      assert.equal(await status(), 'not-checked-in')
      assert.equal(api.fetches(), 2)
      clock -= 5000
      states.first = true
      assert.equal(await status(), 'confirmed', 'rollback of the wall clock cannot extend stale state')
    } finally { Date.now = original; api.dispose() }
  }
  for (const body of [{ enable: true }, { enable: false, checked_in: true }]) {
    const api = rpcFixture({
      accounts: { trae: [{ id: 'a', credentialRef: 'FIXTURE' }] },
      credentials: { FIXTURE: { uid: 'test', access_token: 'fixture' } },
      fetcher: async () => Response.json({ code: 0, ...body }),
    })
    assert.equal((await api.call('checkin.status', { provider: 'trae' })).value.state, 'unknown')
    api.dispose()
  }

  {
    const realNow = Date.now
    let time = Date.UTC(2026, 11, 19, 7)
    let submitted = false, posts = 0
    const api = rpcFixture({
      accounts: { minimax: [{ id: 'one', credentialRef: 'FIRST' }, { id: 'two', credentialRef: 'SECOND' }] },
      credentials: { FIRST: { access_token: 'fixture-1' }, SECOND: { access_token: 'fixture-2' } },
      fetcher: async (input, init) => {
        const path = new URL(input).pathname
        const other = new Headers(init.headers).get('authorization') === 'Bearer fixture-2'
        if (path.endsWith('/info')) return Response.json({ userInfo: { realUserID: other ? 102 : 101 } })
        if (path.endsWith('/details')) return Response.json({ total_count: 0 })
        if (path.endsWith('/claim')) {
          posts++
          await settle()
          submitted = true
          return Response.json({ data: { claim_result: 1, points: 400 } })
        }
        return Response.json({ data: { scene: 2, days: Array.from({ length: 7 }, (_, i) => ({
          day_no: i + 1, points: 400, is_today: i === 0, status: i === 0 ? other || submitted ? 3 : 2 : 1,
        })) } })
      },
    })
    try {
      Date.now = () => time
      const get = async method => (await api.call(method, { provider: 'minimax' })).value
      const [batch, concurrent] = await Promise.all([get('credits.claimAll'), get('credits.claimAll')])
      assert.deepEqual(batch, concurrent)
      assert.equal(posts, 1, 'auto and manual callers share one claim')
      assert.equal(batch.summary.unconfirmed, 1)
      assert.equal(batch.summary.alreadyClaimed, 1)
      assert.equal(batch.summary.totalCredit, 0)
      const card = await get('checkin.status')
      assert.deepEqual(card.accounts, { confirmed: 1, total: 2, unknown: 1, notCheckedIn: 0 })
      assert.equal((await get('credits.status')).accounts[0].status, null)
      const retry = await get('credits.claimAll')
      assert.equal(retry.summary.unconfirmed, 1)
      assert.equal(retry.summary.coversToday, 1, 'only the separately confirmed account covers today')
      assert.equal(posts, 1)
      time += 61000
      submitted = false
      assert.equal((await get('checkin.status')).accounts.notCheckedIn, 1, 'temporary status did not enter the five-minute cache')
    } finally { Date.now = realNow; api.dispose() }
  }

  // ── model.refresh：成功返回新时间与新清单，失败/不支持明确沿用旧数据 ──
  {
    let failRefresh = false
    let qoderNow = Date.parse('2026-12-19T06:00:00.000Z')
    const qoder = {
      models: [{ id: 'old-model', name: 'Old', isFree: true }],
      refreshedAt: new Date(qoderNow).toISOString(),
      listAllModels() { return this.models },
      catalogInfo() { return { source: 'live', refreshedAt: this.refreshedAt, pricing: 'reference-only', refreshSupported: true } },
      async refreshCatalog() {
        await settle()
        if (failRefresh) return false
        qoderNow += 60_000
        this.models = [{ id: 'new-model', name: 'New', isFree: false }]
        this.refreshedAt = new Date(qoderNow).toISOString()
        return true
      },
    }
    let minimaxFail = false
    const minimax = {
      models: [{ id: 'mm-old', name: 'MM Old' }],
      listAllModels() { return this.models },
      async refreshCatalog() {
        if (minimaxFail) return false
        this.models = [{ id: 'mm-new', name: 'MM New' }]
        return true
      },
    }
    const gemini = { listAllModels: () => [{ id: 'gem', name: 'Gem' }] }
    const { call, changes, dispose } = rpcFixture({ adapters: { qoder, minimax, gemini } })
    assert.equal((await call('model.refresh', {})).error.code, 'bad-request')
    const unsupported = await call('model.refresh', { provider: 'gemini' })
    assert.equal(unsupported.ok, false)
    assert.match(unsupported.error.message, /不支持/)
    assert.match(unsupported.error.message, /沿用旧数据/)
    const before = await call('model.list', { provider: 'qoder' })
    assert.equal(before.value.catalog.refreshedAt, new Date(qoderNow).toISOString())
    assert.equal(before.value.catalog.cached, true, 'a list that reused the existing live catalog is marked cached')
    const [refreshed, concurrent] = await Promise.all([call('model.refresh', { provider: 'qoder' }),
      call('model.refresh', { provider: 'qoder' })])
    assert.deepEqual(concurrent, refreshed, 'concurrent windows share the refresh and one notification')
    assert.equal(refreshed.ok, true)
    assert.equal(refreshed.value.refreshed, true)
    assert.equal(refreshed.value.provider, 'qoder', 'refresh success response carries provider for the client guard')
    assert.equal(refreshed.value.models[0].id, 'new-model')
    assert.notEqual(refreshed.value.catalog.refreshedAt, before.value.catalog.refreshedAt, 'success reports the new time')
    assert.equal(refreshed.value.catalog.cached, undefined, 'a successful refresh is freshly fetched')
    failRefresh = true
    const failed = await call('model.refresh', { provider: 'qoder' })
    assert.equal(failed.ok, false)
    assert.match(failed.error.message, /沿用旧数据/)
    const kept = await call('model.list', { provider: 'qoder' })
    assert.equal(kept.value.models[0].id, 'new-model', 'failed refresh keeps the last good list')
    assert.equal(kept.value.catalog.refreshedAt, refreshed.value.catalog.refreshedAt, 'failed refresh keeps the last good time')
    assert.equal(kept.value.catalog.cached, true, 'a list after a failed refresh is marked cached')
    const mm = await call('model.refresh', { provider: 'minimax' })
    assert.equal(mm.ok, true)
    assert.equal(mm.value.models[0].id, 'mm-new')
    assert.equal(mm.value.catalog.source, 'live')
    assert.ok(mm.value.catalog.refreshedAt)
    assert.equal(mm.value.catalog.cached, undefined, 'a successful non-Qoder refresh is freshly fetched')
    const mmListed = await call('model.list', { provider: 'minimax' })
    assert.equal(mmListed.value.catalog.refreshedAt, mm.value.catalog.refreshedAt)
    assert.equal(mmListed.value.catalog.cached, true, 'a non-Qoder list reuses the recorded live time as cache')
    minimaxFail = true
    const mmFailed = await call('model.refresh', { provider: 'minimax' })
    assert.equal(mmFailed.ok, false)
    assert.match(mmFailed.error.message, /沿用旧数据/)
    const mmKept = await call('model.list', { provider: 'minimax' })
    assert.equal(mmKept.value.models[0].id, 'mm-new')
    assert.equal(mmKept.value.catalog.refreshedAt, mm.value.catalog.refreshedAt)
    assert.equal(mmKept.value.catalog.cached, true)
    assert.deepEqual(changes, ['picker', 'llm/adapters-updated', 'picker', 'llm/adapters-updated'],
      'only the two successful refreshes notify the host picker and standalone')
    dispose()
  }
  {
    // 有凭据但首次拉取 live 目录失败：显式刷新绕过退避重试并成功
    const { QoderAdapter } = await import('../vendor/channel-pack/src/qoder-adapter.ts')
    const { QODER } = await import('../vendor/channel-pack/src/qoder-product.ts')
    let attempts = 0
    const adapter = new QoderAdapter({
      product: QODER,
      accountPool: { disabledModelsFor: () => new Set() },
      credentialRef: 'QODER_ACCOUNT_1',
      resolveCredential: async () => ({ uid: 'uid-1', security_oauth_token: 'tok', access_token: 'tok', machine_id: 'mid' }),
      refresh: async () => {},
      fetchImpl: async () => {
        attempts += 1
        if (attempts === 1) throw new Error('fixture first catalog fetch fails')
        return new Response(JSON.stringify({ chat: [{ key: 'qm1', enable: true, display_name: 'Q Model', price_factor: 0.5 }] }), {
          status: 200, headers: { 'content-type': 'application/json' },
        })
      },
    })
    const firstListed = await adapter.listModels('qoder')
    assert.ok(firstListed.length > 0)
    assert.equal(adapter.catalogInfo().source, 'static-snapshot')
    const { call, dispose } = rpcFixture({ adapters: { qoder: adapter } })
    const refreshed = await call('model.refresh', { provider: 'qoder' })
    assert.equal(refreshed.ok, true, 'explicit refresh retries after the first failed live fetch')
    assert.equal(refreshed.value.provider, 'qoder')
    assert.equal(refreshed.value.catalog.source, 'live')
    assert.ok(refreshed.value.models.some(model => model.id === 'qm1'))
    assert.equal(attempts, 2)
    dispose()
  }

  {
    const { QoderAdapter } = await import('../vendor/channel-pack/src/qoder-adapter.ts')
    const { MinimaxAdapter } = await import('../vendor/channel-pack/src/minimax-adapter.ts')
    const credential = { uid: 'fixture', security_oauth_token: 'fixture', machine_id: 'fixture' }
    let loggedIn = false, reads = 0, release
    const delayed = new Promise(resolve => { release = resolve })
    const adapter = new QoderAdapter({
      resolveCredential: async () => loggedIn ? credential : undefined,
      fetchImpl: async () => ++reads === 1
        ? Response.json({ chat: [{ key: 'real-model', enable: true, display_name: 'Model' }] })
        : delayed,
    })
    await adapter.listModels('qoder')
    loggedIn = true
    assert.equal(await adapter.refreshCatalog(), true, 'login recovers from a missing credential')
    const stamp = adapter.catalogInfo().refreshedAt
    const parallel = [adapter.refreshCatalog(), adapter.refreshCatalog()]
    assert.equal(adapter.catalogInfo().refreshedAt, stamp, 'no transient epoch date')
    release(new Response(null, { status: 503 }))
    assert.deepEqual(await Promise.all(parallel), [false, false])
    assert.equal(reads, 2)
    assert.equal(adapter.catalogInfo().refreshedAt, stamp)
    let resolveRemote, attempts = 0
    const pending = new Promise(resolve => { resolveRemote = resolve })
    const mm = new MinimaxAdapter({ fetchRemoteModels: async () =>
      ++attempts === 1 ? [{ id: 'remote', name: 'Remote' }] : pending })
    assert.equal(await mm.refreshCatalog(), true)
    const wait = mm.refreshCatalog()
    assert.deepEqual(mm.listAllModels().map(m => m.id), ['remote'])
    resolveRemote([])
    assert.equal(await wait, false)
    assert.deepEqual(mm.listAllModels().map(m => m.id), ['remote'])
  }

  // ── 共享渠道卡片 UI ──
  const clientSource = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')
    .replace('exports.__test = {', 'exports.__test = { ChannelCard, DICT,')
  function mount(provider, rpcImpl, locale = 'zh') {
    let bundle, cursor = 0, effects = [], cleanups = []
    const cells = [], calls = []
    const window = {
      __ModuleLoader__: { load: value => { bundle = value } },
      localStorage: { getItem: () => null, setItem() {} },
      addEventListener() {}, removeEventListener() {}, dispatchEvent() {},
    }
    const react = {
      createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
      Fragment: 'fragment',
      useState(initial) {
        const index = cursor++
        if (!(index in cells)) cells[index] = typeof initial === 'function' ? initial() : initial
        return [cells[index], value => { cells[index] = typeof value === 'function' ? value(cells[index]) : value }]
      },
      useRef(initial) { return cells[cursor++] ??= { current: initial } },
      useEffect(fn) { effects.push(fn) },
      useMemo: fn => fn(), useCallback: fn => fn,
    }
    new Function('window', 'setInterval', 'clearInterval', clientSource)(window, () => 1, () => {})
    const { ChannelCard, DICT } = bundle.factory(() => react).__test
    const props = {
      channel: { id: provider, name: provider }, compact: false,
      status: { accounts: { total: 2, enabled: 2 }, models: { total: 1, disabled: 0 } },
      t: key => DICT[locale][key], onChanged() {}, onError() {},
      rpc: async (method, payload) => { calls.push({ method, payload }); return rpcImpl(method, payload, calls) },
    }
    let tree
    const render = () => { cursor = 0; effects = []; tree = ChannelCard(props); return tree }
    render()
    for (const fn of effects.slice()) { const cleanup = fn(); if (typeof cleanup === 'function') cleanups.push(cleanup) }
    const nodesFrom = value => {
      const all = []
      const visit = node => {
        if (Array.isArray(node)) return node.forEach(visit)
        if (!node || typeof node !== 'object') return
        all.push(node); visit(node.children)
      }
      visit(value); return all
    }
    return {
      calls,
      render, text: () => JSON.stringify(render()), nodes: () => nodesFrom(render()),
      button: label => nodesFrom(render()).find(node => node.type === 'button' && node.children.includes(label)),
      dispose() { for (const cleanup of cleanups.reverse()) cleanup() },
    }
  }
  const baseRpc = (checkin, extra = {}) => async method => {
    if (method === 'checkin.status') return typeof checkin === 'function' ? checkin() : checkin
    if (method === 'credits.balances') return { accounts: [] }
    if (method === 'credits.status') return { accounts: [] }
    if (extra[method] !== undefined) return typeof extra[method] === 'function' ? extra[method]() : extra[method]
    return { accounts: [] }
  }
  for (const [state, label] of [['confirmed', '已签到'], ['partial', '部分确认'], ['not-checked-in', '未签到'], ['unknown', '未知']]) {
    const app = mount('trae', baseRpc({
      provider: 'trae', state, accounts: {
        total: 2,
        confirmed: state === 'confirmed' ? 2 : state === 'partial' ? 1 : 0,
        notCheckedIn: state === 'partial' ? 1 : state === 'not-checked-in' ? 2 : 0,
        unknown: state === 'unknown' ? 2 : 0,
      },
    }))
    await settle()
    const text = app.text()
    assert.ok(text.includes(`"data-checkin-state":"${state}"`), state + ' badge state')
    assert.ok(text.includes(label), state + ' localized label')
    app.dispose()
  }
  for (const state of ['confirmed', 'partial', 'not-checked-in']) {
    const app = mount('trae', baseRpc({ provider: 'trae', state,
      accounts: { total: 2, confirmed: 0, notCheckedIn: 0, unknown: 2 } }))
    await settle()
    assert.ok(app.text().includes('"data-checkin-state":"unknown"'), 'contradictory counts must not give a definite badge: ' + state)
    app.dispose()
  }
  {
    // 领取尝试成功但状态接口未知：标签必须仍是「未知」
    const app = mount('trae', baseRpc({ provider: 'trae', state: 'unknown', accounts: { total: 1, confirmed: 0, notCheckedIn: 0, unknown: 1 } }, {
      'credits.claimAll': { summary: { claimed: 1, totalCredit: 100 }, results: [] },
    }))
    await settle()
    app.button('一键领取').props.onClick()
    await settle()
    const text = app.text()
    assert.ok(text.includes('"data-checkin-state":"unknown"'))
    const badge = app.nodes().find(node => node.props['data-checkin-state'])
    assert.equal(badge.children[1].children[0], '未知', 'claim attempt alone is never confirmed check-in')
    assert.ok(!text.includes('"data-checkin-state":"confirmed"'))
    app.dispose()
  }
  {
    const oldTime = '2026-12-01T02:00:00.000Z'
    const newTime = '2026-12-19T02:00:00.000Z'
    let refreshFails = false
    const fakeQoder = {
      models: [{ id: 'old-model', name: 'Old Model', isFree: true }],
      refreshedAt: oldTime,
      listAllModels() { return this.models },
      catalogInfo() { return { source: 'live', refreshedAt: this.refreshedAt, pricing: 'reference-only', refreshSupported: true } },
      async refreshCatalog() {
        if (refreshFails) return false
        this.models = [{ id: 'new-model', name: 'New Model', isFree: false }]
        this.refreshedAt = newTime
        return true
      },
    }
    const { call, dispose } = rpcFixture({ adapters: { qoder: fakeQoder } })
    const rpc = async (method, payload) => {
      if (method === 'credits.balances') return { accounts: [] }
      const result = await call(method, payload)
      if (result?.ok === true) return result.value
      throw new Error(result?.error?.message ?? 'rpc-failed')
    }
    const app = mount('qoder', rpc)
    await settle()
    app.button('模型').props.onClick()
    await settle()
    assert.ok(app.text().includes('Old Model'))
    assert.ok(app.text().includes('缓存目录'), 'reusing an already loaded live catalog is labelled cached')
    assert.ok(app.text().includes('"data-model-catalog":"cached"'))
    assert.ok(!app.text().includes('官方实时目录'), 'reused cache is never labelled freshly fetched live')
    const button = app.button('刷新模型目录')
    assert.ok(button, 'refresh button available in models fold')
    button.props.onClick()
    await settle()
    let text = app.text()
    assert.ok(text.includes('New Model'), 'successful refresh replaces the model list')
    assert.ok(text.includes('模型目录已刷新'), 'success reports explicit new time')
    assert.ok(text.includes(new Date(newTime).toLocaleString()), 'success displays the new timestamp')
    assert.ok(text.includes('官方实时目录'), 'a successful refresh is labelled live')
    assert.ok(text.includes('"data-model-catalog":"live"'))
    assert.ok(app.calls.some(call => call.method === 'model.refresh' && call.payload.provider === 'qoder'))
    refreshFails = true
    app.button('刷新模型目录').props.onClick()
    await settle()
    text = app.text()
    assert.ok(text.includes('New Model'), 'failed refresh keeps the last good list')
    assert.ok(text.includes('沿用旧数据'), 'failed refresh explicitly says old data is kept')
    assert.ok(text.includes(new Date(newTime).toLocaleString()), 'failed refresh shows the old timestamp')
    assert.ok(text.includes('缓存目录'), 'a failed refresh turns the retained catalog into a cached notice')
    assert.ok(text.includes('"data-model-catalog":"cached"'))
    app.dispose()
  }
  for (const canRefresh of [undefined, false, true]) {
    const app = mount('qoder', baseRpc({ provider: 'qoder', state: 'unknown',
      accounts: { total: 0, confirmed: 0, notCheckedIn: 0, unknown: 0 } },
    { 'model.list': { models: [], canRefresh, catalog: { source: 'static-snapshot', snapshotDate: '2026-09-21' } } }))
    app.button('模型').props.onClick()
    await settle()
    assert.equal(Boolean(app.button('刷新模型目录')), canRefresh === true)
    assert.equal(app.text().includes('远端目录刷新暂不可用'), canRefresh !== true)
    app.dispose()
  }
  console.log('ok channel card checkin tri-state and single-channel model refresh RPC/UI')
} finally {
  hooks.deregister()
  for (const [name, value] of [['DSH_HOME', savedHome], ['DSH_CHANNEL_PACK_STATE_DIR', savedStateDir]]) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
  fs.rmSync(scratch, { recursive: true, force: true })
}
