// In-memory login, logout and refresh interleaving for both Qoder products.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { registerHooks, stripTypeScriptTypes } from 'node:module'
import { fileURLToPath } from 'node:url'
const root = new URL('../vendor/channel-pack/src/', import.meta.url).href
const kernel = new URL('./lib/channel-pack-kernel.mjs', import.meta.url).href
const cordis = `data:text/javascript,${encodeURIComponent(`export * from ${JSON.stringify(kernel)}; export class Context {}`)}`
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === '@deepseek-ai/cordis') return { url: cordis, shortCircuit: true }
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
  const { QoderAuth } = await import('../vendor/channel-pack/src/qoder-auth.ts')
  const { QODER, QODER_CN } = await import('../vendor/channel-pack/src/qoder-product.ts')
  for (const product of [QODER, QODER_CN]) {
    const store = new Map()
    const ctx = { provide() {}, logger: { warn() {} }, credentials: {
      async resolve(ref) { const value = store.get(ref); return value === undefined ? undefined : { value } },
      async set(ref, value) { store.set(ref, value) },
      async unset(ref) { store.delete(ref) },
    } }
    let loginNumber = 0, finishRefresh
    const fetcher = async (url, init) => {
      if (String(url).includes('/deviceToken/poll')) {
        const id = ++loginNumber
        return Response.json({ token: `token-${id}`, refresh_token: `refresh-${id}`, user_id: `uid-${id}` })
      }
      if (init?.method === 'POST') return new Promise(resolve => { finishRefresh = resolve })
      throw new Error('unexpected fixture request')
    }
    const auth = new QoderAuth(ctx, { product, fetcher })
    auth.scheduleRefresh = () => {}
    const [one, two] = await Promise.all([auth.startLogin({ refName: 'A' }), auth.startLogin({ refName: 'B' })])
    await Promise.all([one.result, two.result])
    assert.equal(JSON.parse(store.get('A')).access_token, 'token-1')
    assert.equal(JSON.parse(store.get('B')).access_token, 'token-2')
    const first = await auth.startLogin()
    await first.result
    const ref = auth.credentialRefName
    const oldRefresh = auth.refresh()
    await new Promise(resolve => setImmediate(resolve))
    await auth.logout()
    const again = await auth.startLogin()
    await again.result
    const newLogin = store.get(ref)
    finishRefresh(Response.json({ token: 'stale-refresh-token' }))
    await oldRefresh
    assert.equal(store.get(ref), newLogin, 'old refresh must not overwrite logout and new login')
    assert.equal(JSON.parse(store.get('A')).access_token, 'token-1')
    assert.equal(JSON.parse(store.get('B')).access_token, 'token-2')
    auth.stop()

    let finishLogin
    const delayed = new QoderAuth(ctx, { product, fetcher: async () => new Promise(resolve => { finishLogin = resolve }) })
    delayed.scheduleRefresh = () => {}
    const pendingLogin = await delayed.startLogin()
    await delayed.logout()
    finishLogin(Response.json({ token: 'login-after-logout', refresh_token: 'fixture-refresh', user_id: 'fixture-user' }))
    await pendingLogin.result.catch(() => {})
    assert.equal(store.has(ref), false, 'logging out during an unfinished default login must not restore the credential')
    delayed.stop()

    const waiters = []
    const overlapping = new QoderAuth(ctx, { product, fetcher: async () => new Promise(resolve => waiters.push(resolve)) })
    overlapping.scheduleRefresh = () => {}
    const older = await overlapping.startLogin()
    const newer = await overlapping.startLogin()
    waiters[1](Response.json({ token: 'newer-login', user_id: 'newer-user' }))
    await newer.result
    waiters[0](Response.json({ token: 'older-login', user_id: 'older-user' }))
    await assert.rejects(older.result, /登录已取消/)
    assert.equal(JSON.parse(store.get(ref)).access_token, 'newer-login')
    overlapping.stop()

    // A late response after deletion must not persist the cancelled login.
    let finishRemoved
    const orphan = new QoderAuth(ctx, { product, fetcher: async () => new Promise(resolve => { finishRemoved = resolve }) })
    orphan.scheduleRefresh = () => {}
    const removedLogin = await orphan.startLogin({ refName: 'PENDING_ACCOUNT' })
    await removedLogin.close()
    await ctx.credentials.unset('PENDING_ACCOUNT')
    finishRemoved(Response.json({ token: 'orphan-fixture', user_id: 'fixture-user' }))
    await assert.rejects(removedLogin.result, /登录已取消/)
    assert.equal(store.has('PENDING_ACCOUNT'), false)
    orphan.stop()

    // A fetch implementation may ignore AbortSignal: close must return without
    // waiting for the response, and the delayed result must never be persisted.
    let lateFetch
    const heldNetwork = new QoderAuth(ctx, { product, fetcher: async () => new Promise(resolve => { lateFetch = resolve }) })
    heldNetwork.scheduleRefresh = () => {}
    const networkLogin = await heldNetwork.startLogin({ refName: 'CLOSED_NETWORK' })
    await Promise.race([networkLogin.close(), new Promise((_, reject) => setTimeout(() => reject(new Error('close blocked on network')), 200))])
    lateFetch(Response.json({ token: 'late-network', user_id: 'fixture-user' }))
    await assert.rejects(networkLogin.result, /取消/)
    assert.equal(store.has('CLOSED_NETWORK'), false)
    heldNetwork.stop()

    // Credential storage is already running when close is called. RPC awaits
    // close before deleting, so close must wait for that write to settle.
    let finishWrite, writeStarted
    const writeEntered = new Promise(resolve => { writeStarted = resolve })
    const slowCtx = { ...ctx, credentials: { ...ctx.credentials, async set(refName, value) {
      if (refName === 'CLOSED_WRITE') {
        writeStarted()
        await new Promise(resolve => { finishWrite = resolve })
      }
      store.set(refName, value)
    } } }
    const heldWrite = new QoderAuth(slowCtx, { product, fetcher: async () => Response.json({ token: 'late-write', user_id: 'fixture-user' }) })
    heldWrite.scheduleRefresh = () => {}
    const writeLogin = await heldWrite.startLogin({ refName: 'CLOSED_WRITE' })
    await writeEntered
    let closed = false
    const closeDone = writeLogin.close().then(async () => { closed = true; await slowCtx.credentials.unset('CLOSED_WRITE') })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(closed, false, 'close must wait for a credential write already in progress')
    finishWrite()
    await closeDone
    await writeLogin.result.catch(() => {})
    assert.equal(store.has('CLOSED_WRITE'), false, 'delete must happen after pending credential write')
    heldWrite.stop()
  }
  console.log('qoder login isolation: PASS')
} finally { hooks.deregister() }
