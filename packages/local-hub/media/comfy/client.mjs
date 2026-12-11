import { randomUUID } from 'node:crypto'
import { requestJson, loopbackUrl, boundedBytes } from '../transport.mjs'
import { aborted, mediaFail } from '../errors.mjs'

export function artifactLocation(value) {
  const { filename, subfolder = '', type = 'output' } = value ?? {}
  const part = name => typeof name === 'string' && name.length > 0 && name.length <= 200 && !/[\\/:\u0000-\u001f]/.test(name) && !/[. ]$/.test(name) && !['.', '..'].includes(name)
  if (!part(filename) || typeof subfolder !== 'string' || subfolder.length > 400 || subfolder && subfolder.split('/').some(name => !part(name)) || type !== 'output') mediaFail('OUTPUT_INVALID')
  return { filename, subfolder, type }
}
const promptId = id => { if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,160}$/.test(id)) mediaFail('INVALID_INPUT'); return id }
export function createComfyClient(engine, { maxArtifactBytes = 64 * 1024 * 1024, WebSocketImpl = globalThis.WebSocket } = {}) {
  const call = (url, opts) => engine.withConnection(connection => requestJson(connection, url, opts))
  return {
    objectInfo: signal => call('/object_info', { signal, limit: 24 * 1024 * 1024 }),
    health: signal => call('/system_stats', { signal }), queue: signal => call('/queue', { signal }),
    history: (id, signal) => call(`/history/${promptId(id)}`, { signal, limit: 2 * 1024 * 1024 }),
    async submit(graph, clientId, id, signal) {
      const value = await call('/prompt', { method: 'POST', body: { prompt: graph, client_id: promptId(clientId), prompt_id: promptId(id) }, signal })
      if (!value.prompt_id || value.node_errors && Object.keys(value.node_errors).length) mediaFail('WORKFLOW_INVALID')
      return promptId(value.prompt_id)
    },
    remove: (id, signal) => call('/queue', { method: 'POST', body: { delete: [promptId(id)] }, signal }),
    interrupt: (id, signal) => call('/interrupt', { method: 'POST', body: { prompt_id: promptId(id) }, signal }),
    async view(location, signal) {
      const safe = artifactLocation(location)
      return engine.withConnection(async connection => {
        const base = loopbackUrl(connection.baseUrl), timeout = AbortSignal.timeout(30000)
        const response = await connection.fetch(new URL('/view?' + new URLSearchParams(safe), base).href,
          { headers: connection.headers, signal: signal ? AbortSignal.any([signal, timeout]) : timeout, redirect: 'error' })
        if (!response.ok) { await response.body?.cancel().catch(() => {}); mediaFail('UPSTREAM_ERROR') }
        const mime = response.headers.get('content-type')?.split(';')[0]
        if (!['image/png', 'image/jpeg', 'image/webp', 'video/webm', 'video/mp4'].includes(mime)) { await response.body?.cancel().catch(() => {}); mediaFail('OUTPUT_INVALID') }
        return { bytes: await boundedBytes(response, maxArtifactBytes, signal), mime }
      })
    },
    async upload(bytes, mime, signal) {
      if (!Buffer.isBuffer(bytes) || bytes.length > 8 * 1024 * 1024 || !['image/png', 'image/jpeg', 'image/webp'].includes(mime)) mediaFail('INVALID_INPUT')
      return engine.withConnection(async connection => {
        const filename = `ofm-${randomUUID()}.${mime === 'image/png' ? 'png' : mime === 'image/jpeg' ? 'jpg' : 'webp'}`, delimiter = `ofm-${randomUUID()}`
        const body = Buffer.concat([Buffer.from(`--${delimiter}\r\nContent-Disposition: form-data; name="image"; filename="${filename}"\r\nContent-Type: ${mime}\r\n\r\n`), bytes,
          Buffer.from(`\r\n--${delimiter}\r\nContent-Disposition: form-data; name="overwrite"\r\n\r\nfalse\r\n--${delimiter}--\r\n`)])
        const deadline = AbortSignal.timeout(30000), combined = signal ? AbortSignal.any([signal, deadline]) : deadline
        const response = await connection.fetch(new URL('/upload/image', loopbackUrl(connection.baseUrl)).href, { method: 'POST', headers: { ...connection.headers, 'content-type': `multipart/form-data; boundary=${delimiter}` }, body, signal: combined, redirect: 'error' })
        if (!response.ok) { await response.body?.cancel().catch(() => {}); mediaFail('UPSTREAM_ERROR') }
        let result
        try { result = JSON.parse((await boundedBytes(response, 16384, combined)).toString('utf8')) } catch { mediaFail(signal?.aborted ? 'CANCELLED' : 'OUTPUT_INVALID') }
        if (result.name !== filename || result.subfolder || result.type && result.type !== 'input') mediaFail('OUTPUT_INVALID')
        return filename
      })
    },
    async connect(clientId, { signal, onEvent, onDrop = () => {} } = {}) {
      if (typeof WebSocketImpl !== 'function') mediaFail('HOST_PORT_MISSING')
      return engine.withConnection(async connection => {
        aborted(signal)
        const url = loopbackUrl(connection.baseUrl); url.protocol = 'ws:'; url.pathname = '/ws'; url.search = new URLSearchParams({ clientId: promptId(clientId) }).toString()
        const socket = new WebSocketImpl(url.href, connection.wsProtocols)
        socket.binaryType = 'arraybuffer'
        let intentional = false
        const close = () => { intentional = true; signal?.removeEventListener('abort', close); socket.close() }
        socket.addEventListener('message', event => {
          if (typeof event.data !== 'string') return // preview binary is never a JSON event
          if (Buffer.byteLength(event.data) > 256 * 1024) { close(); onDrop(); return }
          let value
          try { value = JSON.parse(event.data) } catch { close(); onDrop(); return }
          if (value && typeof value.type === 'string' && value.data && typeof value.data === 'object') {
            try { onEvent?.(value) } catch { close(); onDrop() }
          }
        })
        socket.addEventListener('error', () => { if (!intentional) onDrop() })
        socket.addEventListener('close', () => { signal?.removeEventListener('abort', close); if (!intentional) onDrop() })
        signal?.addEventListener('abort', close, { once: true })
        try {
          await new Promise((resolve, reject) => {
            const timer = setTimeout(() => { cleanup(); close(); reject(new Error('WS_TIMEOUT')) }, 3000)
            const open = () => { cleanup(); resolve() }, fail = () => { cleanup(); close(); reject(new Error('WS_FAILED')) }
            function cleanup() { clearTimeout(timer); socket.removeEventListener('open', open); socket.removeEventListener('error', fail); socket.removeEventListener('close', fail) }
            socket.addEventListener('open', open, { once: true }); socket.addEventListener('error', fail, { once: true }); socket.addEventListener('close', fail, { once: true })
          })
          return { close }
        } catch { close(); mediaFail(signal?.aborted ? 'CANCELLED' : 'ENGINE_CRASHED') }
      })
    },
  }
}
