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
  TTS, ASR, VISION, LOCAL, ARIA, SIWEI, FAKE_EAC_KEY, DEMO_REPLY,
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
  assert.equal(text.includes(FAKE_EAC_KEY), false)
  assert.equal(text.includes('synthetic-private-upstream-body'), false)
  const body = JSON.parse(text)
  assert.equal(body.code ?? body.error?.code, code, text)
  return body
}

// DSH supplies its own EAC reader to both EAC ports. Substitute only that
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

  await t.test('both listeners and management reject hosted speech and transcription before dispatch', async () => {
    const before = fixture.state.calls.length
    for (const send of [api, aux, manager]) {
      const root = send === manager ? '/multimodal' : '/v1/audio'
      for (const [action, body] of [['speech', speech], ['transcriptions', transcription()]]) {
        const response = await send(root + '/' + action, { body })
        const failure = await expectCode(response, 503, 'eac_service_unavailable')
        assert.equal(typeof failure.error === 'string' ? failure.error : failure.error.message, 'EAC 模型服务升级中，暂时不可用')
      }
    }
    await expectCode(await manager('/local-hub/voice/speech', {
      body: { profileId: 'old-profile', engineId: 'eac-hosted', text: 'fixture', language: 'en-US' },
    }), 503, 'eac_service_unavailable')
    for (const route of ['/providers?id=eac_models', '/local-hub/structured/models']) {
      await expectCode(await manager(route), 503, 'eac_service_unavailable')
    }
    for (const route of ['/providers/discover', '/providers/test', '/providers/save', '/models/test', '/local-hub/structured/predict', '/local-hub/review/run', '/local-hub/research/run']) {
      const body = route.startsWith('/local-hub/') ? {} : { providerId: 'eac_models', model: VISION }
      await expectCode(await manager(route, { body }), 503, 'eac_service_unavailable')
    }
    await expectCode(await manager('/multimodal/test', { body: { model: TTS, capability: 'tts' } }), 503, 'eac_service_unavailable')
    assert.equal(fixture.state.calls.length, before)
  })

  await t.test('OpenAI capabilities, and no audio model leakage to legacy/Gemini/LAN directories', async () => {
    const view = await success(await manager('/multimodal'))
    assert.equal(view.mode, 'demo')
    assert.equal(view.gatewayBaseUrl, service.url + '/v1')
    assert.deepEqual([view.speechModels, view.asrModels], [[], []])
    assert.equal(view.error.code, 'eac_service_unavailable')
    const rows = (await success(await api('/v1/models'))).data
    assert.ok(!rows.some(row => [ASR, TTS, VISION].includes(row.id)))
    for (const value of [await success(await api('/models')), await success(await api('/v1beta/models')), await success(await lan('/v1/models'))]) {
      assert.equal(JSON.stringify(value).includes(TTS), false)
      assert.equal(JSON.stringify(value).includes('x_ofm_capabilities'), false)
    }
    assert.equal((await lan('/v1/audio/speech', { body: speech })).status, 404)
    const spoofed = await success(await api('/v1/models', { headers: { 'x-ofm-relay-hop': '1' } }))
    assert.ok(!spoofed.data.some(row => row.id === TTS))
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

  await t.test('hosted vision stops before streaming and local images still work', async () => {
    const beforeHosted = fixture.state.calls.length
    for (const stream of [false, true]) {
      await expectCode(await api('/v1/chat/completions', { body: { ...chatTurn(), stream } }), 503, 'eac_service_unavailable')
    }
    await expectCode(await manager('/multimodal/vision', { body: chatTurn() }), 503, 'eac_service_unavailable')
    assert.equal(fixture.state.calls.length, beforeHosted)
    const localTurn = chatTurn(LOCAL)
    localTurn.messages[0].content[1].image_url = localTurn.messages[0].content[1].image_url.url
    assert.equal((await success(await api('/v1/chat/completions', { body: localTurn }))).choices[0].message.content, DEMO_REPLY)
    assert.equal(fixture.state.calls.at(-1).body.model, 'demo-vision:4b')
    assert.equal(typeof fixture.state.calls.at(-1).body.messages[0].content[1].image_url.url, 'string')
    const localGroup = await post('/routing/save', { combo: { name: 'Local Vision', models: [LOCAL], strategy: 'fallback', enabled: true, stickyLimit: 1 } })
    const localCombo = localGroup.combos.find(row => row.name === 'Local Vision').id
    const models = (await success(await api('/v1/models'))).data
    assert.deepEqual(models.find(row => row.id === localCombo)?.x_ofm_capabilities, ['chat', 'vision'])
    const localBefore = fixture.state.calls.length
    assert.equal((await success(await api('/v1/chat/completions', { body: chatTurn(localCombo) }))).choices[0].message.content, DEMO_REPLY)
    assert.deepEqual(fixture.state.calls.slice(localBefore).map(call => call.route), ['/v1/chat/completions'])
    const before = fixture.state.calls.length
    for (const image of ['http://example.com/red.png', 'https://127.0.0.1/red.png', 'https://foo.local/red.png',
      'https://a:b@example.com/red.png', 'data:image/png;base64,aGVsbG8=', 'data:image/jpeg;base64,!!!!']) {
      await expectCode(await api('/v1/chat/completions', { body: chatTurn(LOCAL, image) }), 400, 'unsupported_vision')
    }
    await expectCode(await api('/v1/chat/completions', { body: { ...chatTurn(LOCAL, 'https://example.com/red.png'), stream: true } }), 400, 'unsupported_vision')
    service.runtime.state().settings.aggregate.providers.eac_models.baseUrl = fixture.url + '/v1'
    await expectCode(await api('/v1/chat/completions', { body: chatTurn(VISION) }), 503, 'eac_service_unavailable')
    assert.equal(fixture.state.calls.length, before)
  })

  await t.test('disabled inference leaves privileged config and runner checks available', async () => {
    await post('/settings', { enabled: false })
    await expectCode(await manager('/multimodal/speech', { body: speech }), 503, 'forward_disabled')
    await expectCode(await api('/v1/audio/speech', { body: speech }), 503, 'forward_disabled')
    await expectCode(await manager('/multimodal/config', { body: { enabled: false, defaultVoice: ARIA } }), 503, 'eac_service_unavailable')
    assert.equal((await post('/local-models/refresh', { providerId: 'ollama' })).providers[0].status, 'online')
    await post('/settings', { enabled: true })
  })

  for (const authorized of [false, true]) await t.test(authorized
    ? 'DSH refuses hosted inference after authorization and preserves local vision'
    : 'DSH rejects unverified EAC requests before upstream dispatch', async t => {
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
      const callsAtStart = fixture.state.calls.length
      for (const [route, body] of [
        ['/v1/audio/speech', speech],
        ['/v1/audio/transcriptions', transcription()],
        ['/v1/chat/completions', chatTurn()],
        ['/v1/chat/completions', { model: VISION, messages: [{ role: 'user', content: 'Hello' }] }],
        ['/v1/chat/completions', { model: mixedCombo, stream: true, messages: [{ role: 'user', content: 'Hello' }] }],
      ]) {
        const { error } = await expectCode(await plugin(route, { body }), 503, 'eac_service_unavailable')
        assert.equal(error.message, 'EAC 模型服务升级中，暂时不可用')
        assert.equal(fixture.state.calls.length, callsAtStart)
      }
      assert.ok(!(await success(await plugin('/v1/models'))).data.some(row => [TTS, ASR, VISION, mixedCombo].includes(row.id)))
      if (!authorized) return
      const { adapter } = ctx.__captured.adapters.find(row => row.routes.includes('our-free-model'))
      const [question, image, instruction] = chatTurn().messages[0].content
      const nativeStream = async (model, messages) => {
        const chunks = []
        for await (const chunk of adapter.stream({ provider: 'our-free-model', model, messages, sessionId: 'native-vision-fixture' })) {
          chunks.push(chunk)
        }
        return chunks
      }
      const nativeVision = (attachmentId, mediaType = 'image/png') => nativeStream(LOCAL, [{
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
      assert.equal(call.route, '/v1/chat/completions')
      assert.equal(call.body.model, LOCAL.slice('ollama/'.length))
      assert.deepEqual(call.body.messages, chatTurn().messages)

      for (const [id, mime] of [['missing'], ['bad-signature'], ['oversized'], ['unsupported-mime', 'image/gif']]) {
        if (id === 'unsupported-mime') attachments.set(id, attachments.get('valid-png'))
        await assert.rejects(nativeVision(id, mime), { code: 'unsupported_vision' }, id)
      }
      assert.deepEqual(resolvedIds, ['valid-png', 'missing', 'bad-signature', 'oversized'])
      assert.equal(fixture.state.calls.length, before + 1)

      await t.test('legacy DSH tool-result images cannot trigger mixed-route fallback', async () => {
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
          chunks => chunks.at(-1)?.reason?.failure?.code ?? chunks.at(-1)?.reason?.kind,
          error => error.code,
        )
        assert.deepEqual({
          code, attachments: resolvedIds.slice(resolvedBefore), upstream: fixture.state.calls.length - callsBefore,
        }, { code: 'eac_service_unavailable', attachments: [], upstream: 0 })

        const local = await nativeStream(localCombo, imageMessages)
        assert.ok(local.some(chunk => chunk.type === 'finish' && chunk.reason.kind === 'stop'))
        assert.deepEqual(resolvedIds.slice(resolvedBefore), ['tool-png'])
        const localCalls = fixture.state.calls.slice(callsBefore)
        assert.deepEqual(localCalls.map(call => call.route), ['/v1/chat/completions'])
        assert.equal(localCalls[0].body.messages.at(-1).content.find(part => part.type === 'image_url').image_url.url, image.image_url.url)

        const text = await nativeStream(mixedCombo, [{ role: 'user', content: [question] }])
        assert.equal(text.at(-1).reason.failure.code, 'eac_service_unavailable')
        assert.equal(fixture.state.calls.length, callsBefore + 1)
        assert.deepEqual(resolvedIds.slice(resolvedBefore), ['tool-png'])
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
        const blocked = await nativeStream(mixedCombo, newToolMessages(toolImage(id)))
        assert.equal(blocked.at(-1).reason.failure.code, 'eac_service_unavailable')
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
          await assert.rejects(nativeStream(LOCAL, messages), { code: 'unsupported_vision', param }, label)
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
        providerId: 'eac_models', enabled: true, baseUrl: fixture.url + '/v1',
      })).status, 503)
      adapter.deps.state().settings.aggregate.providers.eac_models.baseUrl = fixture.url + '/v1'
      const beforeOverride = fixture.state.calls.length
      const blocked = await nativeStream(VISION, newToolMessages(toolImage('never-resolve')))
      assert.equal(blocked.at(-1).reason.failure.code, 'eac_service_unavailable')
      assert.equal(resolvedIds.includes('never-resolve'), false)
      assert.equal(fixture.state.calls.length, beforeOverride)
    } finally {
      for (const dispose of ctx.__disposers.reverse()) await dispose()
    }
  })
})

test('C10-D production standalone page labels maintenance and disables hosted prediction', {
  skip: !demoChromium() && 'Playwright/Chromium unavailable', timeout: 90_000,
}, async t => {
  const demo = await startDemo()
  t.after(demo.close)
  await checkDemoPage(demo)
})
