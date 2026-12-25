// Offline Qoder regression using the community plugin's 101400 failure shape.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { registerHooks, stripTypeScriptTypes } from 'node:module'
import { fileURLToPath } from 'node:url'
const root = new URL('../vendor/channel-pack/src/', import.meta.url).href
const kernel = new URL('./lib/channel-pack-kernel.mjs', import.meta.url).href
const cordis = `data:text/javascript,${encodeURIComponent(`export * from ${JSON.stringify(kernel)}; export class Context {}`)}`
const llm = `data:text/javascript,${encodeURIComponent(`export * from ${JSON.stringify(kernel)}; export class LlmError extends Error { constructor(message, code, options) { super(message); this.code = code; this.options = options } }; export const isQuotaExceededError = error => error?.code === 'QUOTA_EXCEEDED'`)}`
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === '@deepseek-ai/cordis') return { url: cordis, shortCircuit: true }
    if (specifier === '@deepseek-ai/dsh-llm') return { url: llm, shortCircuit: true }
    if (specifier.startsWith('@deepseek-ai/')) return { url: kernel, shortCircuit: true }
    if (context.parentURL?.startsWith(root) && specifier.endsWith('.js')) {
      const url = new URL(specifier.replace(/\.js$/, '.ts'), context.parentURL).href
      if (fs.existsSync(fileURLToPath(url))) return { url, shortCircuit: true }
    }
    return next(specifier, context)
  },
  load(url, context, next) {
    if (url.startsWith(root) && url.endsWith('.ts')) return { format: 'module', shortCircuit: true,
      source: stripTypeScriptTypes(fs.readFileSync(fileURLToPath(url), 'utf8'), { mode: 'transform' }) }
    return next(url, context)
  },
})
try {
  const { QoderAdapter } = await import('../vendor/channel-pack/src/qoder-adapter.ts')
  const { QODER, QODER_CN } = await import('../vendor/channel-pack/src/qoder-product.ts')
  const message = '当前模型请求暂时受限，请稍后重试。'
  const inner = { code: 'insufficient_quota', type: 'permission_denied_error', message }
  const failure = { code: '101400', upstream_code: inner.code, upstream_type: inner.type,
    message: `event: error\ndata: ${JSON.stringify({ error: inner })}\n\n`, retryable: false }
  for (const product of [QODER, QODER_CN]) for (const transport of ['http', 'sse']) {
    let refreshes = 0, sends = 0
    const credential = { uid: 'fixture-uid', machine_id: 'fixture-machine', access_token: 'fixture-token', refresh_token: 'fixture-refresh' }
    const adapter = new QoderAdapter({ product, credentialRef: 'FIXTURE', resolveCredential: async () => credential,
      refresh: async () => { refreshes++ },
      fetchImpl: async () => {
        sends++
        if (transport === 'http') return Response.json(failure, { status: 403 })
        return new Response(`data: ${JSON.stringify({ statusCodeValue: 403, body: JSON.stringify(failure) })}\n\n`)
      },
    })
    await assert.rejects(async () => {
      for await (const _ of adapter.stream({ model: 'qfmodel', messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }] })) {}
    }, error => error.code === 'QUOTA_EXCEEDED', `${product.id} ${transport} must be quota`)
    assert.equal(refreshes, 0, 'quota must not renew a valid sign-in')
    assert.equal(sends, 1)
  }
  for (const product of [QODER, QODER_CN]) {
    let refreshes = 0
    const credential = { uid: 'fixture-uid', machine_id: 'fixture-machine', access_token: 'fixture-token', refresh_token: 'fixture-refresh' }
    const adapter = new QoderAdapter({ product, credentialRef: 'FIXTURE', resolveCredential: async () => credential,
      refresh: async () => { refreshes++ },
      fetchImpl: async () => Response.json({ code: 110, message: '限制' }, { status: 403 }),
    })
    await assert.rejects(async () => {
      for await (const _ of adapter.stream({ model: 'qfmodel', messages: [] })) {}
    }, error => error.code === 'QUOTA_EXCEEDED', 'business code 110 must be read from the HTTP response body')
    assert.equal(refreshes, 0)
  }
  const { isQoderUpstreamQuota } = await import('../vendor/channel-pack/src/qoder-errors.ts')
  assert.equal(isQoderUpstreamQuota({ code: 101400, upstream_code: 'other' }), false)
  assert.equal(isQoderUpstreamQuota({ code: 105, upstream_code: 'insufficient_quota' }), false)
  {
    const a = { uid: 'uid-a', machine_id: 'machine-a', access_token: 'token-a' }
    const b = { uid: 'uid-b', machine_id: 'machine-b', access_token: 'token-b' }
    let sends = 0, marks = 0
    const pool = {
      updateModelRateLimit: async () => { marks++ },
      getAvailableAccount: async () => ({ entry: { id: 'b' }, credential: b }),
    }
    const text = { choices: [{ delta: { content: 'partial output' } }] }
    const adapter = new QoderAdapter({ product: QODER, credentialRef: 'FIXTURE', accountPool: pool,
      resolveCredential: async () => a, currentAccountId: () => 'a', refresh: async () => {},
      fetchImpl: async () => {
        sends++
        return new Response(`data: ${JSON.stringify({ body: JSON.stringify(text) })}\n\ndata: ${JSON.stringify({ body: JSON.stringify({ code: 110, message: 'limit' }) })}\n\n`)
      },
    })
    const chunks = []
    await assert.rejects(async () => {
      for await (const chunk of adapter.stream({ model: 'qfmodel', messages: [] })) chunks.push(chunk)
    }, error => error.code === 'QUOTA_EXCEEDED')
    assert.ok(chunks.some(chunk => chunk.type === 'text-delta' && chunk.text === 'partial output'))
    assert.equal(sends, 1, 'quota after output must not replay the request on a different account')
    assert.equal(marks, 0, 'this check must not modify account state after partial output')
  }
  {
    const { createChannelFetch } = await import('../vendor/channel-pack/src/channel-fetch.ts')
    const { QoderAuth } = await import('../vendor/channel-pack/src/qoder-auth.ts')
    for (const product of [QODER, QODER_CN]) {
      const calls = []
      const network = createChannelFetch({ environment: {}, platform: 'win32', readSystemProxy: async () => '', fetchImpl: async (url, init) => {
        calls.push({ url: String(url), init })
        assert.equal(init?.dispatcher, undefined, 'no proxy means direct request')
        if (String(url).includes('/deviceToken/poll')) return Response.json({ token: 'fixture-token', user_id: 'fixture-user' })
        const text = { choices: [{ delta: { content: 'direct-fixture' } }] }
        return new Response(`data: ${JSON.stringify({ body: JSON.stringify(text) })}\n\ndata: [DONE]\n\n`)
      } })
      const storage = new Map()
      const ctx = { provide() {}, credentials: {
        set: async (ref, value) => { storage.set(ref, value) },
        resolve: async ref => storage.has(ref) ? { value: storage.get(ref) } : undefined,
      } }
      const auth = new QoderAuth(ctx, { product, fetcher: network.fetch })
      auth.scheduleRefresh = () => {}
      const login = await auth.startLogin({ refName: 'FIXTURE' })
      const credential = JSON.parse((await login.result).access)
      const adapter = new QoderAdapter({ product, credentialRef: 'FIXTURE', resolveCredential: async () => credential,
        refresh: async () => { throw new Error('unexpected refresh') }, fetchImpl: network.fetch })
      const chunks = []
      for await (const chunk of adapter.stream({ model: 'qfmodel', messages: [] })) chunks.push(chunk)
      assert.ok(chunks.some(chunk => chunk.type === 'text-delta' && chunk.text === 'direct-fixture'))
      assert.equal(calls.length, 2, 'login and inference both use the injected direct route')
      auth.stop()
      await network.close()
    }
  }
  for (const product of [QODER, QODER_CN]) {
    let sends = 0, refreshes = 0
    let credential = { uid: 'fixture-uid', machine_id: 'fixture-machine', access_token: 'old-token', refresh_token: 'fixture-refresh' }
    const adapter = new QoderAdapter({ product, credentialRef: 'FIXTURE', resolveCredential: async () => credential,
      refresh: async () => { refreshes++; credential = { ...credential, access_token: 'new-token' } },
      fetchImpl: async () => {
        sends++
        const body = sends === 1 ? { code: '105', message: 'Login expired' } : { choices: [{ delta: { content: 'resumed' } }] }
        return new Response(`data: ${JSON.stringify({ statusCodeValue: sends === 1 ? 403 : 200, body: JSON.stringify(body) })}\n\n`)
      },
    })
    const chunks = []
    for await (const chunk of adapter.stream({ model: 'qfmodel', messages: [] })) chunks.push(chunk)
    assert.equal(refreshes, 1, 'a 105 in an SSE envelope should renew once')
    assert.equal(sends, 2)
    assert.ok(chunks.some(chunk => chunk.type === 'text-delta' && chunk.text === 'resumed'))
  }
  {
    let sends = 0, refreshes = 0
    let credential = { uid: 'fixture-uid', machine_id: 'fixture-machine', access_token: 'old-token' }
    const adapter = new QoderAdapter({ product: QODER, credentialRef: 'FIXTURE', resolveCredential: async () => credential,
      refresh: async () => { refreshes++; credential = { ...credential, access_token: 'new-token' } },
      fetchImpl: async () => {
        sends++
        return sends === 1 ? Response.json({ code: 105, message: 'Billing daily count exceeded' }, { status: 403 })
          : new Response('data: [DONE]\n\n')
      },
    })
    for await (const _ of adapter.stream({ model: 'qfmodel', messages: [] })) {}
    assert.equal(refreshes, 1, 'explicit login-expired code 105 must take priority over billing words')
  }
  for (const partial of [false, true]) {
    let sends = 0, refreshes = 0
    const credential = { uid: 'fixture-uid', machine_id: 'fixture-machine', access_token: 'fixture-token' }
    const adapter = new QoderAdapter({ product: QODER_CN, credentialRef: 'FIXTURE', resolveCredential: async () => credential,
      refresh: async () => { refreshes++ }, fetchImpl: async () => {
        sends++
        const text = { choices: [{ delta: { content: 'partial output' } }] }
        const body = { code: 105, message: 'Login expired' }
        return new Response(`${partial ? `data: ${JSON.stringify({ body: JSON.stringify(text) })}\n\n` : ''}data: ${JSON.stringify({ body: JSON.stringify(body) })}\n\n`)
      },
    })
    await assert.rejects(async () => {
      for await (const _ of adapter.stream({ model: 'qfmodel', messages: [] })) {}
    }, error => error.code === 'AUTH')
    assert.equal(refreshes, partial ? 0 : 1)
    assert.equal(sends, partial ? 1 : 2)
  }
  console.log('qoder community quota: PASS')
} finally { hooks.deregister() }
