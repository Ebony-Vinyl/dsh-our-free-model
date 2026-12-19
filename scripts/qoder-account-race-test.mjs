// In-memory Qoder accounts and deferred network responses; no user state is read.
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
    const pending = []
    const fetcher = async (_url, init) => {
      const request = JSON.parse(init.body)
      return new Promise(resolve => pending.push({ request, resolve }))
    }
    const auth = new QoderAuth(ctx, { product, fetcher })
    auth.scheduleRefresh = () => {}
    const credential = id => JSON.stringify({ access_token: `old-${id}`, security_oauth_token: `old-${id}`, refresh_token: `refresh-${id}`, machine_id: `machine-${id}`, uid: `uid-${id}` })
    store.set('A', credential('a')); store.set('B', credential('b'))
    const a = auth.refreshAccountCredential('A')
    const b = auth.refreshAccountCredential('B')
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(pending.length, 2)
    pending[1].resolve(Response.json({ token: 'new-b', refresh_token: 'refresh-new-b' }))
    await b
    pending[0].resolve(Response.json({ token: 'new-a', refresh_token: 'refresh-new-a' }))
    await a
    assert.equal(JSON.parse(store.get('A')).access_token, 'new-a')
    assert.equal(JSON.parse(store.get('B')).access_token, 'new-b')

    const deleted = auth.refreshAccountCredential('A')
    await new Promise(resolve => setImmediate(resolve))
    store.delete('A')
    pending[2].resolve(Response.json({ token: 'stale-after-delete' }))
    await deleted.catch(() => {})
    assert.equal(store.has('A'), false, 'a deleted account must not be recreated by an in-flight refresh')

    store.set('A', credential('a'))
    const relogin = auth.refreshAccountCredential('A')
    await new Promise(resolve => setImmediate(resolve))
    const replacement = credential('new-login')
    store.set('A', replacement)
    pending[3].resolve(Response.json({ token: 'stale-after-login' }))
    await relogin.catch(() => {})
    assert.equal(store.get('A'), replacement, 'in-flight refresh must not overwrite a new sign-in')

    store.set('A', credential('a'))
    const changes = []
    const pool = {
      async listAccounts() { return [{ id: 'a', credentialRef: 'A', refreshable: true }] },
      async updateAccount(id, value) { changes.push([id, value]) },
    }
    const scheduled = auth.refreshAll(pool)
    await new Promise(resolve => setImmediate(resolve))
    store.set('A', replacement)
    pending[4].resolve(new Response('expired', { status: 401 }))
    await scheduled
    assert.equal(store.get('A'), replacement)
    assert.equal(changes.some(([, value]) => value.refreshable === false), false, 'old rejection must not mark the new account expired')
    auth.stop()
  }
  console.log('qoder account races: PASS')
} finally { hooks.deregister() }
