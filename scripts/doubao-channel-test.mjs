/**
 * 豆包适配器 / 登录取消回归。
 *
 * 覆盖维护者评审中点名的四类行为：
 * 1. 429 → 按模型写账号级冷却并换号；
 * 2. 710022004 风控 → 终态，同一请求绝不重发；
 * 3. 首 token 超时与普通 chunk 空闲超时分开；
 * 4. 登录提交与取消的原子结果。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { registerHooks } from 'node:module'

const kernel = new URL('./lib/channel-pack-kernel.mjs', import.meta.url).href
const llmKernel = `data:text/javascript,${encodeURIComponent(`
export * from ${JSON.stringify(kernel)}
export class LlmError extends Error {
  constructor(message, code, options) {
    super(message, options)
    this.code = code
    this.status = options?.status
    this.failure = Object.freeze({
      message, code,
      ...(options?.status === undefined ? {} : { status: options.status }),
      ...(options?.providerRetryAfterMs === undefined ? {} : { providerRetryAfterMs: options.providerRetryAfterMs }),
    })
  }
}
`)}`
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === '@deepseek-ai/dsh-llm') return { url: llmKernel, shortCircuit: true }
    return specifier.startsWith('@deepseek-ai/') ? { url: kernel, shortCircuit: true } : next(specifier, context)
  },
})

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-doubao-adapter-'))
const keys = ['DSH_HOME', 'DSH_CHANNEL_PACK_STATE_DIR', 'DSH_OPENAI_GATEWAY_ENABLED', 'DSH_DOUBAO_COOKIE', 'DSH_DOUBAO_FIRST_TOKEN_TIMEOUT_MS']
const savedEnv = Object.fromEntries(keys.map(key => [key, process.env[key]]))
for (const key of keys) delete process.env[key]
process.env.DSH_HOME = scratch
process.env.DSH_CHANNEL_PACK_STATE_DIR = scratch
process.env.DSH_OPENAI_GATEWAY_ENABLED = '0'

const savedFetch = globalThis.fetch
let auditFetch
globalThis.fetch = async (input, init) => {
  if (auditFetch) return auditFetch(input, init)
  throw new Error('离线测试禁止外部请求')
}

const creds = new Map()
const adapters = new Map()
const routes = []
const dispose = []
const container = {
  profileContext: { home: scratch },
  platform: { channelHome: scratch },
  credentials: {
    resolve: async ref => creds.has(ref) ? { value: creds.get(ref) } : undefined,
    describe: async () => undefined,
    set: async (ref, value) => { creds.set(ref, value) },
    unset: async ref => { creds.delete(ref) },
  },
  logger: { info() {}, warn() {}, error() {} },
  llm: {
    registerAdapter(providers, adapter) { for (const provider of providers) adapters.set(provider, adapter) },
    listProviders: () => [],
  },
  connection: { fetch: { register(route) { routes.push(route) } } },
  get(name) { return this[name] },
  provide(name, value) { this[name] = value },
  effect(body) { const cleanup = body(); if (typeof cleanup === 'function') dispose.push(cleanup) },
  inject(names, body) { if (names.every(name => this[name] !== undefined)) body(this) },
  emit() {},
}
const ctx = container

const cookie = suffix => `sessionid=fixture-${suffix}; sessionid_ss=fixture-${suffix}; sid_tt=fixture-${suffix}; uid_tt=fixture-${suffix}; ttwid=fixture`
const credential = suffix => JSON.stringify({
  version: 1,
  cookieHeader: cookie(suffix),
  pairs: Object.fromEntries(cookie(suffix).split('; ').map(part => part.split('='))),
  savedAt: Date.now(),
})
const sse = text => new Response(
  `id:1\nevent:STREAM_MSG_NOTIFY\ndata:${JSON.stringify({ block_type: 10000, block_id: 'fixture-text', content: { text_block: { text } } })}\n\n`
  + 'id:2\nevent:SSE_REPLY_END\ndata:{}\n\n',
  { headers: { 'content-type': 'text/event-stream' } },
)
const catalog = { data: { entry_list: [{
  action_bar_key: 'coco_deep_thinking',
  active_switch_conf: { menu_conf_v2: { model_list: { item_list: [{ model_item_key: '0', name: '豆包快速' }] } } },
}] } }
const collect = async (adapter, options) => {
  const chunks = []
  for await (const chunk of adapter.stream(options)) chunks.push(chunk)
  return chunks
}
const textOf = chunks => chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join('')

try {
  const pack = await import('../vendor/channel-pack/pack.js')
  pack.apply(ctx, { disableOpencode: true })
  await new Promise(resolve => setImmediate(resolve))
  const pool = ctx.accountPool
  assert.ok(pool, '账号池应已装配')
  const route = routes.find(row => row.path === '/api/channel-pack')
  assert.ok(route, '渠道 RPC 路由应已注册')
  const rpc = async (method, payload) => {
    const response = await route.fetch(new Request('http://localhost/api/channel-pack', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId: 'doubao-test', method: 'channel-pack', payload: { method, payload } }),
    }))
    const body = (await response.json()).result
    assert.equal(body.ok, true, JSON.stringify(body.error))
    return body.value
  }
  const adapter = adapters.get('doubao')
  assert.ok(adapter, '豆包适配器应已注册')

  for (const [id, ref, suffix] of [
    ['doubao-fixture-a', 'DOUBAO_FIXTURE_A', 'a'],
    ['doubao-fixture-b', 'DOUBAO_FIXTURE_B', 'b'],
  ]) {
    creds.set(ref, credential(suffix))
    await pool.addAccount({
      id, provider: 'doubao', nickname: `豆包 ${suffix}`, enabled: true,
      credentialRef: ref, refreshable: false, createdAt: Date.now(),
    })
  }

  // 1. 429 → 标记 A 的模型 0，换 B 后成功；请求只重发一次。
  {
    let chatCalls = 0
    const seenAccounts = []
    auditFetch = async (input, init) => {
      const url = String(input)
      if (url.includes('/alice/slot/action_bar_v3/brief_list')) return Response.json(catalog)
      if (url.includes('/chat/completion')) {
        chatCalls++
        const header = new Headers(init?.headers).get('cookie') ?? ''
        seenAccounts.push(header.includes('fixture-a') ? 'a' : header.includes('fixture-b') ? 'b' : '?')
        if (chatCalls === 1) {
          return new Response(JSON.stringify({ code: 429, msg: 'slow down' }), {
            status: 429,
            headers: { 'content-type': 'application/json', 'retry-after': '60' },
          })
        }
        return sse('doubao-rotation-ok')
      }
      throw new Error(`unexpected request: ${url}`)
    }
    const chunks = await collect(adapter, {
      provider: 'doubao', model: '0',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    })
    assert.equal(textOf(chunks), 'doubao-rotation-ok')
    assert.equal(chatCalls, 2, '限流后只换一次账号，不无限重发')
    assert.deepEqual(seenAccounts, ['a', 'b'])
    const resetAt = pool.findAccount('doubao-fixture-a').modelRateLimits?.['0']
    assert.ok(typeof resetAt === 'number' && resetAt > Date.now(), 'A 的模型 0 应写入冷却')
    assert.equal(pool.findAccount('doubao-fixture-b').modelRateLimits?.['0'], undefined, 'B 不应被误标')
    await pool.clearModelRateLimits('doubao-fixture-a', ['0'])
    console.log('ok  doubao adapter: 429 marks account/model and rotates once')
  }

  // 2. 风控 710022004 是终态：即使还有 B，也不能重发。
  {
    let chatCalls = 0
    auditFetch = async input => {
      const url = String(input)
      if (url.includes('/chat/completion')) {
        chatCalls++
        return new Response('id:1\nevent:STREAM_ERROR\ndata:{"code":710022004,"message":"risk"}\n\n', {
          headers: { 'content-type': 'text/event-stream' },
        })
      }
      throw new Error(`unexpected request: ${url}`)
    }
    const error = await collect(adapter, {
      provider: 'doubao', model: '0',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    }).catch(error => error)
    assert.equal(error.code, 'PERMISSION')
    assert.equal(chatCalls, 1, '风控终态不得重发同一请求')
    assert.equal(pool.findAccount('doubao-fixture-a').modelRateLimits?.['0'], undefined, '风控不应写成限流')
    console.log('ok  doubao adapter: risk control is terminal and is not retried')
  }

  // 3. 首 token 超时独立于 chunk 空闲超时。
  {
    process.env.DSH_DOUBAO_FIRST_TOKEN_TIMEOUT_MS = '25'
    let chatCalls = 0
    auditFetch = async input => {
      if (String(input).includes('/chat/completion')) {
        chatCalls++
        return new Response(new ReadableStream({ start() {} }), { headers: { 'content-type': 'text/event-stream' } })
      }
      throw new Error(`unexpected request: ${String(input)}`)
    }
    const startedAt = Date.now()
    const error = await collect(adapter, {
      provider: 'doubao', model: '0',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    }).catch(error => error)
    assert.equal(error.code, 'TIMEOUT')
    assert.match(error.message, /first-token/)
    assert.ok(Date.now() - startedAt < 1_000, '首 token 预算应小于普通 300s 空闲预算')
    assert.equal(chatCalls, 1)
    delete process.env.DSH_DOUBAO_FIRST_TOKEN_TIMEOUT_MS
    console.log('ok  doubao adapter: first-token budget is applied before normal idle timeout')
  }

  // 4. 两个账号都被限流时，在发请求前给出全限流诊断。
  {
    const resetAt = Date.now() + 60_000
    await pool.updateModelRateLimit('doubao-fixture-a', '0', resetAt)
    await pool.updateModelRateLimit('doubao-fixture-b', '0', resetAt)
    let chatCalls = 0
    auditFetch = async input => {
      if (String(input).includes('/chat/completion')) chatCalls++
      throw new Error(`unexpected request: ${String(input)}`)
    }
    const error = await collect(adapter, {
      provider: 'doubao', model: '0',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    }).catch(error => error)
    assert.equal(error.code, 'RATE_LIMIT')
    assert.match(error.message, /均(在)?限流|后可重试/)
    assert.equal(chatCalls, 0, '全限流必须在发请求前拒绝')
    await pool.clearModelRateLimits('doubao-fixture-a')
    await pool.clearModelRateLimits('doubao-fixture-b')
    console.log('ok  doubao adapter: all-accounts-limited is diagnosed before the request')
  }

  // 5. RPC login.cancel：只有 cancelled/none 才删占位账号，committed 必须保留。
  {
    await pool.addAccount({
      id: 'doubao-cancel-rpc', provider: 'doubao', nickname: 'cancel-rpc', enabled: true,
      credentialRef: 'DOUBAO_CANCEL_RPC', refreshable: false, createdAt: Date.now(),
    })
    const cancelled = await rpc('login.cancel', { accountId: 'doubao-cancel-rpc', provider: 'doubao' })
    assert.equal(cancelled.outcome, 'none')
    assert.equal(pool.findAccount('doubao-cancel-rpc'), undefined, '无凭据占位账号应删除')

    const committedRef = 'DOUBAO_COMMIT_RPC'
    const committedCredential = {
      version: 1,
      cookieHeader: cookie('rpc'),
      pairs: Object.fromEntries(cookie('rpc').split('; ').map(part => part.split('='))),
      savedAt: Date.now(),
    }
    await pool.addAccount({
      id: 'doubao-commit-rpc', provider: 'doubao', nickname: 'commit-rpc', enabled: true,
      credentialRef: committedRef, refreshable: false, createdAt: Date.now(),
    })
    await ctx.doubaoAuth.persistLogin(committedCredential, { refName: committedRef })
    const committed = await rpc('login.cancel', { accountId: 'doubao-commit-rpc', provider: 'doubao' })
    assert.equal(committed.outcome, 'committed')
    assert.ok(pool.findAccount('doubao-commit-rpc'), '已提交凭据的账号不能被取消删掉')
    assert.ok(creds.has(committedRef))
    await pool.removeAccount('doubao-commit-rpc')
    creds.delete(committedRef)
    console.log('ok  doubao login RPC: cancel removes placeholder only when no credential was committed')
  }

  // 6. 取消先到：不写凭据，结果显式 cancelled。
  {
    process.env.DSH_DOUBAO_COOKIE = cookie('cancel')
    let enteredInfo
    let releaseInfo
    const infoStarted = new Promise(resolve => { enteredInfo = resolve })
    const infoGate = new Promise(resolve => { releaseInfo = resolve })
    auditFetch = async input => {
      const url = String(input)
      if (!url.includes('/passport/account/info/v2/')) throw new Error(`unexpected request: ${url}`)
      enteredInfo()
      await infoGate
      return Response.json({ data: { screen_name: 'cancel-test' } })
    }
    const ref = 'DOUBAO_CANCEL_FIXTURE'
    const flow = await ctx.doubaoAuth.startLogin({ refName: ref })
    await infoStarted
    const outcome = await ctx.doubaoAuth.cancelLogin(ref)
    releaseInfo()
    await assert.rejects(flow.result, error => error.name === 'DoubaoLoginCancelledError')
    assert.equal(outcome, 'cancelled')
    assert.equal(creds.has(ref), false, '取消后不得留下孤儿凭据')
    delete process.env.DSH_DOUBAO_COOKIE
    console.log('ok  doubao login: cancel-before-commit leaves no credential')
  }

  // 7. 提交先到：取消必须返回 committed，账号/凭据都保留。
  {
    process.env.DSH_DOUBAO_COOKIE = cookie('commit')
    auditFetch = async input => {
      const url = String(input)
      if (!url.includes('/passport/account/info/v2/')) throw new Error(`unexpected request: ${url}`)
      return Response.json({ data: { screen_name: 'commit-test' } })
    }
    const originalSet = ctx.credentials.set
    let enteredSet
    let releaseSet
    const setStarted = new Promise(resolve => { enteredSet = resolve })
    const setGate = new Promise(resolve => { releaseSet = resolve })
    ctx.credentials.set = async (ref, value) => {
      enteredSet()
      await setGate
      await originalSet(ref, value)
    }
    const ref = 'DOUBAO_COMMIT_FIXTURE'
    try {
      const flow = await ctx.doubaoAuth.startLogin({ refName: ref })
      await setStarted
      const pendingCancel = ctx.doubaoAuth.cancelLogin(ref)
      // 让取消先排队，再放行提交；锁内顺序由 auth 负责。
      await new Promise(resolve => setImmediate(resolve))
      releaseSet()
      const outcome = await pendingCancel
      const result = await flow.result
      assert.equal(outcome, 'committed')
      assert.equal(JSON.parse(result.access).nickname, 'commit-test')
      assert.ok(creds.has(ref), '已提交的凭据不能被取消删掉')
    } finally {
      ctx.credentials.set = originalSet
      delete process.env.DSH_DOUBAO_COOKIE
      creds.delete(ref)
    }
    console.log('ok  doubao login: commit wins the race and cancel reports committed')
  }
} finally {
  for (const cleanup of dispose.reverse()) await cleanup()
  globalThis.fetch = savedFetch
  for (const key of keys) {
    if (savedEnv[key] === undefined) delete process.env[key]
    else process.env[key] = savedEnv[key]
  }
  hooks.deregister()
  fs.rmSync(scratch, { recursive: true, force: true })
}
console.log('\nall doubao channel checks passed')
