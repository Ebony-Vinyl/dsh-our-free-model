import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import { createModelRuntime } from '../src/core/runtime.js'
import { openAiMediaRows } from '../src/core/completion.js'
import { createAudioHttp } from '../src/audio-http.js'
import { c10Failure, startForwardServer } from '../src/forward.js'
import { STATS_INITIAL } from '../src/store.js'
import { localDirectFetch, normalizeLocalBaseUrl } from '../src/local-models.js'
import { createNvidiaMultimodal } from '../src/multimodal.js'
import { ARIA, ASR, SIWEI, TTS, VISION, FAKE_NVIDIA_KEY, chatTurn, guardFixtureNetwork, startFixture, toneWav } from './multimodal-demo.mjs'

const MAX_SAMPLE_BYTES = 256 * 1024
const checkedCodes = new Set([
  'upstream_invalid_api_key', 'upstream_access_denied', 'upstream_rate_limited', 'upstream_timeout',
  'upstream_unavailable', 'upstream_invalid_response', 'unsupported_operation', 'unsupported_audio_format',
  'model_not_found', 'upstream_credentials_missing', 'capability_disabled',
])
const stateForCode = {
  upstream_invalid_api_key: 'AUTH_DENIED', upstream_access_denied: 'AUTH_DENIED',
  upstream_rate_limited: 'RATE_LIMIT', upstream_timeout: 'TIMED_OUT',
  upstream_unavailable: 'NETWORK', unsupported_operation: 'UNSUPPORTED',
}
const normalize = text => text.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()

function argumentsOf(args) {
  if (args.length === 1 && args[0] === '--dry-run') return { dry: true }
  if (args[0] !== '--live' || args.length !== 5) return null
  const options = Object.fromEntries([[args[1], args[2]], [args[3], args[4]]])
  const filename = options['--asr-wav']
  const expected = options['--asr-expect']
  if (!filename || filename.startsWith('--') || typeof expected !== 'string' || expected.length > 100 || !normalize(expected)) return null
  return { filename, expected: normalize(expected) }
}

function pcmWav(buffer, rate, maxChannels) {
  if (buffer.length < 44 || buffer.toString('ascii', 0, 4) !== 'RIFF' ||
      buffer.toString('ascii', 8, 12) !== 'WAVE' || buffer.readUInt32LE(4) !== buffer.length - 8) return null
  let channels
  let dataBytes
  for (let offset = 12; offset + 8 <= buffer.length;) {
    const kind = buffer.toString('ascii', offset, offset + 4)
    const size = buffer.readUInt32LE(offset + 4)
    const start = offset + 8
    const end = start + size + (size & 1)
    if (end > buffer.length) return null
    if (kind === 'fmt ' && size >= 16) {
      const format = buffer.readUInt16LE(start)
      channels = buffer.readUInt16LE(start + 2)
      // A accepts PCM and WAVE_FORMAT_EXTENSIBLE PCM, with a verified subtype.
      if (![1, 0xfffe].includes(format) || !channels || channels > maxChannels ||
          buffer.readUInt32LE(start + 4) !== rate || buffer.readUInt16LE(start + 14) !== 16) return null
    }
    if (kind === 'data') dataBytes = size
    offset = end
  }
  if (!channels || !dataBytes || dataBytes % (channels * 2)) return null
  return dataBytes / (channels * 2 * rate)
}

async function readSample(filename) {
  const file = await fs.open(filename, 'r')
  try {
    if (!(await file.stat()).isFile()) return null
    const buffer = Buffer.alloc(MAX_SAMPLE_BYTES + 1)
    const { bytesRead } = await file.read({ buffer })
    const sample = buffer.subarray(0, bytesRead)
    if (bytesRead > MAX_SAMPLE_BYTES) return null
    const duration = pcmWav(sample, 16_000, 1)
    return duration !== null && duration >= 2 && duration <= 5 ? sample : null
  } finally {
    await file.close()
  }
}

function memoryStore(initial) {
  let value = initial
  return {
    get: () => value,
    update: patch => { value = { ...value, ...patch } },
    edit: mutate => { value = mutate(structuredClone(value)) ?? value },
    flush() {},
  }
}

function row(capability, model, started, values) {
  return { capability, model, status: 'FAILED', httpStatus: null, ms: Math.round(performance.now() - started),
    mime: null, bytes: null, code: null, ...values }
}

async function reportRequest({ capability, model, request, validate, shutdown }) {
  const started = performance.now()
  const deadline = AbortSignal.timeout(65_000)
  const signal = AbortSignal.any([shutdown, deadline])
  let response
  try {
    response = await request(signal)
    const codeFrom = error => checkedCodes.has(error?.code) ? error.code : 'upstream_invalid_response'
    const bytes = Buffer.from(await response.arrayBuffer())
    const mime = response.headers.get('content-type')?.split(';')[0] ?? null
    const fields = { httpStatus: response.status, mime, bytes: bytes.length }
    if (!response.ok) {
      let code = 'upstream_invalid_response'
      try { code = codeFrom(JSON.parse(bytes).error) } catch { /* use fixed code */ }
      return row(capability, model, started, { ...fields, status: stateForCode[code] ?? 'FAILED', code })
    }
    return row(capability, model, started, { ...fields, ...validate(bytes, mime)
      ? { status: 'PASS' } : { code: 'upstream_invalid_response' } })
  } catch {
    return row(capability, model, started, {
      httpStatus: response?.status ?? null,
      status: deadline.aborted ? 'TIMED_OUT' : response ? 'FAILED' : 'NETWORK',
      code: deadline.aborted ? 'upstream_timeout' : response ? 'upstream_invalid_response' : 'upstream_unavailable',
    })
  }
}

async function verify({ key, sample, expected, localRunner, dry, shutdown, emit }) {
  const state = memoryStore({ enabled: true, aggregate: { enabled: true, providers: { nvidia_nim: { enabled: true, apiKey: key } } } })
  const readAggregate = () => state.get().aggregate
  const nvidia = createNvidiaMultimodal({ readAggregate })
  const runtime = createModelRuntime({
    settings: state, stats: memoryStore(STATS_INITIAL), availability: memoryStore({}), catalogStore: memoryStore({}),
    logger: { warn() {}, info() {}, error() {} },
  })
  runtime.syncAggregateCatalog()
  const forwardKey = crypto.randomBytes(32).toString('base64url')
  let gateway
  try {
    gateway = await startForwardServer({
      config: () => ({ host: '127.0.0.1', port: 0, enabled: true, key: forwardKey }),
      complete: runtime.complete, modelRows: runtime.publicModelRows,
      media: { audio: createAudioHttp({ service: nvidia }),
        openAiModelRows: () => openAiMediaRows(runtime.publicModelRows(), runtime.state(), nvidia) },
    })
    dry?.network.allow(gateway.port)
    const request = (route, body) => signal => fetch('http://127.0.0.1:' + gateway.port + '/v1' + route, {
      method: body === undefined ? 'GET' : 'POST', redirect: 'error', signal,
      headers: { authorization: 'Bearer ' + forwardKey,
        ...(body === undefined || body instanceof FormData ? {} : { 'content-type': 'application/json' }) },
      body: body instanceof FormData || body === undefined ? body : JSON.stringify(body),
    })
    for (const [capability, model] of [['tts', TTS], ['asr', ASR], ['vision', VISION]]) {
      const started = performance.now()
      const probe = await nvidia.probe({ capability, model }, { signal: shutdown })
      const code = checkedCodes.has(probe.code) ? probe.code : null
      emit(row('probe:' + capability, model, started, {
        status: probe.status === 'reachable' ? 'PASS' : stateForCode[code] ?? 'FAILED', code,
      }))
    }
    const transcript = new FormData()
    transcript.set('model', ASR)
    transcript.set('language', 'en-US')
    transcript.set('response_format', 'verbose_json')
    transcript.set('file', new Blob([sample], { type: 'audio/wav' }), 'audio.wav')
    const speech = (input, voice) => request('/audio/speech', { model: TTS, input, voice, response_format: 'wav' })
    const validSpeech = (bytes, mime) => mime === 'audio/wav' && pcmWav(bytes, 44_100, 2) !== null
    const visionRequest = request('/chat/completions', chatTurn())
    const validVision = bytes => {
      const answer = JSON.parse(bytes).choices?.[0]?.message?.content
      return typeof answer === 'string' && /^red[.!]?$/i.test(answer.trim())
    }
    const checks = [
      ['tts:en-US', TTS, speech('Hello, OFM.', ARIA), validSpeech],
      ['tts:zh-CN', TTS, speech('你好，语音验收。', SIWEI), validSpeech],
      ['asr:en-US', ASR, request('/audio/transcriptions', transcript), bytes => {
        const value = JSON.parse(bytes)
        return value.task === 'transcribe' && value.language === 'en-US' && value.duration > 0
          && Number.isFinite(value.duration) && typeof value.text === 'string' && (' ' + normalize(value.text) + ' ').includes(' ' + expected + ' ')
      }],
      ['vision:png', VISION, visionRequest, validVision],
      ['model-discovery', null, request('/models'), bytes => {
        const rows = JSON.parse(bytes).data
        return [[TTS, 'tts'], [ASR, 'asr'], [VISION, 'vision']].every(([id, capability]) =>
          rows.some(model => model.id === id && model.x_ofm_capabilities?.includes(capability)))
      }],
    ]
    let passed = true
    for (const [capability, model, send, validate] of checks) {
      if (shutdown.aborted) return 1
      const result = await reportRequest({ capability, model, request: send, validate, shutdown })
      emit(result)
      if (result.status !== 'PASS') passed = false
    }

    if (localRunner && !shutdown.aborted) {
      const started = performance.now()
      try {
        const response = await localDirectFetch(localRunner + '/models', {
          method: 'GET', redirect: 'error', signal: AbortSignal.any([shutdown, AbortSignal.timeout(8_000)]),
        })
        const status = response.ok ? 'PASS' : [401, 403].includes(response.status) ? 'AUTH_DENIED' : 'FAILED'
        await response.body?.cancel()
        emit(row('optional:local-catalog-http', null, started, {
          status, httpStatus: response.status, mime: response.headers.get('content-type')?.split(';')[0] ?? null,
        }))
      } catch (error) {
        const timedOut = error?.name === 'TimeoutError'
        emit(row('optional:local-catalog-http', null, started, {
          status: timedOut ? 'TIMED_OUT' : 'NETWORK', code: timedOut ? 'upstream_timeout' : 'upstream_unavailable',
        }))
      }
    }

    if (dry) {
      for (const [name, answer] of [
        ['negation', 'The image is blue. It is not red.'],
        ['conflicting-color', 'Red or blue.'],
      ]) {
        dry.fixture.state.visionReply = answer
        const result = await reportRequest({
          capability: 'dry-run:vision-rejects-' + name, model: VISION, request: visionRequest, validate: validVision, shutdown,
        })
        const rejected = result.httpStatus === 200 && result.status === 'FAILED' && result.code === 'upstream_invalid_response'
        emit({ ...result, status: rejected ? 'PASS' : 'FAILED' })
        if (!rejected) passed = false
      }
      dry.fixture.state.authStatus = 401
      const result = await reportRequest({ capability: 'dry-run:auth-redaction', model: TTS,
        request: speech('Hello, OFM.', ARIA), validate: validSpeech, shutdown })
      const failure = c10Failure({ code: 'upstream_invalid_api_key', message: key, param: key })
      const sanitized = !JSON.stringify(failure).includes(key) && failure.body.error.param === null
      emit({ ...result, status: result.status === 'AUTH_DENIED' && sanitized ? 'PASS' : 'FAILED' })
      if (result.status !== 'AUTH_DENIED' || !sanitized || argumentsOf(['--live', '--key', 'rejected']) !== null) passed = false
    }
    return passed && !shutdown.aborted ? 0 : 1
  } finally {
    runtime.dispose()
    await gateway?.close()
  }
}

async function main() {
  const args = argumentsOf(process.argv.slice(2))
  if (!args) {
    console.error("Usage: node scripts/verify-multimodal-live.mjs --dry-run | --live --asr-wav './asr-en.wav' --asr-expect 'Hello OFM'")
    return 2
  }
  const key = args.dry ? FAKE_NVIDIA_KEY : process.env.NVIDIA_NIM_API_KEY?.trim()
  if (!key || /[\r\n\0]/.test(key)) {
    console.error('Set NVIDIA_NIM_API_KEY before starting live verification.')
    return 2
  }
  const local = args.dry ? undefined : process.env.OFM_C10_LOCAL_RUNNER_URL
  let localRunner, sample
  try {
    localRunner = local ? normalizeLocalBaseUrl(local) : undefined
    sample = args.dry ? toneWav(16_000) : await readSample(args.filename)
  } catch {
    console.error('Cannot read the sample or validate the optional local runner URL.')
    return 2
  }
  if (!sample) {
    console.error('Provide a 2–5 second, 16 kHz mono PCM16 WAV sample.')
    return 2
  }
  const controller = new AbortController()
  const cancel = () => controller.abort()
  process.once('SIGINT', cancel)
  process.once('SIGTERM', cancel)
  let fixture, network
  try {
    if (args.dry) {
      fixture = await startFixture()
      fixture.state.visionReply = 'Red.'
      network = guardFixtureNetwork(fixture)
      localRunner = fixture.url + '/v1'
      console.log('Dry run: synthetic loopback responses only.')
    }
    return await verify({
      key, sample, expected: args.dry ? 'hello ofm' : args.expected, localRunner, shutdown: controller.signal,
      dry: args.dry ? { fixture, network } : undefined,
      emit: value => console.log(JSON.stringify(value)),
    })
  } catch {
    console.error('Verification did not complete. No provider payload or credential was printed.')
    return 1
  } finally {
    process.removeListener('SIGINT', cancel)
    process.removeListener('SIGTERM', cancel)
    await fixture?.close()
    network?.close()
  }
}

process.exitCode = await main()
