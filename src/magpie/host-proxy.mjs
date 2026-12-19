import { discardResponseBody } from '../response-body.js'
import { inspect } from 'node:util'

const METHODS = Object.freeze(['workbench.summary', 'workbench.models.list', 'workbench.usage.read'])
const PERIODS = new Set(['today', 'week', 'month', 'all'])
const SAFE_TEXT = /^[^\u0000-\u001f\u007f]{0,256}$/u
const SECRET_TEXT = /(?:token|secret|password|cookie|authorization|api[-_]?key|credential|session)/i
const fail = code => { throw new WorkbenchProxyError(code) }

export class WorkbenchProxyError extends Error {
  constructor(code) { super(code); this.name = 'WorkbenchProxyError'; this.code = code }
  toJSON() { return { code: this.code, message: this.code } }
}

const bounded = (value, fallback, maximum, code) => {
  value ??= fallback
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) fail(code)
  return value
}
const integer = (value, maximum, code) => {
  if (!Number.isSafeInteger(value) || value < 0 || value > maximum) fail(code)
  return value
}
const publicError = error => error instanceof WorkbenchProxyError ? error : new WorkbenchProxyError(
  error?.code === 'MAGPIE_LAUNCHER_NOT_READY' ? 'MAGPIE_PROXY_NOT_READY' : 'MAGPIE_PROXY_FAILED')
const own = (value, key) => value !== null && typeof value === 'object' && Object.hasOwn(value, key)

function validateConnection(connection) {
  if (!connection || typeof connection !== 'object' || typeof connection.origin !== 'string' || typeof connection.headersFor !== 'function') fail('MAGPIE_PROXY_CONNECTION_REQUIRED')
  let origin
  try { origin = new URL(connection.origin) } catch { fail('MAGPIE_PROXY_CONNECTION_INVALID') }
  if (origin.protocol !== 'http:' || origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash || origin.hostname !== '127.0.0.1' || origin.port === '') fail('MAGPIE_PROXY_CONNECTION_INVALID')
  return origin.origin
}

function checkPrivateText(value, code = 'MAGPIE_PROXY_RESPONSE_INVALID') {
  if (typeof value !== 'string' || !SAFE_TEXT.test(value) || SECRET_TEXT.test(value) || /(?:[A-Za-z]:\\|\\\\|\/Users\/|\/home\/|\/tmp\/|\/var\/)/.test(value)) fail(code)
  return value
}
function numberField(value, { integer: whole = true, maximum = 2 ** 53 - 1, optional = false } = {}) {
  if (value === undefined && optional) return 0
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > maximum || whole && !Number.isSafeInteger(value)) fail('MAGPIE_PROXY_RESPONSE_INVALID')
  return value
}
function objectBody(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('MAGPIE_PROXY_RESPONSE_INVALID')
  return value
}

function projectSummary(body) {
  body = objectBody(body)
  if (typeof body.version !== 'string' || !/^v?\d+\.\d+\.\d+$/.test(body.version)) fail('MAGPIE_PROXY_RESPONSE_INVALID')
  if (body.noAutoUpdate !== true || body.noAutoDownload !== true || ![undefined, false].includes(body.autoRestart) || !(body.noAccountDiscovery === undefined || typeof body.noAccountDiscovery === 'boolean') || ![undefined, false].includes(body.lan)) fail('MAGPIE_PROXY_POLICY_DRIFT')
  return Object.freeze({ version: body.version, safeguards: Object.freeze({ noAutoUpdate: true, noAutoDownload: true, autoRestart: false, noAccountDiscovery: body.noAccountDiscovery === true, lan: false }) })
}

function projectModels(body, offset, pageSize) {
  if (!Array.isArray(body) || body.length > 10000) fail('MAGPIE_PROXY_RESPONSE_INVALID')
  const models = body.map(row => {
    objectBody(row)
    if (typeof row.id !== 'string' || row.id.length < 1 || row.id.length > 256) fail('MAGPIE_PROXY_RESPONSE_INVALID')
    const result = { id: checkPrivateText(row.id) }
    for (const key of ['name', 'context', 'output', 'images']) {
      if (!own(row, key) || row[key] === undefined) continue
      if (key === 'name') result.name = checkPrivateText(row.name)
      else if (key === 'context' || key === 'output') result[key] = numberField(row[key], { maximum: 10 ** 9 })
      else if (typeof row.images !== 'boolean') fail('MAGPIE_PROXY_RESPONSE_INVALID')
      else result.images = row.images
    }
    return result
  })
  const page = models.slice(offset, offset + pageSize)
  return Object.freeze({ offset, pageSize, total: models.length, models: Object.freeze(page.map(model => Object.freeze(model))), ...(offset + page.length < models.length ? { nextOffset: offset + page.length } : {}) })
}

function projectUsage(body, period) {
  body = objectBody(body)
  const totals = {
    calls: numberField(body.calls),
    errors: numberField(body.errors),
    retried: numberField(body.retried, { optional: true }),
    canceled: numberField(body.canceled, { optional: true }),
    input: numberField(body.input),
    output: numberField(body.output),
    cacheRead: numberField(body.cache_read, { optional: true }),
    cacheWrite: numberField(body.cache_write, { optional: true }),
    reasoning: numberField(body.reasoning),
    cost: numberField(body.cost, { integer: false }),
    unpriced: numberField(body.unpriced),
  }
  return Object.freeze({ period, totals: Object.freeze(totals) })
}

function jsonHeaders(connection, target, originPort) {
  let privateHeaders
  try { privateHeaders = connection.headersFor({ method: 'GET', path: target }) } catch { fail('MAGPIE_PROXY_NOT_READY') }
  if (!privateHeaders || typeof privateHeaders.cookie !== 'string' || !/^magpie_web_([1-9]\d{0,4})=[a-f0-9]{64}$/.test(privateHeaders.cookie)) fail('MAGPIE_PROXY_NOT_READY')
  const cookiePort = Number(privateHeaders.cookie.slice('magpie_web_'.length).split('=', 1)[0])
  if (cookiePort > 65535 || cookiePort !== Number(originPort)) fail('MAGPIE_PROXY_NOT_READY')
  return { cookie: privateHeaders.cookie, accept: 'application/json', 'accept-encoding': 'identity' }
}

async function readJson(response, maxResponseBytes, signal) {
  if (!response || response.status < 200 || response.status >= 300) fail(response?.status === 404 ? 'MAGPIE_PROXY_UPSTREAM_NOT_FOUND' : 'MAGPIE_PROXY_UPSTREAM_STATUS')
  for (const name of ['set-cookie', 'location']) if (response.headers.has(name)) fail('MAGPIE_PROXY_PRIVATE_HEADER')
  const contentType = response.headers.get('content-type')
  if (typeof contentType !== 'string' || contentType.split(';', 1)[0].trim().toLowerCase() !== 'application/json') fail('MAGPIE_PROXY_RESPONSE_INVALID')
  const declared = response.headers.get('content-length')
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > maxResponseBytes)) fail('MAGPIE_PROXY_RESPONSE_TOO_LARGE')
  if (!response.body) fail('MAGPIE_PROXY_RESPONSE_INVALID')
  const chunks = []; let size = 0
  try {
    for await (const chunk of response.body) {
      if (signal.aborted) fail('MAGPIE_PROXY_CANCELLED')
      size += chunk.byteLength
      if (size > maxResponseBytes) fail('MAGPIE_PROXY_RESPONSE_TOO_LARGE')
      chunks.push(chunk)
    }
  } catch (error) { if (error instanceof WorkbenchProxyError) throw error; fail(signal.aborted ? 'MAGPIE_PROXY_CANCELLED' : 'MAGPIE_PROXY_FAILED') }
  let text
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)) } catch { fail('MAGPIE_PROXY_RESPONSE_INVALID') }
  try { return JSON.parse(text) } catch { fail('MAGPIE_PROXY_RESPONSE_INVALID') }
}

/** Trusted host-only, finite projection over an already-running launcher connection. */
export function createWorkbenchProxy(options = {}) {
  const connection = options.connection
  if (connection === undefined || connection === null) return createDisabledProxy()
  const origin = validateConnection(connection), originPort = new URL(origin).port, timeoutMs = bounded(options.timeoutMs, 5000, 30000, 'MAGPIE_PROXY_INVALID'), maxResponseBytes = bounded(options.maxResponseBytes, 1024 * 1024, 4 * 1024 * 1024, 'MAGPIE_PROXY_INVALID'), maxPending = bounded(options.maxPending, 4, 16, 'MAGPIE_PROXY_INVALID')
  const pending = new Set(); let closed = false, closing
  const status = () => ({ state: closed ? 'closed' : 'ready', active: pending.size, methods: [...METHODS] })
  const request = async (target, signal) => {
    if (closed) fail('MAGPIE_PROXY_CLOSED')
    const controller = new AbortController(), abort = () => controller.abort()
    signal?.addEventListener('abort', abort, { once: true }); const timer = setTimeout(() => controller.abort(), timeoutMs); timer.unref()
    const operation = { controller, promise: null }; pending.add(operation)
    operation.promise = (async () => {
      let response
      try {
        if (signal?.aborted) fail('MAGPIE_PROXY_CANCELLED')
        response = await fetch(origin + target, { method: 'GET', headers: jsonHeaders(connection, target, originPort), redirect: 'manual', signal: controller.signal })
        return await readJson(response, maxResponseBytes, controller.signal)
      } catch (error) {
        if (controller.signal.aborted) fail(operation.reason ?? (signal?.aborted ? 'MAGPIE_PROXY_CANCELLED' : 'MAGPIE_PROXY_TIMEOUT'))
        if (error instanceof WorkbenchProxyError) throw error
        throw publicError(error)
      } finally {
        clearTimeout(timer)
        signal?.removeEventListener('abort', abort)
        discardResponseBody(response)
        pending.delete(operation)
      }
    })()
    return operation.promise
  }
  const dispatch = async (input = {}, { signal } = {}) => {
    if (closed) fail('MAGPIE_PROXY_CLOSED')
    if (!input || typeof input !== 'object' || Array.isArray(input) || typeof input.method !== 'string' || !METHODS.includes(input.method) || Object.keys(input).some(key => !['method', 'params'].includes(key))) fail('MAGPIE_PROXY_METHOD_DENIED')
    if (pending.size >= maxPending) fail('MAGPIE_PROXY_BUSY')
    const params = input.params ?? {}
    if (!params || typeof params !== 'object' || Array.isArray(params)) fail('MAGPIE_PROXY_INVALID_PARAMS')
    if (input.method === 'workbench.summary') {
      if (Object.keys(params).length) fail('MAGPIE_PROXY_INVALID_PARAMS')
      return projectSummary(await request('/api/settings', signal))
    }
    if (input.method === 'workbench.models.list') {
      if (Object.keys(params).some(key => !['offset', 'pageSize'].includes(key))) fail('MAGPIE_PROXY_INVALID_PARAMS')
      const offset = integer(params.offset ?? 0, 10000, 'MAGPIE_PROXY_INVALID_PARAMS'), pageSize = bounded(params.pageSize, 100, 200, 'MAGPIE_PROXY_INVALID_PARAMS')
      return projectModels(await request('/api/catalog/models', signal), offset, pageSize)
    }
    if (Object.keys(params).some(key => key !== 'period') || typeof params.period !== 'string' || !PERIODS.has(params.period)) fail('MAGPIE_PROXY_INVALID_PARAMS')
    return projectUsage(await request(`/api/usage?period=${params.period}`, signal), params.period)
  }
  const proxy = { dispatch, status, async close() {
    if (closing) return closing
    closed = true
    closing = (async () => { for (const operation of pending) { operation.reason = 'MAGPIE_PROXY_CLOSED'; operation.controller.abort() }; await Promise.allSettled([...pending].map(operation => operation.promise)) })()
    return closing
  }, toJSON: status, [inspect.custom]: status }
  return proxy
}

function createDisabledProxy() {
  const status = () => ({ state: 'disabled', active: 0, methods: [...METHODS] })
  return { dispatch: async () => fail('MAGPIE_PROXY_NOT_ENABLED'), status, close: async () => {}, toJSON: status, [inspect.custom]: status }
}
