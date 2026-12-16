import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { createFixtureMedia, validateMediaSettings } from './lib/offline-media.mjs'
import { getProvider } from '../src/providers/index.js'

const TTS = 'eac/magpie-tts-multilingual'
const ASR = 'eac/parakeet-ctc-1.1b-asr'
const VISION = 'eac_models/minimaxai/minimax-m3.1-flash'
const ARIA = 'Magpie-Multilingual.EN-US.Aria'
const SIWEI = 'Magpie-Multilingual.ZH-CN.Siwei'
const KEY = 'offline-fixture'
const SYNTHESIZE = '/v1/audio/synthesize'
const VOICES = '/v1/audio/list_voices'
const TRANSCRIBE = '/v1/audio/transcriptions'
const MODELS = '/v1/models'
const WAV = Buffer.from('524946462c00000057415645666d7420100000000100010044ac0000885801000200100064617461080000000000ff7f00800000', 'hex')
const speech = { model: TTS, input: 'Hello, OFM.' }
const context = () => ({ signal: new AbortController().signal })
const allow = async () => ({ available: true, mode: 'worker', authorized: true, starred: true, checkedAt: Date.now() })

function pcm16(rate, channels = 1, frames = 1600) {
  const bytes = Buffer.alloc(44 + frames * channels * 2)
  WAV.copy(bytes, 0, 0, 44)
  bytes.writeUInt32LE(bytes.length - 8, 4)
  bytes.writeUInt16LE(channels, 22)
  bytes.writeUInt32LE(rate, 24)
  bytes.writeUInt32LE(rate * channels * 2, 28)
  bytes.writeUInt16LE(channels * 2, 32)
  bytes.writeUInt32LE(bytes.length - 44, 40)
  return bytes
}

function insertChunk(wav, name, data) {
  const chunk = Buffer.alloc(8 + data.length + data.length % 2)
  chunk.write(name, 0)
  chunk.writeUInt32LE(data.length, 4)
  data.copy(chunk, 8)
  const result = Buffer.concat([wav.subarray(0, 12), chunk, wav.subarray(12)])
  result.writeUInt32LE(result.length - 8, 4)
  return result
}

function extensiblePcm(wav) {
  const extension = Buffer.alloc(24)
  extension.writeUInt16LE(22, 0)
  extension.writeUInt16LE(16, 2)
  Buffer.from('0100000000001000800000aa00389b71', 'hex').copy(extension, 8)
  const result = Buffer.concat([wav.subarray(0, 36), extension, wav.subarray(36)])
  result.writeUInt32LE(result.length - 8, 4)
  result.writeUInt32LE(40, 16)
  result.writeUInt16LE(0xfffe, 20)
  return result
}

function json(res, payload, status = 200, headers = {}) {
  res.writeHead(status, { 'content-type': 'application/json', ...headers })
  res.end(JSON.stringify(payload))
}

async function fixture(t, respond) {
  const calls = []
  const settings = { enabled: true, providers: { eac_models: { enabled: true, apiKey: KEY } } }
  const server = createServer(async (req, res) => {
    try {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const call = { path: req.url, method: req.method, headers: req.headers, bytes: Buffer.concat(chunks) }
      calls.push(call)
      await respond(call, res)
    } catch (error) {
      res.destroy(error)
    }
  })
  t.after(() => {
    server.closeAllConnections()
    return new Promise(resolve => server.close(resolve))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = 'http://127.0.0.1:' + server.address().port
  const targets = {
    [TTS]: { endpoint: origin + SYNTHESIZE, probeEndpoint: origin + VOICES },
    [ASR]: { endpoint: origin + TRANSCRIBE, probeEndpoint: origin + TRANSCRIBE },
    [VISION]: { endpoint: origin + '/v1/chat/completions', probeEndpoint: origin + MODELS },
  }
  // Exercise the production egressFetch path with a local destination.
  const service = createFixtureMedia({ readAggregate: () => settings, access: allow, targets })
  return { calls, settings, service }
}

async function form(call) {
  assert.equal(call.method, 'POST')
  assert.equal(call.headers.authorization, 'Bearer ' + KEY)
  assert.equal(call.headers.cookie, undefined)
  assert.equal(call.headers['function-id'], undefined)
  const body = await new Response(call.bytes, { headers: { 'content-type': call.headers['content-type'] } }).formData()
  return Object.fromEntries(body)
}

function fault(code, param = null) {
  return error => error instanceof Error && error.code === code && error.param === param
    && !error.message.includes(KEY) && !error.message.includes('UNSAFE UPSTREAM')
}

test('EAC registry advertises only the new MiniMax bare vision ID for this change', () => {
  const provider = getProvider('eac_models')
  const model = provider.models.find(({ id }) => id === VISION.slice('eac_models/'.length))
  assert.equal(model?.vision, true)
  assert.equal(provider.models.some(({ id }) => id === TTS || id === ASR), false)
})

test('speech preserves the exact multipart fields, original Unicode and WAV bytes', async t => {
  const stereo = insertChunk(pcm16(44100, 2, 4), 'JUNK', Buffer.from('odd'))
  const f = await fixture(t, (call, res) => {
    res.writeHead(200, { 'content-type': f.calls.length === 1 ? 'audio/wav' : 'application/octet-stream' })
    res.end(f.calls.length === 1 ? WAV : stereo)
  })
  const english = await f.service.speech({ ...speech, voice: 'alloy', speed: 1 }, context())
  assert.equal(english.mediaType, 'audio/wav')
  assert.deepEqual(english.bytes, WAV)
  assert.equal(f.calls[0].path, SYNTHESIZE)
  assert.deepEqual(await form(f.calls[0]), {
    text: 'Hello, OFM.', language: 'en-US', voice: ARIA, encoding: 'LINEAR_PCM', sample_rate_hz: '44100',
  })

  const input = ' 你好，OFM。\n\r第二行🗣️ '
  f.settings.multimodal = { enabled: true, defaultVoice: SIWEI }
  const mandarin = await f.service.speech({ ...speech, input, voice: 'default', response_format: 'wav' }, context())
  assert.deepEqual(mandarin.bytes, stereo)
  assert.deepEqual(await form(f.calls[1]), {
    text: input, language: 'zh-CN', voice: SIWEI, encoding: 'LINEAR_PCM', sample_rate_hz: '44100',
  })
  assert.ok(f.calls[1].bytes.includes(Buffer.from(input)))
  await f.service.speech({ ...speech, input: '𠮷'.repeat(1000), voice: ARIA }, context())
  assert.equal((await form(f.calls[2])).text, '𠮷'.repeat(1000))
  assert.equal((await form(f.calls[2])).voice, ARIA)
})

test('transcription forwards WAV bytes verbatim, normalizes en and returns verified duration', async t => {
  const results = [
    { text: 'Hello, OFM.', usage: { type: 'duration', seconds: 0.25 } },
    { text: '', usage: { seconds: 0 } },
    { text: 'fallback' },
    { text: 'fallback', usage: { seconds: '0' } },
    { text: 'minimal' },
  ]
  const f = await fixture(t, (_call, res) => json(res, results.shift()))
  const wav = insertChunk(extensiblePcm(pcm16(16000)), 'JUNK', Buffer.from([1]))
  const request = { model: ASR, file: wav, language: 'en', response_format: 'verbose_json' }
  const verbose = await f.service.transcribe(request, context())
  assert.deepEqual(verbose, { task: 'transcribe', language: 'en-US', duration: 0.25, text: 'Hello, OFM.' })
  assert.equal(f.calls[0].path, TRANSCRIBE)
  const body = await form(f.calls[0])
  assert.deepEqual(Object.keys(body).sort(), ['file', 'language'])
  assert.equal(body.language, 'en-US')
  assert.equal(body.file.name, 'audio.wav')
  assert.equal(body.file.type, 'audio/wav')
  assert.deepEqual(Buffer.from(await body.file.arrayBuffer()), wav)

  assert.deepEqual(await f.service.transcribe(request, context()), {
    task: 'transcribe', language: 'en-US', duration: 0, text: '',
  })
  for (let index = 0; index < 2; index++) {
    const result = await f.service.transcribe(request, context())
    assert.equal(result.duration, 0.1)
  }
  assert.deepEqual(await f.service.transcribe({ model: ASR, file: pcm16(16000, 1, 1) }, context()), { text: 'minimal' })
})

test('configuration is copied, restricted to exact non-sensitive values and independent of Chat overrides', async t => {
  const f = await fixture(t, (_call, res) => {
    res.writeHead(200, { 'content-type': 'audio/wav' })
    res.end(WAV)
  })
  const { service, calls, settings } = f
  assert.equal(service.describe().speechModels[0].status, 'configured')
  assert.deepEqual(service.describe().asrModels[0].formats, ['json', 'verbose_json'])
  assert.equal(JSON.stringify(service.describe()).includes(KEY), false)

  const endpoint = 'https://speech.example.invalid/v1/audio/synthesize'
  const functionId = 'fixture-speech'
  const allowed = new Map([[TTS, { endpoint, functionId }]])
  const valid = { enabled: true, defaultVoice: SIWEI, endpoints: { [TTS]: { endpoint, functionId } } }
  const copied = validateMediaSettings(valid, allowed)
  assert.throws(() => service.validateConfig(valid), fault('invalid_request', 'endpoints'))
  settings.multimodal = service.validateConfig({ enabled: true, defaultVoice: SIWEI })
  valid.endpoints[TTS].endpoint += '?changed'
  assert.equal(copied.endpoints[TTS].endpoint, endpoint)
  assert.equal(service.describe().config.defaultVoice, SIWEI)
  settings.providers.eac_models.baseUrl = 'https://{placeholder}.example/v1'
  await service.speech(speech, context())
  assert.equal((await form(calls[0])).voice, SIWEI)
  assert.equal((await service.probe({ model: VISION, capability: 'vision' }, context())).status, 'unsupported')
  assert.equal(calls.length, 1)

  for (const endpoints of [
    { [TTS]: { endpoint: endpoint + '/..' } }, { [TTS]: { endpoint: 'http://127.0.0.1:9' } },
    { [TTS]: { endpoint, functionId: 'different' } }, { [TTS]: { functionId: null } },
    { [TTS]: {} }, { [TTS]: { endpoint, extra: 'x' } }, { [VISION]: { endpoint } },
    JSON.parse('{"__proto__":{"endpoint":"http://127.0.0.1:9"}}'), [],
  ]) {
    assert.throws(() => validateMediaSettings({ enabled: true, defaultVoice: ARIA, endpoints }, allowed), fault('invalid_request', 'endpoints'))
    assert.throws(() => service.validateConfig({ enabled: true, defaultVoice: ARIA, endpoints }), fault('invalid_request', 'endpoints'))
  }
  assert.throws(() => service.validateConfig({ enabled: true, defaultVoice: ARIA, apiKey: KEY }), fault('invalid_request'))
  assert.throws(() => service.validateConfig({ enabled: true, defaultVoice: 'alloy' }), fault('unsupported_voice', 'defaultVoice'))
  assert.throws(() => createFixtureMedia({
    readAggregate: () => settings, targets: { [TTS]: { endpoint: 'https://example.com/speech' } },
  }), fault('invalid_request', 'targets'))

  settings.multimodal = valid
  await assert.rejects(service.speech(speech, context()), fault('capability_disabled'))
  assert.equal(calls.length, 1)
})

test('invalid request shapes, absent credentials, disabled mode and deferred formats make zero upstream calls', async t => {
  const { service, calls, settings } = await fixture(t, (_call, res) => res.end())
  for (const [patch, code, param] of [
    [{ model: ASR }, 'model_not_found', 'model'],
    [{ input: ' ' }, 'invalid_request', 'input'],
    [{ input: '🗣'.repeat(1001) }, 'invalid_request', 'input'],
    [{ input: '\ud800' }, 'invalid_request', 'input'],
    [{ extra: true }, 'invalid_request', null],
    [{ voice: false }, 'invalid_request', 'voice'],
    [{ voice: 'unlisted' }, 'unsupported_voice', 'voice'],
    [{ speed: '1' }, 'invalid_request', 'speed'],
    [{ speed: 1.25 }, 'unsupported_speed', 'speed'],
    [{ response_format: 'mp3' }, 'unsupported_response_format', 'response_format'],
    [{ response_format: 'pcm' }, 'unsupported_response_format', 'response_format'],
  ]) {
    await assert.rejects(service.speech({ ...speech, ...patch }, context()), fault(code, param))
  }
  const wav = pcm16(16000)
  const asr = { model: ASR, file: wav }
  for (const [patch, code, param] of [
    [{ language: 'zh-CN' }, 'unsupported_language', 'language'],
    [{ response_format: 'srt' }, 'unsupported_response_format', 'response_format'],
    [{ timestamp_granularities: ['word'] }, 'unsupported_timestamp_granularity', 'timestamp_granularities'],
    [{ file: Buffer.from('not WAV') }, 'unsupported_audio_format', 'file'],
    [{ file: pcm16(16000, 2) }, 'unsupported_audio_format', 'file'],
    [{ file: pcm16(44100) }, 'unsupported_audio_format', 'file'],
  ]) {
    await assert.rejects(service.transcribe({ ...asr, ...patch }, context()), fault(code, param))
  }
  settings.providers.eac_models.apiKey = '   '
  assert.equal(service.describe().asrModels[0].status, 'no_key')
  await assert.rejects(service.speech(speech, context()), fault('upstream_credentials_missing'))
  assert.deepEqual(await service.probe({ model: ASR, capability: 'asr' }, context()), {
    status: 'no_key', code: 'upstream_credentials_missing', latencyMs: null,
  })
  settings.providers.eac_models.apiKey = KEY
  for (const scope of [settings, settings.providers.eac_models]) {
    scope.enabled = false
    await assert.rejects(service.transcribe(asr, context()), fault('capability_disabled'))
    scope.enabled = true
  }
  settings.multimodal = { enabled: false, defaultVoice: ARIA }
  assert.equal(service.describe().speechModels[0].status, 'disabled')
  await assert.rejects(service.speech(speech, context()), fault('capability_disabled'))
  assert.deepEqual(await service.probe({ model: TTS, capability: 'tts' }, context()), {
    status: 'disabled', code: 'capability_disabled', latencyMs: null,
  })
  assert.equal(calls.length, 0)
})

test('probes inspect model evidence, use safe methods and distinguish rejected or malformed catalogs', async t => {
  let options = {}
  const { service, calls, settings } = await fixture(t, (call, res) => {
    if (call.path === VOICES) {
      return json(res, options.voices ?? { 'en-US,zh-CN': { voices: [ARIA, SIWEI] } })
    }
    if (call.path === MODELS) {
      return json(res, options.models ?? { data: [{ id: VISION.split('/').slice(1).join('/') }] })
    }
    res.writeHead(options.asrStatus ?? 200).end()
  })
  for (const [model, capability, method, path] of [
    [TTS, 'tts', 'GET', VOICES], [ASR, 'asr', 'HEAD', TRANSCRIBE], [VISION, 'vision', 'GET', MODELS],
  ]) {
    const result = await service.probe({ model, capability }, context())
    assert.equal(result.status, 'reachable')
    assert.equal(result.code, null)
    assert.ok(result.latencyMs >= 0)
    const call = calls.at(-1)
    assert.equal(call.method, method)
    assert.equal(call.path, path)
    assert.equal(call.headers.authorization, 'Bearer ' + KEY)
    assert.equal(call.bytes.length, 0)
  }
  settings.multimodal = { enabled: false, defaultVoice: ARIA }
  assert.equal((await service.probe({ model: VISION, capability: 'vision' }, context())).status, 'reachable')
  settings.multimodal.enabled = true
  for (const asrStatus of [404, 405]) {
    options = { asrStatus }
    assert.equal((await service.probe({ model: ASR, capability: 'asr' }, context())).status, 'unsupported')
  }
  options = { models: { data: [{ id: 'another-model' }] }, voices: { 'zh-CN': { voices: [SIWEI] } } }
  assert.equal((await service.probe({ model: VISION, capability: 'vision' }, context())).code, 'unsupported_operation')
  assert.equal((await service.probe({ model: TTS, capability: 'tts' }, context())).code, 'unsupported_operation')
  options = { models: { data: [{ invalid: 'model' }] }, voices: { 'en-US': { voices: 'not-an-array' } }, asrStatus: 403 }
  assert.equal((await service.probe({ model: VISION, capability: 'vision' }, context())).status, 'invalid_response')
  assert.equal((await service.probe({ model: TTS, capability: 'tts' }, context())).status, 'invalid_response')
  assert.equal((await service.probe({ model: ASR, capability: 'asr' }, context())).status, 'auth_denied')
  const count = calls.length
  await assert.rejects(service.probe({ model: TTS, capability: 'other' }, context()), fault('invalid_request', 'capability'))
  await assert.rejects(service.probe({ model: TTS, capability: 'vision' }, context()), fault('model_not_found', 'model'))
  assert.equal(calls.length, count)
})

test('bad and oversized WAV responses and disguised JSON never become an audio success', async t => {
  const badRiff = Buffer.from(WAV)
  badRiff.writeUInt32LE(0, 4)
  const highBitRiff = Buffer.from(WAV)
  highBitRiff[0] |= 0x80
  const badChunk = Buffer.from(WAV)
  badChunk.writeUInt32LE(0xffff_ffff, 40)
  const badAlign = Buffer.from(WAV)
  badAlign.writeUInt16LE(1, 32)
  const badData = Buffer.from(WAV.subarray(0, 46))
  badData.writeUInt32LE(38, 4)
  badData.writeUInt32LE(1, 40)
  const nonzeroPad = insertChunk(WAV, 'JUNK', Buffer.from([1]))
  nonzeroPad[21] = 1
  const compressed = Buffer.from(WAV)
  compressed.writeUInt16LE(3, 20)
  const cases = [
    ['application/json', Buffer.from('{}')],
    ['audio/mpeg', WAV],
    ['audio/wav', Buffer.from('{"error":"UNSAFE UPSTREAM"}')],
    ...[badRiff, highBitRiff, badChunk, badAlign, badData, nonzeroPad, compressed, pcm16(16000), pcm16(44100, 3),
      Buffer.concat([WAV, Buffer.of(0)])].map(bytes => ['audio/wav', bytes]),
  ]
  const { service, calls } = await fixture(t, (_call, res) => {
    const [mime, bytes] = cases.shift()
    res.writeHead(200, { 'content-type': mime })
    res.write(bytes)
    res.end()
  })
  const expectedCalls = cases.length
  while (calls.length < expectedCalls) {
    await assert.rejects(service.speech(speech, context()), fault('upstream_invalid_response'))
  }
  assert.equal(calls.length, expectedCalls)
})

test('the WAV response limit applies to valid data and to announced lengths before reading', { timeout: 6000 }, async t => {
  const maximum = 4_194_304
  const exact = pcm16(44100, 1, (maximum - 44) / 2)
  const oversized = pcm16(44100, 1, (maximum - 42) / 2)
  let released
  const didRelease = new Promise(resolve => { released = resolve })
  const f = await fixture(t, (_call, res) => {
    if (f.calls.length === 3) {
      res.once('close', released)
      res.writeHead(200, { 'content-type': 'audio/wav', 'content-length': String(oversized.length) })
      return res.flushHeaders()
    }
    res.writeHead(200, { 'content-type': 'audio/wav' })
    res.write(f.calls.length === 1 ? exact : oversized)
    res.end()
  })
  assert.deepEqual((await f.service.speech(speech, context())).bytes, exact)
  await assert.rejects(f.service.speech(speech, context()), fault('upstream_invalid_response'))
  await assert.rejects(f.service.speech(speech, context()), fault('upstream_invalid_response'))
  await didRelease
  assert.equal(f.calls.length, 3)
})

test('ASR distinguishes a malformed success from a confirmed upstream format error', async t => {
  const responses = [
    [200, { error: { message: 'UNSAFE UPSTREAM ' + KEY } }],
    [200, { text: 123 }],
    [400, { detail: 'unsupported audio format' }],
    [415, { detail: 'UNSAFE UPSTREAM ' + KEY }],
    [400, { detail: 'UNSAFE UPSTREAM ' + KEY }],
  ]
  const { service, calls } = await fixture(t, (_call, res) => {
    const [status, payload] = responses.shift()
    json(res, payload, status)
  })
  const input = { model: ASR, file: pcm16(16000) }
  for (const code of ['upstream_invalid_response', 'upstream_invalid_response', 'unsupported_audio_format',
    'unsupported_audio_format', 'upstream_unavailable']) {
    await assert.rejects(service.transcribe(input, context()), fault(code, code === 'unsupported_audio_format' ? 'file' : null))
  }
  assert.equal(calls.length, 5)
})

test('error bodies never escape, Retry-After is validated, and redirect or network failure never replays', async t => {
  const dates = ['Fri, 11 Dec 2026 12:00:00 GMT', 'Friday, 11-Dec-26 12:00:00 GMT', 'Fri Dec 11 12:00:00 2026', 'Fri Dec  4 08:00:00 2026']
  const cases = [
    { status: 401, code: 'upstream_invalid_api_key' },
    { status: 401, code: 'upstream_invalid_api_key', mime: 'application/json' },
    { status: 403, code: 'upstream_access_denied' },
    ...['7', '0', ...dates, 'bad', '-1', '1.25', '2e1', '12/12/2026', 'Tue, 30 Feb 2026 12:00:00 GMT', undefined].map(retryAfter => ({
      status: 429, code: 'upstream_rate_limited', retryAfter,
      expected: ['7', '0', ...dates].includes(retryAfter) ? retryAfter : undefined,
    })),
    { status: 307, code: 'upstream_unavailable' },
    { status: 0, code: 'upstream_unavailable' },
  ]
  let index = 0
  const { service, calls } = await fixture(t, (call, res) => {
    if (call.path !== SYNTHESIZE) return res.writeHead(500).end()
    const { status, retryAfter, mime } = cases[index]
    if (!status) return res.destroy()
    const headers = { 'content-type': mime ?? 'text/plain' }
    if (retryAfter !== undefined) headers['retry-after'] = retryAfter
    if (status === 307) headers.location = '/must-not-follow'
    res.writeHead(status, headers)
    res.end('UNSAFE UPSTREAM ' + KEY)
  })
  for (; index < cases.length; index++) {
    const { code, expected } = cases[index]
    await assert.rejects(service.speech(speech, context()), error => fault(code)(error)
      && error.retryAfter === expected && Object.hasOwn(error, 'retryAfter') === (expected !== undefined))
    assert.equal(calls.length, index + 1)
  }
})

test('production speech, transcription and probes stop before reading access or settings', async () => {
  const { createEacMultimodal } = await import('../src/multimodal.js')
  let calls = 0
  const blocked = () => { calls++; throw new Error('must not reach upstream') }
  const service = createEacMultimodal({ readAggregate: blocked, access: blocked, fetch: blocked })
  for (const action of [service.speech, service.transcribe, service.probe]) {
    await assert.rejects(action(speech, context()), { code: 'eac_service_unavailable', status: 503 })
  }
  assert.equal(calls, 0)
})

test('absolute inference cutoff covers headers and WAV body and closes upstream; client abort propagates', { timeout: 6000 }, async t => {
  const nativeTimeout = AbortSignal.timeout.bind(AbortSignal)
  t.mock.method(AbortSignal, 'timeout', ms => nativeTimeout(ms === 60_000 ? 250 : ms))
  let partial = false
  let started
  let closed
  const { service, calls } = await fixture(t, (_call, res) => {
    res.once('close', closed)
    if (partial) {
      res.writeHead(200, { 'content-type': 'audio/wav' })
      res.write(WAV.subarray(0, 22))
    }
    started()
  })
  for (const sendPartial of [false, true]) {
    partial = sendPartial
    const didStart = new Promise(resolve => { started = resolve })
    const didClose = new Promise(resolve => { closed = resolve })
    const result = assert.rejects(service.speech(speech, context()), fault('upstream_timeout'))
    await didStart
    await Promise.all([result, didClose])
  }
  const controller = new AbortController()
  const didStart = new Promise(resolve => { started = resolve })
  const didClose = new Promise(resolve => { closed = resolve })
  const result = assert.rejects(service.speech(speech, { signal: controller.signal }), { name: 'AbortError' })
  await didStart
  controller.abort()
  await Promise.all([result, didClose])
  await assert.rejects(service.speech(speech, { signal: controller.signal }), { name: 'AbortError' })
  assert.equal(calls.length, 3)
})
