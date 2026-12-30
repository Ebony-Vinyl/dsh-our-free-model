/**
 * Mount the published bundle or --source TypeScript against isolated host contracts.
 * No real credentials, profile directories or upstream calls are used.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { registerHooks } from 'node:module'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { verifyChannelModelActions } from './channel-model-actions-test.mjs'
import { verifyChannelCreditsUi } from './channel-credits-ui-test.mjs'
import { verifyChannelCreditsRpc } from './channel-credits-rpc-test.mjs'
import { verifyChannelImagePricing } from './channel-image-pricing-test.mjs'
import { verifyMinimaxFailover } from './minimax-failover-test.mjs'
import { verifyTraeMaxContextRpc } from './trae-max-context-rpc-test.mjs'
import { verifyTraeAgentIncrementalRpc, verifyTraeAgentV3Rpc, verifyTraeAgentV5Rpc } from './trae-agent-v3-rpc-test.mjs'
import { verifyTraeAccountRateLimits, verifyTraeRateLimitCooldowns } from './trae-rate-limit-test.mjs'
import { verifyTraeBillingAdapter } from './trae-billing-adapter-test.mjs'
import { verifyRaccoonRestriction } from './raccoon-restriction-test.mjs'

// This suite exercises the legacy llm_utils_chat route; the agent-v3 task
// transport defaults to off and is covered by trae-agent-v3-test.mjs.
process.env.DSH_TRAE_AGENT_V3 = '0'
process.env.DSH_TRAE_AGENT_V5 = '0'
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-channel-pack-'))
const kernel = new URL('./lib/channel-pack-kernel.mjs', import.meta.url).href
const sourceMode = process.argv.includes('--source')
const ts = sourceMode ? (await import('typescript')).default : undefined
const RealContext = sourceMode ? (await import('@deepseek-ai/cordis')).Context : undefined
const RealBlockAssembler = sourceMode ? (await import('@deepseek-ai/dsh-llm')).BlockAssembler : undefined
const hostRetryPolicy = sourceMode ? (await import('@deepseek-ai/dsh-llm')).resolveRetryPolicy(undefined, 'fixture') : undefined
const realLlmInvariant = sourceMode ? await import('@deepseek-ai/dsh-llm/invariant') : undefined
const sourceRoot = new URL('../vendor/channel-pack/src/', import.meta.url).href
const llmKernel = `data:text/javascript,${encodeURIComponent(`
export * from ${JSON.stringify(kernel)}
export class LlmError extends Error {
  constructor(message, code, options) {
    super(message, options)
    this.code = code
    this.status = options?.status
    // 与真实 dsh-llm 的 LlmError 对齐：渠道适配器会从 failure 上读
    // providerRetryAfterMs（429 的 Retry-After 冷却时长）。
    this.failure = Object.freeze({
      message, code,
      ...(options?.status === undefined ? {} : { status: options.status }),
      ...(options?.providerRetryAfterMs === undefined ? {} : { providerRetryAfterMs: options.providerRetryAfterMs }),
    })
  }
}
let nextMessage = 0
export function createUserMessage(value) { return { id: 'fixture-message-' + ++nextMessage, ...value } }
`)}`
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@deepseek-ai/dsh-llm') return { url: llmKernel, shortCircuit: true }
    if (specifier.startsWith('@deepseek-ai/')) return { url: kernel, shortCircuit: true }
    if (sourceMode && context.parentURL?.startsWith(sourceRoot) && specifier.endsWith('.js')) {
      const url = new URL(specifier.replace(/\.js$/, '.ts'), context.parentURL).href
      if (fs.existsSync(fileURLToPath(url))) return { url, shortCircuit: true }
    }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    if (sourceMode && url.startsWith(sourceRoot) && url.endsWith('.ts')) {
      let source = fs.readFileSync(fileURLToPath(url), 'utf8')
      const name = url.slice(sourceRoot.length)
      if (['lobsterai-adapter.ts'].includes(name)) source += '\nexport { serializeMessages }\n'
      if (name === 'trae-adapter.ts') source += '\nexport { serializeTraeMessages as serializeMessages }\n'
      return { format: 'module', source: ts.transpileModule(source, {
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
        fileName: fileURLToPath(url),
      }).outputText, shortCircuit: true }
    }
    return nextLoad(url, context)
  },
})
process.env.DSH_CHANNEL_PACK_STATE_DIR = scratch
process.env.DSH_HOME = scratch
process.env.DSH_OPENAI_GATEWAY_ENABLED = '0'
process.env.QODER_UMID_CACHE_PATH = path.join(scratch, 'missing-umid.json')
process.env.QODER_MACHINE_TOKEN_PATH = path.join(scratch, 'machine-token.json')
process.env.QODER_RUNTIME_INFO = path.join(scratch, 'missing-runtime-info.exe')
if (process.argv.includes('--trae-identity-child')) {
  try {
    const { traeChatDeviceId, traeChatMachineId } = await import('../vendor/channel-pack/src/trae.ts')
    const input = { uid: '7300000000000000001', device_id: '', machine_id: '' }
    console.log(JSON.stringify([traeChatDeviceId(input), traeChatMachineId(input)]))
  } finally {
    hooks.deregister()
    fs.rmSync(scratch, { recursive: true, force: true })
  }
  process.exit(0)
}
const savedFetch = globalThis.fetch
const fetched = []
/**
 * 出口替身：默认关闭，只有 issue #762 的 Gemini 配额用例会临时打开。
 * 打开后 `network.fetch` 必须走这里，而不是 `globalThis.fetch`。
 */
const outletState = { active: false, requests: [], respond: undefined }
const outlet = {
  active: () => outletState.active,
  fetch: async (input, init) => {
    outletState.requests.push(String(input instanceof Request ? input.url : input))
    if (outletState.respond === undefined) throw new Error('fixture outlet has no responder')
    return outletState.respond(input, init)
  },
}
let auditFetch
const offlineFetch = async (url, init) => {
  if (auditFetch) return auditFetch(url, init)
  if (sourceMode && globalThis.fetch !== offlineFetch) return globalThis.fetch(url, init)
  fetched.push(String(url))
  throw new Error('external network is disabled in the channel mount test')
}
globalThis.fetch = offlineFetch
const dispose = []
const routes = []
const adapters = new Map()
const writes = []
const creds = new Map([['OPENCODE_ACCOUNT_EXISTING', { value: '{"api_key":"test-existing-key"}' }]])
const services = {
  lobsteraiAuth: Object.freeze({ plugin: 'dsh-codearts' }),
  profileContext: { home: scratch },
  credentials: {
    resolve: async ref => creds.get(ref),
    describe: async () => undefined,
    set: async (ref, value) => { writes.push(ref); creds.set(ref, { value }) },
    unset: async ref => { writes.push(ref); creds.delete(ref) },
  },
  llm: {
    registerAdapter(providers, adapter) { for (const provider of providers) adapters.set(provider, adapter) },
    listProviders: () => [...adapters.keys()].map(id => ({ id })),
  },
  connection: { fetch: { register: route => { routes.push(route) } } },
}
const ctx = {
  ...services,
  logger: { info() {}, warn() {}, error() {} },
  get: name => services[name],
  provide(name, service) { services[name] = service; this[name] = service },
  effect(callback) { const cleanup = callback(); if (typeof cleanup === 'function') dispose.push(cleanup) },
  inject(names, callback) { if (names.every(name => services[name] !== undefined)) callback(this) },
  emit() {},
}
const unsupportedAccounts = ['unsupported-alpha', 'unsupported-beta'].map(provider => ({
  id: `${provider}-existing`, provider, nickname: 'Historical', enabled: true, refreshable: true,
  credentialRef: `${provider.toUpperCase()}_ACCOUNT_EXISTING`, createdAt: 1, expiresAt: 1,
}))
const unsupportedCredentials = unsupportedAccounts.map(entry => [entry.credentialRef, { value: JSON.stringify({
  access_token: 'fixture-unsupported', refresh_token: 'fixture-refresh', domain: 'unsupported.invalid', expires_at: '1',
}) }])
for (const [ref, value] of unsupportedCredentials) creds.set(ref, value)
const state = {
  accounts: [{
    id: 'opencode-existing', provider: 'opencode', nickname: 'Existing',
    credentialRef: 'OPENCODE_ACCOUNT_EXISTING', enabled: true, refreshable: false, createdAt: 1,
  }, ...unsupportedAccounts],
  disabledModels: {},
}
fs.mkdirSync(path.join(scratch, 'channel-pack'))
fs.writeFileSync(path.join(scratch, 'channel-pack/state.json'), JSON.stringify(state))
try {
  if (!process.argv.includes('--channels-only')) {
    const { stubUpstream, chatFrames } = await import('./lib/fake-kernel.mjs')
    const stub = await stubUpstream({ listing: ['mimo-v2.6-flash-free'], answer: () => ({ body: chatFrames('anonymous-ok') }) })
    process.env.OUR_FREE_MODEL_BASE = stub.base
    dispose.push(() => stub.close())
  }
  const pack = await import(sourceMode ? '../vendor/channel-pack/src/index.ts' : '../vendor/channel-pack/pack.js')
  const { apply } = pack
  // Mount a second plugin first, using the unqualified names it owns on the same host.
  const sibling = new Map()
  const otherPlugin = {
    apply(host) {
      for (const id of ['qoder', 'qodercn', 'trae', 'cline', 'loomy', 'raccoon', 'minimax', 'minimaxintl', 'gemini', 'zcode']) {
        const service = Object.freeze({ plugin: 'dsh-codearts', id })
        sibling.set(id, service)
        host.provide(`${id}Auth`, service)
      }
    },
  }
  otherPlugin.apply(ctx)
  const otherLobsteraiAuth = services.lobsteraiAuth
  apply(ctx, { disableOpencode: true, outlet })
  await new Promise(resolve => setImmediate(resolve))
  if (process.argv.includes('--raccoon-only')) {
    await verifyRaccoonRestriction()
  } else if (process.argv.includes('--trae-only')) {
    const { TraeAdapter } = await import('../vendor/channel-pack/src/trae-adapter.ts')
    await verifyTraeChatDeviceId()
    await verifyTraeHeaderAlignment()
    await verifyTraeCatalogHostFallback()
    await verifyTraeEdgeBlocked()
    await verifyTraeModelConfigNames()
    await verifyTraeRateLimitCooldowns(TraeAdapter)
    await verifyTraeBillingAdapter(TraeAdapter)
    await verifyTraeAccountRateLimits({ ctx, adapter: adapters.get('trae'), creds, outletState })
  } else {
  for (const [id, service] of sibling) {
    assert.equal(ctx.get(`${id}Auth`), service, `other plugin retains ${id}Auth`)
    const own = ctx.get(`our-free-model:${id}Auth`)
    assert.notEqual(own, service)
    assert.equal(own?.product.id, id, `OFM owns a separate ${id} service`)
  }
  console.log('ok  #1282: both plugins retain their authentication services, including both MiniMax sites')
  assert.equal(services.lobsteraiAuth, otherLobsteraiAuth, 'OFM never replaces the other plugin\'s bare LobsterAI service')
  assert.ok(services['our-free-model:lobsteraiAuth'], 'OFM registers its own namespaced LobsterAI service')
  assert.notEqual(services['our-free-model:lobsteraiAuth'], otherLobsteraiAuth)
  assert.equal(services['our-free-model:lobsteraiAuth'].product.id, 'lobsterai')
  console.log('ok  #1080: OFM and another plugin retain separate LobsterAI authentication services')
  assert.equal(adapters.has('opencode'), false, 'disabled account provider is not registered')
  assert.equal(adapters.size, 11, 'all other account providers remain registered')
  verifyChannelImagePricing(adapters)
  console.log('ok  十一渠道同步图片计价：缺失及默认方法兜底，厂商计价优先，重复图片与已卸载图片正确计数')
  assert.equal(writes.length, 0, 'mount neither creates nor deletes credentials')
  assert.equal(fetched.some(url => url.includes('opencode') || url.includes('models.dev')), false, 'no OpenCode capability/catalog warmup')
  assert.deepEqual(ctx.accountPool.listAccountsByProvider('opencode'), state.accounts.filter(entry => entry.provider === 'opencode'), 'historical account data survives')

  const route = routes.find(row => row.path === '/api/channel-pack')
  assert.ok(route, 'real RPC route is registered')
  const call = async (method, payload) => {
    const response = await route.fetch(new Request('http://localhost/api/channel-pack', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId: 'test', method: 'channel-pack', payload: { method, payload } }),
    }))
    return (await response.json()).result
  }
  for (const [method, payload] of [
    ['opencode.addAccount', { apiKey: 'test-key' }],
    ['opencode.addAnonymous', {}],
    ['account.create', { provider: 'opencode' }],
  ]) {
    const result = await call(method, payload)
    assert.equal(result.ok, false, `${method} fails closed`)
    assert.equal(result.error.code, 'provider-disabled')
  }
  assert.equal((await call('account.list', { provider: 'opencode' })).value.accounts.length, 1)
  assert.equal(writes.length, 0, 'rejected RPCs leave credentials untouched')
  const beforeUnsupportedFetch = fetched.length
  for (const entry of unsupportedAccounts) {
    assert.equal(adapters.has(entry.provider), false, 'unsupported provider is never registered')
    assert.equal(ctx[`our-free-model:${entry.provider}Auth`], undefined, 'unsupported auth service is never mounted')
    assert.equal(ctx[`${entry.provider}Auth`], undefined, 'unsupported auth service is never mounted')
    for (const [method, payload] of [
      ...['account.create', 'account.list', 'credits.status', 'credits.balances', 'credits.claimAll', 'model.list', 'provider.setEnabled', 'credits.permanentLock'].map(method => [method, { provider: entry.provider }]),
      ...['account.refresh', 'account.test', 'account.retest', 'account.reset', 'account.update', 'account.delete', 'login.poll'].map(method => [method, { accountId: entry.id }]),
      ['account.refresh', { provider: 'cline', accountId: entry.id }],
    ]) {
      const result = await call(method, payload)
      assert.equal(result.ok, false, `${entry.provider} ${method}: fails closed`)
      assert.equal(result.error.code, 'provider-unsupported')
    }
    assert.deepEqual(ctx.accountPool.findAccount(entry.id), entry, 'unsupported account remains intact')
    assert.deepEqual(creds.get(entry.credentialRef), unsupportedCredentials.find(([ref]) => ref === entry.credentialRef)[1])
  }
  assert.equal(writes.length, 0, 'unsupported requests neither write nor delete credentials')
  assert.equal(fetched.length, beforeUnsupportedFetch, 'unsupported requests never contact upstream')
  // A supported channel proves that the automatic run really executed, rather
  // than asserting an empty state after a skipped/failed run.
  await ctx.accountPool.addAccount({ id: 'automatic-loomy', provider: 'loomy', nickname: 'Auto fixture', enabled: true, refreshable: false, credentialRef: 'AUTO_LOOMY_FIXTURE', createdAt: 1 })
  creds.set('AUTO_LOOMY_FIXTURE', { value: '{"token":"fixture"}' })
  const savedClaim = ctx['our-free-model:loomyAuth'].claimDailyQuota
  let automaticClaims = 0
  ctx['our-free-model:loomyAuth'].claimDailyQuota = async () => { automaticClaims++; return { kind: 'claimed', credit: 1, streakDays: 1, isStreakDay: false } }
  await call('usage.autoCheckin', { enabled: true })
  let automatic
  for (let n = 0; n < 100; n++) {
    automatic = (await call('usage.autoCheckin', {})).value.autoCheckin
    if (!automatic.running && automatic.ranToday) break
    await new Promise(resolve => setImmediate(resolve))
  }
  assert.equal(automatic.ranToday, true, 'automatic check-in actually completed')
  assert.equal(automatic.running, false)
  assert.equal(automatic.channels.some(entry => ['unsupported-alpha', 'unsupported-beta'].includes(entry.provider)), false, 'unsupported accounts are not automatic check-in candidates')
  assert.equal(fetched.length, beforeUnsupportedFetch, 'automatic check-in sends no unsupported upstream request')
  assert.equal(automaticClaims, 1, 'supported channel actually signed in')
  assert.equal(writes.length, 0, 'startup and automatic check-in preserve all historical credentials')
  ctx['our-free-model:loomyAuth'].claimDailyQuota = savedClaim
  await ctx.accountPool.removeAccount('automatic-loomy')
  creds.delete('AUTO_LOOMY_FIXTURE')
  console.log(`ok  ${sourceMode ? 'source modules' : 'generated pack'}: 11 providers, no OpenCode registration/warmup, historical data retained, account RPCs refused`)
  for (const provider of ['qoder', 'qodercn', 'lobsterai', 'zcode', 'trae', 'cline', 'loomy', 'raccoon', 'minimax', 'minimaxintl']) {
    const auth = ctx[`our-free-model:${provider}Auth`]
    const startMethod = provider === 'loomy' ? 'startWechatLogin' : 'startLogin'
    const previousStart = auth[startMethod]
    const persistMethod = provider === 'loomy' ? 'persistWechatLogin' : ['raccoon', 'minimax', 'minimaxintl'].includes(provider) ? 'persistLogin' : undefined
    const previousPersist = persistMethod ? auth[persistMethod] : undefined
    let latePersist = 0
    let finish, closed = false
    const result = new Promise(resolve => { finish = resolve })
    try {
      auth[startMethod] = async () => ({ loginUrl: 'https://example.invalid/', result, close: async () => { closed = true } })
      if (persistMethod) auth[persistMethod] = async () => { latePersist++; throw new Error('late login must not persist') }
      const created = await call('account.create', { provider })
      assert.equal(created.ok, true)
      const accountId = created.value.accountId
      assert.equal((await call('account.delete', { accountId })).ok, true)
      assert.equal(closed, true, `deleting an unfinished ${provider} login closes the flow`)
      finish({ access: JSON.stringify({ access_token: 'fixture-stale', nickname: 'stale' }) })
      await new Promise(resolve => setImmediate(resolve))
      assert.equal(ctx.accountPool.findAccount(accountId), undefined)
      assert.equal(latePersist, 0, `deleted ${provider} login must not write late credentials`)
    } finally {
      auth[startMethod] = previousStart
      if (persistMethod) auth[persistMethod] = previousPersist
    }
  }
  console.log('ok  deleting an account closes its pending login and ignores late completion across ten providers')
  {
    const auth = ctx['our-free-model:qoderAuth']
    const oldStart = auth.startLogin, oldSet = ctx.credentials.set
    const previousOutlet = { ...outletState }
    let finishLogin, releaseWrite, signalWrite
    const beganWrite = new Promise(resolve => { signalWrite = resolve })
    const blockedWrite = new Promise(resolve => { releaseWrite = resolve })
    const result = new Promise(resolve => { finishLogin = resolve })
    try {
      outletState.active = true
      outletState.respond = async () => new Response(JSON.stringify({ name: 'fixture-name' }))
      auth.startLogin = async () => ({ loginUrl: 'https://example.invalid/', result, close: async () => {} })
      ctx.credentials.set = async (ref, value) => { signalWrite(); await blockedWrite; return oldSet(ref, value) }
      const created = await call('account.create', { provider: 'qoder' })
      const accountId = created.value.accountId
      const ref = ctx.accountPool.findAccount(accountId).credentialRef
      const access = JSON.stringify({ access_token: 'fixture-token' })
      creds.set(ref, { value: access })
      finishLogin({ access })
      await beganWrite
      let deleted = false
      const deletion = call('account.delete', { accountId }).then(value => { deleted = true; return value })
      await new Promise(resolve => setImmediate(resolve))
      assert.equal(deleted, false, 'delete waits for a nickname write already in progress')
      releaseWrite()
      assert.equal((await deletion).ok, true)
      assert.equal(creds.has(ref), false, 'the late nickname write cannot restore deleted credentials')
    } finally {
      releaseWrite()
      auth.startLogin = oldStart
      ctx.credentials.set = oldSet
      Object.assign(outletState, previousOutlet)
    }
    console.log('ok  Qoder deletion waits for an in-progress nickname write')
  }
  for (const provider of ['zcode', 'qoder', 'qodercn', 'lobsterai', 'trae', 'cline', 'loomy', 'raccoon', 'minimax', 'minimaxintl', 'gemini']) {
    const auth = ctx[`our-free-model:${provider}Auth`]
    const startMethod = provider === 'loomy' ? 'startWechatLogin' : 'startLogin'
    const oldStart = auth[startMethod]
    let closes = 0
    try {
      auth[startMethod] = async () => ({ loginUrl: 'https://example.invalid/', result: new Promise(() => {}), close: async () => {
        if (++closes === 1) throw new Error('fixture pending write')
      } })
      const created = await call('account.create', { provider })
      const accountId = created.value.accountId
      assert.equal((await call('account.delete', { accountId })).ok, false)
      assert.ok(ctx.accountPool.findAccount(accountId), 'failed close preserves the account for a safe retry')
      assert.equal((await call('account.delete', { accountId })).ok, true)
      assert.equal(ctx.accountPool.findAccount(accountId), undefined)
      assert.equal(closes, 2)
    } finally { auth[startMethod] = oldStart }
  }
  console.log('ok  all providers preserve the account and retry when pending login close fails')
  for (const provider of ['gemini', 'loomy', 'raccoon', 'minimax', 'minimaxintl']) {
    const auth = ctx[`our-free-model:${provider}Auth`]
    const startMethod = provider === 'loomy' ? 'startWechatLogin' : 'startLogin'
    const persistMethod = provider === 'loomy' ? 'persistWechatLogin' : 'persistLogin'
    const oldStart = auth[startMethod], oldPersist = auth[persistMethod]
    let finishLogin, releaseWrite, signalWrite
    const startedWrite = new Promise(resolve => { signalWrite = resolve })
    const blockedWrite = new Promise(resolve => { releaseWrite = resolve })
    const result = new Promise(resolve => { finishLogin = resolve })
    try {
      auth[startMethod] = async () => ({ loginUrl: 'https://example.invalid/', result, close: async () => {} })
      auth[persistMethod] = async (_credential, { refName }) => {
        signalWrite()
        await blockedWrite
        await ctx.credentials.set(refName, 'fixture-late-credential')
        return { access: '{}', expires: 0 }
      }
      const created = await call('account.create', { provider })
      assert.equal(created.ok, true)
      const accountId = created.value.accountId
      const ref = ctx.accountPool.findAccount(accountId).credentialRef
      finishLogin({ access_token: 'fixture-token' })
      await startedWrite
      let deleted = false
      const deletion = call('account.delete', { accountId }).then(value => { deleted = true; return value })
      await new Promise(resolve => setImmediate(resolve))
      assert.equal(deleted, false, `${provider} delete waits for a login write already in progress`)
      releaseWrite()
      assert.equal((await deletion).ok, true)
      assert.equal(creds.has(ref), false, `${provider} late login write cannot restore deleted credentials`)
    } finally {
      releaseWrite()
      auth[startMethod] = oldStart
      auth[persistMethod] = oldPersist
    }
  }
  for (const provider of ['minimax', 'minimaxintl']) {
    const pool = ctx.accountPool, auth = ctx['our-free-model:' + provider + 'Auth']
    const oldStart = auth.startLogin, oldSave = pool.store.save, oldUnset = ctx.credentials.unset
    const tick = () => new Promise(resolve => setImmediate(resolve))
    const enabled = async () => (await call('provider.status', { providers: [provider] })).value.statuses[provider].accounts.enabled
    const before = await enabled()
    for (const failure of ['unset', 'remove', 'none']) {
      const grant = Promise.withResolvers(), entered = Promise.withResolvers(), release = Promise.withResolvers()
      let unsets = 0, saves = 0
      try {
        auth.startLogin = async () => ({ result: grant.promise, loginUrl: 'https://example.invalid/', close() {} })
        pool.store.save = async function (row) {
          if (++saves === 2) { entered.resolve(); await release.promise }
          if (failure === 'remove' && saves === 3) throw new Error('fixture state unavailable')
          return oldSave.call(this, row)
        }
        ctx.credentials.unset = async ref => {
          if (++unsets === 1 && failure === 'unset') throw new Error('private fixture detail')
          return oldUnset(ref)
        }
        const { accountId } = (await call('account.create', { provider })).value
        const ref = pool.findAccount(accountId).credentialRef
        const payload = { provider, accountId }
        grant.resolve({ access_token: 'fixture', expires_at: String(Date.now() + 60_000) })
        await entered.promise
        assert.ok(creds.has(ref))
        const cancelling = call('login.cancel', payload)
        await tick()
        assert.equal(await enabled(), before, 'an in-progress cancellation cannot count as connected')
        assert.deepEqual((await call('login.poll', payload)).value, { done: false })
        release.resolve()
        const result = await cancelling
        assert.equal(result.ok, failure === 'none')
        if (!result.ok) {
          assert.doesNotMatch(JSON.stringify(result), /private fixture detail/)
          assert.equal(await enabled(), before)
          assert.notEqual((await call('login.poll', payload)).value.success, true)
          assert.equal((await call('login.cancel', payload)).ok, true, 'cleanup can be retried')
        }
        assert.equal(unsets, failure === 'unset' ? 2 : 1)
        assert.equal(saves, failure === 'remove' ? 4 : 3, 'the removal must be persisted')
        assert.equal(creds.has(ref), false)
        assert.equal(pool.findAccount(accountId), undefined)
      } finally {
        release.resolve(); auth.startLogin = oldStart; pool.store.save = oldSave; ctx.credentials.unset = oldUnset
      }
    }
    // A placeholder is visible before the device grant URL is ready.
    const creating = Promise.withResolvers(), grant = Promise.withResolvers(), pause = Promise.withResolvers()
    let closed = 0
    try {
      auth.startLogin = async () => {
        creating.resolve(); await pause.promise
        return { result: grant.promise, loginUrl: 'https://example.invalid/', close() { closed++ } }
      }
      const request = call('account.create', { provider })
      await creating.promise
      const entry = pool.listAccountsByProvider(provider).at(-1)
      assert.equal((await call('account.delete', { accountId: entry.id })).ok, true)
      pause.resolve()
      grant.resolve({ access_token: 'late fixture', expires_at: String(Date.now() + 60_000) })
      assert.equal((await request).ok, false)
      await tick()
      assert.equal(closed, 1)
      assert.equal(creds.has(entry.credentialRef), false)
      assert.equal(pool.findAccount(entry.id), undefined)
    } finally { pause.resolve(); auth.startLogin = oldStart }
    try {
      const original = pool.listAccountsByProvider(provider).map(row => row.id)
      let attempts = 0
      pool.store.save = async function (row) {
        if (++attempts === 1) throw new Error('fixture save failed')
        return oldSave.call(this, row)
      }
      assert.equal((await call('account.create', { provider })).ok, false)
      assert.equal(await enabled(), before)
      assert.deepEqual(pool.listAccountsByProvider(provider).map(row => row.id), original)
    } finally { pool.store.save = oldSave }
  }
  console.log('ok MiniMax: both sites fence cancellation, retry cleanup and discard a late device grant')
  console.log('ok  deleting five providers waits for in-progress login credential writes')
  for (const provider of ['qoder', 'qodercn', 'trae', 'cline', 'raccoon', 'gemini', 'lobsterai', 'minimax', 'minimaxintl']) {
    const auth = ctx[`our-free-model:${provider}Auth`]
    const accountId = `refresh-delete-${provider}`
    const ref = `RACE_${provider.toUpperCase()}`
    const input = { access_token: 'old-access', security_oauth_token: 'old-access', refresh_token: 'old-refresh',
      uid: 'fixture', machine_id: 'machine', device_id: 'device', token_type: 'Bearer', scope: 'agent.default',
      expire_time: 1, expires_at: '1', expiry: '2000-01-01T00:00:00Z' }
    const rotated = { ...input, access_token: 'new-access', refresh_token: 'new-refresh', expires_at: String(Date.now() + 7200000) }
    const originalSet = ctx.credentials.set
    const method = provider.startsWith('minimax') ? 'refreshCredentialFor' : 'refreshCredential'
    const previousRefresh = auth[method]
    const previousOutlet = { ...outletState }
    let entered, release
    const writing = new Promise(resolve => { entered = resolve })
    const gate = new Promise(resolve => { release = resolve })
    try {
      await ctx.accountPool.addAccount({ id: accountId, provider, nickname: accountId, enabled: true, credentialRef: ref, refreshable: true, createdAt: 1 })
      creds.set(ref, { value: JSON.stringify(input) })
      ctx.credentials.set = async (key, value) => {
        if (key === ref) { entered(); await gate }
        return originalSet(key, value)
      }
      if (provider === 'raccoon') {
        outletState.active = true
        outletState.respond = async () => Response.json({ code: 0, data: rotated })
      } else auth[method] = async () => rotated
      const refreshing = auth.refreshAccountCredential(ref, ctx.accountPool, accountId).catch(() => {})
      let timer
      await Promise.race([writing, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${provider} did not reach refresh write`)), 2000) })]).finally(() => clearTimeout(timer))
      let deleted = false
      const deletion = call('account.delete', { accountId }).then(value => { deleted = true; return value })
      await new Promise(resolve => setImmediate(resolve))
      assert.equal(deleted, false, `${provider}: deletion waits for ongoing refresh write`)
      release()
      assert.equal((await deletion).ok, true)
      await refreshing
      assert.equal(creds.has(ref), false, `${provider}: refresh cannot restore deleted credentials`)
      assert.equal(ctx.accountPool.findAccount(accountId), undefined)

      // A network request that has not reached a commit must not block deletion.
      await ctx.accountPool.addAccount({ id: accountId, provider, nickname: accountId, enabled: true, credentialRef: ref, refreshable: true, createdAt: 1 })
      creds.set(ref, { value: JSON.stringify(input) })
      ctx.credentials.set = originalSet
      let requestEntered, finishRequest
      const requested = new Promise(resolve => { requestEntered = resolve })
      const networkGate = new Promise(resolve => { finishRequest = resolve })
      const reply = async () => { requestEntered(); await networkGate; return rotated }
      if (provider === 'raccoon') outletState.respond = async () => Response.json({ code: 0, data: await reply() })
      else auth[method] = reply
      const lateRefresh = auth.refreshAccountCredential(ref, ctx.accountPool, accountId).catch(() => {})
      await requested
      let deletionTimer
      try {
        const result = await Promise.race([
          call('account.delete', { accountId }),
          new Promise((_, reject) => { deletionTimer = setTimeout(() => reject(new Error(`${provider}: deletion blocked on network`)), 1000) }),
        ])
        assert.equal(result.ok, true)
      } finally { clearTimeout(deletionTimer); finishRequest() }
      await lateRefresh
      assert.equal(creds.has(ref), false, `${provider}: late network renewal cannot restore deleted credentials`)
    } finally {
      release()
      ctx.credentials.set = originalSet
      if (provider !== 'raccoon') auth[method] = previousRefresh
      Object.assign(outletState, previousOutlet)
    }
  }
  console.log('ok  deleting accounts coordinates with in-flight refresh writes across nine providers')
  for (const provider of ['qoder', 'qodercn', 'trae', 'cline', 'raccoon', 'gemini', 'lobsterai', 'minimax', 'minimaxintl']) {
    const auth = ctx[`our-free-model:${provider}Auth`]
    const ref = `RELOGIN_${provider.toUpperCase()}`
    const old = { access_token: 'old', security_oauth_token: 'old', refresh_token: 'old-refresh', uid: 'fixture', machine_id: 'machine', device_id: 'device', token_type: 'Bearer', scope: 'agent.default', expire_time: 1, expires_at: '1', expiry: '2000-01-01T00:00:00Z' }
    const renewed = { ...old, access_token: 'stale-renewal' }
    const replacement = { ...old, access_token: 'new-login', refresh_token: 'new-login-refresh', user_id: 'fixture', phone: '1234', nickname: 'fixture' }
    const method = provider.startsWith('minimax') ? 'refreshCredentialFor' : 'refreshCredential'
    const oldRefresh = auth[method], oldSchedule = auth.scheduleRefresh, oldSet = ctx.credentials.set
    const previousOutlet = { ...outletState }
    let entered, release
    const writing = new Promise(resolve => { entered = resolve })
    const gate = new Promise(resolve => { release = resolve })
    try {
      creds.set(ref, { value: JSON.stringify(old) })
      if (provider === 'raccoon') {
        outletState.active = true
        outletState.respond = async () => Response.json({ code: 0, data: renewed })
      } else auth[method] = async () => renewed
      auth.scheduleRefresh = () => {}
      ctx.credentials.set = async (key, value) => {
        if (key === ref && JSON.parse(value).access_token === 'stale-renewal') { entered(); await gate }
        return oldSet(key, value)
      }
      const refreshing = auth.refreshAccountCredential(ref).catch(() => {})
      let timer
      await Promise.race([writing, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${provider} did not begin refresh write`)), 2000) })]).finally(() => clearTimeout(timer))
      const login = provider === 'gemini' || provider === 'raccoon' || provider.startsWith('minimax')
        ? auth.persistLogin(replacement, { refName: ref })
        : auth.persistLogin({ access: JSON.stringify(replacement), expires: 0, loginUrl: 'fixture', refreshable: true }, { refName: ref })
      release()
      await Promise.all([refreshing, login])
      assert.equal(JSON.parse(creds.get(ref).value).access_token, 'new-login', `${provider}: a newer login must win over the old refresh`)
    } finally {
      release()
      ctx.credentials.set = oldSet
      auth[method] = oldRefresh
      auth.scheduleRefresh = oldSchedule
      Object.assign(outletState, previousOutlet)
      creds.delete(ref)
    }
  }
  console.log('ok  a replacement login wins over an in-progress old renewal across nine providers')
  {
    const id = 'fixture-delete-storage-failure', ref = 'RACE_STORAGE_FAILURE'
    const unset = ctx.credentials.unset
    try {
      await ctx.accountPool.addAccount({ id, provider: 'gemini', nickname: id, enabled: true, credentialRef: ref, refreshable: true, createdAt: 1 })
      creds.set(ref, { value: '{"access_token":"fixture"}' })
      ctx.credentials.unset = async () => { throw new Error('fixture storage failure') }
      assert.equal((await call('account.delete', { accountId: id })).ok, false)
      assert.ok(ctx.accountPool.findAccount(id), 'failed credential removal must preserve the account')
      assert.equal(creds.has(ref), true)
      ctx.credentials.unset = unset
      assert.equal((await call('account.delete', { accountId: id })).ok, true)
      assert.equal(creds.has(ref), false)
    } finally { ctx.credentials.unset = unset }
    console.log('ok  storage deletion failure preserves the account for a safe retry')
  }
  if (sourceMode) {
    {
      const { withCredentialWriteLock } = await import('../vendor/channel-pack/src/credential-write-lock.ts')
      const store = {}, order = []
      let release
      const gate = new Promise(resolve => { release = resolve })
      const first = withCredentialWriteLock(store, 'a', async () => { order.push('a1'); await gate })
      const second = withCredentialWriteLock(store, 'a', async () => { order.push('a2') })
      await withCredentialWriteLock(store, 'b', async () => { order.push('b') })
      assert.deepEqual(order, ['a1', 'b'], 'different accounts remain independent')
      release()
      await Promise.all([first, second])
      assert.deepEqual(order, ['a1', 'b', 'a2'])
      await assert.rejects(withCredentialWriteLock(store, 'a', async () => { throw new Error('fixture failure') }))
      await withCredentialWriteLock(store, 'a', async () => { order.push('after-error') })
      assert.equal(order.at(-1), 'after-error', 'a failed write releases the lock')
      console.log('ok  credential commits serialize per account without blocking other accounts')
    }
    {
      const { readWithIdleTimeout } = await import('../vendor/channel-pack/src/sse.ts')
      const controller = new AbortController()
      const reason = new Error('fixture cancelled')
      let cancelled = false
      const stuckReader = { read: () => new Promise(() => {}), cancel: () => { cancelled = true; return new Promise(() => {}) } }
      const outcome = readWithIdleTimeout(stuckReader, 10_000, 'fixture', controller.signal).then(() => 'success', error => error)
      controller.abort(reason)
      const observed = await Promise.race([outcome, new Promise(resolve => setTimeout(() => resolve('stuck'), 100))])
      assert.equal(observed, reason, 'abort releases an unresponsive stream promptly')
      assert.equal(cancelled, true)
      const timeout = readWithIdleTimeout(stuckReader, 10, 'fixture').then(() => 'success', error => error)
      const timed = await Promise.race([timeout, new Promise(resolve => setTimeout(() => resolve('stuck'), 100))])
      assert.equal(timed.code, 'TIMEOUT', 'idle timeout does not wait for a stuck cancellation')
      console.log('ok  unresponsive SSE reads stop on cancellation or idle timeout')
    }
    await verifyRaccoonRestriction()
    const { TraeAdapter } = await import('../vendor/channel-pack/src/trae-adapter.ts')
    await verifyTraeRateLimitCooldowns(TraeAdapter)
    await verifyTraeBillingAdapter(TraeAdapter)
    const { verifyGeminiManualRpc } = await import('./gemini-manual-rpc-test.mjs')
    await verifyGeminiManualRpc(call)
    const { verifyChannelCompatibility } = await import('./channel-compatibility-test.mjs')
    await verifyChannelCompatibility({ adapters, outletState, ctx })
    await verifySourceRegressions({ ctx, adapters, call, creds })
  }
  await verifyTraeAccountRateLimits({ ctx, adapter: adapters.get('trae'), creds, outletState })
  await verifyTraeMaxContextRpc({ ctx, call, scratch, adapters })
  await verifyTraeAgentV3Rpc({ call, scratch, adapters })
  await verifyTraeAgentV5Rpc({ call, scratch, adapters })
  await verifyTraeAgentIncrementalRpc({ call, scratch, adapters })
  // Use only the mounted RPC and its configured outlet. A fixture at the
  // ProbeDeps layer alone would miss a dropped preference in an RPC branch.
  {
    const provider = 'trae', accountId = 'agent-probe', ref = 'PROBE_TRAE_AGENT'
    const modelId = 'deepseek-v4.1-flash-1214', paths = []
    const savedOutlet = { ...outletState }
    const env = ['DSH_TRAE_AGENT_V3', 'DSH_TRAE_AGENT_V5'].map(k => [k, process.env[k]])
    for (const [k] of env) delete process.env[k]
    creds.set(ref, { value: JSON.stringify({ uid: 'agent-test', access_token: 'fixture-agent', machine_id: 'a'.repeat(64), device_id: 'd'.repeat(32) }) })
    await ctx.accountPool.addAccount({ id: accountId, provider, nickname: 'Test', credentialRef: ref, enabled: true, refreshable: false, createdAt: 1 })
    try {
      outletState.active = true
      outletState.respond = async input => {
        const route = new URL(input).pathname
        paths.push(route)
        if (route.endsWith('/batch_get_detail_param')) return Response.json({ function_configs: [{ function: 'solo_agent', config_info_list: [{
          config_name: modelId, config_switch: true, usage: 'chat_completion',
          display_config: { display_name: modelId, max_mode: false }, context_window_tokens: { dev: 200_000 },
          model_detail_list: [{ model_name: modelId + '__dev', max_tokens: 64_000 }],
        }] }] })
        if (route.endsWith('/v5/generate')) return new Response('event: output_text_delta\ndata: {"delta":"ok"}\n\nevent: request_completion\ndata: {"status":"completed"}\n\n')
        if (route.endsWith('/v3/create_agent_task')) return new Response('event: output\ndata: {"response":"ok"}\n\nevent: turn_completion\ndata: {"finish_reason":"stop"}\n\n')
        throw new Error('unexpected probe route')
      }
      assert.equal((await call('model.setAgentV3', { provider, on: true })).ok, true)
      for (const on of [true, false]) {
        assert.equal((await call('model.setAgentV5', { provider, on })).ok, true)
        for (const rpc of ['account.test', 'account.retest', 'account.retestAll']) {
          if (rpc !== 'account.test') await ctx.accountPool.updateModelRateLimit(accountId, modelId, Date.now() + 60_000)
          paths.length = 0
          const result = await call(rpc, rpc === 'account.retestAll' ? { provider } : { accountId, modelId })
          assert.equal(result.ok, true, rpc)
          assert.equal(rpc === 'account.test' ? result.value.ok : result.value.clearedCount === 1, true, JSON.stringify(result))
          assert.deepEqual(paths, ['/api/ide/v1/batch_get_detail_param', on ? '/api/agent/v5/generate' : '/api/agent/v3/create_agent_task'], rpc)
        }
      }
    } finally {
      Object.assign(outletState, savedOutlet)
      await ctx.accountPool.removeAccount(accountId)
      creds.delete(ref)
      for (const [k, v] of env) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
      for (const file of ['trae-agent-v3.json', 'trae-agent-v5.json']) fs.rmSync(path.join(scratch, 'channel-pack', file), { force: true })
    }
    console.log('ok  TRAE RPC test/retest/retestAll follow v5 and v3 preferences')
  }
  await verifyChannelCreditsRpc({ ctx, call, creds, adapters, outletState })
  await verifyMinimaxFailover({ ctx, adapters, creds })
  console.log('ok  实际渠道 RPC：七渠道仅账号池凭据即可查余额，ZCode 账号池回退及缺凭据反馈')

  // A failed browser callback must become a terminal, readable poll result.
  // Before this regression check, the Gemini placeholder was removed and
  // `login.poll` returned `{ done: false }` forever, so the UI could only show
  // its ten-minute timeout even when Google had already rejected the exchange.
  const fetchBeforeGemini = globalThis.fetch
  let releaseToken, tokenEntered
  const tokenGate = new Promise(resolve => { releaseToken = resolve })
  const tokenStarted = new Promise(resolve => { tokenEntered = resolve })
  globalThis.fetch = async (input, init) => {
    if (String(input).startsWith('https://oauth2.googleapis.com/token')) {
      tokenEntered()
      await tokenGate
      return new Response(JSON.stringify({ error: 'invalid_grant', error_description: 'fixture token exchange failed' }), {
        status: 400, headers: { 'content-type': 'application/json' },
      })
    }
    return savedFetch(input, init)
  }
  try {
    const started = (await call('account.create', { provider: 'gemini' })).value
    assert.ok(started.accountId && started.loginUrl)
    const authorization = new URL(started.loginUrl)
    const callback = new URL(authorization.searchParams.get('redirect_uri'))
    callback.searchParams.set('state', authorization.searchParams.get('state'))
    callback.searchParams.set('code', 'fixture-code')
    const callbackResponse = await savedFetch(callback)
    assert.equal(callbackResponse.status, 200)
    await Promise.race([
      tokenStarted,
      new Promise((_, reject) => setTimeout(() => reject(new Error('fixture token exchange did not start')), 5000).unref()),
    ])
    assert.deepEqual((await call('login.poll', { accountId: started.accountId, provider: 'gemini' })).value, { done: false },
      'callback HTTP 200 precedes asynchronous token settlement')
    releaseToken()
    let failed
    for (let i = 0; i < 100; i++) {
      failed = (await call('login.poll', { accountId: started.accountId, provider: 'gemini' })).value
      if (failed.done) break
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    assert.deepEqual(failed, { done: true, success: false, error: 'invalid_grant: fixture token exchange failed' })
    console.log('ok  Gemini OAuth: callback 200 stays pending until token settlement, then poll returns terminal failure')
  } finally {
    releaseToken()
    globalThis.fetch = fetchBeforeGemini
  }

  let bundle
  const window = { __ModuleLoader__: { load: record => { bundle = record } } }
  const react = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    Fragment: 'fragment',
    useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
    useEffect() {},
    useMemo: callback => callback(),
    useRef: () => ({ current: null }),
    useCallback: callback => callback,
  }
  new Function('window', fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8'))(window)
  const { ChannelsPage } = bundle.factory(name => {
    if (name === 'react') return react
    if (name === 'react-dom') {
      return { createPortal: (children, container) => ({ type: 'portal', children, container }) }
    }
    throw new Error(`the browser half may only require react or react-dom; it asked for "${name}"`)
  }).__test
  const tree = ChannelsPage({ t: key => key, ctx: {}, summary: { channels: { state: 'ready' } } })
  const cards = []
  function visit(node) {
    if (Array.isArray(node)) { node.forEach(visit); return }
    if (node === null || typeof node !== 'object') return
    if (node.props?.channel) cards.push(node.props.channel.id)
    visit(node.children)
  }
  visit(tree)
  assert.equal(cards.length, 11)
  for (const provider of ['opencode', 'unsupported-alpha', 'unsupported-beta']) assert.equal(cards.includes(provider), false)
  assert.deepEqual([...cards].sort(), [...adapters.keys()].sort(), 'UI and mounted account providers agree')
  console.log('ok  actual channel page: 11 account cards, OpenCode and unsupported providers removed')
  await verifyChannelModelActions()
  await verifyChannelCreditsUi()
  console.log('ok  共享渠道余额：十一渠道能力、失败原因、重试、签到反馈和请求交错')
  console.log('ok  共享渠道卡片：批量开关、单次请求、重复点击保护和失败恢复')

  // The retained OFM anonymous lane still enumerates and streams without any
  // account, independently of the disabled vendored OpenCode provider.
  if (!process.argv.includes('--channels-only')) {
    globalThis.fetch = savedFetch
    const { FreeModelAdapter, ROUTE_MAIN } = await import('../src/adapter.js')
    const { buildCatalog } = await import('../src/catalog.js')
    const model = buildCatalog(['mimo-v2.6-flash-free'])[0]
    const adapter = new FreeModelAdapter({
      state: () => ({
        catalog: [model], membership: { [ROUTE_MAIN]: [model.id] },
        settings: { enabled: true }, attributionUserAgent: 'test/1.0',
      }),
      recordUsage() {}, warn() {},
    })
    assert.ok((await adapter.listModels(ROUTE_MAIN)).some(row => row.id === model.id))
    const chunks = []
    for await (const chunk of adapter.stream({
      provider: ROUTE_MAIN, model: model.id,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    })) chunks.push(chunk)
    assert.ok(JSON.stringify(chunks).includes('anonymous-ok'), 'anonymous response is delivered')
    console.log('ok  retained OFM anonymous lane: model listing and streaming with no account')
  }
  }
} finally {
  for (const cleanup of dispose.reverse()) await cleanup()
  globalThis.fetch = savedFetch
  hooks.deregister()
  fs.rmSync(scratch, { recursive: true, force: true })
}

/**
 * #850：上游「账号暂时无法使用相关服务」的临时风控停用。
 *
 * 验收口径（对齐 issue 提的四条）：
 * 1. 200 + 流内错误帧的停用文案必须判成 `suspended`（2.8.9 落成 `client`，继续换号）；
 * 2. `suspended` 与 `banned` 都不换号（换号会把同源账号一起打进风控）；
 * 3. `suspended` 要落徽章，且恢复时刻取正文的「预计于 … (UTC+08:00) 恢复」，
 *    不能退化成 1 小时兜底；
 * 4. 判据是**共现**：缺主体/归因/后果的相似文案仍走旧的 `client` 行为。
 */
async function verifyLobsteraiSuspendedAccount() {
  const errors = await import('../vendor/channel-pack/src/lobsterai-errors.ts')
  const notice = '账号暂时无法使用相关服务，预计于 2026-11-18 11:08:21 (UTC+08:00) 恢复。'
    + '请通过有道龙虾官方客户端或官网使用服务，勿通过第三方反向代理或插件转接、'
    + '共享本账号的服务额度。再次出现异常使用可能导致永久停用。'

  assert.equal(errors.classifyLobsteraiStreamError(notice), 'suspended', '#850 200+流内停用必须判 suspended')
  assert.equal(errors.classifyLobsteraiError(200, notice), 'suspended', 'HTTP 200 走关键词分支也认得')
  assert.equal(errors.classifyLobsteraiError(403, notice), 'suspended', '同一段文案换状态码也认得')
  assert.equal(errors.classifyLobsteraiError(0, notice), 'suspended', '状态码未知（0）也认得')

  assert.equal(errors.shouldRotateLobsteraiAccount('suspended'), false, '停用账号不再换号')
  assert.equal(errors.shouldRotateLobsteraiAccount('banned'), false, '403 封号同样不换号')
  assert.equal(errors.recordsLobsteraiRateLimit('suspended'), true, '解封时刻要落成徽章')
  assert.equal(errors.recordsLobsteraiRateLimit('client'), false, '普通 client 不留徽章')

  assert.equal(
    errors.parseLobsteraiSuspendedResetAt(notice), 1794971301000,
    '恢复时刻取正文（2026-11-18 11:08:21 UTC+08:00）',
  )
  // 抽不到时刻就返回 null 交给调用方兜底，绝不伪造一个时刻
  assert.equal(errors.parseLobsteraiSuspendedResetAt('账号暂时无法使用相关服务，预计于稍后恢复'), null)

  // 误判防护：缺任一层语义都不认，否则一次服务抖动就能让整个账号池停摆
  for (const text of [
    '服务暂时不可用，请稍后重试',
    '该模型暂时无法使用相关服务',
    '账号暂时无法使用相关服务，请稍后再试',
    '不同账号共享本账号的服务额度时请谨慎',
    '异常使用频率过高，请稍后再试',
  ]) {
    assert.equal(errors.classifyLobsteraiStreamError(text), 'client', `误判防护应保持 client: ${text}`)
  }

  // 既有分类不能被新判据挤掉
  assert.equal(errors.classifyLobsteraiError(403, '账号存在异常行为，已被限制使用'), 'banned')
  assert.equal(errors.classifyLobsteraiError(429, ''), 'soft-rate')
  assert.equal(errors.classifyLobsteraiError(200, '免费额度已用完，请升级套餐'), 'hard-credit')
  assert.equal(errors.shouldRotateLobsteraiAccount('hard-credit'), true, '额度耗尽仍应换号')
  const { LobsteraiAdapter } = await import('../vendor/channel-pack/src/lobsterai-adapter.ts')
  let requests = 0
  const limits = []
  const account = { id: 'first' }
  const adapter = new LobsteraiAdapter({
    resolveCredential: async () => ({ access_token: 'fixture' }),
    resolveClientVersion: async () => '1.0',
    refresh: () => assert.fail('unexpected refresh'),
    accountPool: {
      findAccountIdByCredential: async () => account.id,
      findAccount: () => account,
      getAvailableAccount: () => assert.fail('unexpected rotation to second account'),
      updateModelRateLimit: async (...args) => {
        limits.push(args)
        if (args[3]) account.suspendedUntil = args[2]
      },
    },
    fetchImpl: async () => {
      requests++
      const message = notice.replace('2026-11-18', '2099-11-18')
      return new Response('data: ' + JSON.stringify({ error: { message } }) + '\n\n')
    },
  })
  for (const model of ['deepseek-flash', 'another-model']) {
    await assert.rejects(async () => {
      for await (const chunk of adapter.stream({ model, messages: [] })) assert.fail(JSON.stringify(chunk))
    }, { code: 'PERMISSION' })
  }
  assert.equal(requests, 1)
  assert.deepEqual(limits, [['first', 'deepseek-flash', Date.parse('2099-11-18T11:08:21+08:00'), true]])
  console.log('ok  lobsterai #850: 200+流内停用判 suspended、不换号、恢复时刻可解析，普通文案不误判')
}

/**
 * #1280：LobsterAI 签到失败必须保留上游原因，而不是只报「活动槽位查询失败」。
 *
 * 真实现场：slot 端点返回 HTTP 403 + `{code:40302, message:"账号暂时无法使用
 * 相关服务，预计于 … 恢复…", data:{accountAccess:{state:"TEMP_RESTRICTED"}}}`。
 * 旧实现只保留 `null` → `{kind:'failed', code:-1, message:'活动槽位查询失败'}`。
 */
async function verifyLobsteraiClaimFailureDetail() {
  const { claimLobsteraiDailyCheckin } = await import('../vendor/channel-pack/src/lobsterai-credits.ts')
  const { LOBSTERAI } = await import('../vendor/channel-pack/src/lobsterai-product.ts')
  const credential = { access_token: 'fixture-token', refresh_token: 'fixture-refresh' }
  const notice = '账号暂时无法使用相关服务，预计于 2026-12-16 12:19:11 (UTC+08:00) 恢复。'
    + '请通过有道龙虾官方客户端或官网使用服务，勿通过第三方反向代理或插件转接、'
    + '共享本账号的服务额度。再次出现异常使用可能导致永久停用。'
  const jsonResponse = (status, body) => new Response(JSON.stringify(body), {
    status, headers: { 'content-type': 'application/json' },
  })

  // 1) 真实复现形态：slot 返回 HTTP 403 + code 40302 + 临时风控停用文案。
  const restricted = await claimLobsteraiDailyCheckin(credential, LOBSTERAI, '2026.12.11', async () =>
    jsonResponse(403, {
      code: 40302,
      message: notice,
      data: { accountAccess: { state: 'TEMP_RESTRICTED', restrictedUntil: '2026-12-16T04:19:11.904Z' } },
    }))
  assert.equal(restricted.kind, 'failed')
  assert.equal(restricted.code, 40302, '上游业务码要保留')
  assert.match(restricted.message, /^活动槽位查询失败：/, '说明是哪一步失败')
  assert.ok(restricted.message.includes(notice), '上游原文（含恢复时刻）完整保留')
  assert.ok(!restricted.message.includes('凭据已失效'), '不能把 40302 误报成凭据失效')
  assert.ok(restricted.message.includes('请勿连续重试'), '风控停用要提示不要连续重试')

  assert.ok(restricted.message.includes('HTTP 403'), '最终展示仍须保留 HTTP 状态')

  // 只有结构化的临时限制也要提示。时间仅用于展示，拒绝过期、超范围及非规范时间。
  const resume = new Date(Date.now() + 24 * 3600_000).toISOString()
  for (const until of [resume, new Date(Date.now() - 60_000).toISOString(),
    new Date(Date.now() + 72 * 3600_000).toISOString(), '2026-02-31T03:12:00Z', 'tomorrow', 42, null]) {
    const result = await claimLobsteraiDailyCheckin(credential, LOBSTERAI, 'fixture', async () =>
      jsonResponse(403, { code: 40302, message: '活动拒绝',
        data: { accountAccess: { state: 'TEMP_RESTRICTED', restrictedUntil: until } } }))
    assert.equal(result.kind, 'failed')
    assert.equal(result.code, 40302)
    assert.match(result.message, /活动拒绝.*请勿连续重试/)
    if (until === resume) assert.ok(result.message.includes(resume))
    else assert.doesNotMatch(result.message, /预计于/)
  }

  // 即使业务码为 0，HTTP 失败也不能继续到下一步或显示领取成功。
  const stages = [
    { slotState: 'available', activity: { activityCode: 'daily', configRevision: 3 } },
    { state: { claimedToday: false }, actions: ['check_in'] },
    { result: { creditsGranted: 100 } },
  ]
  for (let stop = 0; stop < stages.length; stop++) {
    let step = 0
    const result = await claimLobsteraiDailyCheckin(credential, LOBSTERAI, 'fixture', async () => {
      const rejected = step === stop
      return jsonResponse(rejected ? 503 : 200, { code: 0, message: '服务暂不可用', data: stages[step++] })
    })
    assert.equal(step, stop + 1)
    assert.equal(result.kind, 'failed')
    assert.match(result.message, /服务暂不可用.*HTTP 503/)
  }

  // 2) 上下文查询失败也保留上游原因（slot 正常）。
  let calls = 0
  const contextFailed = await claimLobsteraiDailyCheckin(credential, LOBSTERAI, '2026.12.11', async () => {
    calls++
    if (calls === 1) {
      return jsonResponse(200, {
        code: 0,
        data: { slotState: 'available', activity: { activityCode: 'daily', configRevision: 3 } },
      })
    }
    return jsonResponse(200, { code: 50001, message: '活动上下文暂不可用', data: null })
  })
  assert.equal(contextFailed.kind, 'failed')
  assert.equal(contextFailed.code, 50001)
  assert.match(contextFailed.message, /^活动上下文查询失败：/)
  assert.ok(contextFailed.message.includes('活动上下文暂不可用'))

  // 3) 网络异常保留原始错误消息，不折成统一空话。
  const networkFailed = await claimLobsteraiDailyCheckin(credential, LOBSTERAI, '2026.12.11', async () => {
    throw new Error('fixture socket hang up')
  })
  assert.equal(networkFailed.kind, 'failed')
  assert.ok(networkFailed.message.includes('fixture socket hang up'))

  // 4) 成功路径不回归：slot → context → check_in。
  const claimed = await claimLobsteraiDailyCheckin(credential, LOBSTERAI, '2026.12.11', async (url, init) => {
    if (String(url).includes('/context')) {
      return jsonResponse(200, { code: 0, data: { state: { claimedToday: false }, actions: ['check_in'] } })
    }
    if (init?.method === 'POST') {
      return jsonResponse(200, { code: 0, data: { result: { creditsGranted: 100 } } })
    }
    return jsonResponse(200, {
      code: 0,
      data: { slotState: 'available', activity: { activityCode: 'daily', configRevision: 3 } },
    })
  })
  assert.equal(claimed.kind, 'claimed')
  assert.equal(claimed.credit, 100)

  // 5) 403 非 JSON 不再武断写成「凭据已失效」。
  const nonJson = await claimLobsteraiDailyCheckin(credential, LOBSTERAI, '2026.12.11', async () =>
    new Response('<html>blocked</html>', { status: 403, headers: { 'content-type': 'text/html' } }))
  assert.equal(nonJson.kind, 'failed')
  assert.ok(!nonJson.message.includes('凭据已失效'), '403 非 JSON 不判成凭据失效')
  assert.ok(nonJson.message.includes('HTTP 403'))

  console.log('ok  #1280 lobsterai 签到失败保留上游状态/业务码/原文，40302 风控停用带恢复时刻与勿重试提示')
}

/**
 * #1169：TRAE 对话端点使用 15 位数字设备号与 64 位 hex 机器码。
 * 登录生成的 32 位 hex 会被拒，表现为 HTTP 200 + SSE `code 4011`（文案是限流）。
 * 对话与模型列表请求改用签到同款的 uid 派生设备号。
 */
async function verifyTraeChatDeviceId() {
  const trae = await import('../vendor/channel-pack/src/trae.ts')
  const { TRAE } = await import('../vendor/channel-pack/src/trae-product.ts')
  const credential = (uid, deviceId, machineId = '0123456789abcdef0123456789abcdef') => ({
    access_token: 'fixture-token', refresh_token: 'fixture-refresh', uid,
    machine_id: machineId, device_id: deviceId,
  })
  const chatId = (cred, stream = true) => trae.traeSOLOHeaders(cred, TRAE, stream)['X-Device-Id']
  const loginId = trae.generateDeviceId()
  assert.match(loginId, /^[0-9a-f]{32}$/, '登录生成的 device_id 是 32 位 hex')
  const a = credential('7300000000000000001', loginId)
  for (const stream of [true, false]) {
    assert.match(chatId(a, stream), /^\d{15}$/, `#1169 ${stream ? '对话' : '模型列表'}请求不再发送 32 位 hex`)
    assert.equal(chatId(a, stream), trae.traeCheckinHeaders(a, TRAE, a.uid)['X-Device-Id'], '对话与签到共用同一设备号')
  }
  assert.equal(chatId(credential(a.uid, trae.generateDeviceId())), chatId(a), '同一账号重新登录后设备号不变')
  assert.notEqual(chatId(credential('7300000000000000002', loginId)), chatId(a), '不同账号的设备号不同')
  assert.match(chatId(credential(a.uid, '')), /^\d{15}$/, '缺 device_id 时同样派生')
  assert.equal(chatId(credential(a.uid, '012345678901234')), '012345678901234', '已是 15 位数字的设备号原样保留')
  assert.match(chatId(credential(a.uid, '1234567890123456')), /^\d{15}$/, '16 位数字不在安全区，改用派生值')
  assert.match(chatId(credential('', loginId)), /^\d{15}$/, '缺 uid 时仍从持久化身份派生合法设备号')
  const machine = trae.traeChatMachineId(a)
  for (const [deviceId, machineId] of [['', ''], ['1234567890123456', 'a'.repeat(32)], ['a'.repeat(32), 'legacy-machine'], ['9', undefined], [undefined, null]]) {
    const old = credential(a.uid, deviceId, machineId)
    const before = structuredClone(old)
    for (const stream of [true, false]) {
      const headers = trae.traeSOLOHeaders(old, TRAE, stream)
      assert.match(headers['X-Device-Id'], /^\d{15}$/)
      assert.match(headers['X-Machine-Id'], /^[0-9a-f]{64}$/)
      assert.equal(headers['X-Device-Id'], chatId(a), '同一账号的不同旧设备号归一化为同一值')
      assert.equal(headers['X-Machine-Id'], machine, '同一账号的不同旧机器码归一化为同一值')
      assert.equal(trae.traeSOLOHeaders(old, TRAE, stream)['X-Machine-Id'], machine, '重复请求身份稳定')
    }
    assert.deepEqual(old, before, '签名不改写 ExchangeToken 和签到使用的原始身份')
  }
  assert.notEqual(trae.traeChatMachineId(credential('7300000000000000002', loginId)), machine, '机器码按账号隔离')
  assert.equal(trae.traeChatMachineId({ ...a, access_token: 'renewed', refresh_token: 'renewed-refresh' }), machine, '轮换 token 不改变机器码')
  assert.equal(trae.traeChatMachineId(credential(a.uid, '', 'A'.repeat(64))), 'a'.repeat(64), '已有 64 hex 只归一化大小写')
  assert.match(trae.traeSOLOHeaders(a, TRAE, true, 1)['X-Machine-Id'], /^[0-9a-f]{64}$/, '显式机器码轮换仍满足 64 hex')
  assert.equal(trae.traeUgHeaders(a, TRAE)['X-Device-Id'], loginId, '签到积分原始设备号不变')
  assert.equal(trae.applyTraeRefresh(a, { accessToken: 'renewed', refreshToken: 'renewed-refresh', tokenExpireAt: 0, tokenExpireDuration: 60 }).machine_id, a.machine_id, '续期仍保留原始机器码')
  const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--source', '--trae-identity-child'], { encoding: 'utf8', timeout: 15000, windowsHide: true })
  assert.equal(child.status, 0, child.stderr)
  assert.deepEqual(JSON.parse(child.stdout), [chatId(a), machine], '跨进程恢复后设备号与机器码稳定')
  console.log('ok  #1169/#1178/#1182 trae: chat/models 发送稳定 15 位设备号与 64 hex 机器码，空值归一化、账号隔离及原始身份保留')
}

/**
 * #1296：TRAe 的 tools.parameters 只序列化 object，标量原样发出被上游 4001。
 *
 * Trae 要求 parameters 是 string：object/array 都要 JSON 化，数组作为 schema
 * 本身无意义（宁可丢工具也不发一个"合法 JSON 但错误语义"的 schema），
 * 非数组 tools 直接删除。content 的不变量（数组 of blocks）在这里显式化。
 */
async function verifyTraeRequestShape() {
  const { transformToSOLOBody } = await import('../vendor/channel-pack/src/trae.ts')
  const tool = parameters => ({ tools: [{ type: 'function', function: { name: 'read', parameters } }] })
  const params = value => transformToSOLOBody(tool(value)).tools?.[0]?.function?.parameters
  assert.equal(params({ type: 'object', properties: {} }), '{"type":"object","properties":{}}', 'object 序列化')
  assert.equal(transformToSOLOBody({ ...tool([]), tool_choice: 'required' }).tool_choice, undefined)
  assert.equal(transformToSOLOBody({ tools: [{ function: null }] }).tools, undefined)
  const mixed = [...tool([]).tools, { type: 'function', function: { name: 'write', parameters: {} } }]
  assert.equal(transformToSOLOBody({ tools: mixed, tool_choice: 'read' }).tool_choice, undefined)
  assert.equal(transformToSOLOBody({ tools: mixed, tool_choice: 'write' }).tool_choice, 'write')
  assert.equal(params(5), '5', '标量数字必须序列化，不能原样发')
  assert.equal(params(true), 'true', '标量布尔必须序列化')
  assert.equal(params('{"a":1}'), '{"a":1}', '已是字符串则不动')
  assert.equal(params(null), null, 'null 保持（Go 零值可接受）')
  assert.equal(params(undefined), undefined, '缺省保持')
  assert.equal(transformToSOLOBody(tool([{ type: 'object' }])).tools, undefined, '数组 schema 丢弃工具，而不是发出去')
  assert.equal(transformToSOLOBody({ tools: 'not-an-array' }).tools, undefined, '非数组 tools 删除')
  assert.equal(transformToSOLOBody({ tools: [{ type: 'function' }, { type: 'function', function: { name: 'x', parameters: {} } }] }).tools.length, 1, '无 function 的工具丢弃')
  // content 不变量：数组 of blocks，字符串块显式成 {type:'text'}
  const content = transformToSOLOBody({ messages: [
    { role: 'user', content: 'hi' },
    { role: 'user', content: ['hi', { type: 'text', text: 'there' }] },
    { role: 'user', content: { type: 'text', text: 'obj' } },
  ] }).messages.map(m => m.content)
  assert.deepEqual(content[0], [{ type: 'text', text: 'hi' }])
  assert.deepEqual(content[1], [{ type: 'text', text: 'hi' }, { type: 'text', text: 'there' }])
  assert.deepEqual(content[2], [{ type: 'text', text: 'obj' }])
  console.log('ok  #1296 trae: parameters 标量也序列化、数组 schema 丢工具、非数组 tools 删除、content 恒为块数组')
}

/**
 * #1460：TRAE 目录/签到/对话请求对照官方 TRAE CN 1.107.1 / appVersion 3.4.38。
 *
 * 同机抓包的关键事实：目录发 11 个 function 到 api5-normal、`access_type: 1`、
 * 不带 `show_custom_model`；签到 status 带 29 个 Market/VSCode/设备/TTNet 头与
 * `req_source: 1`；版本身份统一为 3.4.38 / 20261124，UA 为 TraeClient/TTNet。
 *
 * 这些断言在「把实现改回旧头集 / 22 个 function / access_type 0 /
 * show_custom_model / req_source 2」时立刻失败。
 */
async function verifyTraeHeaderAlignment() {
  const trae = await import('../vendor/channel-pack/src/trae.ts')
  const { TRAE, TRAE_CATALOG_HOST } = await import('../vendor/channel-pack/src/trae-product.ts')
  const credential = {
    access_token: 'fixture-token', refresh_token: 'fixture-refresh', uid: '7300000000000000001',
    machine_id: 'a'.repeat(64), device_id: '0'.repeat(32),
  }

  // ── 目录：官方 host / 11 个 function / access_type 1 / 无 show_custom_model ──
  assert.equal(TRAE.catalogHost, TRAE_CATALOG_HOST, '目录默认发往 3.4.38 抓包的 api5-normal')
  assert.equal(TRAE.agentHost, 'https://trae-api-cn.mchost.guru', '旧域名保留为对话/回退入口')
  assert.deepEqual(trae.TRAE_CATALOG_FUNCTIONS, [
    'personal_assistant', 'assistant', 'solo_agent', 'solo_agent_lite',
    'solo_coder', 'solo_agent_remote', 'solo_work_lite', 'solo_work_remote',
    'solo_design_lite', 'solo_design_remote', 'builder',
  ], '目录 functions 必须是 3.4.38 抓包的 11 个且顺序一致')
  assert.equal(trae.TRAE_CATALOG_ACCESS_TYPE, 1, '官方目录 access_type 为 1')
  const catalogBody = trae.traeCatalogRequestBody()
  assert.deepEqual(catalogBody, {
    functions: trae.TRAE_CATALOG_FUNCTIONS,
    agent_type: '',
    current_config_info: { config_name: '', is_custom_model: false },
    mode_type: 0,
    access_type: 1,
    ab_force_vids: '',
    ab_autotest_advanced_mode: 0,
  }, '目录请求体必须与 3.4.38 抓包逐字段一致')
  assert.equal('show_custom_model' in catalogBody, false, '3.4.38 目录请求没有 show_custom_model')
  assert.equal(
    JSON.stringify(catalogBody),
    '{"functions":["personal_assistant","assistant","solo_agent","solo_agent_lite","solo_coder","solo_agent_remote","solo_work_lite","solo_work_remote","solo_design_lite","solo_design_remote","builder"],"agent_type":"","current_config_info":{"config_name":"","is_custom_model":false},"mode_type":0,"access_type":1,"ab_force_vids":"","ab_autotest_advanced_mode":0}',
    '目录请求的线上字节必须与抓包同序同值',
  )
  assert.deepEqual(trae.traeCatalogHosts(TRAE), [TRAE_CATALOG_HOST, TRAE.agentHost],
    '目录域名候选：api5-normal 优先，旧域名只作回退')

  // ── 签到：官方 29 个头 + Market/VSCode + TTNet ────────────────────────
  const expectedCheckinKeys = [
    'Accept-Encoding', 'Accept-Language', 'App-Version', 'Authorization',
    'Content-Type', 'Package-Type', 'Sec-Fetch-Dest', 'Sec-Fetch-Mode',
    'Sec-Fetch-Site', 'User-Agent', 'Vscode-Sessionid', 'X-App-Version',
    'X-Device-Brand', 'X-Device-Cpu', 'X-Device-Id', 'X-Device-Type',
    'X-Helios', 'X-Lgw-Req-Sdk-Type', 'X-Lscbd-Aid', 'X-Lscbd-Platform',
    'X-Machine-Id', 'X-Market-Client-Id', 'X-Market-User-Id', 'X-Medusa',
    'X-Neptune', 'X-OS-Version', 'X-Request-Id', 'X-Tt-Trace-Id',
    'X-User-Region',
  ].sort()
  for (const uid of [credential.uid, '', '7300000000000000002']) {
    const headers = trae.traeCheckinHeaders(credential, TRAE, uid)
    assert.deepEqual(Object.keys(headers).sort(), expectedCheckinKeys, '签到头必须是 3.4.38 抓包的那 29 个（少了/多了都会红）')
  }
  const checkinHeaders = trae.traeCheckinHeaders(credential, TRAE, credential.uid)
  assert.equal(checkinHeaders.Authorization, 'Cloud-IDE-JWT fixture-token', 'Authorization 仍是 Cloud-IDE-JWT 形式')
  assert.match(checkinHeaders['X-Device-Id'], /^\d{15}$/, 'X-Device-Id 仍是 15 位派生数字')
  assert.match(checkinHeaders['X-Machine-Id'], /^[0-9a-f]{64}$/, 'X-Machine-Id 是稳定 64 hex')
  assert.equal(checkinHeaders['X-Machine-Id'], trae.traeChatMachineId(credential), '签到与对话共用同一机器码')
  assert.match(checkinHeaders['Vscode-Sessionid'], /^[0-9a-f]{64}$/, 'vscode-sessionid 是 64 hex')
  assert.notEqual(trae.traeCheckinHeaders(credential, TRAE, '7300000000000000002')['Vscode-Sessionid'],
    checkinHeaders['Vscode-Sessionid'], 'vscode-sessionid 按账号隔离')
  assert.equal(checkinHeaders['X-Market-Client-Id'], 'VSCode 1.107.1', 'x-market-client-id 用官方 VSCode 版本')
  assert.match(checkinHeaders['X-Market-User-Id'], /^[0-9a-f-]{36}$/, 'x-market-user-id 是稳定 UUID 形态')
  assert.equal(checkinHeaders['X-Market-User-Id'], trae.traeMarketUserId(credential.uid), 'x-market-user-id 按账号稳定派生')
  assert.equal(checkinHeaders['Accept-Language'], 'zh-CN', 'accept-language 为 zh-CN')
  assert.equal(checkinHeaders['User-Agent'], 'VSCode 1.107.1 (Trae CN)', '签到 UA 用官方 VSCode 形态')
  assert.equal(checkinHeaders['X-App-Version'], '3.4.38', '签到 x-app-version 为 3.4.38')
  assert.equal(checkinHeaders['App-Version'], '3.4.38', '签到 app-version 为 3.4.38')
  assert.equal(checkinHeaders['Package-Type'], 'stable_cn', '签到 package-type 为 stable_cn')
  assert.equal(checkinHeaders['X-User-Region'], 'CN', '签到 x-user-region 为 CN')
  assert.match(checkinHeaders['X-Request-Id'], /^[0-9a-f-]{36}$/, '签到 x-request-id 是裸 uuid（无 req_ 前缀）')
  assert.equal(checkinHeaders['X-Lgw-Req-Sdk-Type'], '3', '签到 x-lgw-req-sdk-type 为 3')
  assert.equal(checkinHeaders['X-Lscbd-Aid'], '787976', '签到 x-lscbd-aid 为 787976')
  assert.equal(checkinHeaders['X-Lscbd-Platform'], 'windows', '签到 x-lscbd-platform 为 windows')
  assert.equal(checkinHeaders['X-Device-Brand'], TRAE.deviceBrand, 'x-device-brand 取产品设备品牌')
  assert.equal(checkinHeaders['X-Device-Cpu'], TRAE.deviceCpu, 'x-device-cpu 取产品 CPU')
  assert.equal(checkinHeaders['X-Device-Type'], TRAE.deviceType, 'x-device-type 取产品设备类型')
  assert.equal(checkinHeaders['X-OS-Version'], TRAE.osVersion, 'x-os-version 取产品系统版本')
  for (const trace of ['X-Tt-Trace-Id', 'X-Helios', 'X-Medusa', 'X-Neptune']) {
    assert.ok(checkinHeaders[trace]?.length > 0, `签到带 TTNet 头 ${trace}`)
  }
  assert.equal(checkinHeaders['X-Cloudide-Token'], undefined, '签到仍不发第三份 token')
  assert.equal(checkinHeaders['X-Uid'], undefined, '签到仍不发 X-Uid')

  // ── chat / 目录：3.4.38 身份 + TTNet + req_ request id ─────────────────
  for (const stream of [true, false]) {
    const headers = trae.traeSOLOHeaders(credential, TRAE, stream)
    assert.equal(headers['X-Cloudide-Token'], undefined, 'chat 不再发客户端没有的 X-Cloudide-Token')
    assert.equal(headers['X-Uid'], undefined, 'chat 不再发客户端没有的 X-Uid')
    assert.equal(headers['User-Agent'], 'TraeClient/TTNet', '目录/对话 UA 是 TraeClient/TTNet')
    assert.equal(headers['X-App-Version'], '3.4.38', 'chat x-app-version 为 3.4.38（不再是 default）')
    assert.equal(headers['App-Version'], '3.4.38', 'chat app-version 为 3.4.38')
    assert.equal(headers['X-Ide-Version'], '3.4.38', 'chat x-ide-version 为 3.4.38')
    assert.equal(headers['X-Device-Cpu'], TRAE.deviceCpu, 'chat 带 X-Device-Cpu')
    assert.equal(headers['X-Plugin-Channel'], 'icube-ai', 'chat 保留 X-Plugin-Channel')
    assert.equal(headers['X-User-Region'], 'CN', 'chat 带 X-User-Region')
    assert.match(headers['X-Request-ID'], /^req_[0-9a-f-]{36}$/, '目录/chat 的 X-Request-ID 是 req_<uuid>')
    assert.equal(headers['X-Device-Type'], TRAE.deviceType, 'chat 设备类型取产品字段')
    assert.equal(headers['X-Ide-Version-Code'], '20261124', 'X-Ide-Version-Code 为 20261124')
    assert.equal(headers['X-App-Version-Code'], '20261124', 'X-App-Version-Code 为 20261124')
    assert.equal(headers['Package-Type'], 'stable_cn', 'chat package-type 为 stable_cn')
    assert.equal(headers['X-Bridge-Transport'], 'aha', 'chat x-bridge-transport 为 aha')
    assert.equal(headers['X-Harness'], '1', 'chat x-harness 为 1')
    assert.equal(headers['X-Agent-Host-Type'], '0', 'chat x-agent-host-type 为 0')
    assert.equal(headers['X-Lgw-Req-Sdk-Type'], '3', 'chat x-lgw-req-sdk-type 为 3')
    assert.equal(headers['X-Lscbd-Aid'], '787976', 'chat x-lscbd-aid 为 787976')
    assert.equal(headers['X-Lscbd-Platform'], 'windows', 'chat x-lscbd-platform 为 windows')
    assert.match(headers['Accept-Encoding'], /gzip/, 'chat 带 accept-encoding')
    assert.match(headers.Referer, /batch_get_detail_param|trae\.cn/, 'chat 带 referer')
    for (const trace of ['X-Tt-Trace-Id', 'Traceparent', 'X-Custom-Trace-Id', 'X-Flow-Traceparent', 'X-Helios', 'X-Medusa', 'X-Neptune']) {
      assert.ok(headers[trace]?.length > 0, `chat 带 TTNet 追踪头 ${trace}`)
    }
    for (const fetchHeader of ['Sec-Fetch-Dest', 'Sec-Fetch-Mode', 'Sec-Fetch-Site']) {
      assert.ok(headers[fetchHeader]?.length > 0, `chat 带 ${fetchHeader}`)
    }
  }
  const catalogHeaders = trae.traeSOLOHeaders(credential, TRAE, false, 0, trae.TRAE_CATALOG_REFERER)
  assert.equal(catalogHeaders.Referer, 'https://trae-api-cn.mchost.guru/api/ide/v1/batch_get_detail_param',
    '目录 referer 用抓包值')

  // ── req_source：官方 3.4.38 取 1，status/claim 都带 ──────────────────
  assert.equal(trae.TRAE_REQ_SOURCE, 1, '官方 3.4.38 的 req_source 取 1')
  const { claimTraeDailyCheckin, fetchTraeCheckinStatus, fetchTraeCreditBalance } = await import('../vendor/channel-pack/src/trae-credits.ts')
  const seen = []
  const fetcher = async (url, init) => {
    seen.push({ url: String(url), body: init?.body, headers: init?.headers })
    return new Response(JSON.stringify({ code: 0, checked_in: false, credits: 0, enable: true }), { status: 200 })
  }
  await fetchTraeCheckinStatus(credential, TRAE, fetcher)
  assert.equal(seen.length, 1, 'status 只发一次请求')
  assert.equal(seen[0].url, 'https://api.trae.cn/trae/api/v2/ug/checkin_credits/status', 'status 发往官方 api.trae.cn')
  assert.equal(seen[0].body, JSON.stringify({ req_source: 1 }), 'status body 带 req_source: 1')
  assert.equal(seen[0].headers['X-Device-Id'], checkinHeaders['X-Device-Id'], 'status 实际发出的设备号与头构造函数一致')
  const usageSeen = []
  await fetchTraeCreditBalance(credential, TRAE, async (url, init) => {
    usageSeen.push({ url: String(url), body: init?.body })
    return Response.json({ user_entitlement_pack_list: [] })
  })
  assert.equal(usageSeen[0].url, 'https://api.trae.cn/trae/api/v2/pay/ide_user_ent_usage', 'usage 发往官方 api.trae.cn')
  assert.equal(usageSeen[0].body, JSON.stringify({ require_usage: true, req_source: 1 }), 'usage body 是 require_usage:true + req_source:1')
  const claimSeen = []
  await claimTraeDailyCheckin(credential, TRAE, async (url, init) => {
    claimSeen.push({ url: String(url), body: init?.body })
    return Response.json({ code: 0 }, { status: 400 })
  })
  assert.equal(claimSeen[0].url, 'https://api.trae.cn/trae/api/v2/ug/checkin_credits/claim', 'claim 发往官方 api.trae.cn')
  assert.equal(claimSeen[0].body, JSON.stringify({ req_source: 1 }), 'claim body 带 req_source: 1')
  console.log('ok  #1460 trae: 目录 host/11 functions/access_type 1、签到 29 头与 req_source 1、chat 3.4.38 身份与 TTNet 头')
}

/**
 * #1460：目录域名可配置，且只在网络异常/5xx 时回退旧域名。
 *
 * 新域名 `api5-normal` 是 3.4.38 抓包值；旧 `trae-api-cn` 保留为回退，
 * 避免新域名在部分网络不可达时让既有用户完全没有目录。4xx（凭据失效）
 * 不得回退，否则会把真实登录问题掩盖成一次成功。
 */
async function verifyTraeCatalogHostFallback() {
  const { TraeAuth } = await import('../vendor/channel-pack/src/trae-auth.ts')
  const trae = await import('../vendor/channel-pack/src/trae.ts')
  const { TRAE, TRAE_CATALOG_HOST } = await import('../vendor/channel-pack/src/trae-product.ts')
  const credential = {
    access_token: 'fixture-token', refresh_token: '', uid: '7300000000000000001',
    machine_id: 'a'.repeat(64), device_id: '0'.repeat(32),
  }
  const requests = []
  let primaryStatus = 503
  const makeAuth = () => new TraeAuth({
    provide() {},
    logger: { warn() {} },
    credentials: { resolve: async () => ({ value: JSON.stringify(credential) }) },
  }, {
    product: { ...TRAE, catalogHost: TRAE_CATALOG_HOST },
    fetcher: async (url, init) => {
      requests.push({ url: String(url), body: init?.body, headers: new Headers(init?.headers) })
      if (String(url).startsWith(TRAE_CATALOG_HOST)) {
        if (primaryStatus === 0) throw new Error('fixture network down')
        return new Response('fixture edge failure', { status: primaryStatus })
      }
      return Response.json({ function_configs: [{ function: 'solo_agent', config_info_list: [{
        config_name: 'glm-5', config_switch: true, usage: 'chat_completion',
        context_window_tokens: { dev: 200_000 },
        display_config: { display_name: 'GLM-5', is_custom_model: false, max_mode: false },
      }] }] })
    },
  })
  const auth = makeAuth()
  try {
    const models = await auth.fetchModels()
    assert.deepEqual(models.map(row => row.id), ['glm-5'], '5xx 后回退旧域名仍拿到目录')
    assert.deepEqual(requests.map(row => row.url), [
      `${TRAE_CATALOG_HOST}/api/ide/v1/batch_get_detail_param`,
      `${TRAE.agentHost}/api/ide/v1/batch_get_detail_param`,
    ], 'api5-normal 5xx 后只回退一次旧域名')
    const first = requests[0]
    assert.deepEqual(JSON.parse(first.body), trae.traeCatalogRequestBody(), '回退前发出的目录请求体也是官方 3.4.38 形态')
    assert.equal(first.headers.get('x-app-version'), '3.4.38', '目录 x-app-version 为 3.4.38')
    assert.equal(first.headers.get('user-agent'), 'TraeClient/TTNet', '目录 UA 为 TraeClient/TTNet')
    assert.match(first.headers.get('x-request-id'), /^req_[0-9a-f-]{36}$/, '目录 X-Request-ID 是 req_<uuid>')

    requests.length = 0
    primaryStatus = 0
    const networkAuth = makeAuth()
    try {
      assert.deepEqual((await networkAuth.fetchModels()).map(row => row.id), ['glm-5'], '网络异常后回退旧域名')
      assert.equal(requests.length, 2, '网络异常只回退一次')
    } finally { networkAuth.stop() }

    requests.length = 0
    primaryStatus = 401
    const denied = makeAuth()
    try {
      assert.deepEqual(await denied.fetchModels(), [], '4xx 不返回目录')
      assert.equal(requests.length, 1, '4xx（凭据失效）不换域名掩盖真实原因')
    } finally { denied.stop() }
  } finally { auth.stop() }
  console.log('ok  #1460 trae: 目录优先 api5-normal，网络/5xx 回退 trae-api-cn 一次，4xx 不回退')
}

/**
 * #1458：HTTP 444 是上游边缘节点拒绝，不是登录失效。
 *
 * 预检必须返回明确失败（而不是让领取在“状态未知”时继续发一次请求），
 * 冷却有限且不触发自动重试/换号。错误文案要让用户知道这是边缘/风控层，
 * 而不是笼统的“签到请求未成功”。
 */
async function verifyTraeEdgeBlocked() {
  const {
    TRAE_EDGE_BLOCKED_COOLDOWN_SECS, claimTraeDailyCheckin,
    classifyTraeCheckinError, precheckTraeCheckin,
  } = await import('../vendor/channel-pack/src/trae-credits.ts')
  const {
    classifyTraeError, recordsTraeRateLimit, shouldRotateTraeAccount,
  } = await import('../vendor/channel-pack/src/trae-errors.ts')
  const { TRAE } = await import('../vendor/channel-pack/src/trae-product.ts')
  const credential = {
    access_token: 'fixture-token', refresh_token: '', uid: '7300000000000000001',
    machine_id: 'a'.repeat(64), device_id: '0'.repeat(32),
  }

  assert.deepEqual(classifyTraeCheckinError(444, undefined, ''), { type: 'EdgeBlocked', cooldownSecs: 300 },
    '签到 444 必须单独分类为 EdgeBlocked，冷却 300 秒')
  assert.equal(TRAE_EDGE_BLOCKED_COOLDOWN_SECS, 300, '边缘拒绝的冷却是有界值')
  assert.equal(classifyTraeError(444, ''), 'edge-blocked', '共享错误分类也识别 444')
  assert.equal(classifyTraeError(200, 'HTTP 444'), 'edge-blocked', '流内 HTTP 444 文案同样识别')
  assert.equal(shouldRotateTraeAccount('edge-blocked'), false, '边缘拒绝不换号（换号不能改变出口判定）')
  assert.equal(recordsTraeRateLimit('edge-blocked'), false, '边缘拒绝不写模型限流标记')

  let precheckCalls = 0
  const precheck = await precheckTraeCheckin(credential, TRAE, async () => {
    precheckCalls += 1
    return new Response('', { status: 444 })
  })
  assert.equal(precheckCalls, 1, '预检 444 不自动重试')
  assert.equal(precheck.kind, 'failed')
  assert.equal(precheck.errorType, 'EdgeBlocked')
  assert.equal(precheck.cooldownSecs, 300)
  assert.match(precheck.message, /上游边缘节点拒绝/, '文案明确说明是边缘节点拒绝')
  assert.match(precheck.message, /不是登录失效/, '文案不能误报成登录失效')
  assert.match(precheck.message, /HTTP 444/, '文案保留 HTTP 444 事实')
  assert.doesNotMatch(precheck.message, /签到认证被拒/, '444 不能复用签到认证被拒文案')

  let claimCalls = 0
  const claim = await claimTraeDailyCheckin(credential, TRAE, async () => {
    claimCalls += 1
    return new Response('', { status: 444 })
  })
  assert.equal(claimCalls, 1, '领取 444 只发一次请求，不自动重试')
  assert.equal(claim.kind, 'failed')
  assert.equal(claim.errorType, 'EdgeBlocked')
  assert.equal(claim.cooldownSecs, 300)
  assert.match(claim.message, /不是登录失效/)
  console.log('ok  #1458 trae: HTTP 444 分类为 EdgeBlocked、300 秒有界冷却、预检返回明确失败且不自动重试')
}

/**
 * TRAE 的**模型名**必须是上游 `config_name`，不能是 `display_name`。
 *
 * 两个缺陷会互相掩盖，所以这里把两者一起钉住：
 *
 * 1. **版本码选名册** —— 上游按 `X-Ide-Version-Code` 的数值返回不同的模型
 *    名册。`20260811` → 118 个唯一 `config_name`；`20261124` → 126 个，多出
 *    `deepseek-v4.1-flash-350K/400K/450K/500K`、`Kuka-T`、`glm-5.3_advisor`、
 *    `search_agent_dpsk_v4.1_flash`、`seed-code-20b-1210`，且旧值独有的是
 *    **严格子集**（升级安全）。
 *
 * 2. **兜底表的 id 会当 `config_name` 发出去** —— 上游名册里
 *    `deepseek-v4.1-flash` 的 `display_name` 是 `DeepSeek-V4.1-Flash`，但
 *    `config_name` 才是前者。写成显示名时上游回答
 *    `4001 config item is empty for config opt: {..., "ConfigName":
 *    "DeepSeek-V4.1-Flash", ...}` —— 看着像「模型不被支持」，实际是「名字写错」。
 *
 * 失败链：目录请求非 2xx → `fetchModels()` 返回 undefined → 适配器回退
 * 静态兜底表 → 兜底表的 id 又是显示名 → 表现为「模型不可用」而不是
 * 「目录拉取失败」，排查方向被完全带偏。
 */
async function verifyTraeModelConfigNames() {
  const { TRAE } = await import('../vendor/channel-pack/src/trae-product.ts')

  // ── 版本码：必须是上游给全量名册的那个 ──────────────────────────────────
  assert.equal(
    TRAE.ideVersionCode,
    '20261124',
    '版本码必须是 20261124：上游按它选名册，20260811 会少 8 个 config（含 deepseek-v4.1-flash-350K/400K/450K/500K、Kuka-T、glm-5.3_advisor）',
  )

  // ── 兜底表的 id 必须是上游 config_name ─────────────────────────────────
  const fallbackIds = new Set(TRAE.fallbackModels.map(model => model.id))

  // 这些 id 曾经是**显示名**，上游名册里没有 → 4001 config item is empty。
  for (const displayName of ['DeepSeek-V4.1-Flash', 'DeepSeek-V4.1-Flash-1017', 'kimi-k3.1-highspeed']) {
    assert.equal(
      fallbackIds.has(displayName),
      false,
      `兜底表不得再含显示名 ${displayName}：它是 display_name，不是上游 config_name，发出去会得到 4001 config item is empty`,
    )
  }
  // 上游已下架的 config 留着只会让「测试」命中一个必然失败的模型。
  assert.equal(fallbackIds.has('step-5'), false, '上游已下架 step-5（只剩 step-5-preview），兜底表不应再列它')

  // 修正后的 id 必须真的在上游名册里（2026-12-22 实测的 solo_agent 名册）。
  for (const id of ['deepseek-v4.1-flash-1214', 'deepseek-v4.1-flash', 'kimi-k3.1-pro-highspeed']) {
    assert.equal(fallbackIds.has(id), true, `兜底表应含上游真 config_name ${id}`)
  }

  // 显示名保持不变 —— 模型卡上看到的名字不该因为修了 id 而改变。
  const byId = new Map(TRAE.fallbackModels.map(model => [model.id, model]))
  assert.equal(byId.get('deepseek-v4.1-flash-1214').name, 'DeepSeek-V4.1-Flash-1214', '1214 的显示名不变')
  assert.equal(byId.get('deepseek-v4.1-flash').name, 'DeepSeek-V4.1-Flash', 'flash 的显示名不变')
  assert.equal(byId.get('kimi-k3.1-pro-highspeed').name, 'Kimi-K3.1-Highspeed', 'Kimi 显示名不变')

  // ── 请求头：同一个头名不能同时用大小写两种拼写 ──────────────────────────
  // 两种都发会让上游对**整个目录请求**回答 HTTP 400 + 空 body，插件读成
  // 「远端目录是空的」并静默回退兜底表 —— 于是上面的错误 id 被真正用上。
  const { traeSOLOHeaders } = await import('../vendor/channel-pack/src/trae.ts')
  const credential = {
    access_token: 'fixture-token', refresh_token: 'fixture-refresh', uid: '7300000000000000001',
    machine_id: 'a'.repeat(64), device_id: '0'.repeat(32),
  }
  const headers = traeSOLOHeaders(credential, TRAE, false)
  const seen = new Map()
  for (const key of Object.keys(headers)) {
    const lowered = key.toLowerCase()
    assert.equal(
      seen.has(lowered),
      false,
      `请求头 ${key} 与 ${seen.get(lowered)} 是同一个头名的两种拼写：上游会对整个目录请求回 HTTP 400 + 空 body，插件于是静默回退兜底表`,
    )
    seen.set(lowered, key)
  }
  assert.equal(headers['X-Ide-Version-Code'], '20261124', '目录请求带的版本码就是选名册的那个')

  console.log('ok  trae: 版本码 20261124 选全量名册、兜底表 id 用上游 config_name 而非 display_name、请求头不重复大小写拼写')
}

async function verifySourceRegressions({ ctx, adapters, call, creds }) {
  const { verifyLegacyQueueAdmission } = await import('./channel-queue-admission-test.mjs')
  await verifyLegacyQueueAdmission()
  const { verifyChannelQueueRotation } = await import('./channel-queue-rotation-test.mjs')
  await verifyChannelQueueRotation()
  const { verifyChannelPrFixes } = await import('./channel-pr-fixes-test.mjs')
  await verifyChannelPrFixes()
  const { verifyRateLimitSpread } = await import('./rate-limit-spread-test.mjs')
  await verifyRateLimitSpread()
  await verifyLoopResumeEvents()
  await verifyGatewayToolCallFrames()
  await verifyLobsteraiSuspendedAccount()
  await verifyLobsteraiClaimFailureDetail()
  await verifyTraeChatDeviceId()
  await verifyTraeHeaderAlignment()
  await verifyTraeCatalogHostFallback()
  await verifyTraeEdgeBlocked()
  await verifyTraeModelConfigNames()
  await verifyTraeRequestShape()

  // ── #681：探测分派表、候选链与耗时回传 ─────────────────────────────────
  //
  // 三处缺陷，各自独立：
  // 1. `probeWithAdapter` 没有 loomy 分支 → 「测试」必然抛
  //    `Unsupported probe adapter: loomy`；
  // 2. `account.test` 只测目录第一个模型 → TRAE 的 `doubao-for-auto`（自动路由
  //    占位模型，回 3003）把好好的账号报成不可用；
  // 3. 服务端从不返回 `ms`，客户端却一直在读它。
  {
    const probe = await import('../vendor/channel-pack/src/account-probe.ts')
    const sse = (...frames) => new Response(frames.map(row => `data: ${JSON.stringify(row)}\n\n`).join('') + 'data: [DONE]\n\n')

    // 候选链的挑选规则：显式指定只测它；否则「已有标记 → 目录顺序」去重截断。
    assert.deepEqual(
      probe.pickTestModels({ provider: 'trae', modelRateLimits: { b: 1, a: 2 } }, ['a', 'c', 'd', 'e', 'f']),
      ['b', 'a', 'c', 'd'],
      'marked models come first, then catalog order, deduped and capped',
    )
    assert.deepEqual(probe.pickTestModels({ provider: 'trae' }, ['a', 'b'], 'only'), ['only'], 'an explicit model is tested alone')
    assert.deepEqual(probe.pickTestModels({ provider: 'trae' }, []), [], 'no candidates stays empty rather than guessing')

    // 候选链的执行：第一个成功即停，失败的留在 `tried` 里。
    const chainEntry = { id: 'chain', provider: 'trae', credentialRef: 'CHAIN', enabled: true, createdAt: 1 }
    const attempted = []
    const chained = await probe.testAccountCandidates({ findAccount: () => chainEntry }, 'chain', ['m0', 'm1', 'm2'], {
      timeoutMs: 1000,
      probe: async (_entry, modelId) => {
        attempted.push(modelId)
        return modelId === 'm0' ? { modelId, ok: false, message: '无法确认：3003 model service is unavailable' } : { modelId, ok: true }
      },
    })
    assert.deepEqual(attempted, ['m0', 'm1'], 'the chain stops at the first model that answers')
    assert.equal(chained.ok, true)
    assert.equal(chained.modelId, 'm1')
    assert.deepEqual(chained.tried.map(row => [row.modelId, row.ok]), [['m0', false], ['m1', true]])
    assert.equal(typeof chained.ms, 'number', 'the latency the client renders is actually reported')

    // loomy 走真实 RPC：没有分支时这里拿到的是 `ok: false` +
    // `无法确认：Unsupported probe adapter: loomy`。
    const loomyId = 'probe-loomy-fixture', loomyRef = 'PROBE_LOOMY_FIXTURE'
    creds.set(loomyRef, { value: JSON.stringify({ access_token: 'probe-token', userid: '123456789012345678', phone: '13800138000' }) })
    await ctx.accountPool.addAccount({ id: loomyId, provider: 'loomy', nickname: 'Probe fixture', credentialRef: loomyRef, enabled: true, refreshable: false, createdAt: 1 })
    const savedAudit = auditFetch
    try {
      auditFetch = async input => {
        const url = String(input)
        if (url.endsWith('/chat/completions')) return sse({ choices: [{ delta: { content: '收到' }, finish_reason: 'stop' }] })
        throw new Error(`unexpected offline request: ${url}`)
      }
      const result = await call('account.test', { accountId: loomyId, modelId: 'deepseek-v4-flash-0731' })
      assert.equal(result.ok, true, 'account.test itself succeeds')
      assert.equal(result.value.ok, true, `loomy probe must reach the adapter: ${result.value.message ?? ''}`)
      assert.equal(result.value.modelId, 'deepseek-v4-flash-0731')
      assert.equal(typeof result.value.ms, 'number', 'and reports how long it took')
    } finally {
      auditFetch = savedAudit
      await ctx.accountPool.removeAccount(loomyId)
      creds.delete(loomyRef)
    }
    console.log('ok  #681 probe: loomy has an adapter, the chain skips dead models, latency is reported')
  }

  // ── #1159：探测分派表漏掉 minimax / raccoon ─────────────────────────────
  //
  // 两者都会写 `modelRateLimits`（grep 'updateModelRateLimit(' 可证），落 else 时
  // 「测试」必然抛 `Unsupported probe adapter: <provider>`，「重测」也永远清不掉
  // 标记。这是 #681 注释里记录的同型第 5 次。
  {
    const probe = await import('../vendor/channel-pack/src/account-probe.ts')
    // Minimax speaks the Anthropic Messages wire, Raccoon the OpenAI chat one;
    // each needs one well-formed content block to count as an answer.
    const probeSse = (provider, text) => new Response(provider === 'minimax'
      ? [
        { type: 'message_start', message: { id: 'm', type: 'message', role: 'assistant', content: [], model: 'fixture', stop_reason: null } },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 1, output_tokens: 1 } },
        { type: 'message_stop' },
      ].map(row => `event: ${row.type}\ndata: ${JSON.stringify(row)}\n\n`).join('')
      : `data: ${JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`)
    for (const [provider, modelId] of [['minimax', 'fixture-minimax-model'], ['raccoon', 'fixture-raccoon-model']]) {
      const id = `probe-${provider}-fixture`, ref = `PROBE_${provider.toUpperCase()}_FIXTURE`
      creds.set(ref, { value: JSON.stringify({ access_token: 'probe-token', refresh_token: 'probe-refresh' }) })
      await ctx.accountPool.addAccount({ id, provider, nickname: 'Probe fixture', credentialRef: ref, enabled: true, refreshable: false, createdAt: 1 })
      const savedAudit = auditFetch
      let reached = 0
      try {
        auditFetch = async () => { reached++; return probeSse(provider, '收到') }
        const result = await probe.testAccount(ctx.accountPool, id, modelId, { timeoutMs: 1000 })
        assert.equal(result.ok, true, `${provider} probe must reach its adapter: ${result.message ?? ''}`)
        assert.equal(reached, 1, `${provider} sent exactly one probe request`)
        assert.equal(/Unsupported probe adapter/.test(result.message ?? ''), false, `${provider} has an adapter branch`)
      } finally {
        auditFetch = savedAudit
        await ctx.accountPool.removeAccount(id)
        creds.delete(ref)
      }
    }
    console.log('ok  #1159 probe: minimax and raccoon reach their adapters instead of falling through to Unsupported')
  }
  // 目录 `efforts` 的键序不是强度序（`dfmodel` 实测是 high/max/low），
  // 官方客户端还会按强度稳定排序；这条回归保证下发给 DSH 的档位序也是强度序。
  {
    const { verifyQoderEffortOrder } = await import('./qoder-effort-order-test.mjs')
    const { qoderEffortsFor, sortEffortsByStrength } = await import('../vendor/channel-pack/src/qoder-adapter.ts')
    verifyQoderEffortOrder(qoderEffortsFor, sortEffortsByStrength)
    console.log('ok  qoder effort order: 档位按强度序下发（关闭思考在最左、max 在最右），未登记 id 排末尾且保持原序')
  }
  {
    const { QoderAdapter } = await import('../vendor/channel-pack/src/qoder-adapter.ts')
    const { QoderEncryptedInfer } = await import('../vendor/channel-pack/src/qoder-wasm.ts')
    const { QODER_CN } = await import('../vendor/channel-pack/src/qoder-product.ts')
    // Exercise ownership after WASM has returned a result, including a failed read.
    const released = []
    const readError = new Error('fixture header read failed')
    const resultPointer = 42
    const glue = {
      withStrings: () => resultPointer,
      exports: {
        requestresult_headers: () => { throw readError },
        __wbg_requestresult_free: ptr => released.push(ptr),
      },
    }
    const metadata = { client_type: 'test', business_product: 'test', business_type: 'test', scene: 'test' }
    const ask = { modelKey: 'fixture', userText: 'offline' }
    const failingClient = new QoderEncryptedInfer(glue, 1, metadata, 'localhost')
    assert.throws(() => failingClient.prepareInfer(ask), error => error === readError)
    assert.deepEqual(released, [resultPointer])

    const offlineClient = await QoderEncryptedInfer.create({
      user: { uid: 'fixture', securityOauthToken: 'fixture' }, machineId: 'fixture', metadata, host: 'localhost',
    })
    try {
      for (let round = 0; round < 3; round++) assert.ok(offlineClient.prepareInfer(ask).body.length > 0)
    } finally {
      offlineClient.dispose()
    }
    console.log('ok  qoder WASM results are released on read failure and repeated local requests succeed')
    const originalCreate = QoderEncryptedInfer.create
    const originalEnvTimeout = process.env.DSH_QODER_QUEUE_TIMEOUT_MS
    const credential = token => ({
      access_token: token, security_oauth_token: token, machine_id: `machine-${token}`, uid: `uid-${token}`,
    })
    const queueError = { code: '10605', message: JSON.stringify({ isQueued: true, retryAfterSeconds: 1 }) }
    const envelope = body => `data: ${JSON.stringify({ body: JSON.stringify(body) })}\n\n`
    const queuedSse = () => new Response(envelope(queueError))
    const answerSse = text => new Response(envelope({
      choices: [{ delta: { content: text }, finish_reason: 'stop' }],
    }) + 'data: [DONE]\n\n')
    const collect = async iterable => { const out = []; for await (const item of iterable) out.push(item); return out }
    const qoderOptions = {
      model: 'fixture-qoder-model',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
    }

    // 模拟不同账号的请求签名输入，专注验证重试状态机；不访问 Qoder 或消耗真实额度。
    QoderEncryptedInfer.create = async () => ({ dispose() {}, prepareInfer: () => ({ url: 'fixture:', headers: {}, body: '{}' }) })
    const run = async ({
      kind, candidates = ['b'], responseForAttempt, abortOnSleep = false,
      addCandidateAfterLookup = false, product, queueTimeoutMs, allowRefresh = false,
    }) => {
      const sent = []
      const lookupSets = []
      const marked = []
      const switched = []
      const rotationFailures = []
      const queueStates = []
      const providers = []
      const slept = []
      const refreshed = []
      let defaultCredential = credential('token-a')
      let nowMs = 1_000
      const controller = new AbortController()
      const accounts = candidates.map(id => ({
        entry: { id },
        credential: id === 'broken'
          ? { access_token: `token-${id}`, security_oauth_token: `token-${id}`, machine_id: 'broken-machine' }
          : credential(`token-${id}`),
      }))
      const lateAccount = addCandidateAfterLookup ? {
        entry: { id: 'late-b' }, credential: credential('token-late-b'),
      } : undefined
      const adapter = new QoderAdapter({
        credentialRef: 'FIXTURE',
        resolveCredential: async () => defaultCredential,
        refresh: async accountId => {
          if (!allowRefresh) throw new Error('queue retry must not refresh credentials')
          const id = accountId ?? 'a'
          refreshed.push(id)
          if (id === 'a') defaultCredential = credential('token-a-new')
          else accounts.find(row => row.entry.id === id).credential = credential(`token-${id}-new`)
        },
        currentAccountId: () => 'a',
        queueAccountIdForCredential: async current => current.access_token === 'token-a' ? 'a' : undefined,
        onQueueAccountSwitch: () => switched.push('queue-switch'),
        onQueueRotationFailure: () => rotationFailures.push('no-alternative'),
        onQueueWait: state => queueStates.push(state),
        now: () => nowMs,
        product,
        accountPool: {
          getAvailableAccount: async (provider, _model, excluded) => {
            providers.push(provider)
            lookupSets.push([...excluded].sort())
            const available = accounts.find(row => !excluded.has(row.entry.id))
            if (available) return available
            if (lateAccount && lookupSets.length >= 2 && !excluded.has(lateAccount.entry.id)) return lateAccount
            return null
          },
          updateModelRateLimit: async (...args) => marked.push(args),
          resolveCredentialForAccount: async id => id === 'a' ? defaultCredential : accounts.find(row => row.entry.id === id)?.credential,
        },
        fetchImpl: async () => { throw new Error('overridden sendEncrypted should be used') },
        sleep: async (ms, signal) => {
          slept.push(ms)
          nowMs += ms
          if (abortOnSleep) controller.abort()
        },
      })
      let attempt = 0
      adapter.sendEncrypted = async (_request, _options) => {
        const token = _request.body
        sent.push(token)
        return responseForAttempt(++attempt, token)
      }
      // 把 token 写进测试请求，便于断言每次发送实际使用了哪个账号。
      QoderEncryptedInfer.create = async ({ user }) => ({
        dispose() {},
        prepareInfer: () => ({ url: 'fixture:', headers: {}, body: user.securityOauthToken }),
      })
      let error
      let chunks = []
      const priorTimeout = process.env.DSH_QODER_QUEUE_TIMEOUT_MS
      if (queueTimeoutMs !== undefined) process.env.DSH_QODER_QUEUE_TIMEOUT_MS = queueTimeoutMs
      try { for await (const chunk of adapter.stream({ ...qoderOptions, signal: controller.signal })) chunks.push(chunk) }
      catch (caught) { error = caught }
      finally {
        if (priorTimeout === undefined) delete process.env.DSH_QODER_QUEUE_TIMEOUT_MS
        else process.env.DSH_QODER_QUEUE_TIMEOUT_MS = priorTimeout
      }
      return { sent, lookupSets, providers, marked, switched, rotationFailures, slept, chunks, error, kind, refreshed, queueStates }
    }

    try {
      for (const transport of ['http', 'sse']) {
        for (const useHeader of [false, true]) {
          const delayed = await run({
            kind: `retry-after-${transport}-${useHeader}`, candidates: [],
            responseForAttempt: attempt => {
              if (attempt > 1) return answerSse('waited-60s')
              const body = { code: '10605', message: JSON.stringify({ isQueued: true, ...(useHeader ? {} : { retryAfterSeconds: 60 }) }) }
              return new Response(transport === 'http' ? JSON.stringify(body) : envelope(body), {
                status: transport === 'http' ? 403 : 200,
                headers: useHeader ? { 'retry-after': '60' } : {},
              })
            },
          })
          assert.equal(delayed.error, undefined)
          assert.deepEqual(delayed.slept, [60_000])
          assert.equal(delayed.queueStates[0].retryAfterMs, 60_000)
          assert.equal(delayed.sent.length, 2)
          assert.deepEqual(delayed.marked, [])
        }
      }
      for (const product of [undefined, QODER_CN]) {
        for (const expiredB of [false, true]) {
          const creds = new Map(['a', 'b'].map(id => [id, {
            ...credential(`token-${id}`), ...(expiredB && id === 'b' ? { expire_time: 1 } : {}),
          }]))
          let sharedId
          let sharedReads = 0
          const bSelected = Promise.withResolvers(), sent = [], refreshed = []
          const adapter = new QoderAdapter({
            credentialRef: 'FIXTURE', product,
            resolveCredential: async model => {
              const id = model.endsWith('-a') ? 'a' : 'b'
              sharedId = id
              if (id === 'a') await bSelected.promise
              else bSelected.resolve()
              return creds.get(id)
            },
            currentAccountId: () => { sharedReads++; return sharedId },
            queueAccountIdForCredential: async value => value.access_token.startsWith('token-a') ? 'a' : 'b',
            refresh: async id => {
              const target = id ?? 'a'
              refreshed.push(target)
              creds.set(target, credential(`token-${target}-new`))
            },
            accountPool: { resolveCredentialForAccount: async id => creds.get(id) },
          })
          adapter.sendEncrypted = async (request, options) => {
            sent.push([options.model, request.body])
            return request.body.endsWith('-new') ? answerSse('bound-ok') : Response.json({ code: 105, message: 'expired' }, { status: 401 })
          }
          QoderEncryptedInfer.create = async ({ user }) => ({ dispose() {}, prepareInfer: () => ({ url: 'fixture:', headers: {}, body: user.securityOauthToken }) })
          await Promise.all(['a', 'b'].map(id => collect(adapter.stream({ ...qoderOptions, model: `fixture-${id}` }))))
          assert.deepEqual(sent.filter(([model]) => model === 'fixture-a').map(([, token]) => token), ['token-a', 'token-a-new'])
          assert.deepEqual(sent.filter(([model]) => model === 'fixture-b').map(([, token]) => token), expiredB ? ['token-b-new'] : ['token-b', 'token-b-new'])
          assert.deepEqual(refreshed.sort(), ['a', 'b'], '并发认证与初始过期续期都必须绑定实际账号')
          adapter.options.queueAccountIdForCredential = async () => { throw new Error('fixture identity lookup failed') }
          const count = sent.length
          await assert.rejects(collect(adapter.stream({ ...qoderOptions, model: 'fixture-a' })), /identity lookup failed/)
          assert.equal(sent.length, count, '身份反查失败不能退回共享账号发送')
          assert.equal(sharedReads, 0, '已提供凭据反查时，禁止读取共享默认账号')
        }
      }
      // HTTP 403 排队：第 3 次排队后换到健康账号；略过缺少 uid 的坏条目，且不误写额度限制。
      const http = await run({
        kind: 'http', candidates: ['broken', 'b'],
        responseForAttempt: (attempt, token) => {
          if (token === 'token-a' && attempt <= 3) {
            return new Response(JSON.stringify(queueError), { status: 403 })
          }
          return answerSse('http-rotated-ok')
        },
      })
      assert.equal(http.error, undefined)
      assert.deepEqual(http.sent, ['token-a', 'token-a', 'token-a', 'token-b'])
      assert.deepEqual(http.lookupSets, [['a'], ['a', 'broken']])
      assert.deepEqual(http.switched, ['queue-switch'])
      assert.deepEqual(http.marked, [], '排队不得被记录成额度耗尽')
      assert.ok(http.chunks.some(row => row.type === 'text-delta' && row.text === 'http-rotated-ok'))

      // HTTP 200 + SSE 内嵌排队：必须走同一换号逻辑，而不是落回通用重试。
      const sse = await run({
        kind: 'sse',
        responseForAttempt: (attempt, token) => token === 'token-a' && attempt <= 3
          ? queuedSse() : answerSse('sse-rotated-ok'),
      })
      assert.equal(sse.error, undefined)
      assert.deepEqual(sse.sent, ['token-a', 'token-a', 'token-a', 'token-b'])
      assert.deepEqual(sse.marked, [])
      assert.ok(sse.chunks.some(row => row.type === 'text-delta' && row.text === 'sse-rotated-ok'))

      // 新的备用账号在等待期间出现时，会在下一批检查中被当前请求发现。
      const solo = await run({
        kind: 'solo', candidates: [], addCandidateAfterLookup: true,
        responseForAttempt: (attempt, token) => attempt <= 5
          ? new Response(JSON.stringify({
              ...queueError, message: JSON.stringify({ isQueued: true, retryAfterSeconds: 10 }),
            }), { status: 403 }) : answerSse('solo-ok'),
      })
      assert.equal(solo.error, undefined)
      assert.equal(solo.sent.length, 6)
      assert.deepEqual(solo.sent.slice(0, 5), Array(5).fill('token-a'))
      assert.equal(solo.sent[5], 'token-late-b')
      assert.equal(solo.lookupSets.length, 2, '账号池会按有限批次重新检查新添加的账号')
      assert.deepEqual(solo.slept, [10_000, 10_000, 10_000, 10_000])
      assert.deepEqual(solo.marked, [])
      assert.equal(solo.rotationFailures.length, 1, '无备用账号只提示一次，不重复刷屏')
      assert.deepEqual(solo.switched, ['queue-switch'])

      // 中国版使用同一状态机，但换号仍只从 qodercn 自己的账号池取。
      const cn = await run({
        kind: 'sse-cn', product: QODER_CN,
        responseForAttempt: (attempt, token) => token === 'token-a' && attempt <= 3
          ? queuedSse() : answerSse('cn-rotated-ok'),
      })
      assert.deepEqual(cn.sent, ['token-a', 'token-a', 'token-a', 'token-b'])
      assert.ok(cn.providers.every(provider => provider === QODER_CN.id))

      for (const product of [undefined, QODER_CN]) {
        const canceled = []
        let pending = false
        const opened = await run({
          kind: 'open-queue', product,
          responseForAttempt: (_attempt, token) => {
            assert.equal(pending, false, 'Qoder 重发前必须通过信封转换流取消旧上游')
            if (token !== 'token-a') return answerSse('open-rotated-ok')
            pending = true
            return new Response(new ReadableStream({
              start(controller) { controller.enqueue(new TextEncoder().encode(envelope(queueError))) },
              cancel() { pending = false; canceled.push(token) },
            }))
          },
        })
        assert.equal(opened.error, undefined)
        assert.deepEqual(opened.sent, ['token-a', 'token-a', 'token-a', 'token-b'])
        assert.deepEqual(canceled, ['token-a', 'token-a', 'token-a'])
      }

      // 排队换号不能破坏原有额度换号：仍按真实账号标记额度，并重置其重试状态。
      const quota = await run({
        kind: 'quota',
        responseForAttempt: (_attempt, token) => token === 'token-a'
          ? new Response(JSON.stringify({ code: 110, message: 'Billing daily count exceeded' }), { status: 403 })
          : answerSse('quota-rotated-ok'),
      })
      assert.equal(quota.error, undefined)
      assert.deepEqual(quota.sent, ['token-a', 'token-b'])
      assert.deepEqual(quota.marked.map(row => row[0]), ['a'])
      assert.deepEqual(quota.switched, [])
      assert.ok(quota.chunks.some(row => row.type === 'text-delta' && row.text === 'quota-rotated-ok'))

      // 112 与带 pricingUrl 的引导页同样是额度耗尽（#721）：只认 110 时这两种
      // 形态完全不匹配，死号永远不被标记，每轮都被重新选中。
      for (const quotaBody of [
        { code: 112, model_error: 'model quota exhausted', pricingUrl: 'https://qoder.com/pricing' },
        { code: 110, message: 'Billing daily count exceeded' },
        { error: { message: 'quota exhausted', pricingUrl: 'https://qoder.com/pricing' } },
      ]) {
        for (const transport of ['http', 'sse']) {
          const shaped = await run({
            kind: 'quota', candidates: ['b'], product: QODER_CN,
            responseForAttempt: (_attempt, token) => token === 'token-a'
              ? (transport === 'http' ? Response.json(quotaBody, { status: 403 }) : new Response(envelope(quotaBody)))
              : answerSse('shaped-quota-ok'),
          })
          assert.equal(shaped.error, undefined, `${transport} ${JSON.stringify(quotaBody)} must rotate, not fail`)
          assert.deepEqual(shaped.sent, ['token-a', 'token-b'], `${transport} ${JSON.stringify(quotaBody)} must rotate accounts`)
          assert.deepEqual(shaped.marked.map(row => row[0]), ['a'], `${transport} ${JSON.stringify(quotaBody)} must mark the dead account`)
        }
      }

      for (const product of [undefined, QODER_CN]) {
        for (const transport of ['http', 'sse']) {
          const mixed = await run({
            kind: 'queue-then-quota', candidates: ['b', 'c'], product,
            responseForAttempt: (_attempt, token) => {
              if (token === 'token-a') return transport === 'http'
                ? Response.json(queueError, { status: 403 }) : queuedSse()
              if (token === 'token-b') {
                const billing = { code: 110, message: 'Billing daily count exceeded' }
                return transport === 'http' ? Response.json(billing, { status: 403 }) : new Response(envelope(billing))
              }
              return answerSse('mixed-ok')
            },
          })
          assert.equal(mixed.error, undefined)
          assert.deepEqual(mixed.sent, ['token-a', 'token-a', 'token-a', 'token-b', 'token-c'])
          assert.deepEqual(mixed.marked.map(row => row[0]), ['b'], '仅标记真正额度不足的 B')
        }
        for (const refreshDefaultFirst of [false, true]) {
          for (const status of [401, 403]) {
            const mixed = await run({
              kind: 'queue-then-auth', candidates: ['b', 'c'], product, allowRefresh: true,
              responseForAttempt: (attempt, token) => {
                if ((refreshDefaultFirst && attempt === 1) || token === 'token-b' || token === 'token-c') return Response.json({ code: 105, message: 'expired' }, { status })
                if (token.startsWith('token-a')) return Response.json(queueError, { status: 403 })
                if (token === 'token-b-new') {
                  const billing = { code: 110, message: 'Billing daily count exceeded' }
                  return status === 401 ? Response.json(billing, { status: 403 }) : new Response(envelope(billing))
                }
                return answerSse('auth-and-quota-ok')
              },
            })
            assert.equal(mixed.error, undefined)
            assert.deepEqual(mixed.sent, refreshDefaultFirst
              ? ['token-a', 'token-a-new', 'token-a-new', 'token-a-new', 'token-b', 'token-b-new', 'token-c', 'token-c-new']
              : ['token-a', 'token-a', 'token-a', 'token-b', 'token-b-new', 'token-c', 'token-c-new'])
            assert.deepEqual(mixed.refreshed, refreshDefaultFirst ? ['a', 'b', 'c'] : ['b', 'c'])
            assert.deepEqual(mixed.marked.map(row => row[0]), ['b'])
          }
        }
        const denied = await run({
          kind: 'queue-auth-still-denied', candidates: ['b'], product, allowRefresh: true,
          responseForAttempt: (_attempt, token) => token === 'token-a'
            ? Response.json(queueError, { status: 403 })
            : Response.json({ code: 105, message: 'still expired' }, { status: 401 }),
        })
        assert.equal(denied.error?.code, 'AUTH')
        assert.deepEqual(denied.sent, ['token-a', 'token-a', 'token-a', 'token-b', 'token-b-new'])
        assert.deepEqual(denied.refreshed, ['b'], '每个账号最多续期一次，不回退默认账号')
        assert.deepEqual(denied.marked, [])
      }

      // 用户把等待上限设为 0 时，不能被默认值覆盖，也不应该睡眠或重发。
      const zeroTimeout = await run({
        kind: 'zero-timeout', queueTimeoutMs: '0',
        responseForAttempt: () => new Response(JSON.stringify(queueError), { status: 403 }),
      })
      assert.equal(zeroTimeout.sent.length, 1)
      assert.equal(zeroTimeout.error?.code, 'QUEUE')
      assert.deepEqual(zeroTimeout.slept, [])
      assert.deepEqual(zeroTimeout.lookupSets, [])

      // 没有备用号时，间隔回查不能频繁打磁盘；约 20 秒重试一次并发现后加入的号。
      const interval = await run({
        kind: 'interval', candidates: [], addCandidateAfterLookup: true,
        responseForAttempt: (attempt, token) => attempt <= 5
          ? new Response(JSON.stringify({
              ...queueError, message: JSON.stringify({ isQueued: true, retryAfterSeconds: 10 }),
            }), { status: 403 }) : answerSse('interval-ok'),
      })
      assert.deepEqual(interval.slept, [10_000, 10_000, 10_000, 10_000])
      assert.equal(interval.lookupSets.length, 2)
      assert.equal(interval.sent.at(-1), 'token-late-b')

      // 用户在排队间隔点击停止时要立即终止，不再发第二次请求。
      const canceled = await run({
        kind: 'abort', abortOnSleep: true,
        responseForAttempt: () => new Response(JSON.stringify(queueError), { status: 403 }),
      })
      assert.equal(canceled.sent.length, 1)
      assert.equal(canceled.error?.code, 'QUEUE')
      assert.equal(canceled.lookupSets.length, 0)

      // 已经向用户发出部分正文后遇到排队帧，不能重放整轮或切账号。
      const partial = await run({
        kind: 'partial', candidates: ['b'],
        responseForAttempt: () => new Response(
          envelope({ choices: [{ delta: { content: 'partial-answer' }, finish_reason: null }] })
          + envelope(queueError),
        ),
      })
      assert.ok(partial.error)
      assert.equal(partial.sent.length, 1)
      assert.equal(partial.lookupSets.length, 0)
      assert.ok(partial.chunks.some(row => row.type === 'text-delta' && row.text === 'partial-answer'))
      console.log('ok  source qoder: HTTP/SSE queue rotates after bounded grace, preserves quota/abort/output safety and skips unusable accounts')
    } finally {
      QoderEncryptedInfer.create = originalCreate
      if (originalEnvTimeout === undefined) delete process.env.DSH_QODER_QUEUE_TIMEOUT_MS
      else process.env.DSH_QODER_QUEUE_TIMEOUT_MS = originalEnvTimeout
    }
  }
  let hostValidate
  await realLlmInvariant.apply({ invariants: { register(_name, install) {
    install({ on(name, callback) { if (name === 'llm/stream') hostValidate = callback } },
      message => { throw new Error(message) })
  } } })
  const validate = stream => hostValidate({}, () => stream)
  const assemble = chunks => {
    const assembler = new RealBlockAssembler()
    for (const chunk of chunks) assembler.push(chunk)
    return assembler.blocks()
  }
  const collect = async iterable => { const out = []; for await (const item of iterable) out.push(item); return out }
  const frame = (delta, finish_reason = 'stop') => ({ choices: [{ delta, finish_reason }] })
  const sse = (...frames) => new Response(frames.map(row => `data: ${JSON.stringify(row)}\n\n`).join('') + 'data: [DONE]\n\n')
  const options = { model: 'fixture-model', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] }
  const shared = await import('../vendor/channel-pack/src/openai-compat.ts')
  for (const [file, provider] of [
    ['openai-compat', 'shared'], ['lobsterai-adapter', 'lobsterai'],
    ['trae-adapter', 'trae'],
  ]) {
    const module = await import(new URL(`../vendor/channel-pack/src/${file}.ts`, import.meta.url))
    const serialize = module.serializeMessages
    const history = [
      { role: 'user', content: [{ type: 'text', text: 'task' }] },
      { role: 'assistant', content: [{ type: 'reasoning', text: 'interrupted thinking' }] },
      { role: 'assistant', content: [{ type: 'text', text: ' \n ' }] },
      { role: 'user', content: [] },
      { role: 'user', content: [{ type: 'text', text: ' \n ' }] },
      { role: 'assistant', content: [{ type: 'tool-call', id: 'call-1', name: 'read', arguments: '{}' }] },
      { role: 'tool', toolCallId: 'call-1', content: [{ type: 'text', text: 'result' }] },
      { role: 'user', content: [{ type: 'text', text: 'next' }] },
    ]
    const before = JSON.stringify(history)
    const wire = serialize(history)
    assert.deepEqual(wire.map(row => row.role), ['user', 'assistant', 'tool', 'user'], provider)
    assert.equal(wire[1].tool_calls[0].function.name, 'read')
    assert.equal(wire[2].tool_call_id, 'call-1')
    assert.equal(wire[2].content, 'result')
    assert.equal(JSON.stringify(history), before, 'history is projected without mutating user data')
    const poison = serialize([
      { role: 'assistant', content: [{ type: 'tool-call', id: 'poison', name: '', arguments: '{}' }] },
      { role: 'tool', toolCallId: 'poison', content: [{ type: 'text', text: 'unknown tool' }] },
      history[0],
    ])
    assert.deepEqual(poison.map(row => row.role), ['user'], `${provider}: old unnamed calls are not replayed`)
    {
      const image = serialize([{ role: 'user', content: [{ type: 'image', attachment: { attachmentId: 'image-1' } }] }], new Map())
      assert.ok(JSON.stringify(image).includes('[image unavailable]'), provider)
      const images = ['image-1', 'image-2']
      const parallel = [
        { role: 'assistant', content: images.map(id => ({ type: 'tool-call', id, name: 'read_image', arguments: '{}' })) },
        ...images.map(id => ({
          role: 'tool', toolCallId: id, content: [{ type: 'image', attachment: { attachmentId: id } }],
        })),
      ]
      const imageUrls = new Map(images.map(id => [id, `data:image/png;base64,${id}`]))
      for (const messages of [parallel, [parallel[0], ...parallel.slice(1).map(row => ({
        role: 'user', content: [{ type: 'tool-result', toolCallId: row.toolCallId, content: row.content }],
      }))]]) {
        const projected = serialize(messages, imageUrls)
        assert.deepEqual(projected.map(row => row.role), ['assistant', 'tool', 'tool', 'user'], provider)
        assert.equal(projected.at(-1).content.filter(part => part.type === 'image_url').length, 2)
      }
    }
    const consume = response => validate(provider === 'shared'
      ? shared.consumeOpenAiSse(response, {}, { label: 'fixture', firstTokenTimeoutMs: 1000, chunkTimeoutMs: 1000 })
      : adapters.get(provider).consumeSse(response, options, ''))
    const response = (...data) => provider !== 'trae' ? sse(...data) : new Response(
      data.map(row => `event: output\ndata: ${JSON.stringify({
        response: row.choices[0].delta.content,
        reasoning_content: row.choices[0].delta.reasoning_content,
        tool_calls: row.choices[0].delta.tool_calls,
      })}\n\n`).join('') + `event: done\ndata: ${JSON.stringify({ finish_reason: data.at(-1).choices[0].finish_reason })}\n\n`,
    )
    for (const text of ['  ', '\n', '\n\n', '\t \r\n']) {
      const chunks = await collect(consume(response(frame({ content: text }))))
      assert.equal(chunks.at(-1).reason.kind, 'error', `${provider}: blank stop must fail`)
      assert.equal(chunks.at(-1).reason.failure.code, 'EMPTY_RESPONSE')
      assert.equal(chunks.some(row => row.type === 'block-end' && row.block.type === 'text'), false)
      assert.deepEqual(assemble(chunks), [], `${provider}: assembler cannot retain whitespace partials`)
    }
    const visible = await collect(consume(response(frame({ content: '  ok\n' }))))
    assert.equal(visible.at(-1).reason.kind, 'stop')
    assert.ok(visible.some(row => row.type === 'block-end' && row.block.text === '  ok\n'))
    assert.equal((await collect(consume(response(frame({ content: ' ' }, 'length'))))).at(-1).reason.kind, 'max-tokens')
    const tools = await collect(consume(response(frame({ tool_calls: [
      { index: 0, id: 'call-1', function: { name: 'read', arguments: '{}' } },
    ] }, 'tool_calls'))))
    assert.equal(tools.at(-1).reason.kind, 'tool-calls', `${provider}: tools remain valid`)
    // Issue #474: arguments that are complete but syntactically invalid (a bare
    // value, all brackets closed) are not a cut — report tool-calls so the
    // schema violation reaches the model; only a structurally incomplete value
    // still downgrades to max-tokens.
    const invalidArgs = await collect(consume(response(frame({ tool_calls: [
      { index: 0, id: 'call-1', function: { name: 'read', arguments: '{"pattern": **/*billion-context*/package.json, "path": "D:/", "limit": 50}' } },
    ] }, 'tool_calls'))))
    assert.equal(invalidArgs.at(-1).reason.kind, 'tool-calls', `${provider}: complete-but-invalid arguments are not a cut`)
    // The invalid arguments must reach the host verbatim — normalize must not
    // forge them into a legal-looking '{}' (the exact trap its own comment
    // forbids); only then can the model see and fix its real mistake.
    assert.equal(assemble(invalidArgs).find(block => block.type === 'tool-call')?.arguments,
      '{"pattern": **/*billion-context*/package.json, "path": "D:/", "limit": 50}', `${provider}: invalid arguments pass through verbatim`)
    const cutArgs = await collect(consume(response(frame({ tool_calls: [
      { index: 0, id: 'call-1', function: { name: 'read', arguments: '{"pattern": "un' } },
    ] }, 'tool_calls'))))
    assert.equal(cutArgs.at(-1).reason.kind, provider === 'trae' ? 'error' : 'max-tokens', `${provider}: a completed malformed tool is not a token limit`)
    if (provider === 'trae') assert.equal(cutArgs.at(-1).reason.failure.code, 'TOOL_ARGUMENTS_INVALID')
    // A negative depth is the lost-prefix fragment (`"path.txt"}` — both
    // quotes present, the opening `{` lost) — still a cut, it belongs on the
    // proven retry path.
    const lostPrefix = await collect(consume(response(frame({ tool_calls: [
      { index: 0, id: 'call-1', function: { name: 'read', arguments: '"some/path.txt"}' } },
    ] }, 'tool_calls'))))
    assert.equal(lostPrefix.at(-1).reason.kind, provider === 'trae' ? 'error' : 'max-tokens', `${provider}: completed malformed arguments retain their real cause`)
    if (provider === 'trae') {
      for (const args of ['{"workflow":{"node":1}', '{"workflow":{}</workflow><\uff5c\uff5cDSML\uff5c\uff5c parameter name="inputs">{}']) {
        const make = finish => response(frame({ tool_calls: [{ index: 0, id: 'bad', function: { name: 'run', arguments: args } }] }, finish))
        const malformed = await collect(consume(make('tool_calls')))
        assert.equal(malformed.at(-1).reason.failure?.code, 'TOOL_ARGUMENTS_INVALID', '#745: a completed brace/markup error has its own failure')
        assert.equal((await collect(consume(make('length')))).at(-1).reason.kind, 'max-tokens', '#745: explicit provider length remains authoritative')
        assert.equal(assemble(malformed).find(block => block.type === 'tool-call')?.arguments, args, '#745: diagnostics never rewrite tool arguments')
      }
      const literalTags = '{"prompt":"keep <workflow> and <DSML> as literal text"}'
      const legal = await collect(consume(response(frame({ tool_calls: [{ index: 0, id: 'legal', function: { name: 'run', arguments: literalTags } }] }, 'tool_calls'))))
      assert.equal(legal.at(-1).reason.kind, 'tool-calls')
      assert.equal(assemble(legal).find(block => block.type === 'tool-call')?.arguments, literalTags)
    }
    const callDelta = { tool_calls: [{ index: 0, id: 'call-1', function: { name: 'read', arguments: '{}' } }] }
    for (const rows of [
      [frame({ content: ' \n', ...callDelta }, 'tool_calls')],
      [frame({ content: ' \n' }, null), frame(callDelta, 'tool_calls')],
    ]) {
      const chunks = await collect(consume(response(...rows)))
      assert.equal(chunks.at(-1).reason.kind, 'tool-calls')
      assert.deepEqual(assemble(chunks).map(block => block.type), ['tool-call'], `${provider}: whitespace plus tools leaves no text block`)
    }
    const thinking = await collect(consume(response(frame({ content: ' \n', reasoning_content: 'thinking' }))))
    const thinkingBlocks = assemble(thinking)
    assert.ok(thinkingBlocks.some(block => block.type === 'reasoning' && block.text === 'thinking'))
    assert.equal(thinkingBlocks.some(block => block.type === 'text' && block.text.trim() === ''), false)
    const splitProse = await collect(consume(response(frame({ content: ' \n' }, null), frame({ content: 'answer' }))))
    assert.equal(assemble(splitProse).find(block => block.type === 'text').text, ' \nanswer')
    if (provider === 'trae') {
      // #1309: use the actual DSH stream invariant, assembler and default retry policy.
      // A nonempty reasoning block is not a visible answer. Do not replay its request.
      const target = { ...options, model: 'deepseek-v4.1-flash-1214' }
      const targetStream = (body, overrides = {}) => validate(adapters.get('trae').consumeSse(body, { ...target, ...overrides }))
      const thought = { reasoning_content: 'Thinking about the question.' }
      let attempts = 0
      let result
      do {
        attempts++
        result = await collect(targetStream(response(frame(thought, null), frame({ content: '  ' }))))
      } while (attempts < 2 && result.at(-1).reason.kind === 'error'
        && hostRetryPolicy.retryableCodes.includes(result.at(-1).reason.failure.code))
      assert.equal(attempts, 1, 'reasoning-only stop must not trigger a second model request by default')
      const end = result.at(-1).reason
      assert.equal(end.kind, 'error', '#1309: do not present reasoning alone as a completed final answer')
      assert.equal(end.failure.code, 'TRAE_REASONING_ONLY')
      assert.match(end.failure.message, /正文/)
      assert.deepEqual(assemble(result).map(b => b.type), ['reasoning'])
      // A real SSE delimiter makes a data-less done unambiguous; an EOF-created
      // delimiter only proves completion when the data is a complete JSON object.
      const reasoningFrame = 'event: output\ndata: {"reasoning_content":"Thinking about the question."}\n\n'
      for (const done of ['event: done\n\n', 'event: done\ndata: {}\n\n', 'event: done\ndata: {}']) {
        const chunks = await collect(targetStream(new Response(reasoningFrame + done)))
        assert.equal(chunks.at(-1).reason.failure?.code, 'TRAE_REASONING_ONLY', JSON.stringify(done))
        assert.equal(hostRetryPolicy.retryableCodes.includes(chunks.at(-1).reason.failure.code), false)
        assert.deepEqual(assemble(chunks).map(b => b.type), ['reasoning'])
      }
      const terminal = async (output, done) => (
        await collect(targetStream(new Response(output + done)))
      ).at(-1).reason
      for (const data of ['{broken', 'null', '[]', 'true', '{"finish_reason":null}', '{"finish_reason":"unexpected"}']) {
        const reason = await terminal(reasoningFrame, 'event: done\ndata: ' + data + '\n\n')
        assert.equal(reason.kind, 'stop', 'unrecognized framed done keeps the existing general classification: ' + data)
      }
      for (const body of ['', 'event: done', 'event: done\ndata: {', 'event: done\ndata: null']) {
        assert.equal((await terminal(reasoningFrame, body)).kind, 'max-tokens', 'undelimited or malformed EOF is not a completed reply')
      }
      assert.equal((await terminal('event: output\ndata: {"response":"answer"}\n\n', 'event: done\n\n')).kind, 'stop')
      const reasonlessTool = await collect(targetStream(new Response(reasoningFrame
        + 'event: output\ndata: {"tool_calls":[{"index":0,"id":"fixture","function":{"name":"read","arguments":"{}"}}]}\n\n'
        + 'event: done\n\n')))
      assert.equal(reasonlessTool.at(-1).reason.kind, 'max-tokens', 'the existing reason-less tool classification remains')
      assert.ok(reasonlessTool.some(c => c.type === 'block-end' && c.block.type === 'tool-call' && c.block.name === 'read'))
      assert.equal(assemble(reasonlessTool).some(b => b.type === 'tool-call'), false, 'host must not execute a length-marked tool')
      const lastReason = async (...frames) => (await collect(targetStream(response(...frames)))).at(-1).reason
      assert.equal((await lastReason(frame(thought, null), frame({ content: 'answer' }))).kind, 'stop')
      assert.equal((await lastReason(frame(thought, null), frame(callDelta, 'tool_calls'))).kind, 'tool-calls')
      assert.equal((await lastReason(frame(thought, 'length'))).kind, 'max-tokens')
      assert.equal((await lastReason(frame({ content: ' ' }))).failure.code, 'EMPTY_RESPONSE')
      assert.equal(thinking.at(-1).reason.kind, 'stop', 'other TRAE model IDs retain existing behavior')
      const controller = new AbortController()
      await assert.rejects(async () => {
        for await (const row of targetStream(response(frame(thought)), { signal: controller.signal })) {
          if (row.type === 'block-end') controller.abort()
        }
      }, { name: 'AbortError' })
      await assert.rejects(collect(targetStream(new Response(
        'event: error\ndata: {"code":1005,"message":"permission denied"}\n\n',
      ))), { code: 'PERMISSION_DENIED' })
      console.log('ok  #1309: host-facing reasoning-only termination, with or without a reason, no default replay, and unchanged neighboring outcomes')

      // Issue #910: the upstream can close the body after a text event without
      // ever sending `event: done`. That is a cut, not a normal answer.
      const eofNoDone = await collect(consume(new Response(
        'event: output\ndata: {"response":"partial answer"}\n\n',
      )))
      assert.equal(eofNoDone.at(-1).reason.kind, 'max-tokens', 'trae: EOF without done is a cut')
      assert.ok(eofNoDone.some(row => row.type === 'block-end'
        && row.block.type === 'text' && row.block.text === 'partial answer'), 'trae: a cut keeps its text block')
      // A real `event: done` still proves completion.
      const eofDone = await collect(consume(new Response(
        'event: output\ndata: {"response":"partial answer"}\n\n'
        + 'event: done\ndata: {"finish_reason":"stop"}\n\n',
      )))
      assert.equal(eofDone.at(-1).reason.kind, 'stop', 'trae: done remains a normal stop')
      // A complete JSON `done` without its trailing blank line is still a
      // normal completion; the EOF path only rejects incomplete done data.
      const residualDoneStop = await collect(consume(new Response(
        'event: output\ndata: {"response":"complete answer"}\n\n'
        + 'event: done\ndata: {"finish_reason":"stop"}',
      )))
      assert.equal(residualDoneStop.at(-1).reason.kind, 'stop', 'trae: a complete residual done remains stop')
      assert.ok(residualDoneStop.some(row => row.type === 'block-end'
        && row.block.type === 'text' && row.block.text === 'complete answer'), 'trae: a complete residual done keeps the text')
      // A bare `done` separated by a real blank line keeps its old semantics.
      const bareDone = await collect(consume(new Response(
        'event: output\ndata: {"response":"bare done answer"}\n\n'
        + 'event: done\n\n',
      )))
      assert.equal(bareDone.at(-1).reason.kind, 'stop', 'trae: a blank-line separated bare done remains stop')
      // The last event may arrive without its trailing blank line; it must still
      // be parsed and dispatched instead of being dropped with the buffer.
      const residualText = await collect(consume(new Response(
        'event: output\ndata: {"response":"hello "}\n\n'
        + 'event: output\ndata: {"response":"tail"}',
      )))
      assert.equal(assemble(residualText).find(block => block.type === 'text')?.text, 'hello tail',
        'trae: a final event without a blank line is kept')
      assert.equal(residualText.at(-1).reason.kind, 'max-tokens', 'trae: the residual text event still ends in a cut')
      // A `done` whose JSON is cut mid-object must not prove completion.
      const halfDone = await collect(consume(new Response(
        'event: output\ndata: {"response":"cut before done json"}\n\n'
        + 'event: done\ndata: {"finish_reason":"st',
      )))
      assert.equal(halfDone.at(-1).reason.kind, 'max-tokens', 'trae: a half done JSON is a cut')
      assert.ok(halfDone.some(row => row.type === 'block-end'
        && row.block.type === 'text' && row.block.text === 'cut before done json'), 'trae: a half done JSON keeps the text')
      // A bare `done` without a real blank line and without data cannot prove
      // completion either; only the normal blank-line path accepts it.
      const eofBareDone = await collect(consume(new Response(
        'event: output\ndata: {"response":"cut before bare done"}\n\n'
        + 'event: done',
      )))
      assert.equal(eofBareDone.at(-1).reason.kind, 'max-tokens', 'trae: an EOF bare done without data is a cut')
      assert.ok(eofBareDone.some(row => row.type === 'block-end'
        && row.block.type === 'text' && row.block.text === 'cut before bare done'), 'trae: an EOF bare done keeps the text')
      // `null` is parseable JSON but is not an object. The tail check must run
      // before the shared parser, which would throw while reading its fields.
      const nullDone = await collect(consume(new Response(
        'event: output\ndata: {"response":"cut before null done"}\n\n'
        + 'event: done\ndata: null',
      )))
      assert.equal(nullDone.at(-1).reason.kind, 'max-tokens', 'trae: a null done data is a cut')
      assert.ok(nullDone.some(row => row.type === 'block-end'
        && row.block.type === 'text' && row.block.text === 'cut before null done'), 'trae: a null done keeps the text')
      // With no content block, the same invalid tail done remains an empty
      // response rather than a crash or a max-tokens cut.
      const metadataNullDone = await collect(consume(new Response(
        'event: metadata\ndata: {"conversation_id":"fixture"}\n\n'
        + 'event: done\ndata: null',
      )))
      assert.equal(metadataNullDone.at(-1).reason.kind, 'error', 'trae: metadata plus a null done is an empty response')
      assert.equal(metadataNullDone.at(-1).reason.failure.code, 'EMPTY_RESPONSE')
      // The shared parser must ignore a null payload instead of dereferencing
      // it. An EOF-tail output after text keeps the text and reports the cut.
      const nullOutputTail = await collect(consume(new Response(
        'event: output\ndata: {"response":"before null output"}\n\n'
        + 'event: output\ndata: null',
      )))
      assert.equal(nullOutputTail.at(-1).reason.kind, 'max-tokens', 'trae: a null output tail is a cut')
      assert.ok(nullOutputTail.some(row => row.type === 'block-end'
        && row.block.type === 'text' && row.block.text === 'before null output'), 'trae: a null output tail keeps the text')
      // No prior content: the same null output stays an empty response.
      const nullOutputOnly = await collect(consume(new Response(
        'event: output\ndata: null',
      )))
      assert.equal(nullOutputOnly.at(-1).reason.kind, 'error', 'trae: a lone null output is an empty response')
      assert.equal(nullOutputOnly.at(-1).reason.failure.code, 'EMPTY_RESPONSE')
      // A null error payload is ignored by the shared parser and leaves the
      // existing empty-response semantics intact.
      const nullError = await collect(consume(new Response(
        'event: error\ndata: null',
      )))
      assert.equal(nullError.at(-1).reason.kind, 'error', 'trae: a null error payload is not thrown')
      assert.equal(nullError.at(-1).reason.failure.code, 'EMPTY_RESPONSE')
      // A real blank line means the normal (non-EOF) path; it must use the
      // same guard and finish normally.
      const nullOutputFramed = await collect(consume(new Response(
        'event: output\ndata: {"response":"before framed null"}\n\n'
        + 'event: output\ndata: null\n\n'
        + 'event: done\ndata: {"finish_reason":"stop"}\n\n',
      )))
      assert.equal(nullOutputFramed.at(-1).reason.kind, 'stop', 'trae: a framed null output does not throw')
      assert.ok(nullOutputFramed.some(row => row.type === 'block-end'
        && row.block.type === 'text' && row.block.text === 'before framed null'), 'trae: a framed null output keeps the text')
      // A null entry inside tool_calls must not abort the stream. An EOF tail
      // with only that entry is still a cut and keeps the earlier text.
      const nullToolTail = await collect(consume(new Response(
        'event: output\ndata: {"response":"before null tool"}\n\n'
        + 'event: output\ndata: {"tool_calls":[null]}',
      )))
      assert.equal(nullToolTail.at(-1).reason.kind, 'max-tokens', 'trae: a null tool entry in the EOF tail is a cut')
      assert.ok(nullToolTail.some(row => row.type === 'block-end'
        && row.block.type === 'text' && row.block.text === 'before null tool'), 'trae: a null tool tail keeps the text')
      assert.equal(nullToolTail.some(row => row.type === 'block-end' && row.block.type === 'tool-call'), false)
      // The valid sibling in the same frame must survive the null entry.
      const mixedTool = { index: 4, id: 'audit_call', function: { name: 'inspect', arguments: '{"query":"\u96ea"}' } }
      const mixedToolTail = await collect(consume(new Response(
        'event: output\ndata: {"response":"before mixed tools"}\n\n'
        + 'event: output\ndata: ' + JSON.stringify({ tool_calls: [null, mixedTool] }),
      )))
      assert.equal(mixedToolTail.at(-1).reason.kind, 'max-tokens', 'trae: a mixed null/valid tool tail is a cut')
      assert.ok(mixedToolTail.some(row => row.type === 'block-end'
        && row.block.type === 'text' && row.block.text === 'before mixed tools'), 'trae: mixed tool tail keeps the text')
      const mixedToolBlocks = mixedToolTail.filter(row => row.type === 'block-end' && row.block.type === 'tool-call')
        .map(row => row.block)
      assert.equal(mixedToolBlocks.length, 1, 'trae: the valid tool survives a null sibling')
      assert.deepEqual({ id: mixedToolBlocks[0].id, name: mixedToolBlocks[0].name, arguments: mixedToolBlocks[0].arguments },
        { id: 'audit_call', name: 'inspect', arguments: '{"query":"\u96ea"}' })
      // A normally separated null-only tool frame must also be harmless.
      const framedNullTool = await collect(consume(new Response(
        'event: output\ndata: {"response":"before framed null tool"}\n\n'
        + 'event: output\ndata: {"tool_calls":[null]}\n\n'
        + 'event: done\ndata: {"finish_reason":"stop"}\n\n',
      )))
      assert.equal(framedNullTool.at(-1).reason.kind, 'stop', 'trae: a framed null tool entry does not throw')
      assert.ok(framedNullTool.some(row => row.type === 'block-end'
        && row.block.type === 'text' && row.block.text === 'before framed null tool'), 'trae: framed null tool keeps the text')
      assert.equal(framedNullTool.some(row => row.type === 'block-end' && row.block.type === 'tool-call'), false)
      // The residual event can be split across reads, including a multi-byte
      // character; the decoder must not lose or corrupt it at EOF.
      const splitBytes = new TextEncoder().encode('event: output\ndata: {"response":"\u5206\u7247"}')
      const splitAt = splitBytes.length - 3
      const splitTail = await collect(consume(new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(splitBytes.slice(0, splitAt))
          controller.enqueue(splitBytes.slice(splitAt))
          controller.close()
        },
      }))))
      assert.equal(assemble(splitTail).find(block => block.type === 'text')?.text, '\u5206\u7247',
        'trae: a split residual event is decoded whole')
      assert.equal(splitTail.at(-1).reason.kind, 'max-tokens', 'trae: a split residual event still reports the cut')
      // A residual `done` must be parsed too: without it the tool call below
      // would be reported as max-tokens (no finish reason) instead of tool-calls.
      const residualDone = await collect(consume(new Response(
        'event: output\ndata: {"tool_calls":[{"index":0,"id":"call_1","function":{"name":"read","arguments":"{}"}}]}\n\n'
        + 'event: done\ndata: {"finish_reason":"tool_calls"}',
      )))
      assert.equal(residualDone.at(-1).reason.kind, 'tool-calls', 'trae: a residual done sets the finish reason')
      // Only metadata (no content block) is still an empty response, not a cut.
      const metadataOnly = await collect(consume(new Response(
        'event: metadata\ndata: {"conversation_id":"fixture"}\n\n',
      )))
      assert.equal(metadataOnly.at(-1).reason.kind, 'error', 'trae: metadata-only EOF is not a cut')
      assert.equal(metadataOnly.at(-1).reason.failure.code, 'EMPTY_RESPONSE')
    }
    console.log(`ok  source ${provider}: real host invariant/assembler, whitespace stop/tools/reasoning and preserved prose`)
  }

  const { RaccoonAdapter } = await import('../vendor/channel-pack/src/raccoon-adapter.ts')
  const { LoomyAdapter } = await import('../vendor/channel-pack/src/loomy-adapter.ts')
  const { nextUtc8DayStartMs } = await import('../vendor/channel-pack/src/model-queue.ts')
  const credential = token => ({ access_token: token, refresh_token: `refresh-${token}` })
  for (const [provider, Adapter] of [['raccoon', RaccoonAdapter], ['loomy', LoomyAdapter]]) {
  for (const kind of ['http', 'business', 'nested', 'json-quota', 'json-long-quota', 'json-nonquota', 'all', 'partial', 'server', 'abort', 'limit']) {
    const marked = [], sent = [], selected = []
    const controller = new AbortController()
    const adapter = new Adapter({
      credentialRef: 'FIXTURE',
      resolveCredential: async () => credential('a'),
      refresh: async () => { throw new Error('unexpected refresh') },
      accountPool: {
        findAccountIdByCredential: async () => 'a',
        updateModelRateLimit: async (...args) => marked.push(args),
      },
      nextAccount: async (_model, tried) => {
        selected.push([...tried])
        const next = (kind === 'all' ? ['a', 'b'] : ['a', 'b', 'c', 'd']).find(id => !tried.has(id))
        return next ? { accountId: next, credential: credential(next) } : undefined
      },
      fetchImpl: async (_url, init) => {
        const token = new Headers(init.headers).get('authorization').slice(7)
        sent.push(token)
        if (kind === 'abort') { controller.abort(); throw new DOMException('aborted', 'AbortError') }
        if (kind === 'server') return new Response('temporary failure', { status: 503 })
        if (kind === 'json-nonquota') return Response.json({ code: 500, message: 'temporary upstream failure' })
        if (kind === 'partial') return sse(frame({ content: 'partial' }, null), { code: 402, message: '积分不足' })
        if (kind === 'all' || kind === 'limit' || token === 'a') {
          if (kind === 'business') return sse({ code: 402, message: '积分不足' })
          if (kind === 'nested') return sse({ error: { message: '余额不足' } })
          if (kind === 'json-quota' || kind === 'json-long-quota') {
            return Response.json({
              code: 402, padding: kind === 'json-long-quota' ? 'x'.repeat(2000) : '', message: '积分不足',
            })
          }
          return new Response(JSON.stringify({ code: 402, message: '积分不足' }), { status: 402 })
        }
        return sse(frame({ content: 'rotated-ok' }))
      },
    })
    const chunks = []
    let failure
    try { for await (const chunk of adapter.stream({ ...options, signal: controller.signal })) chunks.push(chunk) }
    catch (error) { failure = error }
    if (['http', 'business', 'nested', 'json-quota', 'json-long-quota'].includes(kind)) {
      assert.equal(failure, undefined)
      assert.deepEqual(sent, ['a', 'b'])
      assert.deepEqual(marked.map(row => row[0]), ['a'])
      assert.ok(chunks.some(row => row.type === 'text-delta' && row.text === 'rotated-ok'))
    } else if (kind === 'all' || kind === 'limit') {
      assert.equal(failure.code, 'QUOTA_EXCEEDED')
      const expected = kind === 'all' ? ['a', 'b'] : ['a', 'b', 'c']
      assert.deepEqual(sent, expected, 'rotation stops at pool exhaustion or three attempts')
      assert.deepEqual(marked.map(row => row[0]), expected)
    } else {
      assert.ok(failure)
      assert.equal(sent.length, 1)
      assert.equal(selected.length, 0, 'partial output, transport and abort do not replay')
      if (kind !== 'partial') assert.equal(marked.length, 0, 'non-quota errors do not lock accounts')
    }
    for (const row of marked) {
      assert.equal(row[1], options.model)
      assert.equal(row[2], nextUtc8DayStartMs())
    }
  }
  console.log(`ok  source ${provider}: HTTP/SSE quota rotation, attribution, bounded retries, no replay after output/abort/5xx`)
  }

  const originalFetch = globalThis.fetch
  const added = []
  try {
    for (const provider of ['raccoon', 'qoder', 'qodercn', 'loomy']) {
      for (const id of ['a', 'b']) {
        const accountId = `audit-${provider}-${id}`, ref = `AUDIT_${provider}_${id}`
        added.push({ accountId, ref })
        creds.set(ref, { value: JSON.stringify(credential(id)) })
        await ctx.accountPool.addAccount({
          id: accountId, provider, nickname: id, credentialRef: ref, enabled: true, refreshable: true, createdAt: 1,
          modelRateLimits: { [options.model]: Date.now() + 3600000 },
        })
      }
      await assert.rejects(collect(adapters.get(provider).stream({ ...options, provider })), error => {
        assert.equal(error.code, 'QUOTA_EXCEEDED')
        assert.match(error.message, /无需重新登录/)
        return true
      })
    }
    await ctx.accountPool.clearModelRateLimits('audit-raccoon-a')
    await ctx.accountPool.clearModelRateLimits('audit-raccoon-b')
    const shortCooldown = Date.now() + 20_000
    await ctx.accountPool.updateModelRateLimit('audit-raccoon-a', options.model, shortCooldown)
    await ctx.accountPool.updateModelRateLimit('audit-raccoon-b', options.model, shortCooldown)
    await assert.rejects(collect(adapters.get('raccoon').stream({ ...options, provider: 'raccoon' })), error => {
      assert.equal(error.code, 'RATE_LIMIT', 'a short cooldown stays retryable')
      assert.equal(error.failure?.status, 429)
      assert.ok(error.failure?.providerRetryAfterMs > 0 && error.failure.providerRetryAfterMs <= 20_000)
      assert.match(error.message, /短时限流/)
      return true
    })
    await ctx.accountPool.clearModelRateLimits('audit-raccoon-b')
    const refreshes = [], sends = []
    auditFetch = async (input, init) => {
      const url = String(input)
      if (url.endsWith('/refresh')) {
        refreshes.push(JSON.parse(init.body).refresh_token)
        return Response.json({ code: 0, data: { access_token: 'b-new', refresh_token: 'refresh-b-new' } })
      }
      if (url.endsWith('/chat/completions')) {
        const auth = init.headers.Authorization
        sends.push(auth)
        return auth === 'Bearer b-new' ? sse(frame({ content: 'refreshed-ok' })) : new Response('{}', { status: 401 })
      }
      throw new Error(`unexpected offline request: ${url}`)
    }
    const chunks = await collect(adapters.get('raccoon').stream({ ...options, provider: 'raccoon' }))
    assert.deepEqual(refreshes, ['refresh-b'], 'refresh uses the actual model-filtered account')
    assert.deepEqual(sends, ['Bearer b', 'Bearer b-new'])
    assert.ok(chunks.some(row => row.type === 'text-delta' && row.text === 'refreshed-ok'))
    assert.equal(JSON.parse(creds.get('AUDIT_raccoon_a').value).access_token, 'a')
    creds.set('AUDIT_raccoon_b', { value: JSON.stringify({ ...credential('b'), expires_at: String(Date.now() - 1000) }) })
    refreshes.length = 0
    sends.length = 0
    await collect(adapters.get('raccoon').stream({ ...options, provider: 'raccoon' }))
    assert.deepEqual(refreshes, ['refresh-b'], 'expired credentials refresh B before sending')
    assert.deepEqual(sends, ['Bearer b-new'])
    console.log('ok  source wiring: qoder/qodercn/raccoon/loomy quota is not missing credentials; expiry and 401 refresh target B')
    await ctx.accountPool.clearModelRateLimits('audit-loomy-a')
    await ctx.accountPool.clearModelRateLimits('audit-loomy-b')
    await ctx.accountPool.setPermanentLocked('loomy', true)
    const loomySends = []
    auditFetch = async (input, init) => {
      const url = String(input)
      const token = new Headers(init?.headers).get('token')
      if (url.includes('/points/records')) {
        return Response.json({ code: '000000', data: {
          balance: token === 'b' ? 100 : 0, dailyBalance: token === 'a' ? 100 : 0, availableBalance: 100,
        } })
      }
      if (url.endsWith('/models')) return Response.json({ code: '000000', data: [] })
      if (url.endsWith('/chat/completions')) {
        loomySends.push(token)
        return token === 'a' ? new Response('{"message":"积分不足"}', { status: 402 }) : sse(frame({ content: 'loomy-ok' }))
      }
      throw new Error(`unexpected offline request: ${url}`)
    }
    await assert.rejects(collect(adapters.get('loomy').stream({ ...options, provider: 'loomy' })), { code: 'QUOTA_EXCEEDED' })
    assert.deepEqual(loomySends, ['a'], 'rotation must not consume locked permanent credits on B')
    await ctx.accountPool.setPermanentLocked('loomy', false)
    await collect(adapters.get('loomy').stream({ ...options, provider: 'loomy' }))
    assert.deepEqual(loomySends, ['a', 'b'], 'unlocked B remains usable while A is limited')
    console.log('ok  source loomy wiring: rotation preserves permanent-credit locks and model cooldowns')
  } finally {
    auditFetch = undefined
    globalThis.fetch = originalFetch
    await ctx.accountPool.setPermanentLocked('loomy', false)
    for (const { accountId, ref } of added) { await ctx.accountPool.removeAccount(accountId); creds.delete(ref) }
  }

  // ── #752：探测遇到上游 5xx / 非 JSON 时不能把整轮判成 UNKNOWN ─────────
  //
  // 真实缺陷：`probeCredential` 把 502 HTML 抛成普通 Error，`refresh()` 原样
  // 上抛，adapter 的 stream 在「取凭据」阶段就失败 —— 宿主归类 UNKNOWN 且不重试。
  // 同一时段的 chat 502 本来会按 SERVER 重试 5 次。这里锁死三条：
  //   1. 探测 502 HTML 重试 3 次后，聊天仍会真的发出，并按 chat 自己的路径失败；
  //   2. 200 + 100002 仍是 RefreshTokenExpiredError（不重试、不降级）；
  //   3. 第一次 502、第二次 200 能重试成功。
  {
    const defaultRef = 'LOOMY_ACCESS_TOKEN'
    const savedDefault = creds.get(defaultRef)
    const savedAudit = auditFetch
    const probeFixture = (ref, token) => {
      creds.set(ref, { value: JSON.stringify({
        access_token: token, userid: '123456789012345678', phone: '13800138000',
        expires_at: String(Date.now() - 1000),
      }) })
    }
    try {
      assert.equal(ctx.accountPool.listAccountsByProvider('loomy').length, 0,
        '#752 fixture uses the default Loomy credential, so no pool account may divert selection')

      // 1. 502 HTML：3 次探测都失败后，本轮必须继续走到 chat。
      probeFixture(defaultRef, 'probe-502-token')
      let probeCalls = 0, chatCalls = 0
      auditFetch = async (input, init) => {
        const url = String(input)
        if (url.includes('/points/records')) {
          probeCalls++
          return new Response('<html><body>502 Bad Gateway</body></html>', {
            status: 502, headers: { 'content-type': 'text/html' },
          })
        }
        if (url.endsWith('/models')) return Response.json({ code: '000000', data: [] })
        if (url.endsWith('/chat/completions')) {
          chatCalls++
          assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer probe-502-token',
            'the chat keeps using the existing credential instead of inventing a renewed one')
          return new Response('upstream chat unavailable', { status: 502 })
        }
        throw new Error(`unexpected offline request: ${url}`)
      }
      let failure
      try { await collect(adapters.get('loomy').stream({ ...options, provider: 'loomy' })) }
      catch (error) { failure = error }
      assert.ok(failure, 'the chat request itself still fails on the upstream 502')
      assert.equal(failure.code, 'SERVER', 'the failure is the chat request\'s own retryable 5xx, not the probe error')
      assert.notEqual(failure.name, 'RefreshTokenExpiredError')
      assert.equal(probeCalls, 3, 'transient probe failures are retried exactly three times')
      assert.equal(chatCalls, 1, 'the chat request is still sent after the probe gives up')

      // 1b. 同一账号紧接着再取一次凭据（排队重启的形态）：探测失败后的
      //     短宽限必须直接复用旧凭据，不能把三次探测和刷新预算再打一遍。
      probeCalls = 0
      chatCalls = 0
      auditFetch = async (input, init) => {
        const url = String(input)
        if (url.includes('/points/records')) {
          probeCalls++
          return new Response('<html>502</html>', { status: 502, headers: { 'content-type': 'text/html' } })
        }
        if (url.endsWith('/chat/completions')) {
          chatCalls++
          assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer probe-502-token')
          return new Response('still unavailable', { status: 502 })
        }
        throw new Error(`unexpected offline request: ${url}`)
      }
      await assert.rejects(collect(adapters.get('loomy').stream({ ...options, provider: 'loomy' })))
      assert.equal(probeCalls, 0, 'the same account does not probe again inside the grace window')
      assert.equal(chatCalls, 1, 'the queued retry still gets a real chat request')

      // 2. 200 + 100002：明确的登录失效仍然终态。
      const expiredRef = 'LOOMY_PROBE_100002_FIXTURE'
      probeFixture(expiredRef, 'probe-100002-token')
      probeCalls = 0
      auditFetch = async input => {
        const url = String(input)
        if (url.includes('/points/records')) {
          probeCalls++
          return Response.json({ code: '100002', desc: '登录已失效' })
        }
        throw new Error(`unexpected offline request: ${url}`)
      }
      await assert.rejects(
        ctx['our-free-model:loomyAuth'].refreshAccountCredential(expiredRef),
        error => error.name === 'RefreshTokenExpiredError' && /重新登录/.test(error.message),
      )
      assert.equal(probeCalls, 1, 'a definitive 100002 is not retried')

      // 2b. 混合状态：HTTP 429 的 JSON 体仍是 100002 时必须立即终止。
      const mixedRef = 'LOOMY_PROBE_429_100002_FIXTURE'
      probeFixture(mixedRef, 'probe-429-100002-token')
      probeCalls = 0
      auditFetch = async input => {
        const url = String(input)
        if (url.includes('/points/records')) {
          probeCalls++
          return Response.json({ code: '100002', desc: '登录已失效' }, {
            status: 429, headers: { 'content-type': 'application/json' },
          })
        }
        throw new Error(`unexpected offline request: ${url}`)
      }
      await assert.rejects(
        ctx['our-free-model:loomyAuth'].refreshAccountCredential(mixedRef),
        error => error.name === 'RefreshTokenExpiredError',
      )
      assert.equal(probeCalls, 1, '100002 is terminal even when the transport status is 429')

      // 3. 第一次 502、第二次 200：有限重试要真的救回来。
      const recoveredRef = 'LOOMY_PROBE_RECOVERY_FIXTURE'
      probeFixture(recoveredRef, 'probe-recovery-token')
      probeCalls = 0
      const startedAt = Date.now()
      auditFetch = async input => {
        const url = String(input)
        if (url.includes('/points/records')) {
          probeCalls++
          return probeCalls === 1
            ? new Response('<html>502</html>', { status: 502 })
            : Response.json({ code: '000000', data: { records: [] } })
        }
        throw new Error(`unexpected offline request: ${url}`)
      }
      await ctx['our-free-model:loomyAuth'].refreshAccountCredential(recoveredRef)
      assert.equal(probeCalls, 2, 'the second probe attempt succeeds')
      assert.ok(Date.now() - startedAt >= 150, 'the retry waits before the second attempt')

      // 4. 取消信号必须终止探测；不能继续发后面的重试。
      const abortRef = 'LOOMY_PROBE_ABORT_FIXTURE'
      probeFixture(abortRef, 'probe-abort-token')
      probeCalls = 0
      let startedResolve
      const started = new Promise(resolve => { startedResolve = resolve })
      auditFetch = async (_input, init) => {
        probeCalls++
        startedResolve()
        return await new Promise((_, reject) => {
          const abort = () => reject(init.signal.reason)
          if (init.signal.aborted) abort()
          else init.signal.addEventListener('abort', abort, { once: true })
        })
      }
      const controller = new AbortController()
      const pendingProbe = ctx['our-free-model:loomyAuth'].refreshAccountCredential(abortRef, undefined, undefined, controller.signal)
      await started
      controller.abort()
      await assert.rejects(pendingProbe, error => error.name === 'AbortError')
      assert.equal(probeCalls, 1, 'an aborted probe does not schedule the next two attempts')

      // 5. 不带登录失效业务码的 chat 401 可能来自中间代理，不应判定凭据失效。
      probeFixture(defaultRef, 'probe-auth-mask-token')
      probeCalls = 0
      chatCalls = 0
      auditFetch = async (input, init) => {
        const url = String(input)
        if (url.includes('/points/records')) {
          probeCalls++
          return new Response('<html>probe down</html>', { status: 502, headers: { 'content-type': 'text/html' } })
        }
        if (url.endsWith('/chat/completions')) {
          chatCalls++
          assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer probe-auth-mask-token')
          return new Response('unauthorized', { status: 401, headers: { 'content-type': 'application/json' } })
        }
        throw new Error(`unexpected offline request: ${url}`)
      }
      await assert.rejects(collect(adapters.get('loomy').stream({ ...options, provider: 'loomy' })), error => {
        assert.equal(error.code, 'SERVER')
        assert.equal(error.failure?.status, 401)
        return true
      })
      assert.equal(probeCalls, 0, 'a bare 401 does not trigger a credential probe')
      assert.equal(chatCalls, 1, 'a bare 401 does not replay the rejected chat')
      console.log('ok  #752 loomy probe: transient faults defer to chat, 100002 remains terminal, queue/abort/auth stay bounded')
    } finally {
      auditFetch = savedAudit
      if (savedDefault === undefined) creds.delete(defaultRef)
      else creds.set(defaultRef, savedDefault)
      for (const ref of ['LOOMY_PROBE_100002_FIXTURE', 'LOOMY_PROBE_429_100002_FIXTURE', 'LOOMY_PROBE_RECOVERY_FIXTURE', 'LOOMY_PROBE_ABORT_FIXTURE']) creds.delete(ref)
    }
  }
}

async function verifyLoopResumeEvents() {
  const { installLoopResume, isFiberDisposed } = await import('../vendor/channel-pack/src/loop-recovery.ts')
  assert.equal(isFiberDisposed({ isDisposed: true }), true)
  assert.equal(isFiberDisposed({ uid: null }), true)
  assert.equal(isFiberDisposed({ uid: 0 }), false)
  assert.equal(isFiberDisposed(undefined), false)
  const savedFlag = process.env.DSH_REASONING_LOOP_AUTO_RESUME
  const savedMax = process.env.DSH_REASONING_LOOP_AUTO_RESUME_MAX
  process.env.DSH_REASONING_LOOP_AUTO_RESUME = '1'
  process.env.DSH_REASONING_LOOP_AUTO_RESUME_MAX = '2'
  const flush = () => new Promise(resolve => queueMicrotask(resolve))
  try {
    for (const order of ['plugin-first', 'host-first']) {
      for (const action of ['resume-stop', 'input', 'pending-inbox', 'queued-next-turn', 'queued-next-step', 'modern-empty',
        'abort', 'abort-before-idle', 'completed', 'other-error', 'new-turn',
        'discarded', 'canceled-splice', 'agent-dispose', 'scope-dispose', 'replaced-agent', 'budget']) {
        const ctx = new RealContext()
        const statuses = [], delivered = []
        let withoutInitiator = 0
        ctx.provide('agents', { withoutInitiator(run) { withoutInitiator++; return run() } })
        ctx.on('api-session/status', (_id, running) => statuses.push(running))
        const forward = () => ctx.on('agent/status', ({ agent, status }) => ctx.emit('api-session/status', agent.id, status === 'running'))
        if (order === 'host-first') forward()
        const fiber = (ctx.use ?? ctx.plugin).call(ctx, scope => installLoopResume(scope))
        await new Promise(resolve => setImmediate(resolve))
        if (order === 'plugin-first') forward()
        const makeAgent = () => {
          const agent = {
            id: 'fixture-loop-agent', session: { id: 'fixture-loop-agent' }, status: 'running',
            inbox: { hasPending: false },
            followup(message) {
              assert.equal(agent.status, 'idle')
              delivered.push({ agent, message })
              ctx.emit('agent/inbox/inserted', { agent, message })
              ctx.emit('session/event', agent.session, { type: 'turn/start', data: { turn: delivered.length + 1 } })
              agent.status = 'running'
              ctx.emit('agent/status', { agent, status: 'running' })
            },
            cancel() {
              ctx.emit('session/event', agent.session, { type: 'agent/inbox/spliced', data: { outcome: 'canceled' } })
              ctx.emit('session/event', agent.session, { type: 'turn/end', data: { reason: { kind: 'aborted', reason: { kind: 'user' } } } })
              agent.status = 'idle'
              ctx.emit('agent/status', { agent, status: 'idle' })
            },
          }
          return agent
        }
        const agent = makeAgent()
        const failAndIdle = target => {
          target.status = 'running'
          ctx.emit('agent/error', { agent: target, error: { code: 'REASONING_LOOP' }, turn: 1, step: 1 })
          ctx.emit('session/event', target.session, {
            type: 'turn/end', data: { reason: { kind: 'error', error: { code: 'REASONING_LOOP' } } },
          })
          if (action === 'abort-before-idle') {
            ctx.emit('session/event', target.session, {
              type: 'turn/end', data: { reason: { kind: 'aborted', reason: { kind: 'user' } } },
            })
          }
          target.status = 'idle'
          ctx.emit('agent/status', { agent: target, status: 'idle' })
        }
        try {
          failAndIdle(agent)
          assert.equal(delivered.length, 0, 'followup never reenters synchronous idle dispatch')
          if (action === 'input') {
            agent.inbox.hasPending = true
            ctx.emit('agent/inbox/inserted', { agent, message: { id: 'human-input' } })
          } else if (action === 'pending-inbox') agent.inbox.hasPending = true
          else if (action === 'queued-next-turn') agent.inbox = { nextTurn: [{ id: 'human-turn' }], nextStep: [] }
          else if (action === 'queued-next-step') agent.inbox = { nextTurn: [], nextStep: [{ id: 'human-step' }] }
          else if (action === 'modern-empty') agent.inbox = { nextTurn: [], nextStep: [] }
          else if (action === 'abort') agent.cancel()
          else if (action === 'completed') ctx.emit('session/event', agent.session, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
          else if (action === 'other-error') ctx.emit('agent/error', { agent, error: { code: 'TRANSPORT' } })
          else if (action === 'new-turn') {
            agent.status = 'running'
            ctx.emit('agent/status', { agent, status: 'running' })
            agent.status = 'idle'
            ctx.emit('agent/status', { agent, status: 'idle' })
          } else if (action === 'discarded') ctx.emit('agent/inbox/discarded', { agent, message: { id: 'discarded' } })
          else if (action === 'canceled-splice') ctx.emit('session/event', agent.session, { type: 'agent/inbox/spliced', data: { outcome: 'canceled' } })
          else if (action === 'agent-dispose') {
            ctx.emit('agent/disposed', { agent })
            failAndIdle(agent)
          } else if (action === 'scope-dispose') {
            await fiber.dispose()
          } else if (action === 'replaced-agent') {
            ctx.emit('agent/disposed', { agent })
            const replacement = makeAgent()
            failAndIdle(replacement)
            ctx.emit('agent/inbox/inserted', { agent, message: { id: 'stale-old-agent-input' } })
            ctx.emit('session/event', agent.session, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
          }
          await flush()
          if (action === 'resume-stop' || action === 'budget' || action === 'replaced-agent' || action === 'modern-empty') {
            assert.equal(delivered.length, 1, `${order}/${action}`)
            assert.deepEqual(statuses.slice(-2), [false, true], 'host sees idle then running, never stale idle last')
            assert.equal(withoutInitiator, 1)
            if (action === 'replaced-agent') assert.notEqual(delivered[0].agent, agent)
            if (action === 'resume-stop') {
              agent.cancel()
              await flush()
              assert.equal(delivered.length, 1, 'user stop does not restart recovery')
              assert.equal(statuses.at(-1), false)
            } else if (action === 'budget') {
              failAndIdle(agent)
              await flush()
              assert.equal(delivered.length, 2)
              failAndIdle(agent)
              await flush()
              assert.equal(delivered.length, 2, 'self-inserted messages preserve the consecutive budget')
            }
          } else assert.equal(delivered.length, 0, `${order}/${action}: terminal/input/disposal invalidates queued recovery`)
        } finally {
          await fiber.dispose()
        }
      }
    }
    console.log('ok  source loop recovery: real Cordis listener ordering, user stop, terminal events, new turns, disposal and replacement')
  } finally {
    if (savedFlag === undefined) delete process.env.DSH_REASONING_LOOP_AUTO_RESUME
    else process.env.DSH_REASONING_LOOP_AUTO_RESUME = savedFlag
    if (savedMax === undefined) delete process.env.DSH_REASONING_LOOP_AUTO_RESUME_MAX
    else process.env.DSH_REASONING_LOOP_AUTO_RESUME_MAX = savedMax
  }
}

/**
 * 网关的 OpenAI 流式输出：`delta.tool_calls[]` 的 `id` 与 `function.name` 只能随该调用的首帧
 * 出现一次，`index` 必须是客户端能直接当下标的连续调用序号。
 * 官方客户端的流式累加器对这两个字段是**字符串拼接**（openai-python 的 `accumulate_delta`
 * 会把每帧的 name 追加），每帧重发就会把工具名拼成 `readreadread`，客户端随后报
 * 「未找到指定的工具」；DSH 侧 issue #20 记录的是同一机制的另一条通路。
 * 这里按客户端语义重放一遍，修复前会得到 `readread` 与翻倍的 id。
 */
async function verifyGatewayToolCallFrames() {
  const { toOpenAiSse } = await import('../vendor/channel-pack/src/openai-gateway/stream.ts')
  const upstream = async function* () {
    yield { type: 'reasoning-delta', text: '先想一下' } // 推理块占掉 DSH 的块 0
    yield { type: 'tool-call-delta', index: 1, id: 'call_a', name: 'read', argumentsDelta: '{"file":' }
    yield { type: 'tool-call-delta', index: 1, id: 'call_a', name: 'read', argumentsDelta: '"x.md"}' }
    yield { type: 'tool-call-delta', index: 2, id: 'call_b', name: 'write', argumentsDelta: '{}' }
    yield { type: 'finish', reason: { kind: 'tool-calls' } }
  }
  const frames = []
  for await (const chunk of toOpenAiSse(upstream(), 'chatcmpl-fixture', 'fixture-model')) {
    for (const part of chunk.split('\n\n')) {
      if (part.startsWith('data: ') && part !== 'data: [DONE]') frames.push(JSON.parse(part.slice('data: '.length)))
    }
  }
  const calls = frames.flatMap(frame => frame.choices?.[0]?.delta?.tool_calls ?? [])
  const callAt = index => calls.filter(call => call.index === index)
  assert.deepEqual(calls.map(call => call.index), [0, 0, 1], 'index 必须从 0 起连续编号，不能透传 DSH 的块序号')
  assert.deepEqual(callAt(0).filter(call => call.id !== undefined).map(call => call.id), ['call_a'], 'id 只随首帧发一次')
  assert.deepEqual(callAt(0).filter(call => call.function.name !== undefined).map(call => call.function.name), ['read'], 'function.name 只随首帧发一次')
  assert.equal(callAt(0).map(call => call.function.arguments).join(''), '{"file":"x.md"}', 'arguments 仍是每帧增量')
  assert.equal(callAt(1).map(call => call.function.arguments).join(''), '{}')
  const accumulated = []
  for (const call of calls) {
    const slot = accumulated[call.index] ?? { id: '', name: '', arguments: '' }
    slot.id += call.id ?? ''
    slot.name += call.function.name ?? ''
    slot.arguments += call.function.arguments ?? ''
    accumulated[call.index] = slot
  }
  assert.deepEqual(accumulated, [
    { id: 'call_a', name: 'read', arguments: '{"file":"x.md"}' },
    { id: 'call_b', name: 'write', arguments: '{}' },
  ], '按客户端累加器拼接后，工具名与 id 不能重复')
  console.log('ok  openai-gateway tool-call frames: id/name 只在首帧、index 从 0 起，客户端拼接后工具名不重复')
}
