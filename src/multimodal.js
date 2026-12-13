import { randomUUID } from 'node:crypto'
import { MIMEType } from 'node:util'
import { parseRetryAfterMs } from './accounts/core/upstream-signals.js'
import { requireNvidiaStar, resolveProvider } from './aggregate.js'
import { egressFetch } from './egress.js'

/** @typedef {{ signal: AbortSignal }} Context */
/** @typedef {{ model: string, input: string, voice?: string, speed?: number, response_format?: string }} SpeechRequest */
/** @typedef {{ mediaType: 'audio/wav', bytes: Uint8Array }} SpeechResult */
/** @typedef {{ model: string, file: Uint8Array, language?: string, response_format?: string }} TranscriptionRequest */
/** @typedef {{ text: string } | { task: 'transcribe', language: 'en-US', duration: number, text: string }} TranscriptionResult */
/** @typedef {{ endpoint?: string, functionId?: string }} EndpointOverride */
/** @typedef {{ enabled: boolean, defaultVoice: string, endpoints?: Record<string, EndpointOverride> }} MultimodalConfig */
/** @typedef {{ model: string, capability: 'tts' | 'asr' | 'vision' }} MultimodalProbe */
/** @typedef {{ status: 'reachable' | 'disabled' | 'no_key' | 'auth_denied' | 'rate_limited' | 'timeout' | 'network_error' | 'invalid_response' | 'unsupported', latencyMs: number | null, code: string | null }} ProbeResult */

const PROVIDER = 'nvidia_nim'
const SPEECH_MODEL = 'nvidia/magpie-tts-multilingual'
const ASR_MODEL = 'nvidia/parakeet-ctc-1.1b-asr'
const VISION_MODEL = 'nvidia_nim/minimaxai/minimax-m3.1-flash'
const TTS_FUNCTION = '877104f7-e885-42b9-8de8-f6e4c6303969'
const ASR_FUNCTION = '1598d209-5e27-4d3c-8079-4751568b1081'
const TTS_ORIGIN = 'https://' + TTS_FUNCTION + '.invocation.api.nvcf.nvidia.com'
const ASR_ENDPOINT = 'https://' + ASR_FUNCTION + '.invocation.api.nvcf.nvidia.com/v1/audio/transcriptions'

const presets = new Map([
  [SPEECH_MODEL, {
    capability: 'tts',
    endpoint: TTS_ORIGIN + '/v1/audio/synthesize',
    functionId: TTS_FUNCTION,
    probeEndpoint: TTS_ORIGIN + '/v1/audio/list_voices',
  }],
  [ASR_MODEL, {
    capability: 'asr',
    endpoint: ASR_ENDPOINT,
    functionId: ASR_FUNCTION,
    probeEndpoint: ASR_ENDPOINT,
  }],
  [VISION_MODEL, {
    capability: 'vision',
    endpoint: 'https://integrate.api.nvidia.com/v1/chat/completions',
    probeEndpoint: 'https://integrate.api.nvidia.com/v1/models',
  }],
])

const voices = /** @type {const} */ ([
  { id: 'Magpie-Multilingual.EN-US.Aria', language: 'en-US' },
  { id: 'Magpie-Multilingual.ZH-CN.Siwei', language: 'zh-CN' },
])
const defaults = { enabled: true, defaultVoice: voices[0].id }

export const MAX_ASR_BYTES = 25_000_000
const MAX_WAV_BYTES = 4_194_304
const MAX_JSON_BYTES = 4_194_304
const MAX_ERROR_BYTES = 8_192
const INFERENCE_TIMEOUT_MS = 60_000
const PROBE_TIMEOUT_MS = 8_000
const ASR_LANGUAGE = 'en-US'
const SPEECH_SAMPLE_RATE = 44_100
const PCM_SUBFORMAT = '0100000000001000800000aa00389b71'

const messages = {
  invalid_request: 'The request has an invalid field or body.',
  request_too_large: 'The audio request exceeds its size limit.',
  request_timeout: 'The audio upload timed out.',
  model_not_found: 'This model is unavailable for the requested capability.',
  capability_disabled: 'The NVIDIA capability is disabled.',
  upstream_credentials_missing: 'NVIDIA API key is not configured.',
  unsupported_media_type: 'Use application/json for speech or multipart/form-data for transcription.',
  unsupported_audio_format: 'Send a 16 kHz mono 16-bit PCM WAV file.',
  unsupported_response_format: 'Use WAV for speech or json/verbose_json for transcription.',
  unsupported_voice: 'Choose a supported Magpie voice.',
  unsupported_speed: 'Speech speed must be 1.',
  unsupported_language: 'This transcription model supports en-US (en).',
  unsupported_timestamp_granularity: 'Transcription timestamps are unavailable for this model.',
  unsupported_operation: 'NVIDIA does not support this probe for the selected model or configuration.',
  busy: 'All audio request slots are in use.',
  upstream_invalid_api_key: 'NVIDIA API key was rejected.',
  upstream_access_denied: 'NVIDIA denied access.',
  star_required: 'GitHub authorization and a Star on the repository are required.',
  upstream_rate_limited: 'NVIDIA rate limit exceeded.',
  upstream_timeout: 'NVIDIA request timed out.',
  upstream_unavailable: 'NVIDIA is currently unavailable.',
  upstream_invalid_response: 'NVIDIA returned an invalid response.',
}

class AudioFault extends Error {}

export function audioFault(code, param = null, retryAfter = undefined) {
  return Object.assign(new AudioFault(messages[code]), {
    code,
    param,
    ...(retryAfter === undefined ? {} : { retryAfter }),
  })
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function requireFields(input, allowed) {
  if (!isObject(input) || Object.keys(input).some(key => !allowed.includes(key))) {
    throw audioFault('invalid_request')
  }
}

function requireOptionalType(input, field, type) {
  if (Object.hasOwn(input, field) && typeof input[field] !== type) {
    throw audioFault('invalid_request', field)
  }
}

function requirePreset(model, capability) {
  if (typeof model !== 'string' || model === '') throw audioFault('invalid_request', 'model')
  const preset = presets.get(model)
  if (preset?.capability !== capability) throw audioFault('model_not_found', 'model')
  return preset
}

/** @returns {MultimodalConfig} */
function validateConfig(input) {
  requireFields(input, ['enabled', 'defaultVoice', 'endpoints'])
  if (typeof input.enabled !== 'boolean') throw audioFault('invalid_request', 'enabled')
  if (typeof input.defaultVoice !== 'string') throw audioFault('invalid_request', 'defaultVoice')
  if (!voices.some(voice => voice.id === input.defaultVoice)) throw audioFault('unsupported_voice', 'defaultVoice')
  const config = { enabled: input.enabled, defaultVoice: input.defaultVoice }
  if (!Object.hasOwn(input, 'endpoints')) return config

  if (!isObject(input.endpoints)) throw audioFault('invalid_request', 'endpoints')
  const endpoints = {}
  for (const [model, override] of Object.entries(input.endpoints)) {
    const preset = presets.get(model)
    if (!preset?.functionId || !isObject(override)) throw audioFault('invalid_request', 'endpoints')
    const names = Object.keys(override)
    if (names.length === 0 || names.some(name => !['endpoint', 'functionId'].includes(name) || override[name] !== preset[name])) {
      throw audioFault('invalid_request', 'endpoints')
    }
    endpoints[model] = { ...override }
  }
  return { ...config, endpoints }
}

export function mediaType(header) {
  try {
    return new MIMEType(header ?? '').essence
  } catch {
    return null
  }
}

export function isWavMediaType(contentType) {
  return ['audio/wav', 'audio/x-wav', 'audio/wave', 'application/octet-stream'].includes(mediaType(contentType))
}

/** Return the sample duration of a complete PCM RIFF container, or null. */
function wavDuration(bytes, sampleRate, maxChannels) {
  const wav = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (wav.length < 44 || wav.toString('latin1', 0, 4) !== 'RIFF'
    || wav.toString('latin1', 8, 12) !== 'WAVE' || wav.readUInt32LE(4) !== wav.length - 8) return null

  let frameSize = 0
  let dataBytes = 0
  let offset = 12
  while (offset + 8 <= wav.length) {
    const kind = wav.toString('latin1', offset, offset + 4)
    const size = wav.readUInt32LE(offset + 4)
    const start = offset + 8
    const end = start + size
    offset = end + (size % 2)
    if (offset > wav.length || (size % 2 && wav[end] !== 0)) return null

    if (kind === 'fmt ') {
      if (frameSize || size < 16 || size === 17) return null
      const format = wav.readUInt16LE(start)
      const channels = wav.readUInt16LE(start + 2)
      const extensionSize = size >= 18 ? wav.readUInt16LE(start + 16) : 0
      if (size >= 18 && extensionSize !== size - 18) return null
      if (format === 0xfffe) {
        if (extensionSize < 22 || wav.readUInt16LE(start + 18) !== 16
          || wav.toString('hex', start + 24, start + 40) !== PCM_SUBFORMAT) return null
      } else if (format !== 1) {
        return null
      }
      frameSize = channels * 2
      if (channels < 1 || channels > maxChannels || wav.readUInt32LE(start + 4) !== sampleRate
        || wav.readUInt32LE(start + 8) !== sampleRate * frameSize
        || wav.readUInt16LE(start + 12) !== frameSize || wav.readUInt16LE(start + 14) !== 16) return null
    } else if (kind === 'data') {
      if (!frameSize || dataBytes || size === 0 || size % frameSize !== 0) return null
      dataBytes = size
    }
  }
  return offset === wav.length && dataBytes ? dataBytes / frameSize / sampleRate : null
}

async function readResponseBytes(response, maxBytes) {
  if (response.body === null || Number(response.headers.get('content-length')) > maxBytes) {
    throw audioFault('upstream_invalid_response')
  }
  const chunks = []
  let total = 0
  for await (const bytes of response.body) {
    total += bytes.byteLength
    if (total > maxBytes) throw audioFault('upstream_invalid_response')
    chunks.push(bytes)
  }
  return Buffer.concat(chunks, total)
}

async function readResponseJson(response, maxBytes = MAX_JSON_BYTES) {
  const mime = mediaType(response.headers.get('content-type'))
  if (mime !== 'application/json' && !(mime?.startsWith('application/') && mime.endsWith('+json'))) throw audioFault('upstream_invalid_response')
  const bytes = await readResponseBytes(response, maxBytes)
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  } catch {
    throw audioFault('upstream_invalid_response')
  }
}

// The retry policy consumes a duration; this boundary forwards the header
// itself. Round-trip the three HTTP-date forms to reject invalid calendar days
// and other strings Date.parse would silently coerce.
const fullWeekdays = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
function safeRetryAfter(headers) {
  const value = headers.get('retry-after')
  if (value === null) return undefined
  if (/^[0-9]+$/.test(value)) return Number.isFinite(parseRetryAfterMs(value)) ? value : undefined

  // asctime omits its zone on the wire, but HTTP dates always use GMT.
  const date = new Date(value.endsWith(' GMT') ? value : value + ' GMT')
  if (Number.isNaN(date.getTime())) return undefined
  const canonical = date.toUTCString()
  const [weekday, day, month, year, time] = canonical.split(/[ ,]+/)
  const rfc850 = fullWeekdays[date.getUTCDay()] + ', ' + day + '-' + month + '-' + year.slice(-2) + ' ' + time + ' GMT'
  const asctime = weekday + ' ' + month + ' ' + String(Number(day)).padStart(2) + ' ' + time + ' ' + year
  return /^[0-9]{4}$/.test(year) && [canonical, rfc850, asctime].includes(value) ? value : undefined
}

async function requireUpstreamSuccess(response, capability, probing) {
  if (response.ok) return
  if (response.status === 401) throw audioFault('upstream_invalid_api_key')
  if (response.status === 403) throw audioFault('upstream_access_denied')
  if (response.status === 429) throw audioFault('upstream_rate_limited', null, safeRetryAfter(response.headers))
  if (probing && (response.status === 404 || response.status === 405)) throw audioFault('unsupported_operation')
  if (!probing && capability === 'asr') {
    if (response.status === 415) throw audioFault('unsupported_audio_format', 'file')
    if (response.status === 400) {
      const payload = await readResponseJson(response, MAX_ERROR_BYTES).catch(() => null)
      const detail = payload?.detail ?? payload?.error?.message
      if (typeof detail === 'string' && /^\s*unsupported audio format[.!]?\s*$/i.test(detail)) {
        throw audioFault('unsupported_audio_format', 'file')
      }
    }
  }
  throw audioFault('upstream_unavailable')
}

const probeStatuses = new Map([
  ['capability_disabled', 'disabled'],
  ['upstream_credentials_missing', 'no_key'],
  ['upstream_invalid_api_key', 'auth_denied'],
  ['upstream_access_denied', 'auth_denied'],
  ['upstream_rate_limited', 'rate_limited'],
  ['upstream_timeout', 'timeout'],
  ['upstream_unavailable', 'network_error'],
  ['upstream_invalid_response', 'invalid_response'],
  ['unsupported_operation', 'unsupported'],
])

function checkVoiceCatalog(payload, defaultVoice) {
  const voice = voices.find(voice => voice.id === defaultVoice)
  const catalogs = isObject(payload) ? Object.entries(payload) : []
  if (catalogs.length === 0 || catalogs.some(([, entry]) =>
    !Array.isArray(entry?.voices) || entry.voices.some(id => typeof id !== 'string'))) {
    throw audioFault('upstream_invalid_response')
  }
  if (!catalogs.some(([languages, entry]) =>
    languages.split(',').map(language => language.trim()).includes(voice.language) && entry.voices.includes(voice.id))) {
    throw audioFault('unsupported_operation')
  }
}

function checkVisionCatalog(payload, model) {
  if (!Array.isArray(payload?.data) || payload.data.some(row => typeof row?.id !== 'string')) {
    throw audioFault('upstream_invalid_response')
  }
  if (!payload.data.some(row => row.id === model.slice(model.indexOf('/') + 1))) {
    throw audioFault('unsupported_operation')
  }
}

function settingsFor(aggregate) {
  const provider = aggregate?.providers?.[PROVIDER]
  const hasKey = typeof provider?.apiKey === 'string' && provider.apiKey.trim() !== ''
  const nvidiaEnabled = aggregate?.enabled !== false && provider?.enabled !== false
  let config = { ...defaults }
  if (aggregate?.multimodal !== undefined) {
    try {
      config = validateConfig(aggregate.multimodal)
    } catch {
      // A damaged saved configuration must not authorize an outbound request.
      config.enabled = false
    }
  }
  return { hasKey, nvidiaEnabled, config }
}

function credentials(aggregate, settings, preset) {
  const vision = preset.capability === 'vision'
  if (!settings.nvidiaEnabled || (!vision && !settings.config.enabled)) throw audioFault('capability_disabled')
  if (!settings.hasKey) throw audioFault('upstream_credentials_missing')

  let provider
  try {
    // Audio has dedicated endpoints. A legacy Chat override affects Chat
    // and its Vision probe only.
    provider = resolveProvider(vision ? aggregate : {
      ...aggregate,
      providers: { [PROVIDER]: { apiKey: aggregate.providers[PROVIDER].apiKey } },
    }, PROVIDER)
  } catch {
    throw audioFault('unsupported_operation')
  }
  if (vision && provider.chatUrl !== preset.endpoint) throw audioFault('unsupported_operation')
  return provider.apiKey
}

/**
 * @param {{
 *   readAggregate: () => Readonly<{ enabled?: boolean, providers?: Record<string, { enabled?: boolean, apiKey?: string, baseUrl?: string }>, multimodal?: MultimodalConfig }>,
 *   fetch?: (url: string, init: RequestInit) => Promise<Response>,
 *   targets?: Readonly<Partial<Record<string, { endpoint: string, probeEndpoint?: string }>>>
 * }} opts
 */
export function createNvidiaMultimodal({ readAggregate, access, fetch: send = egressFetch, targets }) {
  const overrides = new Map()
  const requireStar = async () => {
    try { await requireNvidiaStar(PROVIDER, access) }
    catch (error) {
      if (error?.code === 'STAR_REQUIRED') throw audioFault('star_required')
      throw error
    }
  }
  // Only constructor injection can replace a destination, and only with a
  // loopback test origin. Persisted choices always resolve to pinned presets.
  for (const [model, target] of Object.entries(targets ?? {})) {
    if (!presets.has(model) || !target?.endpoint) throw audioFault('invalid_request', 'targets')
    for (const endpoint of [target.endpoint, target.probeEndpoint]) {
      if (endpoint === undefined) continue
      const url = URL.canParse(endpoint) ? new URL(endpoint) : null
      if (!url || !['http:', 'https:'].includes(url.protocol) || !['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)
        || url.username || url.password || url.hash) throw audioFault('invalid_request', 'targets')
    }
    overrides.set(model, { ...target })
  }

  async function request(endpoint, init, clientSignal, timeoutMs, read) {
    clientSignal.throwIfAborted()
    const deadline = performance.now() + timeoutMs
    const timeout = AbortSignal.timeout(timeoutMs)
    const signal = AbortSignal.any([clientSignal, timeout])
    let response
    try {
      response = await send(endpoint, { ...init, redirect: 'error', signal })
      const result = await read(response)
      signal.throwIfAborted()
      if (performance.now() >= deadline) throw audioFault('upstream_timeout')
      return result
    } catch (error) {
      clientSignal.throwIfAborted()
      if (timeout.aborted) throw audioFault('upstream_timeout')
      if (error instanceof AudioFault) throw error
      throw audioFault('upstream_unavailable')
    } finally {
      if (response?.body && !response.body.locked) void response.body.cancel().catch(() => {})
    }
  }

  function describe() {
    const settings = settingsFor(readAggregate())
    const status = !settings.nvidiaEnabled || !settings.config.enabled ? 'disabled'
      : settings.hasKey ? 'configured' : 'no_key'
    return {
      ...settings,
      speechModels: [{
        id: SPEECH_MODEL, label: 'Magpie TTS Multilingual', status,
        voices: voices.map(voice => ({ ...voice })), formats: ['wav'], speeds: [1],
      }],
      asrModels: [{
        id: ASR_MODEL, label: 'Parakeet CTC 1.1B ASR', status,
        languages: ['en-US'], inputFormats: ['wav'], formats: ['json', 'verbose_json'],
      }],
    }
  }

  /** @param {MultimodalProbe} input @param {Context} ctx @returns {Promise<ProbeResult>} */
  async function probe(input, ctx) {
    requireFields(input, ['model', 'capability'])
    const { model, capability } = input
    if (!['tts', 'asr', 'vision'].includes(capability)) throw audioFault('invalid_request', 'capability')
    const preset = requirePreset(model, capability)
    const aggregate = readAggregate()
    const settings = settingsFor(aggregate)
    let started = null
    try {
      ctx.signal.throwIfAborted()
      await requireStar()
      const apiKey = credentials(aggregate, settings, preset)
      started = performance.now()
      const endpoint = overrides.get(model)?.probeEndpoint ?? preset.probeEndpoint
      await request(endpoint, {
        method: capability === 'asr' ? 'HEAD' : 'GET',
        headers: { authorization: 'Bearer ' + apiKey },
      }, ctx.signal, PROBE_TIMEOUT_MS, async response => {
        await requireUpstreamSuccess(response, capability, true)
        if (capability === 'tts') checkVoiceCatalog(await readResponseJson(response), settings.config.defaultVoice)
        if (capability === 'vision') checkVisionCatalog(await readResponseJson(response), model)
      })
      return { status: 'reachable', code: null, latencyMs: Math.round(performance.now() - started) }
    } catch (error) {
      ctx.signal.throwIfAborted()
      const status = probeStatuses.get(error?.code)
      if (!status) throw error
      return { status, code: error.code, latencyMs: started === null ? null : Math.round(performance.now() - started) }
    }
  }

  /** @param {SpeechRequest} input @param {Context} ctx @returns {Promise<SpeechResult>} */
  async function speech(input, ctx) {
    requireFields(input, ['model', 'input', 'voice', 'speed', 'response_format'])
    const preset = requirePreset(input.model, 'tts')
    requireOptionalType(input, 'voice', 'string')
    requireOptionalType(input, 'speed', 'number')
    requireOptionalType(input, 'response_format', 'string')
    if (typeof input.input !== 'string' || input.input.trim() === '') throw audioFault('invalid_request', 'input')
    let count = 0
    for (const codePoint of input.input) {
      const value = codePoint.codePointAt(0)
      if (++count > 1_000 || (value >= 0xd800 && value <= 0xdfff)) {
        throw audioFault('invalid_request', 'input')
      }
    }
    if ((input.speed ?? 1) !== 1) throw audioFault('unsupported_speed', 'speed')
    if ((input.response_format ?? 'wav') !== 'wav') throw audioFault('unsupported_response_format', 'response_format')

    const aggregate = readAggregate()
    const settings = settingsFor(aggregate)
    const voiceId = [undefined, 'default', 'alloy'].includes(input.voice) ? settings.config.defaultVoice : input.voice
    const voice = voices.find(voice => voice.id === voiceId)
    if (!voice) throw audioFault('unsupported_voice', 'voice')
    ctx.signal.throwIfAborted()
    await requireStar()
    const apiKey = credentials(aggregate, settings, preset)
    // FormData normalizes line endings in text fields. Keep the user's
    // UTF-8 bytes in the text part while sending the preset's exact fields.
    let boundary
    do {
      boundary = 'ofm-' + randomUUID()
    } while (input.input.includes(boundary))
    const fields = {
      text: input.input,
      language: voice.language,
      voice: voice.id,
      encoding: 'LINEAR_PCM',
      sample_rate_hz: String(SPEECH_SAMPLE_RATE),
    }
    const parts = Object.entries(fields).map(([name, value]) =>
      '--' + boundary + '\r\nContent-Disposition: form-data; name="' + name + '"\r\n\r\n' + value + '\r\n')
    return request(overrides.get(input.model)?.endpoint ?? preset.endpoint, {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + apiKey,
        'content-type': 'multipart/form-data; boundary=' + boundary,
      },
      body: parts.join('') + '--' + boundary + '--\r\n',
    }, ctx.signal, INFERENCE_TIMEOUT_MS, async response => {
      await requireUpstreamSuccess(response, 'tts', false)
      if (!isWavMediaType(response.headers.get('content-type'))) throw audioFault('upstream_invalid_response')
      const bytes = await readResponseBytes(response, MAX_WAV_BYTES)
      if (wavDuration(bytes, SPEECH_SAMPLE_RATE, 2) === null) throw audioFault('upstream_invalid_response')
      return { mediaType: 'audio/wav', bytes }
    })
  }

  /** @param {TranscriptionRequest} input @param {Context} ctx @returns {Promise<TranscriptionResult>} */
  async function transcribe(input, ctx) {
    if (isObject(input) && ['timestamp_granularities', 'timestamp_granularities[]'].some(key => Object.hasOwn(input, key))) {
      throw audioFault('unsupported_timestamp_granularity', 'timestamp_granularities')
    }
    requireFields(input, ['model', 'file', 'language', 'response_format'])
    const preset = requirePreset(input.model, 'asr')
    requireOptionalType(input, 'language', 'string')
    requireOptionalType(input, 'response_format', 'string')
    const { file, language = ASR_LANGUAGE, response_format: format = 'json' } = input
    if (language !== 'en' && language !== ASR_LANGUAGE) throw audioFault('unsupported_language', 'language')
    if (!['json', 'verbose_json'].includes(format)) throw audioFault('unsupported_response_format', 'response_format')
    if (!(file instanceof Uint8Array)) throw audioFault('invalid_request', 'file')
    if (file.byteLength > MAX_ASR_BYTES) throw audioFault('request_too_large', 'file')
    const wavSeconds = wavDuration(file, 16_000, 1)
    if (wavSeconds === null) throw audioFault('unsupported_audio_format', 'file')

    const aggregate = readAggregate()
    ctx.signal.throwIfAborted()
    await requireStar()
    const apiKey = credentials(aggregate, settingsFor(aggregate), preset)
    const body = new FormData()
    body.set('file', new Blob([file], { type: 'audio/wav' }), 'audio.wav')
    body.set('language', ASR_LANGUAGE)
    return request(overrides.get(input.model)?.endpoint ?? preset.endpoint, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + apiKey },
      body,
    }, ctx.signal, INFERENCE_TIMEOUT_MS, async response => {
      await requireUpstreamSuccess(response, 'asr', false)
      const payload = await readResponseJson(response)
      if (typeof payload?.text !== 'string') throw audioFault('upstream_invalid_response')
      if (format === 'json') return { text: payload.text }
      const seconds = payload.usage?.seconds
      const duration = Number.isFinite(seconds) && seconds >= 0 ? seconds : wavSeconds
      return { task: 'transcribe', language: ASR_LANGUAGE, duration, text: payload.text }
    })
  }

  return { describe, validateConfig, probe, speech, transcribe }
}
