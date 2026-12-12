import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { audioFault, isWavMediaType, MAX_ASR_BYTES, mediaType } from './multimodal.js'

/** @typedef {{ signal: AbortSignal, response: import('node:http').ServerResponse }} AudioContext */
/** @typedef {ReturnType<import('./multimodal.js').createNvidiaMultimodal>} NvidiaMultimodal */

const MAX_SPEECH_BODY = 8_388_608
const MAX_MULTIPART_BODY = 25_065_536
const MAX_PART_HEADERS = 8_192
const MAX_TEXT_FIELD = 1_024
const MAX_PARTS = 4
const MAX_IN_FLIGHT = 4
const UPLOAD_TIMEOUT_MS = 20_000
const REJECTED_UPLOAD_GRACE_MS = 1_000
let inFlight = 0

const crlf = Buffer.from('\r\n')
const endOfHeaders = Buffer.from('\r\n\r\n')
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const textFields = new Set(['model', 'language', 'response_format'])

function readBoundedBody(req, signal, maxBytes) {
  if (Number(req.headers['content-length']) > maxBytes) throw audioFault('request_too_large')
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    function cleanup() {
      req.off('data', onData)
      req.off('end', onEnd)
      req.off('error', onError)
      signal.removeEventListener('abort', onAbort)
    }
    function onError(error) {
      req.pause()
      cleanup()
      reject(error)
    }
    function onAbort() {
      onError(signal.reason)
    }
    function onEnd() {
      cleanup()
      resolve(Buffer.concat(chunks, total))
    }
    function onData(chunk) {
      total += chunk.byteLength
      if (total > maxBytes) return onError(audioFault('request_too_large'))
      chunks.push(chunk)
    }
    req.on('end', onEnd)
    req.on('error', onError)
    signal.addEventListener('abort', onAbort, { once: true })
    req.on('data', onData)
  })
}

/**
 * Let a client finish sending while it receives an early HTTP error. Closing
 * with unread upload bytes can reset the socket before the error is received.
 * Discard the tail without buffering, then close stalled senders.
 */
function discardRejectedUpload(req) {
  if (req.complete || req.destroyed) return
  const timer = setTimeout(() => req.socket.destroy(), REJECTED_UPLOAD_GRACE_MS)
  timer.unref()
  const done = () => clearTimeout(timer)
  req.once('end', done)
  req.once('close', done)
  req.resume()
}

function readText(bytes) {
  try {
    return utf8.decode(bytes)
  } catch {
    throw audioFault('invalid_request')
  }
}

function parseJson(bytes) {
  try {
    return JSON.parse(readText(bytes))
  } catch {
    throw audioFault('invalid_request')
  }
}

/**
 * Consume MIME parameters without splitting inside quoted strings. Reject
 * duplicate names so that the boundary and part identities are unambiguous.
 */
function parseParameters(header) {
  const separator = header.indexOf(';')
  const value = (separator === -1 ? header : header.slice(0, separator)).trim().toLowerCase()
  const params = new Map()
  if (separator === -1) return { value, params }
  const parameter = /;[ \t]*([!#$%&'*+.^_\x60|~0-9a-z-]+)[ \t]*=[ \t]*(?:"((?:[^\r\n"\\]|\\[^\r\n])*)"|([!#$%&'*+.^_\x60|~0-9a-z-]+))[ \t]*/iy
  let offset = separator
  while (offset < header.length) {
    parameter.lastIndex = offset
    const match = parameter.exec(header)
    if (!match) throw audioFault('invalid_request')
    const name = match[1].toLowerCase()
    if (params.has(name)) throw audioFault('invalid_request')
    params.set(name, match[2] === undefined ? match[3] : match[2].replace(/\\(.)/g, '$1'))
    offset = parameter.lastIndex
  }
  return { value, params }
}

function getBoundary(header) {
  const { params } = parseParameters(header)
  const boundary = params.get('boundary')
  if (!boundary || boundary.length > 70 || !/^[a-z0-9'()+_,./:=? -]*[a-z0-9'()+_,./:=?-]$/i.test(boundary)) {
    throw audioFault('invalid_request')
  }
  return boundary
}

function parsePartHeaders(bytes) {
  const headers = new Map()
  for (const line of bytes.toString('latin1').split('\r\n')) {
    const match = /^([!#$%&'*+.^_\x60|~0-9a-z-]+):[ \t]*([^\x00-\x08\x0a-\x1f\x7f]*)$/i.exec(line)
    if (!match) throw audioFault('invalid_request')
    const name = match[1].toLowerCase()
    if (headers.has(name)) throw audioFault('invalid_request')
    headers.set(name, match[2].trim())
  }

  const disposition = headers.get('content-disposition')
  if (!disposition) throw audioFault('invalid_request')
  const { value, params } = parseParameters(disposition)
  const name = params.get('name')
  if (value !== 'form-data' || !name || params.has('filename*')) throw audioFault('invalid_request')
  const type = headers.get('content-type')
  if (headers.has('content-transfer-encoding') || (name !== 'file' && params.has('filename'))) {
    throw audioFault('invalid_request')
  }
  return { name, type }
}

/** Identify a complete delimiter line while leaving similar file bytes alone. */
function readDelimiter(bytes, offset) {
  const final = bytes[offset] === 45 && bytes[offset + 1] === 45
  if (final) offset += 2
  while (bytes[offset] === 32 || bytes[offset] === 9) offset++
  if (final && offset === bytes.length) return { final, next: offset }
  if (bytes[offset] === 13 && bytes[offset + 1] === 10) return { final, next: offset + 2 }
  return null
}

function findDelimiter(bytes, marker, start) {
  let index = bytes.indexOf(marker, start)
  while (index !== -1) {
    const delimiter = readDelimiter(bytes, index + marker.length)
    if (delimiter) return { ...delimiter, end: index }
    index = bytes.indexOf(marker, index + marker.length)
  }
  throw audioFault('invalid_request')
}

/** @returns {import('./multimodal.js').TranscriptionRequest} */
function parseMultipart(bytes, boundary) {
  const open = Buffer.from('--' + boundary)
  if (!bytes.subarray(0, open.length).equals(open)) throw audioFault('invalid_request')
  let delimiter = readDelimiter(bytes, open.length)
  if (!delimiter || delimiter.final) throw audioFault('invalid_request')
  const marker = Buffer.concat([crlf, open])
  const fields = new Map()
  for (let part = 0; !delimiter.final; part++) {
    const start = delimiter.next
    const headerLength = bytes.subarray(start, start + MAX_PART_HEADERS + endOfHeaders.length).indexOf(endOfHeaders)
    if (headerLength === -1) throw audioFault('invalid_request')
    const { name, type } = parsePartHeaders(bytes.subarray(start, start + headerLength))
    if (name === 'timestamp_granularities' || name === 'timestamp_granularities[]') {
      throw audioFault('unsupported_timestamp_granularity', 'timestamp_granularities')
    }
    if (part === MAX_PARTS || fields.has(name) || (name !== 'file' && !textFields.has(name))) {
      throw audioFault('invalid_request')
    }
    const bodyStart = start + headerLength + endOfHeaders.length
    delimiter = findDelimiter(bytes, marker, bodyStart)
    const body = bytes.subarray(bodyStart, delimiter.end)
    if (name === 'file') {
      if (body.length > MAX_ASR_BYTES) throw audioFault('request_too_large', 'file')
      if (type !== undefined && !isWavMediaType(type)) throw audioFault('unsupported_audio_format', 'file')
      fields.set(name, body)
    } else {
      if (body.length > MAX_TEXT_FIELD || (type !== undefined && mediaType(type) !== 'text/plain')) {
        throw audioFault('invalid_request', name)
      }
      fields.set(name, readText(body))
    }
  }
  if (delimiter.next !== bytes.length || !fields.has('model') || !fields.has('file')) throw audioFault('invalid_request')
  return Object.fromEntries(fields)
}

/**
 * @param {{ service: Pick<NvidiaMultimodal, 'speech' | 'transcribe'> }} opts
 */
export function createAudioHttp({ service }) {
  /**
   * The request owns a slot from the start of upload through response finish.
   * Rejection and disconnect also release the slot, even if the caller skips a
   * response.
   */
  async function run(req, ctx, parse, generate, maxBytes) {
    const { response } = ctx
    ctx.signal.throwIfAborted()
    if (response.destroyed || req.destroyed) throw new DOMException('Client disconnected.', 'AbortError')
    if (inFlight >= MAX_IN_FLIGHT) {
      discardRejectedUpload(req)
      throw audioFault('busy')
    }
    inFlight++
    const client = new AbortController()
    const clientSignal = AbortSignal.any([ctx.signal, client.signal])
    const deadline = performance.now() + UPLOAD_TIMEOUT_MS
    const timeout = AbortSignal.timeout(UPLOAD_TIMEOUT_MS)
    const uploadSignal = AbortSignal.any([clientSignal, timeout])
    let released = false

    function disconnect() {
      client.abort(new DOMException('Client disconnected.', 'AbortError'))
    }
    function release() {
      if (released) return
      released = true
      inFlight--
      req.off('aborted', disconnect)
      response.off('close', disconnect)
      response.off('finish', release)
      clientSignal.removeEventListener('abort', release)
    }
    req.once('aborted', disconnect)
    response.once('close', disconnect)
    response.once('finish', release)
    clientSignal.addEventListener('abort', release, { once: true })
    try {
      const parseBody = parse(req.headers['content-type'])
      const bytes = await readBoundedBody(req, uploadSignal, maxBytes)
      const input = parseBody(bytes)
      uploadSignal.throwIfAborted()
      if (performance.now() >= deadline) throw audioFault('request_timeout')
      const result = await generate(input, { signal: clientSignal })
      clientSignal.throwIfAborted()
      return result
    } catch (error) {
      discardRejectedUpload(req)
      release()
      clientSignal.throwIfAborted()
      if (timeout.aborted && error === timeout.reason) throw audioFault('request_timeout')
      throw error
    }
  }

  return {
    /** @param {import('node:http').IncomingMessage} req @param {AudioContext} ctx */
    speech(req, ctx) {
      return run(req, ctx, header => {
        if (mediaType(header) !== 'application/json') throw audioFault('unsupported_media_type')
        return parseJson
      }, service.speech, MAX_SPEECH_BODY)
    },
    /** @param {import('node:http').IncomingMessage} req @param {AudioContext} ctx */
    transcriptions(req, ctx) {
      return run(req, ctx, header => {
        if (mediaType(header) !== 'multipart/form-data') throw audioFault('unsupported_media_type')
        const boundary = getBoundary(header)
        return bytes => parseMultipart(bytes, boundary)
      }, service.transcribe, MAX_MULTIPART_BODY)
    },
  }
}

/**
 * @param {import('node:http').ServerResponse} res
 * @param {import('./multimodal.js').SpeechResult} result
 * @param {Readonly<Record<string, string>>} headers
 * @param {{signal: AbortSignal}} ctx
 */
export async function writeSpeech(res, result, headers, ctx) {
  const { signal } = ctx
  signal.throwIfAborted()
  if (res.destroyed) throw new DOMException('Client disconnected.', 'AbortError')
  for (const [name, value] of Object.entries(headers)) res.setHeader(name, value)
  res.setHeader('Content-Type', result.mediaType)
  res.setHeader('Content-Length', result.bytes.byteLength)
  res.removeHeader('Transfer-Encoding')
  res.writeHead(200)

  function* chunks() {
    const chunkBytes = 64 * 1024
    for (let offset = 0; offset < result.bytes.byteLength; offset += chunkBytes) {
      yield result.bytes.subarray(offset, offset + chunkBytes)
    }
  }
  await pipeline(Readable.from(chunks(), { objectMode: false }), res, { signal })
}
