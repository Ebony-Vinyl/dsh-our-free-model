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
  function rpcFixture({ accounts = {}, credentials = {}, adapters = {}, fetcher, disabled = {}, minimaxAuth, traeAuth, accountOps } = {}) {
    const routes = [], cleanups = [], changes = []
    const pool = {
      listAccountsByProvider: provider => accounts[provider] ?? [],
      listAccounts: async provider => accounts[provider] ?? [],
      listAllAccounts: async () => Object.values(accounts).flat(),
      listDisabledModels: provider => disabled[provider] ?? {},
      findAccount: id => Object.values(accounts).flat().find(entry => entry.id === id),
      updateAccount: async () => {},
      addAccount: async () => {},
      removeAccount: async () => {},
      traeCheckinDeviceGenerationFor: () => 0,
      updateTraeCheckinDeviceGeneration: async () => {},
      ...accountOps,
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
    registerChannelPackRpc(ctx, pool, auth, auth, auth, traeAuth ?? auth, auth, auth, auth, minimaxAuth ?? auth, auth, auth, minimaxAuth ?? auth, adapters,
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

  // #1371: browser confirmation precedes token exchange and local persistence.
  for (const outcome of ['success', 'denied', 'cancel', 'writing']) {
    const { MinimaxAuth } = await import('../vendor/channel-pack/src/minimax-auth.ts')
    const { MINIMAX_INTL } = await import('../vendor/channel-pack/src/minimax-product.ts')
    const accounts = { minimaxintl: [] }, credentials = {}, calls = [], writes = []
    const block = Promise.withResolvers(), waiting = Promise.withResolvers()
    const auth = new MinimaxAuth({ provide() {}, logger: { warn() {} }, credentials: {
      set: async (ref, value) => {
        if (outcome === 'writing') { waiting.resolve(); await block.promise }
        writes.push(ref); credentials[ref] = JSON.parse(value)
      },
    } }, { product: MINIMAX_INTL, sleep: async () => {}, fetchImpl: async (url, init) => {
      const target = new URL(url)
      assert.equal(target.origin, 'https://account.minimax.io')
      calls.push(target.pathname)
      if (url.endsWith('/device/code')) return Response.json({ user_code: 'fixture-user',
        verification_url: 'https://example.invalid/', expired_in: Date.now() + 60_000, interval: 10 })
      assert.equal(new URLSearchParams(init.body).get('user_code'), 'fixture-user')
      if (calls.length === 2) return new Response('temporary', { status: 400 })
      if (outcome === 'cancel') { waiting.resolve(init.signal); await block.promise }
      if (outcome === 'denied') return Response.json({ error: 'access_denied' }, { status: 400 })
      return Response.json({ access_token: 'fixture', expires_in: 3600 })
    } })
    const api = rpcFixture({ accounts, credentials, minimaxAuth: auth, accountOps: {
      addAccount: async entry => accounts.minimaxintl.push(entry),
      updateAccount: async (id, patch) => Object.assign(accounts.minimaxintl.find(a => a.id === id), patch),
      removeAccount: async id => {
        const [entry] = accounts.minimaxintl.filter(a => a.id === id)
        if (entry) delete credentials[entry.credentialRef]
        accounts.minimaxintl = accounts.minimaxintl.filter(a => a.id !== id)
      },
    } })
    try {
      const provider = 'minimaxintl'
      const { accountId } = (await api.call('account.create', { provider })).value
      const payload = { provider, accountId }
      await settle()
      assert.equal(calls.length, 3, 'one device request, a temporary error and a second poll')
      if (outcome === 'cancel' || outcome === 'writing') {
        const signal = await waiting.promise
        const cancelling = api.call('login.cancel', payload)
        await settle()
        if (signal) assert.equal(signal.aborted, true)
        block.resolve()
        assert.equal((await cancelling).ok, true)
        await settle()
        assert.equal(writes.length, outcome === 'writing' ? 1 : 0)
        assert.equal(Object.keys(credentials).length, 0)
        assert.equal(accounts.minimaxintl.length, 0)
      } else {
        const result = (await api.call('login.poll', payload)).value
        assert.equal(result.done, true)
        assert.equal(result.success, outcome === 'success')
        if (!result.success) assert.match(result.error, /取消/)
        assert.equal((await api.call('login.cancel', payload)).ok, true)
        assert.equal(accounts.minimaxintl.length, result.success ? 1 : 0, 'late cancel must preserve a completed account')
        assert.equal(Object.keys(credentials).length, accounts.minimaxintl.length)
      }
    } finally { block.resolve(); api.dispose() }
  }
  {
    const grant = Promise.withResolvers()
    const api = rpcFixture({ traeAuth: { startLogin: async () => ({ result: grant.promise, loginUrl: 'https://example.invalid/', close() {} }) } })
    try {
      const provider = 'trae'
      const { accountId } = (await api.call('account.create', { provider })).value
      grant.reject(new Error('private fixture text'))
      await settle()
      const result = (await api.call('login.poll', { accountId, provider })).value
      assert.equal(result.done, true)
      assert.equal(result.success, false)
      assert.doesNotMatch(result.error, /private fixture text/)
    } finally { api.dispose() }
  }
  for (const provider of ['minimaxintl', 'minimax']) {
    for (const failure of ['exchange', 'expired', 'cancelled', 'write', 'update', null]) {
      const accounts = { [provider]: [] }, credentials = {}
      const grant = Promise.withResolvers(), update = Promise.withResolvers()
      const privateError = new Error('private fixture text')
      const api = rpcFixture({ accounts, credentials, minimaxAuth: {
        startLogin: async () => ({ result: grant.promise, loginUrl: 'https://example.invalid/', close() {} }),
        persistLogin: async (credential, { refName }) => {
          if (failure === 'write') throw privateError
          credentials[refName] = credential
          return {}
        },
      }, accountOps: {
        addAccount: async entry => accounts[provider].push(entry),
        removeAccount: async id => { accounts[provider] = accounts[provider].filter(entry => entry.id !== id) },
        updateAccount: async () => { await update.promise; if (failure === 'update') throw privateError },
      } })
      try {
        const { accountId } = (await api.call('account.create', { provider })).value
        const poll = async () => (await api.call('login.poll', { accountId, provider })).value
        assert.deepEqual(await poll(), { done: false })
        const count = async () => (await api.call('provider.status', { providers: [provider] })).value.statuses[provider].accounts.enabled
        assert.equal(await count(), 0, 'a pending login must not count as connected')
        if (failure === 'expired') grant.reject(Object.assign(privateError, { name: 'MinimaxLoginExpiredError' }))
        else if (failure === 'cancelled') grant.reject(Object.assign(privateError, { name: 'MinimaxLoginCancelledError' }))
        else if (failure === 'exchange') grant.reject(privateError)
        else grant.resolve({ access_token: 'fixture', expires_at: String(Date.now() + 60000) })
        await settle()
        if (failure === 'update' || !failure) assert.deepEqual(await poll(), { done: false }, 'wait for the account update')
        update.resolve()
        await settle()
        const result = await poll()
        assert.equal(result.done, true, provider + ' ' + failure + ' must settle')
        assert.equal(result.success, !failure)
        assert.equal(await count(), failure ? 0 : 1)
        if (failure) {
          assert.match(result.error, { exchange: /授权/, expired: /过期/, cancelled: /取消/, write: /保存/, update: /保存/ }[failure])
          assert.doesNotMatch(result.error, /private fixture text/)
          assert.deepEqual(await poll(), result, 'a lost poll response must not send the dialog back to waiting')
          assert.equal(accounts[provider].length, 0)
        }
      } finally { update.resolve(); api.dispose() }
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
  // #1328: a known expired sign-in may be renewed once before claiming. The
  // renewal and the second status read must concern the very same account.
  for (const [mode, expected, renewals, claims] of [
    ['expired', 'claimed', 1, 1], ['http401', 'claimed', 1, 1], ['already', 'already-claimed', 1, 0],
    ['again', 'failed', 1, 0], ['unreadable', 'failed', 1, 0], ['rotated', 'claimed', 0, 1],
    ['removed', 'failed', 0, 0], ['swapped', 'failed', 0, 0], ['failed-renewal', 'failed', 1, 0],
    ['disabled', 'failed', 0, 0], ['not-refreshable', 'failed', 0, 0], ['only-message', 'failed', 0, 0],
    ['quota', 'failed', 0, 0], ['limited', 'failed', 0, 0], ['service', 'failed', 0, 0],
    ['late-refusal', 'failed', 0, 1],
    ['removed-on-recheck', 'failed', 1, 0], ['switched-on-recheck', 'failed', 1, 0],
    ['disabled-on-recheck', 'failed', 1, 0],
  ]) {
    const { TraeAuth } = await import('../vendor/channel-pack/src/trae-auth.ts')
    const accounts = { trae: [{ id: 'slot', enabled: mode !== 'disabled', refreshable: mode !== 'not-refreshable',
      provider: 'trae', credentialRef: 'SLOT' }] }
    const credentials = { SLOT: { access_token: 'old', refresh_token: 'fixture-refresh', uid: 'u1', device_id: 'fixture', machine_id: 'fixture' } }
    let renewed = 0, submitted = 0, statuses = 0
    const auth = new TraeAuth({
      provide() {}, logger: { warn() {}, info() {} },
      credentials: {
        resolve: async ref => ({ value: JSON.stringify(credentials[ref]) }),
        set: async (ref, value) => { credentials[ref] = JSON.parse(value) },
      },
    }, { fetcher: async url => {
      assert.ok(url.endsWith('/ExchangeToken'))
      renewed++
      if (mode === 'failed-renewal') return Response.json({ message: 'secret fixture detail' }, { status: 503 })
      return Response.json({ Result: { Token: 'new', RefreshToken: 'new-refresh', TokenExpireAt: Math.floor(Date.now()/1000) + 3600 } })
    } })
    const refusal = { code: 1001, enable: false, checked_in: false, message: 'We are not able to authenticate you.' }
    const api = rpcFixture({ accounts, credentials, traeAuth: auth, fetcher: async (url, init) => {
      const fresh = init.headers.Authorization.endsWith('new')
      if (url.endsWith('/claim')) {
        submitted++
        if (mode === 'late-refusal') return Response.json(refusal)
        assert.equal(fresh, true, mode)
        return Response.json({ code: 0, credits: 17 })
      }
      statuses++
      if (mode === 'unreadable' && fresh) throw new Error('secret fixture detail')
      if (mode === 'again') return Response.json(refusal)
      if (fresh && mode === 'removed-on-recheck') accounts.trae = []
      if (fresh && mode === 'disabled-on-recheck') accounts.trae[0] = { ...accounts.trae[0], enabled: false }
      if (fresh && mode === 'switched-on-recheck') credentials.SLOT = { ...credentials.SLOT, uid: 'u2', access_token: 'other' }
      if (fresh || mode === 'late-refusal') return Response.json({ enable: true, checked_in: submitted > 0 || mode === 'already' })
      if (mode === 'swapped') credentials.SLOT = { ...credentials.SLOT, uid: 'u2', access_token: 'new' }
      if (mode === 'removed') accounts.trae = []
      if (mode === 'rotated') credentials.SLOT = { ...credentials.SLOT, access_token: 'new' }
      if (mode === 'http401') return new Response('denied', { status: 401 })
      if (mode === 'service') return Response.json(refusal, { status: 503 })
      if (mode === 'only-message') return Response.json({ ...refusal, code: 0 })
      if (mode === 'quota' || mode === 'limited') return Response.json({ ...refusal, code: mode === 'quota' ? 4008 : 4011 })
      return Response.json(refusal)
    } })
    try {
      const get = () => api.call('credits.claimAll', { provider: 'trae' })
      const [a,b] = await Promise.all([get(),get()])
      assert.equal(a.value.results[0].outcome.kind, expected, mode)
      assert.deepEqual(a,b)
      assert.deepEqual([renewed, submitted], [renewals, claims], mode)
      assert.ok(statuses <= 3)
      assert.doesNotMatch(JSON.stringify(a), /fixture-refresh|secret fixture|new-refresh/)
    } finally { api.dispose(); auth.stop() }
  }
  // #1328: a refused status must not fall through to claim or block the next account.
  for (const [status, code, mode] of [
    [403, '1001'], [403, 1001], [200, 1001], [200, '1005'], [200, 9074], [200, '9095'], [200, 4321],
    [401, undefined, 'cut'], [429, undefined, 'cut'], [403, undefined, 'cut'], [429], [200, 0, 'message'],
    [0, undefined, 'offline'],
  ]) {
    const calls = []
    const fetcher = async (url, init) => {
      const operation = new URL(url).pathname.split('/').at(-1)
      const who = init.headers.Authorization.endsWith('fixture-A') ? 'A' : 'B'
      calls.push(who + '-' + operation)
      if (operation === 'claim') return Response.json({ code: 0, message: 'success' })
      if (who === 'B' || calls.includes('A-claim')) return Response.json({ enable: true, checked_in: calls.includes(who + '-claim'), credits: 17 })
      if (mode === 'offline') throw new TypeError('network unavailable')
      if (mode === 'cut') return new Response(new ReadableStream({
        start(controller) { controller.error(new TypeError('private fixture detail')) },
      }), { status })
      const message = mode === 'message' ? 'We are not able to authenticate you. private fixture detail' : undefined
      return Response.json({ code, message, enable: true, checked_in: false }, { status })
    }
    const accounts = { trae: ['A', 'B'].map(id => ({ id, provider: 'trae', enabled: true, credentialRef: id })) }
    const credentials = { A: { uid: '1', access_token: 'fixture-A' }, B: { uid: '2', access_token: 'fixture-B' } }
    const api = rpcFixture({ accounts, credentials, fetcher })
    const savedFetch = globalThis.fetch
    try {
      globalThis.fetch = fetcher
      const provider = { provider: 'trae' }
      assert.equal((await api.call('checkin.status', provider)).value.state, 'unknown')
      calls.length = 0
      const [a, b] = (await api.call('credits.claimAll', provider)).value.results.map(row => row.outcome)
      assert.deepEqual(calls, ['A-status', ...mode === 'offline' ? ['A-claim', 'A-status'] : [], 'B-status', 'B-claim', 'B-status'],
        'preclaim ' + JSON.stringify({ status, code, mode }))
      assert.equal(b.kind, 'claimed')
      assert.equal(b.credit, 17)
      if (mode === 'offline') assert.equal(a.kind, 'claimed', 'no HTTP response retains the existing fallback')
      else {
        assert.equal(a.kind, 'failed')
        assert.doesNotMatch(a.message, /private fixture detail/)
        if (code) assert.equal(a.code, Number(code))
        assert.match(a.message, mode === 'message' ? /认证/ : new RegExp(code ? 'code=' + code : 'HTTP ' + status))
      }
    } finally { globalThis.fetch = savedFetch; api.dispose() }
  }
  // A failure hidden behind a generic envelope is still a refusal. A successful
  // claim response alone is insufficient proof that the day's reward arrived.
  const pendingModes = ['pending', 'claim-cut', 'readback-cut', 'accepted', 'accepted-empty', 'no-content', 'accepted-unreadable']
  for (const mode of ['summary', 'metadata', 'nested', 'not-json', 'missing', 'claim-refused', 'accepted-refused', ...pendingModes]) {
    const claims = []
    let confirmed = false
    const refusal = { code: 0, message: 'Request failed', msg: 'We are not able to authenticate you. private fixture detail' }
    const api = rpcFixture({
      accounts: { trae: ['A', 'B'].map(id => ({ id, provider: 'trae', enabled: true, credentialRef: id })) },
      credentials: { A: { uid: '1', access_token: 'fixture-A' }, B: { uid: '2', access_token: 'fixture-B' } },
      fetcher: async (url, init) => {
        const who = init.headers.Authorization.endsWith('fixture-A') ? 'A' : 'B'
        if (String(url).endsWith('/claim')) {
          claims.push(who)
          if (who === 'A' && mode === 'claim-refused') return Response.json(refusal)
          if (who === 'A' && mode === 'accepted-refused') return Response.json(refusal, { status: 202 })
          if (who === 'A' && mode === 'accepted') return Response.json({ code: 0 }, { status: 202 })
          if (who === 'A' && mode === 'accepted-empty') return new Response(null, { status: 202 })
          if (who === 'A' && mode === 'no-content') return new Response(null, { status: 204 })
          if (who === 'A' && mode === 'accepted-unreadable') return new Response('private fixture detail', { status: 202 })
          if (who === 'A' && mode === 'claim-cut') throw new TypeError('private fixture detail')
          return Response.json({ code: 0, message: 'success' })
        }
        if (who === 'B') return Response.json({ enable: true, checked_in: claims.includes(who), credits: 17, extra_credits: 17 })
        if (mode === 'not-json') return new Response('private fixture detail')
        if (mode === 'missing') return Response.json({ enable: true, credits: 17 })
        if (mode === 'readback-cut' && claims.includes('A') && !confirmed) throw new TypeError('private fixture detail')
        const error = mode === 'summary' ? refusal : mode === 'metadata' ? { ResponseMetadata: { Error: { Code: '1001' } } }
          : mode === 'nested' ? { code: 0, error: { code: '1001' } } : {}
        return Response.json({ enable: true, checked_in: confirmed, credits: 17, ...error })
      },
    })
    try {
      const get = () => api.call('credits.claimAll', { provider: 'trae' }).then(row => row.value)
      const [batch, concurrent] = await Promise.all([get(), get()])
      const pending = pendingModes.includes(mode)
      assert.deepEqual(batch.results.map(row => row.outcome.kind), [pending ? 'unconfirmed' : 'failed', 'claimed'], mode)
      assert.equal(batch.summary.totalCredit, 17)
      assert.deepEqual(concurrent, batch)
      assert.doesNotMatch(JSON.stringify(batch), /private fixture detail/)
      if (['summary', 'metadata', 'nested', 'claim-refused', 'accepted-refused'].includes(mode)) assert.match(batch.results[0].outcome.message, /认证/)
      assert.deepEqual(claims, pending || mode.endsWith('-refused') ? ['A', 'B'] : ['B'])
      if (pending) {
        const retry = await get()
        assert.equal(retry.summary.unconfirmed, 1)
        assert.equal(retry.summary.totalCredit, 0)
        confirmed = true
        assert.equal((await get()).summary.alreadyClaimed, 2)
        assert.deepEqual(claims, ['A', 'B'], 'an uncertain claim may be checked but not sent again')
      }
    } finally { api.dispose() }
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
  // #1389: keep inactive history recoverable without inflating the live catalog.
  {
    const accounts = { trae: [{ id: 'a', nickname: '工作账号', provider: 'trae', enabled: true, credentialRef: 'A' },
      { id: 'b', nickname: '个人账号', provider: 'trae', enabled: true, credentialRef: 'B' }] }
    const byAccount = [{ accountId: 'a', count: 23 }, { accountId: 'b', count: 21, retained: true }]
    const rows = Array.from({ length: 41 }, (_, i) => ({ id: 'chat-' + i, name: 'Chat ' + i }))
    let offline = false
    const api = rpcFixture({ accounts, adapters: { trae: { listAllModels: () => rows, refreshCatalog: async () => true } },
      traeAuth: { catalogAccounts: visible => {
        assert.equal(visible.size, 41)
        return offline ? null : byAccount
      } } })
    const rpc = async (method, payload) => {
      if (method.startsWith('credits.')) return { accounts: [] }
      return (await api.call(method, payload)).value
    }
    const app = mount('trae', rpc)
    try {
      for (const method of ['model.list', 'model.refresh']) {
        const result = await rpc(method, { provider: 'trae' })
        assert.deepEqual(result.traeAccounts, byAccount)
      }
      app.button('模型').props.onClick()
      await settle()
      assert.match(app.text(), /合并去重/)
      assert.match(app.text(), /23/)
      assert.match(app.text(), /21.*缓存/)
      offline = true
      assert.equal((await rpc('model.list', { provider: 'trae' })).traeAccounts, null)
    } finally { app.dispose(); api.dispose() }
  }
  {
    const { recordDeadModel, clearDeadModels, withDeadModelPruning } = await import('../vendor/channel-pack/src/dead-model-store.ts')
    const live = [{ id: 'current', name: 'Live' }, { id: 'hidden', name: 'Still listed' }, { id: 'retired', name: 'Retired' }]
    const trae = withDeadModelPruning(['trae'], { listAllModels: () => live, refreshCatalog: async () => true })
    recordDeadModel('trae', 'retired')
    recordDeadModel('trae', 'both')
    const { call, dispose } = rpcFixture({ adapters: { trae }, disabled: { trae: { hidden: true, old: true, both: true } } })
    const provider = { provider: 'trae' }
    const rpc = async (method, payload) => {
      if (method.startsWith('credits.')) return { accounts: [] }
      const result = await call(method, payload)
      assert.equal(result.ok, true, method)
      return result.value
    }
    const app = mount('trae', rpc)
    try {
      const summary = (await rpc('provider.status', { providers: ['trae'] })).statuses.trae
      assert.deepEqual(summary.models, { total: 2, disabled: 1 })
      for (const method of ['model.list', 'model.refresh']) {
        const { models } = await rpc(method, provider)
        assert.deepEqual(models.filter(row => !row.historical).map(row => row.id), ['current', 'hidden'])
        assert.deepEqual(models.filter(row => row.historical).map(row => row.id).sort(), ['both', 'old', 'retired'])
        assert.equal(models.find(row => row.id === 'both').dead, true)
      }
      app.button('模型').props.onClick()
      await settle()
      assert.ok(app.text().includes('已开启 1/2'))
      assert.ok(app.text().includes('"1/2"'), 'expanded summary uses the same snapshot even if the parent status is older')
      assert.ok(app.button('模型').children.includes(' (2)'))
      assert.ok(app.text().includes('历史记录（3）'))
      assert.ok(app.text().includes('Still listed'))
      assert.ok(app.button('恢复显示'))
      await rpc('model.clearDead', { ...provider, modelId: 'retired' })
      app.button('刷新模型目录').props.onClick()
      await settle()
      assert.ok(app.text().includes('已开启 2/3'))
      assert.ok(app.text().includes('历史记录（2）'))
    } finally { app.dispose(); dispose(); clearDeadModels('trae') }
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
