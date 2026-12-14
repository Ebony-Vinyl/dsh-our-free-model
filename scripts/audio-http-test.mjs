import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer, request } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import { createAudioHttp, writeSpeech } from '../src/audio-http.js'
import { createNvidiaMultimodal } from '../src/multimodal.js'

const TTS = 'nvidia/magpie-tts-multilingual'
const ASR = 'nvidia/parakeet-ctc-1.1b-asr'
const WAV = Buffer.from('524946462c00000057415645666d7420100000000100010044ac0000885801000200100064617461080000000000ff7f00800000', 'hex')
const CLIENT_KEY = 'ofm-mock-client'
const NVIDIA_KEY = 'nvapi-offline-mock'
const MAX_FILE = 25_000_000
const MAX_FORM = 25_065_536
const MAX_JSON = 8_388_608
const SPEECH = '/v1/audio/speech'
const TRANSCRIPTIONS = '/v1/audio/transcriptions'
const speech = { model: TTS, input: 'Hello, OFM.' }

const errorStatuses = new Map([
  ['invalid_api_key', 401], ['invalid_request', 400], ['unsupported_speed', 400],
  ['unsupported_response_format', 400], ['unsupported_language', 400], ['unsupported_timestamp_granularity', 400],
  ['request_too_large', 413], ['request_timeout', 408], ['busy', 409],
  ['unsupported_audio_format', 415], ['unsupported_media_type', 415],
  ['upstream_credentials_missing', 503], ['upstream_invalid_response', 502], ['upstream_rate_limited', 429],
])

function wav(length = 3244) {
  const bytes = Buffer.alloc(length)
  WAV.copy(bytes, 0, 0, 44)
  bytes.writeUInt32LE(length - 8, 4)
  bytes.writeUInt32LE(16000, 24)
  bytes.writeUInt32LE(32000, 28)
  bytes.writeUInt32LE(length - 44, 40)
  return bytes
}

function json(res, payload, status = 200) {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(payload))
}

async function listen(t, handle) {
  const server = createServer(handle)
  t.after(() => {
    server.closeAllConnections()
    return new Promise(resolve => server.close(resolve))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return 'http://127.0.0.1:' + server.address().port
}

async function fixture(t, options = {}) {
  const calls = []
  const settings = { enabled: true, providers: { nvidia_nim: { enabled: true, apiKey: NVIDIA_KEY } } }
  const upstream = await listen(t, async (req, res) => {
    try {
      const bytes = []
      for await (const chunk of req) bytes.push(chunk)
      const form = await new Response(Buffer.concat(bytes), {
        headers: { 'content-type': req.headers['content-type'] },
      }).formData()
      const file = form.get('file')
      const call = {
        authorization: req.headers.authorization,
        cookie: req.headers.cookie,
        forwarded: req.headers['x-forwarded-for'],
        clientMarker: req.headers['x-test-client'],
        fileName: file?.name,
        fileSize: file?.size,
        fileBytes: file && file.size <= 65_536 ? Buffer.from(await file.arrayBuffer()) : undefined,
        fields: [...form.keys()].sort(),
        language: form.get('language'),
      }
      calls.push(call)
      if (options.onUpstream) return options.onUpstream(req, res)
      if (req.url === '/asr') return json(res, { text: 'Synthetic transcript' })
      res.writeHead(200, { 'content-type': 'audio/wav' })
      res.end(WAV)
    } catch (error) {
      res.destroy(error)
    }
  })

  const service = createNvidiaMultimodal({
    readAggregate: () => settings,
    access: async () => ({ available: true, mode: 'worker', authorized: true, starred: true, checkedAt: Date.now() }),
    targets: { [TTS]: { endpoint: upstream + '/tts' }, [ASR]: { endpoint: upstream + '/asr' } },
  })
  const audio = createAudioHttp({ service })
  const gatewayHandler = async (req, res) => {
    const client = new AbortController()
    res.once('close', () => client.abort())
    const ctx = { signal: client.signal, response: res }
    // Fit the D contract: host authentication precedes the media handler.
    try {
      if (req.headers.authorization !== 'Bearer ' + CLIENT_KEY) {
        if (!req.complete) res.shouldKeepAlive = false
        return json(res, { error: { code: 'invalid_api_key' } }, 401)
      }
      options.onAdmission?.(req, res)
      if (req.url === SPEECH) {
        const result = await audio.speech(req, ctx)
        await options.afterResult?.(req, res)
        return await writeSpeech(res, result, { 'x-fixture': 'speech', 'content-length': '0' }, ctx)
      }
      if (req.url === TRANSCRIPTIONS) {
        return json(res, await audio.transcriptions(req, ctx))
      }
      res.writeHead(404).end()
    } catch (error) {
      if (res.destroyed || client.signal.aborted) return
      if (res.headersSent) return res.destroy()
      if (error.retryAfter !== undefined) res.setHeader('retry-after', error.retryAfter)
      return json(res, { error: { code: error.code ?? 'internal_error', param: error.param, message: error.message } },
        errorStatuses.get(error.code) ?? 500)
    }
  }
  const origin = await listen(t, gatewayHandler)
  const auxiliary = options.auxiliary ? await listen(t, gatewayHandler) : undefined
  return { origin, auxiliary, calls, settings }
}

function post(origin, path, body, contentType, extraHeaders = {}) {
  const headers = { authorization: 'Bearer ' + CLIENT_KEY, ...extraHeaders }
  if (contentType !== undefined) headers['content-type'] = contentType
  return fetch(origin + path, { method: 'POST', body, headers })
}

async function expectError(response, code, param) {
  const text = await response.text()
  assert.equal(response.status, errorStatuses.get(code), text)
  assert.equal(response.headers.get('content-type'), 'application/json')
  assert.ok(!text.includes(CLIENT_KEY) && !text.includes(NVIDIA_KEY) && !text.includes('raw upstream secret'))
  const result = JSON.parse(text).error
  assert.equal(result.code, code, text)
  if (param !== undefined) assert.equal(result.param, param)
}

function action(origin, path, contentType, headers = {}) {
  const client = request(origin + path, {
    method: 'POST',
    headers: { authorization: 'Bearer ' + CLIENT_KEY, 'content-type': contentType, ...headers },
  })
  const response = new Promise((resolve, reject) => {
    client.once('response', async res => {
      try {
        const chunks = []
        for await (const chunk of res) chunks.push(chunk)
        resolve(new Response(Buffer.concat(chunks), { status: res.statusCode, headers: res.headers }))
      } catch (error) {
        reject(error)
      }
    })
    client.once('error', reject)
  })
  // Callers also use this helper to intentionally destroy incomplete uploads.
  response.catch(() => {})
  return { client, response }
}

function parts(boundary, fields, { padding = 0, finalCrlf = true } = {}) {
  const chunks = []
  for (const [name, body, type, filename] of fields) {
    let header = '--' + boundary + '\r\nContent-Disposition: form-data; name="' + name + '"'
    if (filename !== undefined) header += '; filename="' + filename + '"'
    if (type !== undefined) header += '\r\nContent-Type: ' + type
    chunks.push(Buffer.from(header + '\r\n\r\n'), Buffer.from(body), Buffer.from('\r\n'))
  }
  chunks.push(Buffer.from('--' + boundary + '--' + ' '.repeat(padding) + (finalCrlf ? '\r\n' : '')))
  return Buffer.concat(chunks)
}

function chunked(origin, boundary, bytes, split = 65536) {
  const body = (async function* () {
    for (let offset = 0; offset < bytes.length; offset += split) yield bytes.subarray(offset, offset + split)
  })()
  return fetch(origin + TRANSCRIPTIONS, {
    method: 'POST',
    body,
    duplex: 'half',
    headers: { authorization: 'Bearer ' + CLIENT_KEY, 'content-type': 'multipart/form-data; boundary=' + boundary },
  })
}

const upload = file => [['model', ASR], ['file', file, 'audio/wav', 'never-forward-this-name.wav']]

test('speech returns a valid binary HTTP response with its precise length; only the NVIDIA credential goes upstream', async t => {
  const { origin, calls } = await fixture(t)
  const answer = await post(origin, SPEECH, JSON.stringify(speech), 'application/json; charset=UTF-8', {
    cookie: 'ofm_session=local-only',
    'x-forwarded-for': '198.51.100.42',
    'x-test-client': 'never-send',
  })
  assert.equal(answer.status, 200)
  assert.equal(answer.headers.get('content-type'), 'audio/wav')
  assert.equal(answer.headers.get('content-length'), String(WAV.length))
  assert.equal(answer.headers.get('x-fixture'), 'speech')
  assert.equal(answer.headers.get('transfer-encoding'), null)
  assert.deepEqual(Buffer.from(await answer.arrayBuffer()), WAV)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].authorization, 'Bearer ' + NVIDIA_KEY)
  assert.equal(calls[0].cookie, undefined)
  assert.equal(calls[0].forwarded, undefined)
  assert.equal(calls[0].clientMarker, undefined)
})

test('browser FormData and quoted multipart boundaries work without exposing the upload name', async t => {
  const { origin, calls } = await fixture(t)
  const bytes = wav()
  const browser = new FormData()
  browser.append('file', new Blob([bytes], { type: 'audio/wav' }), 'private recording.wav')
  browser.append('language', 'en')
  browser.append('response_format', 'verbose_json')
  browser.append('model', ASR)
  const first = await post(origin, TRANSCRIPTIONS, browser)
  assert.equal(first.status, 200)
  assert.deepEqual(await first.json(), {
    text: 'Synthetic transcript', task: 'transcribe', language: 'en-US', duration: 0.1,
  })

  const boundary = "x y:/'?=+Z"
  const file = wav(144)
  Buffer.from('\r\n--' + boundary + '--not-final\r\n--' + boundary + 'X\r\n').copy(file, 52)
  const body = parts(boundary, [['file', file, 'application/octet-stream', 'a; b\\"c.wav'], ['model', ASR]], { finalCrlf: false })
  const second = await post(origin, TRANSCRIPTIONS, body, 'Multipart/Form-Data; boundary="' + boundary + '"')
  assert.equal(second.status, 200)
  assert.deepEqual(await second.json(), { text: 'Synthetic transcript' })
  for (const [index, expected] of [bytes, file].entries()) {
    const call = calls[index]
    assert.deepEqual(call.fields, ['file', 'language'])
    assert.equal(call.fileName, 'audio.wav')
    assert.equal(call.language, 'en-US')
    assert.equal(call.authorization, 'Bearer ' + NVIDIA_KEY)
    assert.deepEqual(call.fileBytes, expected)
  }
})

test('chunked multipart handles delimiters, part headers and UTF-8 split across individual writes', async t => {
  const { origin, calls } = await fixture(t)
  const boundary = 'x'.repeat(70)
  const file = wav(184)
  Buffer.from('\r\n--' + boundary + ' \t--nearly\r\n').copy(file, 49)
  const prefixed = [['language', 'en-US'], ['file', file, 'audio/wave', '中文.wav'], ['model', ASR]]
  const result = await chunked(origin, boundary, parts(boundary, prefixed), 1)
  assert.equal(result.status, 200)
  assert.deepEqual(await result.json(), { text: 'Synthetic transcript' })
  assert.deepEqual(calls[0].fileBytes, file)
})

test('malformed or disallowed audio input, ingress authentication and missing NVIDIA key make zero upstream calls', async t => {
  const { origin, calls, settings } = await fixture(t)
  const boundary = 'boundary'
  const headers = 'multipart/form-data; boundary=' + boundary
  const file = wav()
  const form = fields => parts(boundary, fields)
  const basic = upload(file)
  for (const [body, mime, code, param] of [
    [form(basic), 'application/octet-stream', 'unsupported_media_type'],
    [form(basic), 'multipart/form-data', 'invalid_request'],
    [form(basic), headers + '; boundary=duplicate', 'invalid_request'],
    [form(basic), 'multipart/form-data; boundary="' + 'b'.repeat(71) + '"', 'invalid_request'],
    [form(basic).subarray(0, -5), headers, 'invalid_request'],
    [Buffer.concat([form(basic), Buffer.from('broken')]), headers, 'invalid_request'],
    [form([basic[0]]), headers, 'invalid_request'],
    [form([basic[1]]), headers, 'invalid_request'],
    [form([...basic, basic[0]]), headers, 'invalid_request'],
    [form([...basic, basic[1]]), headers, 'invalid_request'],
    [form([...basic, ['prompt', 'unexpected']]), headers, 'invalid_request'],
    [form([basic[0], ['file', file, 'audio/webm', 'x.webm']]), headers, 'unsupported_audio_format', 'file'],
    [form(upload(Buffer.from('corrupt WAV'))), headers, 'unsupported_audio_format', 'file'],
    [form([...basic, ['language', 'zh']]), headers, 'unsupported_language', 'language'],
    [form([...basic, ['response_format', 'vtt']]), headers, 'unsupported_response_format', 'response_format'],
    [form([...basic, ['language', 'é'.repeat(513)]]), headers, 'invalid_request', 'language'],
    [form([...basic, ['language', Buffer.of(255)]]), headers, 'invalid_request'],
    [form([...basic, ['language', 'en'], ['response_format', 'verbose_json'], ['timestamp_granularities[]', 'word']]),
      headers, 'unsupported_timestamp_granularity', 'timestamp_granularities'],
    [form([basic[0], ['file', file, 'audio/wav', 'a'.repeat(8192)]]), headers, 'invalid_request'],
  ]) {
    await expectError(await post(origin, TRANSCRIPTIONS, body, mime), code, param)
  }
  for (const [body, mime, code] of [
    ['{broken', 'application/json', 'invalid_request'],
    ['[]', 'application/json', 'invalid_request'],
    [JSON.stringify({ ...speech, extra: 'value' }), 'application/json', 'invalid_request'],
    [JSON.stringify(speech), 'text/plain', 'unsupported_media_type'],
    [JSON.stringify({ ...speech, response_format: 'mp3' }), 'application/json', 'unsupported_response_format'],
    [JSON.stringify({ ...speech, speed: 2 }), 'application/json', 'unsupported_speed'],
  ]) {
    await expectError(await post(origin, SPEECH, body, mime), code)
  }
  await expectError(await post(origin, SPEECH, JSON.stringify(speech), 'application/json', { authorization: 'Bearer wrong' }), 'invalid_api_key')
  settings.providers.nvidia_nim.apiKey = ''
  await expectError(await post(origin, TRANSCRIPTIONS, form(basic), headers), 'upstream_credentials_missing')
  assert.equal(calls.length, 0)
})

test('file size N−1/N/N+1 distinguishes PCM alignment errors from file overflow', { timeout: 15000 }, async t => {
  const { origin, calls } = await fixture(t)
  const boundary = 'file-size'
  const headers = 'multipart/form-data; boundary=' + boundary
  let response = await post(origin, TRANSCRIPTIONS, parts(boundary, upload(wav(MAX_FILE - 2))), headers)
  assert.equal(response.status, 200)
  await response.json()
  assert.equal(calls[0].fileSize, MAX_FILE - 2)

  await expectError(await post(origin, TRANSCRIPTIONS, parts(boundary, upload(wav(MAX_FILE - 1))), headers),
    'unsupported_audio_format', 'file')
  response = await post(origin, TRANSCRIPTIONS, parts(boundary, upload(wav(MAX_FILE))), headers)
  assert.equal(response.status, 200)
  await response.json()
  assert.equal(calls[1].fileSize, MAX_FILE)
  await expectError(await post(origin, TRANSCRIPTIONS, parts(boundary, upload(wav(MAX_FILE + 1))), headers),
    'request_too_large', 'file')
  assert.equal(calls.length, 2)
})

test('multipart total N−1/N/N+1 is enforced on actual chunked bytes and announced Content-Length', { timeout: 15000 }, async t => {
  let disconnect
  const didDisconnect = new Promise(resolve => { disconnect = resolve })
  const { origin, calls } = await fixture(t, {
    onAdmission: req => {
      if (Number(req.headers['content-length']) === MAX_FORM + 1) req.socket.once('close', disconnect)
    },
  })
  const boundary = 'total-size'
  const fields = upload(wav(MAX_FILE))
  const padding = MAX_FORM - parts(boundary, fields).length
  for (const adjustment of [-1, 0, 1]) {
    const body = parts(boundary, fields, { padding: padding + adjustment })
    assert.equal(body.length, MAX_FORM + adjustment)
    const response = await chunked(origin, boundary, body)
    if (adjustment <= 0) {
      assert.equal(response.status, 200)
      await response.json()
    } else {
      await expectError(response, 'request_too_large')
    }
  }
  const { client, response } = action(origin, TRANSCRIPTIONS, 'multipart/form-data; boundary=' + boundary,
    { 'content-length': MAX_FORM + 1 })
  client.flushHeaders()
  await expectError(await response, 'request_too_large')
  await didDisconnect
  client.destroy()
  assert.equal(calls.length, 2)
})

test('speech JSON body limit uses bytes and accepts the exact maximum', async t => {
  const { origin, calls } = await fixture(t)
  const text = JSON.stringify({ ...speech, input: '你好🗣' })
  for (const size of [MAX_JSON - 1, MAX_JSON, MAX_JSON + 1]) {
    const bytes = Buffer.from(text + ' '.repeat(size - Buffer.byteLength(text)))
    const response = await post(origin, SPEECH, bytes, 'application/json')
    if (size <= MAX_JSON) {
      assert.equal(response.status, 200)
      await response.arrayBuffer()
    } else {
      await expectError(response, 'request_too_large')
    }
  }
  assert.equal(calls.length, 2)
})

test('upload deadline is absolute despite continued chunks and releases the held slot', { timeout: 6000 }, async t => {
  const nativeTimeout = AbortSignal.timeout.bind(AbortSignal)
  t.mock.method(AbortSignal, 'timeout', ms => nativeTimeout(ms === 20_000 ? 200 : ms))
  const { origin, calls } = await fixture(t)
  const uploads = Array.from({ length: 4 }, () => action(origin, TRANSCRIPTIONS, 'multipart/form-data; boundary=slow'))
  const intervals = uploads.map(({ client }) => {
    client.write('--slow\r\n')
    return setInterval(() => client.write('a'), 20)
  })
  try {
    const results = await Promise.all(uploads.map(item => item.response))
    for (const response of results) await expectError(response, 'request_timeout')
    assert.equal(calls.length, 0)
  } finally {
    intervals.forEach(clearInterval)
    uploads.forEach(({ client }) => client.destroy())
  }
  const response = await post(origin, SPEECH, JSON.stringify(speech), 'application/json')
  assert.equal(response.status, 200)
  await response.arrayBuffer()
  assert.equal(calls.length, 1)
})

test('two listeners share four slots through write completion and release on mid-upload disconnect', { timeout: 6000 }, async t => {
  const admissions = []
  let notify
  let releaseSpeech
  let speechReturned
  const heldResponse = new Promise(resolve => { releaseSpeech = resolve })
  const hasResult = new Promise(resolve => { speechReturned = resolve })
  const { origin, auxiliary, calls } = await fixture(t, {
    auxiliary: true,
    onAdmission: (req, res) => { admissions.push({ req, res }); notify?.() },
    afterResult: () => {
      speechReturned()
      return heldResponse
    },
  })
  t.after(releaseSpeech)
  const heldSpeech = post(origin, SPEECH, JSON.stringify(speech), 'application/json')
  await hasResult

  const uploads = Array.from({ length: 3 }, () => action(auxiliary, TRANSCRIPTIONS, 'multipart/form-data; boundary=hold'))
  t.after(() => uploads.forEach(({ client }) => client.destroy()))
  uploads.forEach(({ client }) => client.write('--hold\r\n'))
  await new Promise(resolve => {
    notify = () => { if (admissions.length >= 4) resolve() }
    notify()
  })
  await expectError(await post(auxiliary, SPEECH, JSON.stringify(speech), 'application/json'), 'busy')
  assert.equal(calls.length, 1)

  const disconnected = once(admissions[1].res, 'close')
  uploads[0].client.destroy()
  await disconnected
  await expectError(await post(origin, SPEECH, '{invalid', 'application/json'), 'invalid_request')
  assert.equal(calls.length, 1)

  releaseSpeech()
  const completed = await heldSpeech
  assert.equal(completed.status, 200)
  await completed.arrayBuffer()
  for (const { client, response } of uploads.slice(1)) {
    client.end()
    await expectError(await response, 'invalid_request')
  }
  const final = await post(auxiliary, SPEECH, JSON.stringify(speech), 'application/json')
  assert.equal(final.status, 200)
  await final.arrayBuffer()
  assert.equal(calls.length, 2)
})

test('downstream disconnect aborts an active NVIDIA operation before any WAV headers are sent', { timeout: 6000 }, async t => {
  let enter
  let close
  const onStart = new Promise(resolve => { enter = resolve })
  const onClose = new Promise(resolve => { close = resolve })
  const { origin, calls } = await fixture(t, {
    onUpstream: (_req, res) => {
      res.once('close', close)
      res.writeHead(200, { 'content-type': 'audio/wav' })
      res.write(WAV.subarray(0, 22))
      enter()
    },
  })
  const { client, response } = action(origin, SPEECH, 'application/json')
  let headers = false
  client.once('response', () => { headers = true })
  client.end(JSON.stringify(speech))
  await onStart
  await delay(20)
  assert.equal(headers, false)
  client.destroy()
  await assert.rejects(response)
  await onClose
  assert.equal(calls.length, 1)
})

test('error JSON and allowed Retry-After are sent before binary headers', async t => {
  const { origin, calls } = await fixture(t, {
    onUpstream: (_req, res) => {
      res.writeHead(429, { 'content-type': 'text/plain', 'retry-after': '7' })
      res.end('raw upstream secret ' + NVIDIA_KEY)
    },
  })
  const response = await post(origin, SPEECH, JSON.stringify(speech), 'application/json')
  assert.equal(response.headers.get('retry-after'), '7')
  await expectError(response, 'upstream_rate_limited')
  assert.equal(calls.length, 1)
})
