import http from 'node:http'
import { createHash, randomUUID } from 'node:crypto'
import { deflateSync } from 'node:zlib'
import { readFile, mkdir } from 'node:fs/promises'
import { directLoopbackFetch } from '../transport.mjs'

// Self-authored 1x1 PNG fixture; no third-party blobs or image library.
export function png() {
  const chunk = (name, bytes) => {
    const body = Buffer.concat([Buffer.from(name), bytes]); let crc = 0xffffffff
    for (const byte of body) { crc ^= byte; for (let bit = 0; bit < 8; bit++) crc = crc >>> 1 ^ (crc & 1 ? 0xedb88320 : 0) }
    const result = Buffer.alloc(bytes.length + 12); result.writeUInt32BE(bytes.length); body.copy(result, 4); result.writeUInt32BE((crc ^ 0xffffffff) >>> 0, result.length - 4); return result
  }
  const dimensions = Buffer.alloc(13); dimensions.writeUInt32BE(1); dimensions.writeUInt32BE(1, 4); dimensions[8] = 8; dimensions[9] = 2
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', dimensions), chunk('IDAT', deflateSync(Buffer.from([0, 40, 80, 120]))), chunk('IEND', Buffer.alloc(0))])
}
// Signature-only synthetic container for protocol mapping tests. It is not a
// decoded/ffprobe-verified real video; real media validity remains NOT_RUN.
export const webm = () => Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x80, 0x18, 0x53, 0x80, 0x67, 0x80, 0, 0])
export async function server(handler) {
  const sockets = new Set(), requests = []
  const instance = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1'), chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const bytes = Buffer.concat(chunks); let body
    try { body = bytes.length ? JSON.parse(bytes.toString('utf8')) : undefined } catch { body = bytes }
    requests.push({ method: req.method, path: url.pathname, body })
    const json = (value, status = 200) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value))
    try { await handler({ req, res, url, body, json }) } catch { if (!res.headersSent) json({ error: 'FAKE_ERROR' }, 500); else res.destroy() }
  })
  instance.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)) })
  await new Promise(resolve => instance.listen(0, '127.0.0.1', resolve))
  return { instance, requests, url: `http://127.0.0.1:${instance.address().port}`,
    close: async () => { for (const socket of sockets) socket.destroy(); await new Promise(resolve => instance.close(resolve)) } }
}
export async function fakeSdcpp({ mode = 'ok', largeBytes = 0 } = {}) {
  let polls = 0, cancelled = false, submitted = 0, video = false
  const result = await server(({ url, body, json }) => {
    if (url.pathname === '/sdcpp/v1/capabilities') return json({ version: 'fake-1', endpoints: ['/sdapi/v1/extra-single-image'] })
    if (url.pathname === '/sdapi/v1/options') return json({ current_model: 'fixture' })
    if (url.pathname === '/sdapi/v1/sd-models') return json([{ title: 'fixture' }])
    if (url.pathname === '/sdcpp/v1/model-files') return json({ files: [{ id: 'checkpoints/fixture.safetensors', name: 'fixture', category: 'checkpoints' }, { id: 'vae/fixture.safetensors', name: 'fixture', category: 'vae' }] })
    if (url.pathname === '/sdcpp/v1/recipes') return json({ recipes: [{ id: 'sdxl' }] })
    if (url.pathname === '/sdapi/v1/upscalers') return json([{ name: 'fixture-x4' }])
    if (url.pathname === '/sdapi/v1/extra-single-image') return json({ image: png().toString('base64') })
    if (/\/jobs\/fake-job\/cancel$/.test(url.pathname)) { cancelled = true; return json({ status: 'cancelled' }) }
    if (/\/jobs\/fake-job$/.test(url.pathname)) {
      polls++
      if (cancelled) return json({ id: 'fake-job', status: 'cancelled' })
      if (mode === 'error') return json({ id: 'fake-job', status: 'failed', error: { code: 'out_of_memory', message: 'never expose this traceback' } })
      if (mode === 'slow' || polls === 1) return json({ id: 'fake-job', status: 'generating', progress: { stage: 'sampling', completed: 1, total: 4 } })
      return json({ id: 'fake-job', status: 'completed', result: video
        ? { output_format: 'webm', mime_type: 'video/webm', b64_json: webm().toString('base64'), fps: 24, frame_count: 17 }
        : { output_format: 'png', images: [{ b64_json: (largeBytes ? Buffer.alloc(largeBytes, 1) : png()).toString('base64') }] } })
    }
    if (/\/sdcpp\/v1\/(?:img_gen|vid_gen)$/.test(url.pathname)) { submitted++; video = url.pathname.endsWith('vid_gen'); return json(mode === 'full' ? {} : { id: 'fake-job', status: 'queued' }, mode === 'full' ? 429 : 202) }
    return json({}, 404)
  })
  return { ...result, stats: () => ({ polls, cancelled, submitted }) }
}
function websocketFrame(value) {
  const data = Buffer.from(JSON.stringify(value))
  const header = Buffer.alloc(data.length < 126 ? 2 : 4); header[0] = 0x81
  if (data.length < 126) header[1] = data.length
  else { header[1] = 126; header.writeUInt16BE(data.length, 2) }
  return Buffer.concat([header, data])
}
export async function fakeComfy({ mode = 'ok', oversize = false } = {}) {
  const fixture = JSON.parse(await readFile(new URL('../fixtures/core-object-info.synthetic.json', import.meta.url), 'utf8'))
  const ws = new Set(); let id, graph, polls = 0, interrupted = false, pendingRemoved = false, submitted = 0, connects = 0
  const result = await server(({ req, res, url, body, json }) => {
    if (url.pathname === '/object_info') return json(fixture.object_info)
    if (url.pathname === '/system_stats') return json({ system: { comfyui_version: 'fake-1' } })
    if (url.pathname === '/prompt') {
      if (mode === 'full') return json({}, 429)
      id = body.prompt_id; graph = body.prompt; submitted++
      for (const peer of ws) {
        if (!['slow', 'pending'].includes(mode)) peer.write(websocketFrame({ type: 'progress', data: { prompt_id: id, value: 1, max: 4 } }))
        if (mode === 'drop') peer.destroy()
      }
      return json({ prompt_id: id, node_errors: {} })
    }
    if (url.pathname === '/queue' && req.method === 'GET') return json({ queue_pending: mode === 'pending' && !pendingRemoved && id ? [[0, id]] : [], queue_running: mode !== 'pending' && id && !interrupted && polls < 3 ? [[0, id]] : [] })
    if (url.pathname === '/queue') { pendingRemoved = true; return json({}) }
    if (url.pathname === '/interrupt') { interrupted = true; return json({}) }
    if (url.pathname.startsWith('/history/')) {
      polls++
      if (['slow', 'pending'].includes(mode)) for (const peer of ws) peer.write(websocketFrame({ type: 'progress', data: { prompt_id: id, value: 1, max: 4 } }))
      if (!id || mode === 'slow' || mode === 'pending') return json({})
      if (mode === 'error') return json({ [id]: { status: { completed: true, status_str: 'error' }, outputs: {} } })
      if (polls < 3) return json({})
      const saveNode = Object.entries(graph).find(([, node]) => ['SaveImage', 'SaveWEBM'].includes(node.class_type))[0]
      return json({ [id]: { status: { completed: true, status_str: 'success' }, outputs: { [saveNode]: { images: [{ filename: 'fixture.png', subfolder: 'ofm', type: 'output' }] } } } })
    }
    if (url.pathname === '/view') {
      const isVideo = graph && Object.values(graph).some(node => node.class_type === 'SaveWEBM')
      res.writeHead(200, { 'content-type': isVideo ? 'video/webm' : 'image/png', ...(oversize ? { 'content-length': 128 * 1024 * 1024 } : {}) })
      res.end(isVideo ? webm() : png()); return
    }
    if (url.pathname === '/upload/image') {
      const filename = body.toString('utf8').match(/filename="([^"]+)"/)?.[1]
      return json({ name: filename, type: 'input', subfolder: '' })
    }
    return json({}, 404)
  })
  result.instance.on('upgrade', (req, socket) => {
    connects++
    const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
    ws.add(socket); socket.on('error', () => {}); socket.once('close', () => ws.delete(socket))
  })
  return { ...result, stats: () => ({ submitted, connects, interrupted, pendingRemoved }), objectInfo: fixture.object_info }
}
export const fakeEngine = url => ({
  withConnection: fn => fn({ baseUrl: url, headers: {}, fetch: directLoopbackFetch }), stop: async () => {},
})
export function jobContext({ onUpdate = () => {}, controller = new AbortController() } = {}) {
  return { id: randomUUID(), signal: controller.signal, update: onUpdate, log: () => {}, evidence: () => {}, controller }
}
export function fakeEvents() {
  const listeners = new Set(), records = []
  return { records, subscribe: fn => { listeners.add(fn); return () => listeners.delete(fn) }, publish(type, data) { const event = { type, data }; records.push(event); for (const fn of listeners) fn(event); return event } }
}
export function fakeJobs() {
  const entries = new Map()
  return {
    run({ kind, phase }, handler) {
      const id = randomUUID(), controller = new AbortController(), value = { id, kind, state: 'queued', phase, progress: null }
      let resolve
      const wait = new Promise(next => { resolve = next }); entries.set(id, { value, controller, wait })
      queueMicrotask(async () => {
        if (controller.signal.aborted) { value.state = 'cancelled'; resolve(structuredClone(value)); return }
        value.state = 'running'
        try {
          const result = await handler({ id, signal: controller.signal, update: patch => Object.assign(value, patch), log: () => {}, evidence: evidence => { value.evidence = evidence } })
          value.state = controller.signal.aborted ? 'cancelled' : 'succeeded'
          if (value.state === 'succeeded') value.result = result
        } catch (error) { value.state = controller.signal.aborted ? 'cancelled' : 'failed'; value.errorCode = error.code ?? error.reason ?? 'LH_OPERATION_FAILED' }
        resolve(structuredClone(value))
      })
      return structuredClone(value)
    },
    get: id => entries.has(id) ? structuredClone(entries.get(id).value) : null,
    list: () => [...entries.values()].map(item => structuredClone(item.value)),
    cancel(id) { entries.get(id)?.controller.abort(); return this.get(id) },
    wait: id => entries.get(id)?.wait ?? Promise.resolve(null),
  }
}
export async function unprotectedTestRoot(directory) { await mkdir(directory, { recursive: true, mode: 0o700 }); return directory }
