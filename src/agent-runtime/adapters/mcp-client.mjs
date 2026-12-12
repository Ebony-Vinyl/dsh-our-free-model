import { randomUUID, exact, json, limit, deadline, wait, abortCheck, fail, safe, responseJson } from './common.mjs'

const VERSIONS = ['2025-03-26', '2024-11-05']
const sessionId = value => typeof value === 'string' && /^[A-Za-z0-9._:-]{1,256}$/.test(value)
function endpointView(value) {
  let url
  try { url = new URL(value) } catch { fail('CLIENT_ENDPOINT_INVALID') }
  if (url.username || url.password || url.hash || url.search || !['https:', 'http:'].includes(url.protocol) || (url.protocol === 'http:' && !['127.0.0.1', '[::1]'].includes(url.hostname))) fail('CLIENT_ENDPOINT_INVALID')
  return url.href
}
export function createMcpClient(options) { return new McpClient(options) }
class McpClient {
  #endpoint; #headers; #fetch; #versions; #version = null; #session = null; #phase = 'new'; #closed = false; #connecting; #closing; #active = new Map(); #lifetime = new AbortController(); #timeout; #maxResponse; #maxPages; #maxItems; #maxResource; #maxConcurrent
  constructor({ endpoint, headers = {}, request = fetch, protocolVersions = VERSIONS, timeoutMs = 10000, maxResponseBytes = 8 * 1024 * 1024, maxResourceBytes = 4 * 1024 * 1024, maxPages = 32, maxItems = 4096, maxConcurrent = 16 } = {}) {
    this.#endpoint = endpointView(endpoint)
    if (typeof request !== 'function' || !Array.isArray(protocolVersions) || !protocolVersions.length || new Set(protocolVersions).size !== protocolVersions.length || protocolVersions.some(value => !VERSIONS.includes(value))) fail('CLIENT_INVALID_INPUT')
    exact(headers, Object.keys(headers)); const prepared = new Headers()
    for (const [name, value] of Object.entries(headers)) {
      if (typeof value !== 'string' || ['host', 'content-length', 'mcp-session-id', 'mcp-protocol-version', 'content-type', 'accept'].includes(name.toLowerCase())) fail('CLIENT_HEADERS_INVALID')
      try { prepared.set(name, value) } catch { fail('CLIENT_HEADERS_INVALID') }
    }
    this.#headers = prepared; this.#fetch = request; this.#versions = [...protocolVersions]
    this.#timeout = limit(timeoutMs, 10000); this.#maxResponse = limit(maxResponseBytes, 8 * 1024 * 1024, 128 * 1024 * 1024); this.#maxResource = limit(maxResourceBytes, 4 * 1024 * 1024, 64 * 1024 * 1024)
    this.#maxPages = limit(maxPages, 32, 256); this.#maxItems = limit(maxItems, 4096, 65536); this.#maxConcurrent = limit(maxConcurrent, 16, 64)
  }
  status() { return { phase: this.#phase, connected: this.#phase === 'ready' && !this.#closed, protocolVersion: this.#version, active: this.#active.size, remoteCleanupRequired: this.#closed && !!this.#session, transport: 'streamable-http-json', notifications: 'NOT_IMPLEMENTED', observability: { source: 'mcp-protocol', nativeToolLifecycle: false, scope: 'Authenticated server constructs authority; client capabilities do not grant permissions.' } } }
  #assert() { if (this.#closed) fail('CLIENT_CLOSED') }
  async #http(method, message, { signal, timeoutMs = this.#timeout, initializing = false } = {}) {
    const bound = deadline(signal, timeoutMs), headers = new Headers(this.#headers)
    headers.set('accept', 'application/json, text/event-stream')
    if (message !== undefined) headers.set('content-type', 'application/json')
    if (!initializing && this.#session) { headers.set('mcp-session-id', this.#session); headers.set('mcp-protocol-version', this.#version) }
    try {
      const response = await wait(this.#fetch(this.#endpoint, { method, headers, body: message === undefined ? undefined : JSON.stringify(message), redirect: 'error', credentials: 'omit', signal: bound.signal }), bound.signal)
      if (response.status >= 300 && response.status < 400) { Promise.resolve(response.body?.cancel()).catch(() => {}); fail('CLIENT_REDIRECT_DENIED') }
      const session = response.headers.get('mcp-session-id')
      if (!initializing && session && session !== this.#session) fail('CLIENT_MCP_SESSION_MISMATCH')
      if (!response.ok) { Promise.resolve(response.body?.cancel()).catch(() => {}); if (!this.#closed && [401, 403, 404, 410].includes(response.status)) this.#phase = 'stale'; fail('CLIENT_MCP_HTTP_FAILED') }
      if (message === undefined || !Object.hasOwn(message, 'id')) { Promise.resolve(response.body?.cancel()).catch(() => {}); return { response, value: null } }
      const value = await responseJson(response, { signal: bound.signal, maxBytes: this.#maxResponse })
      exact(value, ['jsonrpc', 'id', 'result', 'error'], this.#maxResponse)
      if (value.jsonrpc !== '2.0' || value.id !== message.id || (Object.hasOwn(value, 'result') === Object.hasOwn(value, 'error'))) fail('CLIENT_MCP_RESPONSE_INVALID')
      if (value.error) fail('CLIENT_MCP_REMOTE_ERROR')
      return { response, value: value.result }
    } catch (error) { if (bound.signal.aborted) fail('CLIENT_CANCELLED'); throw safe(error, 'CLIENT_MCP_TRANSPORT_FAILED') }
    finally { bound.close() }
  }
  async connect({ signal } = {}) {
    this.#assert()
    if (this.#phase === 'ready') return this.status()
    if (this.#connecting) return this.#connecting
    if (this.#phase !== 'new') fail('CLIENT_MCP_RECONNECT_REQUIRED')
    this.#phase = 'connecting'
    this.#connecting = (async () => {
      try {
        const combined = signal ? AbortSignal.any([signal, this.#lifetime.signal]) : this.#lifetime.signal
        const result = await this.#http('POST', { jsonrpc: '2.0', id: randomUUID(), method: 'initialize', params: { protocolVersion: this.#versions[0], capabilities: {}, clientInfo: { name: 'OFM native client adapter', version: '1.0.0' } } }, { signal: combined, initializing: true })
        const version = result.value?.protocolVersion, session = result.response.headers.get('mcp-session-id')
        if (!this.#versions.includes(version) || !sessionId(session) || !result.value?.serverInfo || !result.value.capabilities) fail('CLIENT_MCP_NEGOTIATION_FAILED')
        this.#version = version; this.#session = session
        await this.#http('POST', { jsonrpc: '2.0', method: 'notifications/initialized', params: {} }, { signal: combined })
        abortCheck(combined); this.#assert(); this.#phase = 'ready'
        return this.status()
      } catch (error) { this.#phase = this.#closed ? 'closed' : 'stale'; throw safe(error) }
      finally { this.#connecting = null }
    })()
    return this.#connecting
  }
  async #cancel(id) {
    if (!this.#session || !this.#version) return
    await this.#http('POST', { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id, reason: 'Client cancelled request' } }, { timeoutMs: Math.min(this.#timeout, 2000) }).catch(() => {})
  }
  async #call(method, params, { signal, timeoutMs } = {}) {
    this.#assert(); if (this.#phase !== 'ready') fail('CLIENT_MCP_NOT_CONNECTED')
    if (this.#active.size >= this.#maxConcurrent) fail('CLIENT_REQUEST_LIMIT')
    json(params, 1024 * 1024)
    const id = randomUUID(), bound = deadline(signal, limit(timeoutMs, this.#timeout)), abort = () => { void this.#cancel(id) }
    const combined = AbortSignal.any([bound.signal, this.#lifetime.signal]); combined.addEventListener('abort', abort, { once: true })
    const pending = this.#http('POST', { jsonrpc: '2.0', id, method, params }, { signal: combined, timeoutMs: limit(timeoutMs, this.#timeout) })
    this.#active.set(id, { controller: bound.controller, pending })
    try { const result = await pending; abortCheck(combined); this.#assert(); return structuredClone(result.value) }
    finally { combined.removeEventListener('abort', abort); bound.close(); this.#active.delete(id) }
  }
  async #pages(method, field, options) {
    let cursor; const cursors = new Set(), names = new Set(), rows = []
    for (let page = 0; page < this.#maxPages; page++) {
      const result = await this.#call(method, cursor === undefined ? {} : { cursor }, options)
      exact(result, [field, 'nextCursor'], this.#maxResponse)
      if (!Array.isArray(result[field])) fail('CLIENT_MCP_RESPONSE_INVALID')
      for (const row of result[field]) {
        if (!row || typeof row !== 'object' || Array.isArray(row)) fail('CLIENT_MCP_RESPONSE_INVALID')
        json(row, this.#maxResponse); const name = field === 'tools' ? row.name : row.uri
        if (typeof name !== 'string' || !name || name.length > 1024 || names.has(name)) fail('CLIENT_MCP_AMBIGUOUS_ITEM')
        names.add(name); rows.push(row); if (rows.length > this.#maxItems) fail('CLIENT_PAGINATION_LIMIT')
      }
      if (result.nextCursor === undefined) return rows
      if (typeof result.nextCursor !== 'string' || result.nextCursor.length > 1024 || cursors.has(result.nextCursor)) fail('CLIENT_PAGINATION_INVALID')
      cursors.add(result.nextCursor); cursor = result.nextCursor
    }
    fail('CLIENT_PAGINATION_LIMIT')
  }
  listTools(input = {}, options) { exact(input, []); return this.#pages('tools/list', 'tools', options) }
  listResources(input = {}, options) { exact(input, []); return this.#pages('resources/list', 'resources', options) }
  async callTool(input, options) {
    exact(input, ['name', 'input']); if (typeof input.name !== 'string' || !input.name || input.name.length > 256) fail('CLIENT_INVALID_INPUT'); json(input.input)
    const result = await this.#call('tools/call', { name: input.name, arguments: input.input }, options)
    if (!result || !Array.isArray(result.content) || (result.isError !== undefined && typeof result.isError !== 'boolean')) fail('CLIENT_MCP_RESPONSE_INVALID')
    return result
  }
  async readResource(input, options) {
    exact(input, ['uri']); if (typeof input.uri !== 'string' || !/^ofm-resource:\/\/[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(input.uri)) fail('CLIENT_RESOURCE_URI_INVALID')
    const result = await this.#call('resources/read', input, options)
    exact(result, ['contents'], this.#maxResponse); if (!Array.isArray(result.contents) || result.contents.length !== 1) fail('CLIENT_MCP_RESPONSE_INVALID')
    const row = result.contents[0]; exact(row, ['uri', 'mimeType', 'blob', 'text'], this.#maxResponse)
    if (row.uri !== input.uri || typeof row.mimeType !== 'string' || Object.hasOwn(row, 'blob') === Object.hasOwn(row, 'text')) fail('CLIENT_MCP_RESPONSE_INVALID')
    let bytes
    if (typeof row.blob === 'string') {
      if (row.blob.length > Math.ceil(this.#maxResource / 3) * 4 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(row.blob)) fail('CLIENT_RESOURCE_LIMIT')
      bytes = Buffer.from(row.blob, 'base64'); if (bytes.toString('base64') !== row.blob) fail('CLIENT_RESOURCE_INVALID')
    } else if (typeof row.text === 'string') bytes = Buffer.from(row.text, 'utf8')
    else fail('CLIENT_RESOURCE_INVALID')
    if (bytes.length > this.#maxResource) fail('CLIENT_RESOURCE_LIMIT')
    return { uri: row.uri, mimeType: row.mimeType, bytes }
  }
  close() {
    if (this.#closing) return this.#closing
    this.#closed = true; this.#phase = 'closing'; this.#lifetime.abort()
    const active = [...this.#active.values()]
    this.#closing = (async () => {
      await this.#connecting?.catch(() => {})
      await Promise.allSettled(active.map(row => row.pending))
      let remoteClosed = !this.#session
      if (this.#session) { try { await this.#http('DELETE', undefined, { timeoutMs: Math.min(this.#timeout, 2000) }); remoteClosed = true } catch {} }
      if (remoteClosed) this.#session = null
      else this.#closing = null
      this.#phase = 'closed'
      return { closed: true, remoteClosed }
    })()
    return this.#closing
  }
}
