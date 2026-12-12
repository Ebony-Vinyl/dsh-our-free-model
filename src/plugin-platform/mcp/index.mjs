import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { deadline, waitFor } from '../operations/errors.mjs'

export class McpError extends Error {
  constructor(code, reason) { super(reason); this.code = code; this.reason = reason }
}
const reject = (code, reason) => { throw new McpError(code, reason) }
const fingerprint = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const own = (value, key) => Object.hasOwn(value, key)
const validId = id => (typeof id === 'string' && id.length > 0 && id.length <= 128) || Number.isSafeInteger(id)
const keyOf = id => `${typeof id}:${id}`
const rpcError = (id, error) => ({ jsonrpc: '2.0', id: id ?? null, error: { code: error instanceof McpError ? error.code : -32603, message: error instanceof McpError ? error.reason : 'INTERNAL_ERROR', data: { code: error instanceof McpError ? error.reason : 'INTERNAL_ERROR' } } })
const exact = (value, keys, required = []) => {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !keys.includes(key)) || required.some(key => !own(value, key))) reject(-32602, 'INVALID_PARAMS')
  return value
}
async function write(output, chunk, signal) {
  if (signal?.aborted) throw new Error('OUTPUT_TIMEOUT')
  if (output.destroyed || output.writableEnded) throw new Error('OUTPUT_CLOSED')
  if (output.write(chunk)) return
  await new Promise((resolve, rejectWrite) => {
    const cleanup = () => { output.off('drain', drain); output.off('error', failed); output.off('close', closed); signal?.removeEventListener('abort', abort) }
    const drain = () => { cleanup(); resolve() }, failed = () => { cleanup(); rejectWrite(new Error('OUTPUT_CLOSED')) }, closed = failed
    const abort = () => { cleanup(); output.destroy(); rejectWrite(new Error('OUTPUT_TIMEOUT')) }
    output.once('drain', drain); output.once('error', failed); output.once('close', closed)
    signal?.addEventListener('abort', abort, { once: true }); if (signal?.aborted) abort()
  })
}

/** MCP adapters only; authenticated host state constructs every NativeTools scope. */
export class McpHost {
  #sessions = new Map(); #secret = randomBytes(32); #closed = false
  constructor({ tools, resources, authenticate, protocolVersions = ['2025-03-26', '2024-11-05'], allowedOrigins = [], timeoutMs = 5000, sessionTtlMs = 900_000, pageSize = 50, maxSessions = 128, maxConcurrent = 16, maxBodyBytes = 1024 * 1024, maxResourceBytes = 64 * 1024 * 1024 } = {}) {
    if (typeof tools?.list !== 'function' || typeof tools?.call !== 'function') throw new Error('TOOLS_REQUIRED')
    if (!Array.isArray(protocolVersions) || !protocolVersions.length || protocolVersions.some(value => !['2025-03-26', '2024-11-05'].includes(value))) throw new Error('PROTOCOL_VERSION_NOT_READY')
    for (const value of [timeoutMs, sessionTtlMs, pageSize, maxSessions, maxConcurrent, maxBodyBytes, maxResourceBytes]) if (!Number.isSafeInteger(value) || value < 1) throw new Error('INVALID_LIMIT')
    for (const value of allowedOrigins) { const url = new URL(value); if (url.origin !== value || !['http:', 'https:'].includes(url.protocol)) throw new Error('INVALID_ORIGIN') }
    Object.assign(this, { tools, resources, authenticate, protocolVersions: [...protocolVersions], allowedOrigins: new Set(allowedOrigins), timeoutMs, sessionTtlMs, pageSize, maxSessions, maxConcurrent, maxBodyBytes, maxResourceBytes })
  }
  #session({ principal, scope }) {
    if (this.#closed) reject(-32000, 'HOST_CLOSED')
    if (typeof principal !== 'string' || !principal || principal.length > 256) reject(-32001, 'UNAUTHORIZED')
    this.tools.list(scope) // validates the trusted scope, never supplied by JSON-RPC.
    for (const session of this.#sessions.values()) if (Date.now() - session.touched >= this.sessionTtlMs) this.#drop(session)
    if (this.#sessions.size >= this.maxSessions) reject(-32000, 'SESSION_LIMIT')
    const session = { id: randomBytes(32).toString('hex'), principal, scope: structuredClone(scope), scopeHash: fingerprint(scope), touched: Date.now(), phase: 'new', version: null, active: new Map(), notifications: [], listeners: new Set(), toolsHash: null, resourcesHash: null }
    this.#sessions.set(session.id, session); return session
  }
  #drop(session) {
    this.#sessions.delete(session.id)
    for (const active of session.active.values()) active.controller.abort()
    for (const listener of session.listeners) listener.end()
    session.listeners.clear()
  }
  #notify(session, method) {
    const message = { jsonrpc: '2.0', method }
    if (session.sendNotification) { session.sendNotification(message); return }
    if (session.listeners.size) for (const listener of session.listeners) {
      if (!listener.write(`event: message\ndata: ${JSON.stringify(message)}\n\n`)) { listener.end(); session.listeners.delete(listener) }
    }
    else { session.notifications.push(message); if (session.notifications.length > 32) this.#drop(session) }
  }
  async refresh() {
    for (const session of this.#sessions.values()) if (session.phase === 'ready') {
      const toolsHash = fingerprint(this.tools.list(session.scope))
      if (session.toolsHash !== null && toolsHash !== session.toolsHash) this.#notify(session, 'notifications/tools/list_changed')
      session.toolsHash = toolsHash
      if (this.resources) {
        const resourcesHash = fingerprint(await this.resources.list({ scope: session.scope }))
        if (session.resourcesHash !== null && resourcesHash !== session.resourcesHash) this.#notify(session, 'notifications/resources/list_changed')
        session.resourcesHash = resourcesHash
      }
    }
  }
  #page(rows, cursor, category) {
    const hash = fingerprint(rows), binding = fingerprint(category)
    let offset = 0
    if (cursor !== undefined) {
      if (typeof cursor !== 'string' || cursor.length > 512) reject(-32602, 'INVALID_CURSOR')
      const [body, signature, extra] = cursor.split('.')
      const expected = createHmac('sha256', this.#secret).update(body ?? '').digest('base64url')
      if (extra !== undefined || typeof signature !== 'string' || signature.length !== expected.length || !timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) reject(-32602, 'INVALID_CURSOR')
      let decoded; try { decoded = JSON.parse(Buffer.from(body, 'base64url').toString()) } catch { reject(-32602, 'INVALID_CURSOR') }
      if (decoded.hash !== hash || decoded.binding !== binding || !Number.isSafeInteger(decoded.offset) || decoded.offset < 0 || decoded.offset > rows.length) reject(-32602, 'STALE_CURSOR')
      offset = decoded.offset
    }
    const nextOffset = offset + this.pageSize
    if (nextOffset >= rows.length) return { rows: rows.slice(offset, nextOffset) }
    const body = Buffer.from(JSON.stringify({ hash, binding, offset: nextOffset })).toString('base64url')
    return { rows: rows.slice(offset, nextOffset), nextCursor: `${body}.${createHmac('sha256', this.#secret).update(body).digest('base64url')}` }
  }
  async #method(session, message, signal) {
    const params = message.params ?? {}
    if (message.method === 'initialize') {
      if (session.phase !== 'new') reject(-32600, 'ALREADY_INITIALIZED')
      exact(params, ['protocolVersion', 'capabilities', 'clientInfo'], ['protocolVersion', 'capabilities', 'clientInfo'])
      if (typeof params.protocolVersion !== 'string' || !params.capabilities || typeof params.capabilities !== 'object' || Array.isArray(params.capabilities)) reject(-32602, 'INVALID_INITIALIZE')
      exact(params.clientInfo, ['name', 'version'], ['name', 'version'])
      if (typeof params.clientInfo.name !== 'string' || typeof params.clientInfo.version !== 'string') reject(-32602, 'INVALID_INITIALIZE')
      session.version = this.protocolVersions.includes(params.protocolVersion) ? params.protocolVersion : this.protocolVersions[0]
      session.phase = 'initializing'
      return { protocolVersion: session.version, capabilities: { tools: { listChanged: true }, ...(this.resources ? { resources: { subscribe: false, listChanged: true } } : {}) }, serverInfo: { name: 'OFM Native MCP', version: '1.0.0' }, instructions: 'Tools use the authenticated OFM package and account scope.' }
    }
    if (message.method === 'notifications/initialized') {
      exact(params, [])
      if (own(message, 'id') || session.phase !== 'initializing') reject(-32600, 'INITIALIZATION_REQUIRED')
      session.phase = 'ready'; session.toolsHash = fingerprint(this.tools.list(session.scope)); return
    }
    if (message.method === 'notifications/cancelled') {
      exact(params, ['requestId', 'reason'], ['requestId'])
      if (!validId(params.requestId) || (params.reason !== undefined && typeof params.reason !== 'string')) reject(-32602, 'INVALID_PARAMS')
      session.active.get(keyOf(params.requestId))?.controller.abort(); return
    }
    if (session.phase !== 'ready') reject(-32002, 'INITIALIZATION_REQUIRED')
    if (message.method === 'ping') { exact(params, []); return {} }
    if (message.method === 'tools/list') {
      exact(params, ['cursor'])
      await this.refresh()
      const rows = this.tools.list(session.scope), page = this.#page(rows, params.cursor, `${session.id}/tools`)
      return { tools: page.rows.map(row => ({ name: row.name, description: row.descriptor.description, inputSchema: row.descriptor.inputSchema, annotations: { idempotentHint: row.descriptor.idempotent }, _meta: { packageId: row.packageId, version: row.version } })), ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}) }
    }
    if (message.method === 'tools/call') {
      exact(params, ['name', 'arguments', '_meta'], ['name'])
      if (typeof params.name !== 'string') reject(-32602, 'INVALID_PARAMS')
      const result = await this.tools.call({ name: params.name, input: params.arguments ?? {}, scope: session.scope, signal, timeoutMs: this.timeoutMs, context: { sessionId: session.id, toolId: randomUUID() } })
      return result.isError ? { content: [{ type: 'text', text: JSON.stringify(result.error) }], isError: true, _meta: { code: result.error.code } }
        : { content: [{ type: 'text', text: JSON.stringify(result.result) }], isError: false }
    }
    if (message.method === 'resources/list' && this.resources) {
      exact(params, ['cursor'])
      const rows = await this.resources.list({ scope: session.scope }), page = this.#page(rows, params.cursor, `${session.id}/resources`)
      session.resourcesHash = fingerprint(rows)
      return { resources: page.rows.map(resource => ({ uri: `ofm-resource://${resource.id}`, name: resource.id, mimeType: resource.mimeType, size: resource.byteLength, _meta: { sha256: resource.sha256, expiresAt: resource.expiresAt } })), ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}) }
    }
    if (message.method === 'resources/read' && this.resources) {
      exact(params, ['uri'], ['uri'])
      if (typeof params.uri !== 'string' || !/^ofm-resource:\/\/[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(params.uri)) reject(-32602, 'INVALID_RESOURCE_URI')
      let response
      try { response = await this.resources.read(params.uri.slice('ofm-resource://'.length), { scope: session.scope, signal, timeoutMs: this.timeoutMs }) }
      catch { reject(-32004, 'RESOURCE_UNAVAILABLE') }
      if (response.resource.byteLength > this.maxResourceBytes) { await response.cancel(); reject(-32004, 'RESOURCE_TOO_LARGE') }
      return { binaryResource: true, response, uri: params.uri }
    }
    reject(-32601, 'METHOD_NOT_FOUND')
  }
  async #dispatch(session, message) {
    let id
    try {
      if (!message || typeof message !== 'object' || Array.isArray(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string' || message.method.length > 128 || Object.keys(message).some(key => !['jsonrpc', 'id', 'method', 'params'].includes(key)) || (own(message, 'id') && !validId(message.id))) reject(-32600, 'INVALID_REQUEST')
      id = message.id
      if (this.#closed || !this.#sessions.has(session.id)) reject(-32000, 'HOST_CLOSED')
      if (!own(message, 'id')) {
        if (message.method.startsWith('notifications/')) await this.#method(session, message)
        return null
      }
      if (message.method.startsWith('notifications/')) reject(-32600, 'NOTIFICATION_ID_DENIED')
      const key = keyOf(id)
      if (session.active.has(key)) reject(-32600, 'DUPLICATE_REQUEST_ID')
      if (session.active.size >= this.maxConcurrent) reject(-32000, 'REQUEST_LIMIT')
      const scope = deadline(undefined, this.timeoutMs); session.active.set(key, scope)
      let streaming = false
      try {
        const result = await waitFor(this.#method(session, message, scope.signal), scope.signal)
        if (result?.binaryResource) { streaming = true; return { jsonrpc: '2.0', id, ...result, signal: scope.signal, cleanup() { scope.close(); session.active.delete(key) } } }
        return { jsonrpc: '2.0', id, result }
      } catch (error) {
        if (scope.signal.aborted) reject(-32001, scope.signal.reason?.code === 'TIMEOUT' ? 'TIMEOUT' : 'CANCELLED')
        throw error
      } finally { if (!streaming) { scope.close(); session.active.delete(key) } }
    } catch (error) { return message && !own(message, 'id') && error instanceof McpError && error.code !== -32600 ? null : rpcError(id, error) }
  }
  async #send(output, result, newline = '') {
    if (!result.binaryResource) {
      const scope = deadline(undefined, this.timeoutMs)
      try { await write(output, JSON.stringify(result) + newline, scope.signal) } finally { scope.close() }
      return
    }
    const { response, uri, id } = result
    try {
      await write(output, `{"jsonrpc":"2.0","id":${JSON.stringify(id)},"result":{"contents":[{"uri":${JSON.stringify(uri)},"mimeType":${JSON.stringify(response.resource.mimeType)},"blob":"`, result.signal)
      let held = Buffer.alloc(0), size = 0
      for await (const chunk of response.body) {
        size += chunk.byteLength; if (size > this.maxResourceBytes) throw new Error('RESOURCE_TOO_LARGE')
        const bytes = held.length ? Buffer.concat([held, chunk]) : chunk, end = bytes.length - bytes.length % 3
        if (end) await write(output, bytes.subarray(0, end).toString('base64'), result.signal)
        held = bytes.subarray(end)
      }
      if (held.length) await write(output, held.toString('base64'), result.signal)
      await write(output, '"}]}}' + newline, result.signal)
    } finally { await response.cancel(); result.cleanup() }
  }
  async #identity(req) {
    if (typeof this.authenticate !== 'function') reject(-32001, 'UNAUTHORIZED')
    const scope = deadline(undefined, this.timeoutMs)
    try {
      const identity = await waitFor(this.authenticate(req), scope.signal)
      if (!identity || typeof identity.principal !== 'string' || !identity.scope) reject(-32001, 'UNAUTHORIZED')
      return identity
    } catch { reject(-32001, 'UNAUTHORIZED') } finally { scope.close() }
  }
  async handle(req, res) {
    let session, created = false
    try {
      if (this.#closed) { res.writeHead(503); res.end(); return }
      if (req.headers.origin !== undefined && (typeof req.headers.origin !== 'string' || !this.allowedOrigins.has(req.headers.origin))) { res.writeHead(403); res.end(); return }
      const identity = await this.#identity(req)
      const sessionId = req.headers['mcp-session-id']
      if (sessionId !== undefined) {
        session = this.#sessions.get(sessionId)
        if (!session || session.principal !== identity.principal || session.scopeHash !== fingerprint(identity.scope) || Date.now() - session.touched >= this.sessionTtlMs) { res.writeHead(404); res.end(); return }
        if (req.headers['mcp-protocol-version'] !== session.version) { res.writeHead(400); res.end(); return }
        session.touched = Date.now()
      }
      if (req.method === 'DELETE') {
        if (!session) { res.writeHead(404); res.end(); return }
        this.#drop(session); res.writeHead(200); res.end(); return
      }
      if (req.method === 'GET') {
        if (!session || session.phase !== 'ready') { res.writeHead(400); res.end(); return }
        if (!String(req.headers.accept ?? '').includes('text/event-stream')) { res.writeHead(406); res.end(); return }
        if (session.listeners.size >= 2) { res.writeHead(429); res.end(); return }
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' }); res.write(': connected\n\n')
        for (const notification of session.notifications.splice(0)) res.write(`event: message\ndata: ${JSON.stringify(notification)}\n\n`)
        session.listeners.add(res)
        const timer = setInterval(() => { if (Date.now() - session.touched >= this.sessionTtlMs) { this.#drop(session); return }; res.write(': keepalive\n\n') }, Math.min(15_000, this.sessionTtlMs)); timer.unref?.()
        res.once('close', () => { clearInterval(timer); session.listeners.delete(res) }); return
      }
      if (req.method !== 'POST') { res.writeHead(405, { allow: 'GET, POST, DELETE' }); res.end(); return }
      if (!/^application\/json(?:\s*;|$)/i.test(String(req.headers['content-type'] ?? ''))) { res.writeHead(415); res.end(); return }
      const accepted = String(req.headers.accept ?? '')
      if (!accepted.includes('application/json') || !accepted.includes('text/event-stream')) { res.writeHead(406); res.end(); return }
      const declared = req.headers['content-length']
      if (declared !== undefined && (!/^\d+$/.test(declared) || Number(declared) > this.maxBodyBytes)) { res.writeHead(413); res.end(); req.resume(); return }
      const scope = deadline(undefined, this.timeoutMs), parts = []; let size = 0, message
      const abort = () => req.destroy(); scope.signal.addEventListener('abort', abort, { once: true })
      try {
        for await (const chunk of req) { size += chunk.byteLength; if (size > this.maxBodyBytes) { res.writeHead(413); res.end(); return }; parts.push(chunk) }
        try { message = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(parts, size))) } catch { res.writeHead(400, { 'content-type': 'application/json' }); res.end(JSON.stringify(rpcError(null, new McpError(-32700, 'PARSE_ERROR')))); return }
      } finally { scope.close(); scope.signal.removeEventListener('abort', abort) }
      if (!session) {
        if (message?.method !== 'initialize' || !own(message, 'id')) { res.writeHead(400); res.end(JSON.stringify(rpcError(message?.id, new McpError(-32002, 'INITIALIZATION_REQUIRED')))); return }
        session = this.#session(identity); created = true
      }
      const disconnected = () => session.active.get(keyOf(message?.id))?.controller.abort()
      res.once('close', disconnected)
      const result = await this.#dispatch(session, message)
      if (created && session.phase === 'new') this.#drop(session)
      if (result === null) { res.writeHead(202); res.end(); return }
      res.writeHead(200, { 'content-type': 'application/json', ...(created && session.phase !== 'new' ? { 'mcp-session-id': session.id } : {}) })
      const cancel = () => result.response?.cancel(); res.once('close', cancel)
      try { await this.#send(res, result); res.end() } finally { res.off('close', cancel); res.off('close', disconnected) }
    } catch (error) {
      if (res.headersSent) res.destroy()
      else { res.writeHead(error instanceof McpError && error.reason === 'UNAUTHORIZED' ? 401 : 400, { 'content-type': 'application/json' }); res.end(JSON.stringify(rpcError(null, error))) }
    }
  }
  async serveStdio({ input = process.stdin, output = process.stdout, scope, principal = 'stdio' } = {}) {
    const session = this.#session({ principal, scope }), pending = new Set()
    let held = Buffer.alloc(0), chain = Promise.resolve()
    const send = result => { if (result !== null) { chain = chain.then(() => this.#send(output, result, '\n')); chain.catch(() => this.#drop(session)) }; return chain }
    session.sendNotification = message => { void send(message) }
    const processLine = async bytes => {
      let message
      try { message = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) } catch { await send(rpcError(null, new McpError(-32700, 'PARSE_ERROR'))); return }
      await send(await this.#dispatch(session, message))
    }
    try {
      for await (const chunk of input) {
        held = Buffer.concat([held, Buffer.from(chunk)])
        for (;;) {
          const end = held.indexOf(10)
          if (end === -1) break
          const line = held.subarray(0, end); held = held.subarray(end + 1)
          if (line.length > this.maxBodyBytes) { await send(rpcError(null, new McpError(-32600, 'MESSAGE_TOO_LARGE'))); continue }
          if (!line.length) continue
          let method; try { method = JSON.parse(line).method } catch {}
          if (method === 'initialize' || method === 'notifications/initialized') await processLine(line)
          else {
            if (pending.size >= this.maxConcurrent * 2) { let id; try { id = JSON.parse(line).id } catch {}; await send(rpcError(id, new McpError(-32000, 'REQUEST_LIMIT'))); continue }
            const task = processLine(line); pending.add(task); task.finally(() => pending.delete(task)).catch(() => {})
          }
        }
        if (held.length > this.maxBodyBytes) { await send(rpcError(null, new McpError(-32600, 'MESSAGE_TOO_LARGE'))); input.destroy(); break }
      }
      if (held.length) await send(rpcError(null, new McpError(-32700, 'INCOMPLETE_MESSAGE')))
    } finally { this.#drop(session); await Promise.allSettled([...pending]); await chain.catch(() => {}) }
  }
  stats() { return { sessions: this.#sessions.size, active: [...this.#sessions.values()].reduce((sum, session) => sum + session.active.size, 0) } }
  async close() { this.#closed = true; for (const session of this.#sessions.values()) this.#drop(session) }
}
export const createMcpHost = options => new McpHost(options)
