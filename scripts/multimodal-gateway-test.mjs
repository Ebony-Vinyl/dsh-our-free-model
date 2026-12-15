import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import http from 'node:http'
import { once } from 'node:events'
import { registerHooks } from 'node:module'
import test from 'node:test'
import { createToolResultMessage } from '@deepseek-ai/dsh-llm'
import { callRoute, fakeContext, freePort, until } from './lib/fake-kernel.mjs'
import {
  TTS, ASR, VISION, LOCAL, ARIA, SIWEI, FAKE_NVIDIA_KEY, DEMO_REPLY,
  startDemo, toneWav, redPng, chatTurn, checkDemoPage, demoChromium,
} from './multimodal-demo.mjs'

const speech = { model: TTS, input: 'Hello, OFM.', voice: 'alloy', response_format: 'wav' }
function transcription() {
  const form = new FormData()
  form.set('model', ASR)
  form.set('language', 'en')
  form.set('response_format', 'verbose_json')
  form.set('file', new Blob([toneWav(16_000)], { type: 'audio/wav' }), 'private-filename.wav')
  return form
}
const request = (url, { body, key, cookie, headers, signal, method } = {}) => fetch(url, {
  method: method ?? (body === undefined ? 'GET' : 'POST'),
  headers: {
    ...(key ? { authorization: 'Bearer ' + key } : {}),
    ...(cookie ? { cookie } : {}),
    ...(body !== undefined && !(body instanceof FormData) ? { 'content-type': 'application/json' } : {}),
    ...headers,
  },
  body: body === undefined || body instanceof FormData ? body : JSON.stringify(body),
  signal: signal ?? AbortSignal.timeout(10_000),
})
async function managementCookie(service, key) {
  const body = key ? { key } : { bootstrapToken: new URL(service.managementUrl).hash.slice('#login='.length) }
  const res = await request(service.url + '/api/management/session', { body })
  assert.equal(res.status, 200)
  return res.headers.get('set-cookie').split(';', 1)[0]
}
async function success(res) {
  assert.equal(res.status, 200, res.status === 200 ? undefined : await res.text())
  return res.json()
}
function wavPreview(body, bytes) {
  const prefix = new TextDecoder().decode(bytes.subarray(0, 64))
  return (body.status === undefined ? 'WAV upload' : 'HTTP ' + body.status) + ' ' + JSON.stringify(prefix)
}
async function assertWavBytes(body, expected) {
  // Node 22 can allocate tens of GiB building a per-byte diff for a failed
  // Buffer assertion. Keep exact byte equality, but only report scalars.
  const actual = Buffer.from(await body.arrayBuffer())
  const preview = wavPreview(body, actual)
  assert.equal(actual.length, expected.length, preview)
  assert.ok(actual.equals(expected), preview)
}
async function assertWav(res, expected) {
  const type = res.headers.get('content-type')
  let preview
  if (res.status !== 200 || type !== 'audio/wav') {
    // Breaking the stream iterator cancels the unread error body.
    preview = 'HTTP ' + res.status
    for await (const chunk of res.body ?? []) {
      preview = wavPreview(res, chunk)
      break
    }
  }
  assert.equal(res.status, 200, preview)
  assert.equal(type, 'audio/wav', preview)
  await assertWavBytes(res, expected)
}
async function expectCode(res, status, code) {
  const text = await res.text()
  assert.equal(res.status, status, text)
  assert.equal(text.includes(FAKE_NVIDIA_KEY), false)
  assert.equal(text.includes('synthetic-private-upstream-body'), false)
  const body = JSON.parse(text)
  assert.equal(body.code ?? body.error?.code, code, text)
  return body
}

// DSH supplies its own EAC reader to both NVIDIA ports. Substitute only that
// reader in an isolated module instance, leaving the real Star checks in place.
async function offlinePlugin(authorized) {
  const entry = new URL('../index.js', import.meta.url)
  entry.searchParams.set('multimodal-fixture', String(authorized))
  const hooks = registerHooks({
    load(url, context, next) {
      const result = next(url, context)
      if (url !== entry.href) return result
      const source = String(result.source)
      const field = 'status: eacAuthStatus,'
      assert.equal(source.split(field).length, 2)
      const status = { available: true, mode: 'worker', authorized, starred: authorized }
      const cached = 'cached: () => eacAuthCache.data,'
      assert.equal(source.split(cached).length, 2)
      const read = `() => ({ ...${JSON.stringify(status)}, checkedAt: Date.now() })`
      return { ...result, source: source.replace(field, `status: async ${read},`).replace(cached, `cached: ${read},`) }
    },
  })
  try { return await import(entry.href) } finally { hooks.deregister() }
}

async function ipv6LoopbackAvailable() {
  const server = http.createServer((req, res) => res.end('ok'))
  try {
    server.listen(0, '::1')
    await once(server, 'listening')
    const res = await fetch('http://[::1]:' + server.address().port, { signal: AbortSignal.timeout(1_000) })
    return await res.text() === 'ok'
  } catch (error) {
    const code = error.cause?.code ?? error.code
    if (['EACCES', 'EAFNOSUPPORT', 'EADDRNOTAVAIL'].includes(code)) return false
    throw error
  } finally {
    if (server.listening) await new Promise(resolve => { server.closeAllConnections(); server.close(resolve) })
  }
}

test('WAV failures report scalar diagnostics for HTTP errors, truncation and changed bytes', async () => {
  // Keep this fixture small so even a regression in the failure path is cheap.
  const expected = toneWav(32)
  const wav = bytes => new Response(bytes, { headers: { 'content-type': 'audio/wav' } })
  const failure = Response.json({ error: { code: 'internal_error', message: 'x'.repeat(128) + 'hidden-tail' } }, { status: 500 })
  await assert.rejects(assertWav(failure, expected), error => {
    assert.equal(error.code, 'ERR_ASSERTION')
    assert.equal(error.actual, 500)
    assert.equal(error.expected, 200)
    assert.match(error.message, /^HTTP 500 .*internal_error/)
    assert.doesNotMatch(error.message, /hidden-tail/)
    return true
  })
  await assert.rejects(assertWav(Response.json({}), expected), {
    code: 'ERR_ASSERTION', actual: 'application/json', expected: 'audio/wav',
  })
  await assert.rejects(assertWav(wav(expected.subarray(1)), expected), {
    code: 'ERR_ASSERTION', actual: expected.length - 1, expected: expected.length,
  })
  const changed = Buffer.from(expected)
  changed[changed.length - 1] ^= 1
  await assert.rejects(assertWav(wav(changed), expected), { code: 'ERR_ASSERTION', actual: false, expected: true })
})

test('C10-D real standalone, auxiliary listener, LAN relay and plugin ingress', { timeout: 100_000 }, async t => {
  const ipv6 = await ipv6LoopbackAvailable()
  if (!ipv6) t.diagnostic('IPv6 loopback blocked by the host; standalone uses IPv4, exercising main listener, LAN and management.')
  const demo = await startDemo({ host: ipv6 ? '::1' : '127.0.0.1', lanEnabled: true })
  t.after(demo.close)
  const { service, fixture, key } = demo
  const api = (route, options) => request(service.url + route, { key, ...options })
  const cookie = await managementCookie(service)
  const manager = (route, options) => request(service.url + '/api/management' + route, { cookie, ...options })
  const post = (route, body) => manager(route, { body }).then(success)
  const aux = ipv6 ? (route, options) => request('http://127.0.0.1:' + demo.auxiliaryPort + route, { key, ...options }) : api
  const lan = (route, options) => request('http://127.0.0.1:' + demo.relay.port + route, { key: demo.lanKey, ...options })

  await t.test('management requires privileged same-origin cookie, audio auth gates precede upstream', async () => {
    const before = fixture.state.calls.length
    await expectCode(await api('/v1/audio/speech', { key: 'wrong', body: speech }), 401, 'invalid_api_key')
    await expectCode(await manager('/multimodal', { cookie: '' }), 401, 'management_unauthenticated')
    await expectCode(await manager('/multimodal/speech', { cookie: '', key, body: speech }), 403, 'management_forbidden')
    const lowCookie = await managementCookie(service, key)
    await expectCode(await manager('/local-models', { cookie: lowCookie }), 403, 'management_forbidden')
    await expectCode(await manager('/multimodal/speech', { body: speech, headers: { origin: 'http://example.invalid' } }), 403, 'management_forbidden')
    assert.equal(fixture.state.calls.length, before)
    const preflight = await api('/v1/audio/transcriptions', { key: '', method: 'OPTIONS' })
    assert.equal(preflight.status, 204)
    assert.match(preflight.headers.get('access-control-allow-headers'), /authorization/)
    assert.equal((await api('/audio/speech', { body: speech })).status, 404)
  })

  await t.test('binary speech and multipart transcription on management and OpenAI paths', async () => {
    let res = await api('/v1/audio/speech', { body: speech })
    await assertWav(res, fixture.output)
    assert.equal(Number(res.headers.get('content-length')), fixture.output.length)
    assert.equal(res.headers.get('access-control-allow-origin'), '*')
    res = await manager('/multimodal/speech', { body: { ...speech, input: '你好', voice: SIWEI } })
    await assertWav(res, fixture.output)
    assert.equal(res.headers.get('cache-control'), 'no-store')
    const [english, chinese] = fixture.state.calls.slice(-2)
    assert.deepEqual([english.form.get('voice'), chinese.form.get('language'), chinese.form.get('text')], [ARIA, 'zh-CN', '你好'])
    for (const call of [english, chinese]) {
      assert.equal(call.authorization, 'Bearer ' + FAKE_NVIDIA_KEY)
      assert.equal(call.cookie, undefined)
    }
    const expected = { task: 'transcribe', language: 'en-US', duration: 1, text: 'Hello, OFM.' }
    assert.deepEqual(await success(await api('/v1/audio/transcriptions', { body: transcription() })), expected)
    assert.deepEqual(await success(await manager('/multimodal/transcriptions', { body: transcription() })), expected)
    const uploaded = fixture.state.calls.at(-1).form.get('file')
    assert.equal(uploaded.name, 'audio.wav')
    await assertWavBytes(uploaded, toneWav(16_000))
    await expectCode(await manager('/multimodal/config', { body: { enabled: true, defaultVoice: ARIA, apiKey: 'no' } }), 400, 'invalid_request')
    await expectCode(await manager('/local-models/refresh', { body: { a: 'x'.repeat(17_000) } }), 413, 'request_too_large')
    assert.equal((await post('/multimodal/test', { model: ASR, capability: 'asr' })).status, 'reachable')
    assert.equal((await post('/multimodal/test', { model: TTS, capability: 'tts' })).status, 'reachable')
  })

  await t.test('upstream 401 and 429 stay sanitized, a missing key sends zero requests', async () => {
    try {
      fixture.state.authStatus = 401
      await expectCode(await api('/v1/audio/speech', { body: speech }), 401, 'upstream_invalid_api_key')
      await expectCode(await manager('/multimodal/speech', { body: speech }), 502, 'upstream_invalid_api_key')
      assert.equal((await success(await manager('/multimodal'))).hasKey, true)
      fixture.state.authStatus = 429
      const res = await manager('/multimodal/speech', { body: speech })
      assert.equal(res.headers.get('retry-after'), '7')
      await expectCode(res, 429, 'upstream_rate_limited')
      const expected = fixture.state.calls.length
      assert.equal((await manager('/providers/save', { body: { providerId: 'nvidia_nim', apiKey: '' } })).status, 400)
      // Only the fixture owner can vary the legacy settings, never an HTTP caller.
      service.runtime.state().settings.aggregate.providers.nvidia_nim.apiKey = ''
      await expectCode(await api('/v1/audio/speech', { body: speech }), 503, 'upstream_credentials_missing')
      assert.equal((await success(await api('/v1/models'))).data.some(row => row.id === TTS), false)
      assert.equal((await success(await manager('/multimodal'))).speechModels[0].status, 'no_key')
      assert.equal(fixture.state.calls.length, expected)
    } finally {
      fixture.state.authStatus = 0
      service.runtime.state().settings.aggregate.providers.nvidia_nim.apiKey = FAKE_NVIDIA_KEY
    }
  })

  await t.test(ipv6 ? 'both listeners and management share four slots and recover after abort' : 'IPv4 listener and management share four slots and recover after abort', async () => {
    const start = fixture.state.holds.length
    fixture.state.holdSpeech = true
    const controllers = Array.from({ length: 4 }, () => new AbortController())
    const jobs = [api, aux, manager, aux].map((call, index) => call(index === 2 ? '/multimodal/speech' : '/v1/audio/speech',
      { body: speech, signal: controllers[index].signal }).then(res => res.arrayBuffer()).catch(error => error.name))
    try {
      await until(() => fixture.state.holds.length === start + 4, { what: 'four held speech requests' })
      await expectCode(await api('/v1/audio/speech', { body: speech }), 409, 'busy')
      controllers[0].abort()
      assert.equal(await jobs[0], 'AbortError')
      fixture.state.holdSpeech = false
      await until(async () => {
        const res = await aux('/v1/audio/speech', { body: speech })
        await res.arrayBuffer()
        return res.status === 200
      }, { what: 'shared speech slot released after disconnect' })
    } finally {
      fixture.state.holdSpeech = false
      for (const release of fixture.state.holds.splice(0)) release()
      await Promise.all(jobs)
    }
  })

  await t.test('OpenAI capabilities, and no audio model leakage to legacy/Gemini/LAN directories', async () => {
    const view = await success(await manager('/multimodal'))
    assert.equal(view.mode, 'demo')
    assert.equal(view.gatewayBaseUrl, service.url + '/v1')
    assert.equal(view.speechModels[0].status, 'mock')
    const rows = (await success(await api('/v1/models'))).data
    for (const [id, capabilities] of [[TTS, ['tts']], [ASR, ['asr']], [VISION, ['chat', 'vision']]]) {
      assert.deepEqual(rows.find(row => row.id === id)?.x_ofm_capabilities, capabilities)
    }
    for (const value of [await success(await api('/models')), await success(await api('/v1beta/models')), await success(await lan('/v1/models'))]) {
      assert.equal(JSON.stringify(value).includes(TTS), false)
      assert.equal(JSON.stringify(value).includes('x_ofm_capabilities'), false)
    }
    assert.equal((await lan('/v1/audio/speech', { body: speech })).status, 404)
    const spoofed = await success(await api('/v1/models', { headers: { 'x-ofm-relay-hop': '1' } }))
    assert.ok(spoofed.data.some(row => row.id === TTS))
    await post('/settings', { hiddenModelIds: [TTS] })
    assert.equal((await success(await api('/v1/models'))).data.some(row => row.id === TTS), false)
    await post('/settings', { hiddenModelIds: [] })
  })

  await t.test('managed local selection, legacy refresh shares cache, benchmark and confirmed unload', async () => {
    await post('/local-models/config', { providerId: 'ollama', enabled: true })
    const discovered = await post('/providers/discover', { providerId: 'ollama' })
    assert.ok(discovered)
    const locals = await success(await manager('/local-models'))
    const [ollama] = locals.providers
    assert.equal(ollama.status, 'online')
    assert.equal(ollama.models[0].capabilities.vision, true)
    assert.equal((await post('/local-models/select', { providerId: 'ollama', modelId: 'demo-vision:4b' })).defaultModelId, LOCAL)
    const speed = await post('/local-models/test', { providerId: 'ollama', modelId: 'demo-vision:4b' })
    assert.equal(speed.status, 'online')
    assert.equal(fixture.state.calls.at(-1).body.max_tokens, 16)
    assert.ok(speed.ttftMs >= 0 && speed.totalMs >= speed.ttftMs)
    const legacy = await success(await api('/v1/models'))
    assert.deepEqual(legacy.data.find(row => row.id === LOCAL).x_ofm_capabilities, ['chat', 'vision', 'local'])
    const unloaded = await post('/local-models/unload', { providerId: 'ollama', modelId: 'demo-vision:4b' })
    assert.equal(unloaded.outcome, 'unloaded')
    assert.equal(unloaded.provider.models[0].runtime.state, 'unloaded')
    assert.equal(unloaded.provider.models[0].metadata.sizeBytes, 2048)
  })

  await t.test('vision keeps part order, detail and bare model; malformed inputs and cloud combo send nothing', async () => {
    const turn = chatTurn()
    const cloud = await success(await api('/v1/chat/completions', { body: turn }))
    assert.equal(cloud.choices[0].message.content, DEMO_REPLY)
    const sent = fixture.state.calls.at(-1).body
    assert.equal(sent.model, VISION.slice('nvidia_nim/'.length))
    assert.deepEqual(sent.messages, turn.messages)
    const stream = await api('/v1/chat/completions', { body: { ...turn, stream: true } })
    assert.match(stream.headers.get('content-type'), /text\/event-stream/)
    assert.match(await stream.text(), /\[DONE\]/)
    const result = await post('/multimodal/vision', turn)
    assert.deepEqual(result, { model: VISION, text: DEMO_REPLY })
    const localTurn = chatTurn(LOCAL)
    localTurn.messages[0].content[1].image_url = localTurn.messages[0].content[1].image_url.url
    assert.equal((await success(await api('/v1/chat/completions', { body: localTurn }))).choices[0].message.content, DEMO_REPLY)
    assert.equal(fixture.state.calls.at(-1).body.model, 'demo-vision:4b')
    assert.equal(typeof fixture.state.calls.at(-1).body.messages[0].content[1].image_url.url, 'string')
    const cloudLink = chatTurn(VISION, 'https://example.com/red.png')
    await success(await api('/v1/chat/completions', { body: cloudLink }))
    assert.deepEqual(fixture.state.calls.at(-1).body.messages, cloudLink.messages)
    const localGroup = await post('/routing/save', { combo: { name: 'Local Vision', models: [LOCAL], strategy: 'fallback', enabled: true, stickyLimit: 1 } })
    const localCombo = localGroup.combos.find(row => row.name === 'Local Vision').id
    const group = await post('/routing/save', { combo: { name: 'Mixed Vision', models: [LOCAL, VISION], strategy: 'fallback', enabled: true, stickyLimit: 1 } })
    const combo = group.combos.find(row => row.name === 'Mixed Vision').id
    const models = (await success(await api('/v1/models'))).data
    assert.deepEqual(models.find(row => row.id === localCombo)?.x_ofm_capabilities, ['chat', 'vision'])
    const localBefore = fixture.state.calls.length
    assert.equal((await success(await api('/v1/chat/completions', { body: chatTurn(localCombo) }))).choices[0].message.content, DEMO_REPLY)
    assert.deepEqual(fixture.state.calls.slice(localBefore).map(call => call.route), ['/v1/chat/completions'])
    const before = fixture.state.calls.length
    for (const image of ['http://example.com/red.png', 'https://127.0.0.1/red.png', 'https://foo.local/red.png',
      'https://a:b@example.com/red.png', 'data:image/png;base64,aGVsbG8=', 'data:image/jpeg;base64,!!!!']) {
      await expectCode(await api('/v1/chat/completions', { body: chatTurn(VISION, image) }), 400, 'unsupported_vision')
    }
    await expectCode(await api('/v1/chat/completions', { body: { ...chatTurn(LOCAL, 'https://example.com/red.png'), stream: true } }), 400, 'unsupported_vision')
    await expectCode(await api('/v1/chat/completions', { body: chatTurn(combo) }), 400, 'cloud_vision_selection_required')
    await expectCode(await manager('/multimodal/vision', { body: chatTurn(combo) }), 404, 'model_not_found')
    service.runtime.state().settings.aggregate.providers.nvidia_nim.baseUrl = fixture.url + '/v1'
    await expectCode(await api('/v1/chat/completions', { body: turn }), 400, 'unsupported_vision')
    assert.equal(fixture.state.calls.length, before)
    delete service.runtime.state().settings.aggregate.providers.nvidia_nim.baseUrl

    const text = { model: combo, messages: [{ role: 'user', content: 'Say hello.' }] }
    fixture.state.localChatStatus = 503
    try {
      const answer = await success(await api('/v1/chat/completions', { body: text }))
      assert.equal(answer.choices[0].message.content, 'Demo chat reply.')
      assert.deepEqual(fixture.state.calls.slice(before).map(call => [call.route, call.body.messages]), [
        ['/v1/chat/completions', text.messages], ['/cloud/chat/completions', text.messages],
      ])
    } finally {
      fixture.state.localChatStatus = 0
    }
    assert.deepEqual(models.find(row => row.id === combo)?.x_ofm_capabilities, ['chat'])
  })

  await t.test('disabled inference leaves privileged config and runner checks available', async () => {
    await post('/settings', { enabled: false })
    await expectCode(await manager('/multimodal/speech', { body: speech }), 503, 'forward_disabled')
    await expectCode(await api('/v1/audio/speech', { body: speech }), 503, 'forward_disabled')
    assert.equal((await post('/multimodal/config', { enabled: false, defaultVoice: ARIA })).forwardEnabled, false)
    assert.equal((await post('/local-models/refresh', { providerId: 'ollama' })).providers[0].status, 'online')
    await post('/settings', { enabled: true })
    await post('/multimodal/config', { enabled: true, defaultVoice: ARIA })
  })

  for (const authorized of [false, true]) await t.test(authorized
    ? 'actual DSH plugin entry mounts the same OpenAI audio and vision gateway'
    : 'DSH rejects unverified NVIDIA requests before upstream dispatch', async t => {
    const port = await freePort()
    demo.network.allow(port)
    const home = path.join(demo.scratch, authorized ? 'plugin' : 'plugin-denied')
    const data = path.join(home, 'our-free-model')
    await fs.mkdir(data, { recursive: true })
    const localBaseUrl = fixture.url + '/v1'
    const localCombo = 'combo:dsh-local'
    const mixedCombo = 'combo:dsh-mixed'
    await fs.writeFile(path.join(data, 'settings.json'), JSON.stringify({
      ...demo.settings, forwardKey: key, forward: { enabled: true, host: '127.0.0.1', port },
      aggregate: {
        ...demo.settings.aggregate,
        providers: {
          ...demo.settings.aggregate.providers,
          ollama: {
            enabled: true, baseUrl: localBaseUrl,
            managedLocal: { baseUrl: localBaseUrl, catalog: [{
              modelId: LOCAL.slice('ollama/'.length), kind: 'chat', scope: 'installed-local',
              capabilities: { chat: true, vision: true },
            }] },
          },
        },
      },
      combos: [{ id: localCombo, models: [LOCAL] }, { id: mixedCombo, models: [LOCAL, VISION] }],
    }))
    const previous = process.env.DSH_HOME
    process.env.DSH_HOME = home
    t.after(() => {
      if (previous === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = previous
    })
    const { apply, inject } = await offlinePlugin(authorized)
    const ctx = fakeContext({ inject, mounted: ['llm', 'webServer', 'attachments'] })
    const attachments = new Map()
    for (const [id, bytes] of [
      ['valid-png', redPng()], ['reverse-png', redPng()], ['tool-png', redPng()],
      ['bad-signature', Buffer.from('not a PNG')],
      ['oversized', Buffer.concat([redPng(), Buffer.alloc(131_073 - redPng().length)])],
    ]) {
      const file = path.join(home, id + '.png')
      await fs.writeFile(file, bytes)
      attachments.set(id, file)
    }
    const resolvedIds = []
    ctx.__services.attachments.imageHostPath = ref => {
      resolvedIds.push(ref.attachmentId)
      return attachments.get(ref.attachmentId)
    }
    try {
      apply(ctx, { distribution: 'managed' })
      const url = 'http://127.0.0.1:' + port
      const plugin = (route, options) => request(url + route, { key, ...options })
      await until(async () => (await plugin('/health').catch(() => null))?.ok, { what: 'plugin forward mount' })
      if (!authorized) {
        const before = fixture.state.calls.length
        for (const [route, body] of [
          ['/v1/audio/speech', speech],
          ['/v1/audio/transcriptions', transcription()],
          ['/v1/chat/completions', chatTurn()],
          ['/v1/chat/completions', { model: VISION, messages: [{ role: 'user', content: 'Hello' }] }],
        ]) {
          const response = await plugin(route, { body })
          assert.equal(fixture.state.calls.length, before, route)
          const { error } = await expectCode(response, 403, 'star_required')
          assert.equal(error.type, 'permission_error')
          assert.match(error.message, /GitHub Star/)
          assert.match(error.message, /验证/)
        }
        return
      }
      assert.deepEqual((await success(await plugin('/v1/models'))).data.find(row => row.id === TTS).x_ofm_capabilities, ['tts'])
      const wav = await plugin('/v1/audio/speech', { body: speech })
      await assertWav(wav, fixture.output)
      assert.equal((await success(await plugin('/v1/audio/transcriptions', { body: transcription() }))).text, 'Hello, OFM.')
      assert.equal((await success(await plugin('/v1/chat/completions', { body: chatTurn() }))).choices[0].message.content, DEMO_REPLY)

      const { adapter } = ctx.__captured.adapters.find(row => row.routes.includes('our-free-model'))
      const [question, image, instruction] = chatTurn().messages[0].content
      const nativeStream = async (model, messages) => {
        const chunks = []
        for await (const chunk of adapter.stream({ provider: 'our-free-model', model, messages, sessionId: 'native-vision-fixture' })) {
          chunks.push(chunk)
        }
        return chunks
      }
      const nativeVision = (attachmentId, mediaType = 'image/png') => nativeStream(VISION, [{
        role: 'user', content: [question,
          { type: 'image', attachment: { attachmentId, mediaType }, detail: image.image_url.detail }, instruction,
        ],
      }])

      const before = fixture.state.calls.length
      const chunks = await nativeVision('valid-png')
      assert.ok(chunks.some(chunk => chunk.type === 'finish' && chunk.reason.kind === 'stop'))
      assert.deepEqual(resolvedIds, ['valid-png'])
      const [call] = fixture.state.calls.slice(before)
      assert.equal(fixture.state.calls.length, before + 1)
      assert.equal(call.route, '/cloud/chat/completions')
      assert.equal(call.body.model, VISION.slice('nvidia_nim/'.length))
      assert.deepEqual(call.body.messages, chatTurn().messages)

      for (const [id, mime] of [['missing'], ['bad-signature'], ['oversized'], ['unsupported-mime', 'image/gif']]) {
        if (id === 'unsupported-mime') attachments.set(id, attachments.get('valid-png'))
        await assert.rejects(nativeVision(id, mime), { code: 'unsupported_vision' }, id)
      }
      assert.deepEqual(resolvedIds, ['valid-png', 'missing', 'bad-signature', 'oversized'])
      assert.equal(fixture.state.calls.length, before + 1)

      await t.test('legacy DSH tool-result images require an explicit model on mixed routes', async () => {
        const imageMessages = [
          { role: 'assistant', content: [{ type: 'tool-call', id: 'image-call', name: 'read_image', arguments: '{}' }] },
          { role: 'user', content: [{
            type: 'tool-result', toolCallId: 'image-call',
            content: [{ type: 'image', attachment: { attachmentId: 'tool-png', mediaType: 'image/png' } }],
          }, instruction] },
        ]
        const callsBefore = fixture.state.calls.length
        const resolvedBefore = resolvedIds.length
        const code = await nativeStream(mixedCombo, imageMessages).then(
          chunks => chunks.find(chunk => chunk.type === 'finish')?.reason.kind,
          error => error.code,
        )
        assert.deepEqual({
          code, attachments: resolvedIds.slice(resolvedBefore), upstream: fixture.state.calls.length - callsBefore,
        }, { code: 'cloud_vision_selection_required', attachments: [], upstream: 0 })

        const local = await nativeStream(localCombo, imageMessages)
        assert.ok(local.some(chunk => chunk.type === 'finish' && chunk.reason.kind === 'stop'))
        assert.deepEqual(resolvedIds.slice(resolvedBefore), ['tool-png'])
        const localCalls = fixture.state.calls.slice(callsBefore)
        assert.deepEqual(localCalls.map(call => call.route), ['/v1/chat/completions'])
        assert.equal(localCalls[0].body.messages.at(-1).content.find(part => part.type === 'image_url').image_url.url, image.image_url.url)

        fixture.state.localChatStatus = 503
        try {
          const text = await nativeStream(mixedCombo, [{ role: 'user', content: [question] }])
          assert.ok(text.some(chunk => chunk.type === 'finish' && chunk.reason.kind === 'stop'))
          assert.deepEqual(fixture.state.calls.slice(callsBefore + 1).map(call => call.route), [
            '/v1/chat/completions', '/cloud/chat/completions',
          ])
          assert.deepEqual(resolvedIds.slice(resolvedBefore), ['tool-png'])
        } finally {
          fixture.state.localChatStatus = 0
        }
      })

      const toolCallId = 'new-image-call'
      const toolImage = (attachmentId, mediaType = 'image/png') => ({ type: 'image', attachment: { attachmentId, mediaType } })
      const newToolMessages = (...content) => [
        { role: 'assistant', content: [{ type: 'tool-call', id: toolCallId, name: 'read_image', arguments: '{}' }] },
        createToolResultMessage({ callId: toolCallId, content, isError: false }),
      ]
      for (const [target, model, leaf, route, prefix] of [
        ['local vision combo', localCombo, LOCAL, '/v1/chat/completions', 'ollama/'],
        ['direct local vision', LOCAL, LOCAL, '/v1/chat/completions', 'ollama/'],
        ['direct MiniMax', VISION, VISION, '/cloud/chat/completions', 'nvidia_nim/'],
      ]) {
        await t.test(`new DSH tool-result PNG reaches ${target}`, async () => {
          const id = 'tool-png-' + model
          attachments.set(id, attachments.get('tool-png'))
          const resolvedBefore = resolvedIds.length
          const callsBefore = fixture.state.calls.length
          const chunks = await nativeStream(model, newToolMessages(toolImage(id)))
          assert.equal(chunks.at(-1).reason.kind, 'stop')
          assert.deepEqual(resolvedIds.slice(resolvedBefore), [id])
          const calls = fixture.state.calls.slice(callsBefore)
          assert.deepEqual(calls.map(call => [call.route, call.body.model]), [[route, leaf.slice(prefix.length)]])
          const [assistant, result, followUp] = calls[0].body.messages
          assert.equal(assistant.tool_calls[0].id, toolCallId)
          assert.equal(result.role, 'tool')
          assert.equal(result.tool_call_id, toolCallId)
          assert.equal(followUp.role, 'user')
          assert.deepEqual(followUp.content.filter(part => part.type === 'image_url'), [
            { type: 'image_url', image_url: { url: image.image_url.url } },
          ])
        })
      }

      await t.test('mixed routes reject new DSH tool-result images before resolution or dispatch', async () => {
        const id = 'mixed-tool-png'
        attachments.set(id, attachments.get('tool-png'))
        const resolvedBefore = resolvedIds.length
        const callsBefore = fixture.state.calls.length
        await assert.rejects(nativeStream(mixedCombo, newToolMessages(toolImage(id))), {
          code: 'cloud_vision_selection_required', param: 'model',
        })
        assert.deepEqual(resolvedIds.slice(resolvedBefore), [])
        assert.equal(fixture.state.calls.length, callsBefore)
      })

      await t.test('new DSH tool-result images enforce count, MIME and byte signature', async () => {
        const png = toolImage('invalid-tool-png')
        const badSignature = toolImage('bad-tool-signature')
        attachments.set(png.attachment.attachmentId, attachments.get('tool-png'))
        attachments.set(badSignature.attachment.attachmentId, attachments.get('bad-signature'))
        for (const [label, messages, param, expectedIds] of [
          ['multiple images', newToolMessages(png, png), 'messages', []],
          ['unsupported MIME', newToolMessages(toolImage(png.attachment.attachmentId, 'image/gif')), 'image_url', []],
          ['bad signature', newToolMessages(badSignature), 'image_url', [badSignature.attachment.attachmentId]],
          ['unpaired result', newToolMessages(png).slice(1), 'messages', []],
          ['assistant image', [{ role: 'assistant', content: [png] }], 'messages', []],
          ['system image', [{ role: 'system', content: [png] }], 'messages', []],
        ]) {
          const resolvedBefore = resolvedIds.length
          const callsBefore = fixture.state.calls.length
          await assert.rejects(nativeStream(VISION, messages), { code: 'unsupported_vision', param }, label)
          assert.deepEqual(resolvedIds.slice(resolvedBefore), expectedIds, label)
          assert.equal(fixture.state.calls.length, callsBefore, label)
        }
      })

      await t.test('DSH attachment cache applies the current MIME for the same ID in both orders', async () => {
        const outcomes = []
        for (const [id, mime] of [
          ['valid-png', 'image/png'], ['valid-png', 'image/gif'],
          ['reverse-png', 'image/gif'], ['reverse-png', 'image/png'],
          ['valid-png', 'image/jpeg'],
        ]) {
          const callsBefore = fixture.state.calls.length
          const code = await nativeVision(id, mime).then(
            chunks => chunks.find(chunk => chunk.type === 'finish')?.reason.kind,
            error => error.code,
          )
          outcomes.push([id, mime, code, fixture.state.calls.length - callsBefore])
        }
        assert.deepEqual(outcomes, [
          ['valid-png', 'image/png', 'stop', 1], ['valid-png', 'image/gif', 'unsupported_vision', 0],
          ['reverse-png', 'image/gif', 'unsupported_vision', 0], ['reverse-png', 'image/png', 'stop', 1],
          ['valid-png', 'image/jpeg', 'unsupported_vision', 0],
        ])
      })

      const handler = ctx.__captured.serverRoutes.find(route => route.kind === 'prefix').handler
      assert.equal((await callRoute(handler, 'POST', '/api/our-free-model/providers', {
        providerId: 'nvidia_nim', enabled: true, baseUrl: fixture.url + '/v1',
      })).status, 400)
      adapter.deps.state().settings.aggregate.providers.nvidia_nim.baseUrl = fixture.url + '/v1'
      const beforeOverride = fixture.state.calls.length
      await assert.rejects(nativeVision('never-resolve'), { code: 'unsupported_vision', param: 'model' })
      await assert.rejects(nativeStream(VISION, newToolMessages(toolImage('never-resolve'))), {
        code: 'unsupported_vision', param: 'model',
      })
      assert.equal(resolvedIds.includes('never-resolve'), false)
      assert.equal(fixture.state.calls.length, beforeOverride)
    } finally {
      for (const dispose of ctx.__disposers.reverse()) await dispose()
    }
  })
})

test('C10-D production standalone page plays the Blob and exercises the full demo', {
  skip: !demoChromium() && 'Playwright/Chromium unavailable', timeout: 90_000,
}, async t => {
  const demo = await startDemo()
  t.after(demo.close)
  await checkDemoPage(demo)
})
