import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
const isolatedState = mkdtempSync(join(realpathSync(tmpdir()), 'channel-state-'))
process.env.DSH_CHANNEL_PACK_STATE_DIR = isolatedState
process.on('exit', () => rmSync(isolatedState, { recursive: true, force: true }))
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
async function load(channel) {
  const result = await build({ entryPoints: [`vendor/channel-pack/src/${channel}-auth.ts`], bundle: true, platform: 'node', format: 'cjs', write: false, packages: 'external', plugins: [{ name: 'host', setup(b) {
    b.onResolve({ filter: /^@deepseek-ai\/(cordis|dsh-credentials|dsh-llm)$/ }, x => ({ path: x.path, namespace: 'host' }))
    b.onLoad({ filter: /.*/, namespace: 'host' }, x => ({ loader: 'js', contents: x.path.endsWith('cordis') ? 'export class Service { constructor(ctx) { this.ctx = ctx } }' : x.path.endsWith('dsh-credentials') ? 'export const credentialRef = x => x' : 'export class LlmError extends Error {}' }))
  } }] })
  const module = { exports: {} }
  new Function('module', 'exports', 'require', result.outputFiles[0].text)(module, module.exports, require)
  return channel === 'cline' ? module.exports.ClineAuth : module.exports.TraeAuth
}
function gate() { let release; const promise = new Promise(r => { release = r }); return { promise, release } }
function credential(id) { return JSON.stringify({ access_token: `access-${id}`, refresh_token: `refresh-${id}`, uid: id, machine_id: 'fixture', device_id: 'fixture', expire_time: 1 }) }

for (const channel of ['cline', 'trae']) {
  const Auth = await load(channel)
  for (const scenario of ['replace', 'delete', 'login', 'logout-login-same', 'metadata', 'stop', 'failure-after-login']) {
    const store = new Map([['ACCOUNT', credential('old')]])
    const started = gate(), finish = gate()
    const writes = []
    const ctx = { credentials: {
      resolve: async ref => store.has(ref) ? { value: store.get(ref) } : undefined,
      set: async (ref, value) => { writes.push(ref); store.set(ref, value) },
      unset: async ref => { store.delete(ref) },
    }, logger: { warn() {} } }
    const auth = new Auth(ctx, { fetcher: async () => {
      started.release(); await finish.promise
      if (scenario === 'failure-after-login') return new Response('{}', { status: 401 })
      return Response.json(channel === 'cline' ? { accessToken: 'rotated-access', refreshToken: 'rotated-refresh', expiresAt: Date.now() + 7200000 } : { Result: { Token: 'rotated-access', RefreshToken: 'rotated-refresh', TokenExpireAt: Math.floor(Date.now() / 1000) + 7200 } })
    } })
    auth.scheduleRefresh = () => {}
    const isDefault = scenario === 'logout-login-same' || scenario === 'failure-after-login'
    const ref = isDefault ? auth.credentialRefName : 'ACCOUNT'
    if (isDefault) store.set(ref, credential('old'))
    const renewal = (isDefault ? auth.refresh() : auth.refreshAccountCredential(ref)).then(() => 'fulfilled', e => e.name)
    await started.promise
    if (scenario === 'replace') store.set(ref, credential('new'))
    if (scenario === 'metadata') store.set(ref, JSON.stringify({ ...JSON.parse(credential('old')), nickname: 'changed' }))
    if (scenario === 'delete') await ctx.credentials.unset(ref)
    if (scenario === 'stop') auth.stop()
    if (scenario === 'logout-login-same') { await auth.logout(); auth.active = true }
    if (['login', 'logout-login-same', 'failure-after-login'].includes(scenario)) {
      const value = scenario === 'logout-login-same' ? credential('old') : credential('new')
      await auth.persistLogin({ access: value, expires: 1, loginUrl: 'fixture', refreshable: true }, { refName: ref })
    }
    const expected = store.get(ref)
    const beforeWrites = writes.length
    finish.release()
    await renewal
    assert.equal(store.get(ref), expected, `${channel} ${scenario}: old refresh must not replace current credential`)
    assert.equal(writes.length, beforeWrites, `${channel} ${scenario}: no stale write`)
    if (scenario === 'failure-after-login') assert.equal(auth.refreshTokenInvalid, false, `${channel}: old refusal must not invalidate new login`)
    auth.stop()
  }
  for (const sameRef of [false, true]) {
    const store = new Map([['A', credential('old')]])
    const started = gate(), finish = gate()
    const ctx = { credentials: {
      resolve: async ref => store.has(ref) ? { value: store.get(ref) } : undefined,
      set: async (ref, value) => { store.set(ref, value) },
      unset: async ref => { store.delete(ref) },
    }, logger: { warn() {} } }
    const calls = []
    const auth = new Auth(ctx, { fetcher: async (_url, init) => {
      const body = JSON.parse(init.body)
      const token = channel === 'cline' ? body.refreshToken : body.RefreshToken
      calls.push(token)
      if (token === 'refresh-old') { started.release(); await finish.promise }
      return Response.json(channel === 'cline' ? { accessToken: `new-${token}`, refreshToken: `next-${token}`, expiresAt: Date.now() + 7200000 } : { Result: { Token: `new-${token}`, RefreshToken: `next-${token}`, TokenExpireAt: Math.floor(Date.now() / 1000) + 7200 } })
    } })
    auth.scheduleRefresh = () => {}
    const old = auth.refreshAccountCredential('A').then(() => 'fulfilled', () => 'cancelled')
    await started.promise
    const target = sameRef ? 'A' : 'B'
    await auth.persistLogin({ access: credential('new'), expires: 1, loginUrl: 'fixture', refreshable: true }, { refName: target })
    const next = auth.refreshAccountCredential(target)
    let timer
    try {
      await Promise.race([next, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('new account blocked by old renewal')), 1000) })])
    } finally { clearTimeout(timer); finish.release() }
    await old
    assert.equal(JSON.parse(store.get(target)).refresh_token, 'next-refresh-new')
    assert.deepEqual(calls.sort(), ['refresh-new', 'refresh-old'])
    if (!sameRef) assert.equal(JSON.parse(store.get('A')).refresh_token, 'next-refresh-old')
    auth.stop()
  }
  console.log(`ok ${channel}: replacement, deletion, login, logout/login, metadata, stop and stale rejection`)
  console.log(`ok ${channel}: parallel accounts and new session renewal do not block each other`)
}

{
  const Auth = await load('cline')
  for (const [status, body, terminal] of [[400, { error: 'invalid_grant' }, true], [400, { error: 'invalid request format' }, false], [429, { error: 'rate limit' }, false], [403, { error: 'access forbidden in your region' }, false], [403, { error: 'refresh token expired' }, true], [401, { error: 'unauthorized' }, true]]) {
    const ctx = { credentials: { resolve: async () => ({ value: credential('old') }), set: async () => assert.fail('must not save an unsuccessful exchange') }, logger: { warn() {} } }
    const auth = new Auth(ctx, { fetcher: async () => Response.json(body, { status }) })
    const error = await auth.refreshAccountCredential('A').then(() => null, e => e)
    assert.ok(error)
    assert.equal(error.name === 'RefreshTokenExpiredError', terminal, `HTTP ${status} ${body.error}`)
    auth.stop()
  }
  console.log('ok cline: refused refresh token is terminal; malformed request and rate limit remain retryable')
}

{
  const Auth = await load('cline')
  let stored = credential('old')
  const ctx = { credentials: { resolve: async () => ({ value: stored }), set: async (_ref, value) => { stored = value } }, logger: { warn() {} } }
  const auth = new Auth(ctx, { fetcher: async () => Response.json({ success: false, error: 'temporary upstream failure', data: { accessToken: 'wrong', refreshToken: 'wrong' } }) })
  await assert.rejects(auth.refreshAccountCredential('A'), /续期/)
  assert.equal(stored, credential('old'))
  auth.stop()
  console.log('ok cline: a failure envelope cannot overwrite a credential')
}

{
  const Auth = await load('cline')
  for (const scenario of ['success', 'cancel', 'failure-envelope']) {
    const store = new Map(), accounts = [], polling = gate()
    const ctx = { credentials: { resolve: async ref => store.has(ref) ? { value: store.get(ref) } : undefined,
      set: async (ref, value) => { store.set(ref, value) }, unset: async ref => { store.delete(ref) } }, logger: { warn() {} } }
    const auth = new Auth(ctx, { fetcher: async (url, init) => {
      if (url.endsWith('/authorize/device')) return Response.json({ device_code: 'device', user_code: 'code', verification_uri: 'https://example.test', expires_in: 60, interval: 1 })
      if (url.endsWith('/authenticate')) {
        polling.release()
        if (scenario === 'cancel') return new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }))
        return Response.json({ access_token: 'workos-access', refresh_token: 'workos-refresh' })
      }
      if (url.endsWith('/auth/register')) return Response.json({ success: scenario !== 'failure-envelope', data: { accessToken: 'cline-access', refreshToken: 'cline-refresh', expiresAt: Date.now() + 7200000, userInfo: { clineUserId: 'usr-fixture' } } })
      throw new Error('unexpected fixture URL')
    } })
    auth.scheduleRefresh = () => {}
    const started = await auth.startLogin({ refName: 'NEW', accountId: 'new-id', pool: { addAccount: async entry => accounts.push(entry) } })
    if (scenario !== 'success') {
      if (scenario === 'cancel') { await polling.promise; await started.close() }
      await assert.rejects(started.result, scenario === 'cancel' ? /取消/ : /注册失败/)
      assert.equal(store.has('NEW'), false)
      assert.equal(accounts.length, 0)
    } else {
      await started.result
      assert.equal(JSON.parse(store.get('NEW')).refresh_token, 'cline-refresh')
      assert.equal(accounts[0].credentialRef, 'NEW')
      await started.close()
    }
    auth.stop()
  }
  console.log('ok cline: device login persists account; cancelling does not create one')
}

{
  const Auth = await load('trae')
  const store = new Map(), accounts = []
  const ctx = { credentials: { resolve: async ref => store.has(ref) ? { value: store.get(ref) } : undefined,
    set: async (ref, value) => { store.set(ref, value) }, unset: async ref => { store.delete(ref) } }, logger: { warn() {} } }
  const auth = new Auth(ctx, { fetcher: async url => url.includes('ExchangeToken')
    ? Response.json({ Result: { Token: 'new-access', RefreshToken: 'new-refresh', TokenExpireAt: Math.floor(Date.now() / 1000) + 7200 } })
    : new Response('{}', { status: 503 }) })
  auth.scheduleRefresh = () => {}
  const started = await auth.startLogin({ callbackPort: 0, refName: 'NEW', accountId: 'new-id', pool: { addAccount: async entry => accounts.push(entry) } })
  const callback = new URL(new URL(started.loginUrl).searchParams.get('auth_callback_url'))
  callback.searchParams.set('refreshToken', 'fixture-refresh')
  callback.searchParams.set('userInfo', JSON.stringify({ UserID: 'fixture-id', ScreenName: '测试' }))
  const response = await fetch(callback)
  assert.equal(response.status, 200)
  await started.result
  assert.equal(JSON.parse(store.get('NEW')).refresh_token, 'new-refresh')
  assert.equal(accounts[0].credentialRef, 'NEW')
  await started.close()
  auth.stop()
  console.log('ok trae: local callback login persists the new account')
}

for (const phase of ['poll', 'register']) {
  const Auth = await load('cline')
  const blocked = gate(), release = gate(), store = new Map()
  const ctx = { credentials: { resolve: async ref => store.has(ref) ? { value: store.get(ref) } : undefined,
    set: async (ref, value) => { store.set(ref, value) }, unset: async ref => { store.delete(ref) } }, logger: { warn() {} } }
  let blockedSignal
  const auth = new Auth(ctx, { fetcher: async (url, init) => {
    if (url.endsWith('/authorize/device')) return Response.json({ device_code: 'device', user_code: 'code', verification_uri: 'https://example.test', expires_in: 60, interval: 1 })
    if (url.endsWith('/authenticate')) {
      if (phase === 'poll') { blockedSignal = init.signal; blocked.release(); await release.promise }
      return Response.json({ access_token: 'workos-access', refresh_token: 'workos-refresh' })
    }
    if (url.endsWith('/auth/register')) {
      if (phase === 'register') { blockedSignal = init.signal; blocked.release(); await release.promise }
      return Response.json({ success: true, data: { accessToken: 'late', refreshToken: 'late-refresh' } })
    }
    throw new Error('unexpected fixture URL')
  } })
  auth.scheduleRefresh = () => {}
  const started = await auth.startLogin({ refName: 'DELETED' })
  await blocked.promise
  await started.close()
  assert.equal(blockedSignal.aborted, true)
  release.release()
  await assert.rejects(started.result, /取消/, `cline close during ${phase} must reject`)
  assert.equal(store.has('DELETED'), false, `cline close during ${phase} must not save a late credential`)
  auth.stop()
  console.log(`ok cline: closing during ${phase} blocks late credentials`)
}

{
  const Auth = await load('trae')
  const blocked = gate(), release = gate(), store = new Map()
  const ctx = { credentials: { resolve: async ref => store.has(ref) ? { value: store.get(ref) } : undefined,
    set: async (ref, value) => { store.set(ref, value) }, unset: async ref => { store.delete(ref) } }, logger: { warn() {} } }
  let exchangeSignal
  const auth = new Auth(ctx, { fetcher: async (url, init) => {
    if (url.includes('ExchangeToken')) { exchangeSignal = init.signal; blocked.release(); await release.promise; return Response.json({ Result: { Token: 'late', RefreshToken: 'late-refresh' } }) }
    return new Response('{}', { status: 503 })
  } })
  auth.scheduleRefresh = () => {}
  const started = await auth.startLogin({ callbackPort: 0, refName: 'DELETED' })
  const callback = new URL(new URL(started.loginUrl).searchParams.get('auth_callback_url'))
  callback.searchParams.set('refreshToken', 'fixture-refresh')
  callback.searchParams.set('userInfo', JSON.stringify({ UserID: 'fixture-id' }))
  const browser = fetch(callback).catch(() => null)
  await blocked.promise
  const close = started.close()
  let timer
  const outcome = await Promise.race([close.then(() => 'closed'), new Promise(resolve => { timer = setTimeout(() => resolve('blocked'), 300) })])
  assert.equal(exchangeSignal.aborted, true)
  clearTimeout(timer)
  release.release()
  await close; await browser
  await assert.rejects(started.result, /取消/)
  assert.equal(store.has('DELETED'), false)
  assert.equal(outcome, 'closed', 'TRAE close must not wait for an active callback network request')
  auth.stop()
  console.log('ok trae: close finishes while callback exchange is still blocked')
}

for (const channel of ['cline', 'trae']) {
  const Auth = await load(channel)
  const writing = gate(), release = gate(), store = new Map()
  const ctx = { credentials: { resolve: async ref => store.has(ref) ? { value: store.get(ref) } : undefined,
    set: async (ref, value) => { writing.release(); await release.promise; store.set(ref, value) },
    unset: async ref => { store.delete(ref) } }, logger: { warn() {} } }
  const auth = new Auth(ctx, { fetcher: async url => {
    if (channel === 'trae') return url.includes('ExchangeToken') ? Response.json({ Result: { Token: 'access', RefreshToken: 'refresh' } }) : new Response('{}', { status: 503 })
    if (url.endsWith('/authorize/device')) return Response.json({ device_code: 'device', user_code: 'code', verification_uri: 'https://example.test', expires_in: 60, interval: 1 })
    if (url.endsWith('/authenticate')) return Response.json({ access_token: 'access', refresh_token: 'refresh' })
    if (url.endsWith('/auth/register')) return Response.json({ success: true, data: { accessToken: 'access', refreshToken: 'refresh' } })
    throw new Error('unexpected fixture URL')
  } })
  auth.scheduleRefresh = () => {}
  const started = await auth.startLogin({ refName: 'DELETED', callbackPort: 0 })
  let browser
  if (channel === 'trae') {
    const callback = new URL(new URL(started.loginUrl).searchParams.get('auth_callback_url'))
    callback.searchParams.set('refreshToken', 'fixture-refresh')
    callback.searchParams.set('userInfo', JSON.stringify({ UserID: 'fixture-id' }))
    browser = fetch(callback).catch(() => null)
  }
  await writing.promise
  let closed = false
  const close = started.close().then(() => { closed = true })
  await Promise.resolve(); await Promise.resolve()
  assert.equal(closed, false, `${channel}: close waits for an already-started store write`)
  release.release()
  await close
  await ctx.credentials.unset('DELETED')
  await started.result.catch(() => {})
  await browser
  assert.equal(store.has('DELETED'), false, `${channel}: deletion after close remains deleted`)
  auth.stop()
  console.log(`ok ${channel}: deletion follows an in-flight credential write`)
}
