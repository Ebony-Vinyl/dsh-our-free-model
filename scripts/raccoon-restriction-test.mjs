import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createAccountHealth } from '../src/account-health.js'
import { createRaccoonAdapter } from '../src/accounts/providers/raccoon/adapter.js'
import { createOpenAiChatChannel } from '../src/accounts/core/openai-chat-channel.js'
import { classifyHttp, classifyInBand, isAccountRestricted } from '../src/accounts/providers/raccoon/product.js'

const model = 'restriction-fixture'
const payload = { code: 200109, message: '检测到异常调用或非官方客户端访问' }
const credential = { access_token: 'fixture-access', refresh_token: 'fixture-refresh' }
const collect = async iterable => { const chunks = []; for await (const chunk of iterable) chunks.push(chunk); return chunks }
const options = { model, messages: [{ role: 'user', content: 'hi' }] }
const sse = frames => new Response(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('') + 'data: [DONE]\n\n', {
  headers: { 'content-type': 'text/event-stream' },
})
const success = () => sse([{ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] }])
const failures = [
  ['HTTP 200', () => Response.json(payload)],
  ['HTTP 401', () => Response.json(payload, { status: 401 })],
  ['HTTP 403 nested', () => Response.json({ error: { data: { code: '200109' } } }, { status: 403 })],
  ['HTTP 429 nested', () => Response.json({ error: { code: '200109' } }, { status: 429 })],
  ['SSE error', () => sse([{ error: payload }])],
  ['SSE top-level', () => sse([payload])],
  ['SSE nested', () => sse([{ error: { message: JSON.stringify({ error: { code: '200109' } }) } }])],
  ['SSE partial', () => sse([{ choices: [{ delta: { content: 'partial' } }] }, { error: payload }])],
]

function restricted(error, label) {
  assert.equal(error.code, 'ACCOUNT_RESTRICTED', label)
  assert.match(error.message, /账号暂时受限.*等待/, label)
  assert.equal(error.retryAfterMs, undefined, label)
  assert.equal(error.failure?.providerRetryAfterMs, undefined, label)
  return true
}

export async function verifyRaccoonRestriction() {
  for (const value of [payload, { error: { data: payload } }, { code: 401, message: JSON.stringify(payload) }]) {
    assert.equal(isAccountRestricted(value), true)
    assert.equal(classifyHttp(401, JSON.stringify(value)), 'account-restricted')
    assert.equal(classifyInBand(JSON.stringify(value)), 'account-restricted')
  }
  for (const value of [{ code: 401 }, { code: 429 }, { code: 2001090 }, { message: 'reference 200109' }, { choices: [{ delta: { content: JSON.stringify(payload) } }] }]) {
    assert.equal(isAccountRestricted(value), false)
  }
  const cyclic = {}; cyclic.error = cyclic
  assert.equal(isAccountRestricted(cyclic), false)

  for (const [label, response] of failures) {
    const sent = [], selected = [], marked = [], writes = []
    const samples = []
    const health = createAccountHealth({ emit: sample => samples.push(sample) })
    const adapter = createRaccoonAdapter({
      fetch: async url => { sent.push(String(url)); return response() },
      credentials: { resolve: async () => ({ value: JSON.stringify(credential) }), set: async (...args) => writes.push(args) },
      credentialRef: value => value,
      accountPool: {
        getAvailableAccount: async () => { selected.push('a'); return { entry: { id: 'a' }, credential } },
        updateModelRateLimit: async (...args) => marked.push(args),
      },
    })
    const attempt = health.begin('channel', 'raccoon', 'a', model)
    await assert.rejects(collect(adapter.stream(options)), error => {
      attempt.finish(error)
      return restricted(error, `native ${label}`)
    })
    assert.equal(samples.length, 1, label)
    assert.equal(samples[0].kind, 'restricted', label)
    assert.equal(samples[0].cooldownUntil, 0, label)
    assert.equal(samples[0].enforced, false, label)
    assert.equal(sent.length, 1, label)
    assert.equal(selected.length, 1, label)
    assert.deepEqual(marked, [], label)
    assert.deepEqual(writes, [], label)
  }

  for (const status of [401, 403, 429]) {
    let calls = 0, writes = 0
    const adapter = createRaccoonAdapter({
      credentialRef: value => value,
      credentials: { resolve: async () => ({ value: JSON.stringify(credential) }), set: async () => { writes++ } },
      fetch: async url => {
        calls++
        if (url.endsWith('/refresh')) return Response.json({ data: credential })
        return status !== 429 && calls > 1 ? success() : Response.json({ code: status, message: 'ordinary failure' }, { status })
      },
    })
    if (status === 429) {
      await assert.rejects(collect(adapter.stream(options)), { code: 'RATE_LIMIT' })
      assert.equal(calls, 1)
      assert.equal(writes, 0)
    } else {
      await collect(adapter.stream(options))
      assert.equal(calls, 3)
      assert.equal(writes, 1)
    }
  }

  for (const method of ['refresh', 'balance']) {
    let sent = 0, writes = 0
    const adapter = createRaccoonAdapter({
      credentialRef: value => value,
      credentials: { resolve: async () => ({ value: JSON.stringify(credential) }), set: async () => { writes++ } },
      fetch: async () => { sent++; return Response.json(payload, { status: 401 }) },
    })
    await assert.rejects(adapter[method]({}), error => restricted(error, `native ${method}`))
    assert.equal(sent, 1)
    assert.equal(writes, 0)
  }
  {
    const sent = []
    const adapter = createRaccoonAdapter({
      credentialRef: value => value,
      credentials: { resolve: async () => ({ value: JSON.stringify(credential) }), set: async () => assert.fail('restricted refresh wrote a credential') },
      fetch: async url => { sent.push(url); return Response.json(url.endsWith('/refresh') ? payload : { code: 401 }, { status: 401 }) },
    })
    await assert.rejects(collect(adapter.stream(options)), error => restricted(error, 'native auth then restricted refresh'))
    assert.equal(sent.length, 2)
  }

  const ordinary = createOpenAiChatChannel({
    provider: 'fixture', chatUrl: 'https://fixture.invalid/chat', defaultCredentialRef: 'fixture', headers: () => ({}),
    classifyHttp: () => 'server', classifyInBand: () => 'server', errorCode: () => 'SERVER', shouldRotate: () => false,
    deps: { credentials: { resolve: async () => ({ value: '{}' }) }, credentialRef: value => value, fetch: async () => sse([{ error: payload }]) },
  })
  await assert.rejects(collect(ordinary.stream(options)), { code: 'SERVER' })

  const { RaccoonAdapter } = await import('../vendor/channel-pack/src/raccoon-adapter.ts')
  const { observeStream } = await import('../vendor/channel-pack/src/account-health.ts')
  for (const [label, response] of failures) {
    const sent = [], selected = [], marked = [], refreshed = []
    const samples = []
    const health = createAccountHealth({ emit: sample => samples.push(sample) })
    const adapter = new RaccoonAdapter({
      credentialRef: 'FIXTURE', resolveCredential: async () => credential,
      refresh: async (...args) => { refreshed.push(args); return credential },
      accountPool: { findAccountIdByCredential: async () => 'a', updateModelRateLimit: async (...args) => marked.push(args) },
      nextAccount: async (...args) => { selected.push(args); return { accountId: 'b', credential } },
      fetchImpl: async url => { sent.push(String(url)); return response() },
    })
    const stream = observeStream(health, 'raccoon', model, undefined, () => adapter.stream(options))
    await assert.rejects(collect(stream), error => restricted(error, `pack ${label}`))
    assert.equal(samples.length, 1, label)
    assert.equal(samples[0].kind, 'restricted', label)
    assert.equal(samples[0].cooldownUntil, 0, label)
    assert.equal(samples[0].enforced, false, label)
    assert.equal(sent.length, 1, label)
    assert.deepEqual(selected, [], label)
    assert.deepEqual(marked, [], label)
    assert.deepEqual(refreshed, [], label)
  }
  for (const status of [401, 403, 429]) {
    let sent = 0, refreshed = 0, rotated = 0
    const adapter = new RaccoonAdapter({
      credentialRef: 'FIXTURE', resolveCredential: async () => credential,
      refresh: async () => { refreshed++; return credential },
      nextAccount: async () => { rotated++; return undefined },
      fetchImpl: async () => ++sent === 1 ? Response.json({ code: status, message: 'ordinary failure' }, { status }) : success(),
    })
    if (status === 429) {
      await assert.rejects(collect(adapter.stream(options)), { code: 'RATE_LIMIT' })
      assert.equal(sent, 1)
      assert.equal(refreshed, 0)
      assert.equal(rotated, 1)
    } else {
      await collect(adapter.stream(options))
      assert.equal(sent, 2)
      assert.equal(refreshed, 1)
      assert.equal(rotated, 0)
    }
  }
  const { consumeOpenAiSse } = await import('../vendor/channel-pack/src/openai-compat.ts')
  await assert.rejects(collect(consumeOpenAiSse(sse([{ error: payload }]), {}, {
    label: 'ordinary', firstTokenTimeoutMs: 1000, chunkTimeoutMs: 1000,
  })), { code: 'SERVER' })
  const { LoomyAdapter } = await import('../vendor/channel-pack/src/loomy-adapter.ts')
  const loomy = new LoomyAdapter({
    credentialRef: 'FIXTURE', resolveCredential: async () => credential,
    refresh: async () => assert.fail('ordinary SSE unexpectedly refreshed'), fetchImpl: async () => sse([{ error: payload }]),
  })
  await assert.rejects(collect(loomy.stream(options)), { code: 'SERVER' })
  const { refreshRaccoonCredential } = await import('../vendor/channel-pack/src/raccoon-oauth.ts')
  const { RACCOON } = await import('../vendor/channel-pack/src/raccoon-product.ts')
  for (const status of [200, 401]) {
    let sent = 0
    await assert.rejects(refreshRaccoonCredential(RACCOON, credential, async () => { sent++; return Response.json(payload, { status }) }), error => restricted(error, 'pack refresh'))
    assert.equal(sent, 1)
  }
  console.log('ok  #1037 Raccoon: native/pack HTTP 200/401/403/429 and SSE nested errors stop without refresh, rotation or invented recovery time; ordinary auth/rate and default consumers unchanged')
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const result = spawnSync(process.execPath, [fileURLToPath(new URL('./channel-pack-test.mjs', import.meta.url)), '--source', '--raccoon-only'], { stdio: 'inherit', windowsHide: true, timeout: 60000 })
  if (result.error) throw result.error
  process.exitCode = result.status ?? 1
}
