import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { once } from 'node:events'
import { createHubApi, API_PREFIX } from '../api.mjs'
import { createRegistry } from '../registry.mjs'
import { createEvents } from '../events.mjs'
import { inspectImage } from './images.mjs'
import { png } from './test-image.mjs'
import { createVisionManagement } from './management.mjs'

const MODEL = 'nvidia/nemotron-3.5-super-vl-120b-a12b'
const MAX_IMAGE_BYTES = 4 * 1024 * 1024
const image = { imageBase64: png().toString('base64'), mime: 'image/png' }
const imagePrefix = image.imageBase64.slice(0, 40)
const usage = { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 }
// Known decodable 1x1 samples: lossless opaque white and lossy red with alpha 128.
const WEBP = Buffer.from('UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=', 'base64')
const ALPHA_WEBP = Buffer.from('UklGRmAAAABXRUJQVlA4WAoAAAAQAAAAAAAAAAAAQUxQSAIAAAAAgFZQOCA4AAAAUAIAnQEqAQABAAAAACWgAnS6AfgB+gH8AAeQAP7/b1b//LD8f1J5/8sQ//8T05vEVPK//iZAAAA=', 'base64')

function webpChunk(kind, data, padding = 0) {
  const chunk = Buffer.alloc(8 + data.length + data.length % 2)
  chunk.write(kind)
  chunk.writeUInt32LE(data.length, 4)
  data.copy(chunk, 8)
  if (data.length % 2) chunk[chunk.length - 1] = padding
  return chunk
}

function webpContainer(chunks) {
  const header = Buffer.from('RIFF\0\0\0\0WEBP', 'ascii')
  const bytes = Buffer.concat([header, ...chunks])
  bytes.writeUInt32LE(bytes.length - 8, 4)
  return bytes
}

function webpChunks(bytes) {
  assert.equal(bytes.toString('ascii', 0, 4), 'RIFF')
  assert.equal(bytes.toString('ascii', 8, 12), 'WEBP')
  assert.equal(bytes.readUInt32LE(4), bytes.length - 8)
  const chunks = []
  let offset = 12
  while (offset + 8 <= bytes.length) {
    const length = bytes.readUInt32LE(offset + 4), end = offset + 8 + length
    assert.ok(end + length % 2 <= bytes.length)
    if (length % 2) assert.equal(bytes[end], 0)
    chunks.push({ kind: bytes.toString('ascii', offset, offset + 4), data: bytes.subarray(offset + 8, end) })
    offset = end + length % 2
  }
  assert.equal(offset, bytes.length)
  return chunks
}

async function listen(t, listener) {
  const server = http.createServer(listener)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve())
    server.closeAllConnections()
  }))
  return `http://127.0.0.1:${server.address().port}`
}

async function upstream(t, responses) {
  const requests = [], waiting = []
  const address = await listen(t, async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const request = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    requests.push(request)
    waiting.shift()?.(request)
    const response = responses.shift()
    if (response?.hold) {
      req.on('close', () => res.destroy())
      return
    }
    res.writeHead(response?.status ?? 200, { 'content-type': 'application/json' })
    res.end(response?.status ? response.body : JSON.stringify({ description: response, model: MODEL, usage }))
  })
  return {
    requests,
    nextRequest: () => new Promise(resolve => waiting.push(resolve)),
    describe: async ({ images, prompt, signal }) => {
      const response = await fetch(address + '/describe', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ images, prompt }), signal })
      if (!response.ok) throw new Error(await response.text())
      return response.json()
    },
  }
}

async function hub(t, options = {}) {
  const controller = new AbortController(), events = createEvents()
  const ctx = { signal: controller.signal, clock: Date.now, events }
  const registry = await createRegistry(ctx, { factories: [context => createVisionManagement(context, options)] })
  t.after(() => registry.close())
  t.after(() => events.close())
  const api = createHubApi({ ctx, registry, status: async () => ({ modules: await registry.snapshot(), engines: [] }) })
  const address = await listen(t, async (req, res) => {
    if (!await api(req, res, { authenticated: true, privileged: true })) { res.writeHead(404); res.end() }
  })
  return {
    module: registry.module('vision'), registry, controller, events,
    post: async (path, body) => {
      const response = await fetch(address + API_PREFIX + path, { method: 'POST', headers: { 'content-type': 'application/json', 'x-ofm-lang': 'en' }, body: JSON.stringify(body) })
      const text = await response.text()
      return { status: response.status, data: JSON.parse(text), text }
    },
  }
}

function assertError(response, status, code) {
  assert.equal(response.status, status)
  assert.equal(response.data.error.code, code)
  assert.ok(!response.text.includes(imagePrefix))
}

function maximumPng() {
  const base = png(), metadata = Buffer.alloc(MAX_IMAGE_BYTES - base.length, 65)
  metadata.writeUInt32BE(metadata.length - 12)
  metadata.write('tEXt', 4)
  metadata[8] = 78
  metadata[9] = 0
  let crc = 0xffffffff
  for (const value of metadata.subarray(4, -4)) {
    crc ^= value
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0)
  }
  metadata.writeUInt32BE((crc ^ 0xffffffff) >>> 0, metadata.length - 4)
  return Buffer.concat([base.subarray(0, -12), metadata, base.subarray(-12)])
}

test('vision registers experimental capabilities and missing model returns 503 for every route', async t => {
  const app = await hub(t)
  assert.deepEqual(app.registry.capabilities(), ['vision.describe', 'vision.extract', 'vision.compare'].map(id => ({ id, state: 'experimental', evidence: { level: 'TESTED' } })))
  assert.deepEqual(app.module.engines, [])
  assert.equal(app.module.snapshot().model, MODEL)
  assert.equal(app.module.snapshot().ready, false)
  for (const [path, body] of [
    ['/vision/describe', image],
    ['/vision/extract', { ...image, schema: ['color'] }],
    ['/vision/compare', { images: [image, image], question: 'What changed?' }],
  ]) {
    const response = await app.post(path, body)
    assertError(response, 503, 'LH_NOT_READY')
    assert.deepEqual(response.data.error.details, { reason: 'MODEL_NOT_INJECTED' })
  }
})

test('invalid mime, malformed base64, oversized decoded images, schema and image counts are rejected', async t => {
  const app = await hub(t)
  for (const body of [
    { ...image, mime: 'image/gif' }, { ...image, mime: 'image/png; charset=utf-8' },
    { ...image, imageBase64: image.imageBase64 + '!' }, { ...image, imageBase64: 'a===' },
    { ...image, imageBase64: 'AB==' }, { ...image, imageBase64: 'YWJj\n' },
    { ...image, imageBase64: 'data:image/png;base64,' + image.imageBase64 }, { ...image, imageBase64: '' },
    { ...image, imageBase64: Buffer.from('plain text').toString('base64') },
    { ...image, mime: 'image/jpeg' }, { ...image, detail: 'unbounded' },
  ]) assertError(await app.post('/vision/describe', body), 400, 'LH_INVALID_INPUT')
  const oversized = { ...image, imageBase64: Buffer.alloc(MAX_IMAGE_BYTES + 1).toString('base64') }
  assertError(await app.post('/vision/describe', oversized), 413, 'LH_BODY_TOO_LARGE')
  assertError(await app.post('/vision/extract', { ...oversized, schema: ['color'] }), 413, 'LH_BODY_TOO_LARGE')
  assertError(await app.post('/vision/compare', { images: [image, oversized], question: 'What changed?' }), 413, 'LH_BODY_TOO_LARGE')
  for (const schema of [[], null, [''], ['   '], ['name', 'name'], ['x'.repeat(65)], [1]]) {
    assertError(await app.post('/vision/extract', { ...image, schema }), 400, 'LH_INVALID_INPUT')
  }
  for (const images of [[], [image], [image, image, image, image, image], [image, { ...image, mime: 'image/svg+xml' }]]) {
    assertError(await app.post('/vision/compare', { images, question: 'What changed?' }), 400, 'LH_INVALID_INPUT')
  }
})

test('describe, extract and compare run through real HTTP ports and strip PNG metadata', async t => {
  const extracted = JSON.stringify({ color: { value: 'red', confidence: 0.98 }, text: { value: null, confidence: 0 } })
  const compared = JSON.stringify({ answer: 'Both images show a red pixel.', differences: [] })
  const service = await upstream(t, ['A red pixel.', extracted, compared])
  const app = await hub(t, { describe: service.describe })
  const described = await app.post('/vision/describe', { ...image, prompt: 'Which color?', detail: 'high' })
  assert.equal(described.status, 200)
  assert.equal(described.data.description, 'A red pixel.')
  assert.equal(described.data.model, MODEL)
  assert.deepEqual(described.data.usage, usage)
  assert.ok(Number.isFinite(described.data.elapsedMs) && described.data.elapsedMs >= 0)
  assert.match(service.requests[0].prompt, /Which color\?/)
  assert.match(service.requests[0].prompt, /detail level: high/)
  const sent = Buffer.from(service.requests[0].images[0].imageBase64, 'base64')
  assert.ok(sent.length < png().length)
  assert.equal(sent.includes(Buffer.from('private-metadata')), false)
  assert.deepEqual(sent, inspectImage(png(), 'image/png').bytes)
  const extraction = await app.post('/vision/extract', { ...image, schema: ['color', 'text'] })
  assert.equal(extraction.status, 200)
  assert.deepEqual(extraction.data, { fields: [{ name: 'color', value: 'red', confidence: 0.98 }, { name: 'text', value: null, confidence: 0 }], raw: extracted, model: MODEL })
  assert.match(service.requests[1].prompt, /strict JSON/)
  const comparison = await app.post('/vision/compare', { images: [image, image], question: 'Do they differ?' })
  assert.equal(comparison.status, 200)
  assert.deepEqual(comparison.data, { answer: 'Both images show a red pixel.', differences: [], model: MODEL })
  assert.equal(service.requests[2].images.length, 2)
  assert.match(service.requests[2].prompt, /Do they differ\?/)
  assert.equal(app.module.snapshot().ready, true)
  assert.ok(!JSON.stringify(await app.registry.snapshot()).includes(imagePrefix))
  assert.deepEqual(app.events.replay(), [])
})

test('describe, extract and compare strip WebP metadata before their HTTP upstream port', async t => {
  const exif = webpChunk('EXIF', Buffer.from('private-gps-location'))
  const xmp = webpChunk('XMP ', Buffer.from('private-camera-device'))
  const unknown = webpChunk('JUNK', Buffer.from('private-other-metadata'))
  const extendedHeader = Buffer.alloc(10)
  extendedHeader[0] = 0x0c
  const cleanExtended = webpContainer([webpChunk('VP8X', Buffer.alloc(10)), WEBP.subarray(12)])
  const extended = webpContainer([webpChunk('VP8X', extendedHeader), unknown, WEBP.subarray(12), exif, xmp])
  const simple = webpContainer([unknown, WEBP.subarray(12), exif, xmp])
  const alpha = Buffer.from(ALPHA_WEBP)
  alpha[20] |= 0x0c
  const alphaWithMetadata = webpContainer([alpha.subarray(12), exif, xmp, unknown])
  const fixtures = [
    { input: extended, expected: cleanExtended, flags: 0 },
    { input: simple, expected: WEBP },
    { input: alphaWithMetadata, expected: ALPHA_WEBP, flags: 0x10 },
  ]
  for (const { input, expected, flags } of fixtures) {
    const original = Buffer.from(input)
    const webp = { mime: 'image/webp', imageBase64: input.toString('base64') }
    const service = await upstream(t, ['A pixel.', '{"color":{"value":"red","confidence":1}}', '{"answer":"Same pixel.","differences":[]}'])
    const app = await hub(t, { describe: service.describe })
    assert.equal((await app.post('/vision/describe', webp)).status, 200)
    assert.equal((await app.post('/vision/extract', { ...webp, schema: ['color'] })).status, 200)
    assert.equal((await app.post('/vision/compare', { images: [webp, webp], question: 'Same pixel?' })).status, 200)
    assert.deepEqual(service.requests.map(request => request.images.length), [1, 1, 2])
    for (const request of service.requests) for (const sentImage of request.images) {
      assert.equal(sentImage.mime, 'image/webp')
      const sent = Buffer.from(sentImage.imageBase64, 'base64')
      assert.deepEqual(sent, expected) // Only the original decodable image data and canvas/alpha survive.
      const chunks = webpChunks(sent)
      assert.deepEqual(chunks.filter(chunk => ['VP8 ', 'VP8L', 'ALPH'].includes(chunk.kind)),
        webpChunks(expected).filter(chunk => ['VP8 ', 'VP8L', 'ALPH'].includes(chunk.kind)))
      for (const marker of ['EXIF', 'XMP ', 'JUNK', 'private-']) assert.equal(sent.includes(Buffer.from(marker)), false)
      if (flags !== undefined) assert.equal(chunks[0].data[0], flags)
    }
    assert.deepEqual(input, original)
  }
})

test('WebP strips ICC device metadata and flags while rebuilding odd-length padding', async t => {
  const header = Buffer.alloc(10), profile = Buffer.from('private-icc-device-profile')
  header[0] = 0x20 | 0x0c
  const bytes = webpContainer([webpChunk('VP8X', header), webpChunk('ICCP', profile, 0x7f),
    WEBP.subarray(12), webpChunk('EXIF', Buffer.from('gps')), webpChunk('XMP ', Buffer.from('device'))])
  const service = await upstream(t, ['A white pixel.']), app = await hub(t, { describe: service.describe })
  assert.equal((await app.post('/vision/describe', { mime: 'image/webp', imageBase64: bytes.toString('base64') })).status, 200)
  const chunks = webpChunks(Buffer.from(service.requests[0].images[0].imageBase64, 'base64'))
  assert.deepEqual(chunks.map(chunk => chunk.kind), ['VP8X', 'VP8L'])
  assert.equal(chunks[0].data[0], 0)
  assert.deepEqual(chunks[1].data, WEBP.subarray(20, -1))
  const sent = Buffer.from(service.requests[0].images[0].imageBase64, 'base64')
  for (const marker of ['ICCP', 'private-icc-device-profile', 'EXIF', 'XMP ']) assert.equal(sent.includes(Buffer.from(marker)), false)
})

test('WebP stripping preserves size limits and rejects malformed RIFF chunks without calling upstream', async t => {
  const service = await upstream(t, ['A white pixel.']), app = await hub(t, { describe: service.describe })
  const body = bytes => ({ mime: 'image/webp', imageBase64: bytes.toString('base64') })
  const large = webpContainer([WEBP.subarray(12), webpChunk('EXIF', Buffer.alloc(MAX_IMAGE_BYTES - WEBP.length - 8))])
  assert.equal(large.length, MAX_IMAGE_BYTES)
  assert.equal((await app.post('/vision/describe', body(large))).status, 200)
  assert.equal(service.requests[0].images[0].imageBase64, WEBP.toString('base64'))
  const oversized = webpContainer([large.subarray(12), webpChunk('JUNK', Buffer.alloc(0))])
  assertError(await app.post('/vision/describe', body(oversized)), 413, 'LH_BODY_TOO_LARGE')
  const badLength = Buffer.from(WEBP)
  badLength.writeUInt32LE(1000, 16)
  const badCanvas = Buffer.alloc(10)
  badCanvas[4] = 1
  for (const bytes of [
    WEBP.subarray(0, -1), badLength,
    webpContainer([WEBP.subarray(12), Buffer.from('EXIF')]),
    webpContainer([WEBP.subarray(12), webpChunk('EXIF', Buffer.from('x')).subarray(0, -1)]),
    webpContainer([webpChunk('VP8X', badCanvas), WEBP.subarray(12)]),
    webpContainer([WEBP.subarray(12), webpChunk('ANIM', Buffer.alloc(6))]),
  ]) assertError(await app.post('/vision/describe', body(bytes)), 400, 'LH_INVALID_INPUT')
  assert.equal(service.requests.length, 1)
})

test('extract rejects invalid JSON, missing or extra fields and invalid confidence without defaulting', async t => {
  const responses = [
    '```json\n{"color":{"value":"red","confidence":1}}\n```', '{"color":', '[]',
    '{}', JSON.stringify({ color: { value: 'red', confidence: 0.8 }, extra: { value: '', confidence: 1 } }),
    JSON.stringify({ renamed: { value: 'red', confidence: 0.8 } }),
    JSON.stringify({ color: { value: 'red', confidence: -0.1 } }), JSON.stringify({ color: { value: 'red', confidence: 1.1 } }),
    JSON.stringify({ color: { value: 'red', confidence: '0.9' } }), JSON.stringify({ color: { value: 'red' } }),
    JSON.stringify({ color: { confidence: 1 } }), JSON.stringify({ color: { value: 'red', confidence: 1, extra: true } }),
  ]
  const service = await upstream(t, [...responses]), app = await hub(t, { describe: service.describe })
  for (const ignored of responses) assertError(await app.post('/vision/extract', { ...image, schema: ['color'] }), 502, 'LH_OPERATION_FAILED')
  assert.equal(service.requests.length, responses.length)
})

test('compare validates answer and differences returned by its HTTP port', async t => {
  const invalid = [
    'not JSON', JSON.stringify({ answer: 'same' }),
    JSON.stringify({ answer: '', differences: [] }),
    JSON.stringify({ answer: 'different', differences: [{ region: 'center' }] }),
    JSON.stringify({ answer: 'same', differences: [], extra: true }),
  ]
  const valid = JSON.stringify({ answer: 'The center changed.', differences: [{ region: 'center', description: 'Red became blue.' }] })
  const service = await upstream(t, [...invalid, valid]), app = await hub(t, { describe: service.describe })
  for (const ignored of invalid) assertError(await app.post('/vision/compare', { images: [image, image], question: 'Differences?' }), 502, 'LH_OPERATION_FAILED')
  assert.deepEqual((await app.post('/vision/compare', { images: [image, image], question: 'Differences?' })).data, { ...JSON.parse(valid), model: MODEL })
})

test('4MiB images fit single routes and four-image compare after base64 expansion', async t => {
  const large = { ...image, imageBase64: maximumPng().toString('base64') }
  assert.equal(Buffer.from(large.imageBase64, 'base64').length, MAX_IMAGE_BYTES)
  const service = await upstream(t, ['A red pixel.', '{"color":{"value":"red","confidence":1}}', '{"answer":"All identical.","differences":[]}'])
  const app = await hub(t, { describe: service.describe })
  assert.equal((await app.post('/vision/describe', large)).status, 200)
  assert.equal((await app.post('/vision/extract', { ...large, schema: ['color'] })).status, 200)
  assert.equal((await app.post('/vision/compare', { images: [large, large, large, large], question: 'Are these identical?' })).status, 200)
  assert.equal(service.requests[2].images.length, 4)
})

test('WebP is accepted and upstream errors never disclose image content', async t => {
  const webp = { mime: 'image/webp', imageBase64: WEBP.toString('base64') }
  const service = await upstream(t, ['A white pixel.', { status: 500, body: 'upstream rejected ' + image.imageBase64 }])
  const app = await hub(t, { describe: service.describe })
  assert.equal((await app.post('/vision/describe', webp)).status, 200)
  assert.deepEqual(service.requests[0].images, [webp])
  const failed = await app.post('/vision/describe', image)
  assertError(failed, 502, 'LH_OPERATION_FAILED')
  assert.equal(failed.data.error.details, undefined)
  await assert.rejects(app.module.routes[0].handle({ body: { ...image, prompt: image.imageBase64 } }), error => {
    assert.equal(error.code, 'LH_OPERATION_FAILED')
    assert.ok(!String(error).includes(imagePrefix))
    assert.ok(!JSON.stringify(error).includes(imagePrefix))
    return true
  })
})

test('close and cancellation stop in-flight HTTP requests and keep lifecycle errors explicit', async t => {
  const service = await upstream(t, [{ hold: true }, { hold: true }])
  const app = await hub(t, { describe: service.describe })
  const route = app.module.routes[0], controller = new AbortController()
  const firstRequest = service.nextRequest()
  const cancelled = route.handle({ body: image, signal: controller.signal })
  await firstRequest
  controller.abort()
  await assert.rejects(cancelled, { code: 'LH_CANCELLED', status: 499 })
  const nextRequest = service.nextRequest()
  const interrupted = route.handle({ body: image })
  await nextRequest
  app.module.close()
  await assert.rejects(interrupted, { code: 'LH_CLOSED', status: 503 })
  app.module.close()
  assert.equal(app.module.snapshot().ready, false)
  assertError(await app.post('/vision/describe', image), 503, 'LH_CLOSED')
})
