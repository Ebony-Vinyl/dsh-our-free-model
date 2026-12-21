import { EAC_PAUSED } from '../../src/eac-compat.js'
import { ERROR_CODES, LocalHubError, memoryBudgetDiagnostics, assertKeys, fail, privateJson, publicJson, safeErrorDetails } from './contracts.mjs'

export const API_PREFIX = '/api/management/local-hub'
const security = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' }
const messages = {
  en: { [EAC_PAUSED.code]: 'EAC model service is temporarily unavailable during an upgrade.', LH_UNAUTHORIZED: 'Sign in to the management page first', LH_FORBIDDEN: 'A privileged management session is required', LH_INVALID_INPUT: 'Invalid Local Studio request', LH_NOT_FOUND: 'Local Studio item not found', LH_CLOSED: 'Local Studio is stopping', LH_REPLAY_EXPIRED: 'Reload Local Studio before reconnecting', LH_BODY_TOO_LARGE: 'Local Studio request is too large', LH_STORAGE_UNSAFE: 'Local Studio storage failed its safety checks. Check the data directory and restart.', LH_STORAGE_FAILED: 'Local Studio storage is unavailable. Check free space and directory permissions, then restart.' },
  zh: { [EAC_PAUSED.code]: EAC_PAUSED.message, LH_UNAUTHORIZED: '请先登录管理页面', LH_FORBIDDEN: '此操作需要本地管理会话', LH_INVALID_INPUT: '本地工坊请求无效', LH_NOT_FOUND: '未找到本地工坊项目', LH_CLOSED: '本地工坊正在关闭', LH_REPLAY_EXPIRED: '请刷新本地工坊后重连', LH_BODY_TOO_LARGE: '本地工坊请求过大', LH_STORAGE_UNSAFE: '本地工坊存储未通过安全检查，请检查数据目录后重启。', LH_STORAGE_FAILED: '本地工坊存储不可用，请检查可用空间和目录权限后重启。' },
}
function json(res, status, value, lang) {
  const body = JSON.stringify(value)
  res.writeHead(status, { ...security, 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body), 'content-language': lang, 'x-ofm-lang': lang })
  res.end(body)
}
export function sendHubError(req, res, error) {
  if (res.headersSent) { res.destroy(); return }
  const lang = req.headers['x-ofm-lang'] === 'en' ? 'en' : 'zh'
  const code = ERROR_CODES.includes(error?.code) ? error.code : 'LH_OPERATION_FAILED'
  const status = error instanceof LocalHubError ? error.status : 500
  const diagnostics = error instanceof LocalHubError && code === 'LH_MEMORY_BUDGET' ? memoryBudgetDiagnostics(error.diagnostics) : null
  const details = error instanceof LocalHubError ? safeErrorDetails(error.details) : null
  const message = code === 'LH_MEMORY_BUDGET'
    ? (lang === 'en' ? 'Not enough available memory; free memory or reduce the context size' : '可用内存不足，请释放内存或减小上下文长度')
    : messages[lang][code] ?? (lang === 'en' ? 'Local Studio operation failed' : '本地工坊操作失败')
  json(res, status, { error: { code, message, ...(diagnostics ? { diagnostics } : {}), ...(details ? { details } : {}) } }, lang)
}

async function readJson(req, keys, limit, signal) {
  if (!/^application\/json(?:\s*;.*)?$/i.test(req.headers['content-type'] ?? '')) fail('LH_UNSUPPORTED_MEDIA_TYPE', 415)
  const declared = req.headers['content-length']
  if (declared !== undefined && (!/^\d+$/.test(declared) || Number(declared) > limit)) fail('LH_BODY_TOO_LARGE', 413)
  const bytes = await new Promise((resolve, reject) => {
    let size = 0, done = false
    const chunks = []
    const finish = (error, value) => {
      if (done) return
      done = true
      clearTimeout(timer)
      req.removeListener('data', data); req.removeListener('end', end); req.removeListener('error', bad)
      signal.removeEventListener('abort', abort)
      if (error) { req.resume(); reject(error) } else resolve(value)
    }
    const data = chunk => {
      size += chunk.length
      if (size > limit) finish(new LocalHubError('LH_BODY_TOO_LARGE', 413))
      else chunks.push(Buffer.from(chunk))
    }
    const end = () => finish(null, Buffer.concat(chunks, size))
    const bad = () => finish(new LocalHubError('LH_INVALID_INPUT', 400))
    const abort = () => finish(new LocalHubError('LH_CANCELLED', 400))
    const timer = setTimeout(bad, 15000)
    timer.unref?.()
    req.on('data', data); req.once('end', end); req.once('error', bad)
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort()
  })
  let value
  try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) } catch { fail('LH_INVALID_INPUT') }
  return assertKeys(value, keys)
}

function matchRoute(pattern, path) {
  const expected = pattern.split('/'), actual = path.split('/')
  if (expected.length !== actual.length) return null
  const params = Object.create(null)
  for (let index = 0; index < expected.length; index++) {
    if (expected[index].startsWith(':')) {
      let value
      try { value = decodeURIComponent(actual[index]) } catch { fail('LH_INVALID_INPUT') }
      const marketRepo = expected[index] === ':id' && /^\/market\/models\/:id(?:\/(?:files|readme))?$/.test(pattern)
      const validMarketRepo = marketRepo && /^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value) && !value.endsWith('.')
      if (!value || value.length > 160 || /[\\\u0000-\u001f]/.test(value) || value.includes('..') || (value.includes('/') && !validMarketRepo)) fail('LH_INVALID_INPUT')
      params[expected[index].slice(1)] = value
    } else if (expected[index] !== actual[index]) return null
  }
  return params
}

export function createHubApi({ ctx, registry, status, unavailable }) {
  const builtins = [
    { method: 'GET', path: '/status', handle: status },
    { method: 'GET', path: '/engines', handle: async () => ({ engines: (await status()).engines }) },
    { method: 'GET', path: '/capabilities', handle: () => ({ capabilities: registry.capabilities() }) },
    { method: 'GET', path: '/jobs', handle: () => ({ jobs: ctx.jobs.list() }) },
    { method: 'GET', path: '/jobs/:id', handle: ({ params }) => ({ job: ctx.jobs.get(params.id) }) },
    { method: 'POST', path: '/jobs/:id/cancel', bodyKeys: [], handle: ({ params }) => ({ job: ctx.jobs.cancel(params.id) }) },
  ]
  const routes = unavailable ? [] : [...builtins, ...registry.routes()]
  return async function handleRequest(req, res, { privileged = false, authenticated = false, pathname } = {}) {
    const target = new URL(req.url, 'http://127.0.0.1')
    pathname ??= target.pathname
    if (pathname !== API_PREFIX && !pathname.startsWith(API_PREFIX + '/')) return false
    const controller = new AbortController()
    const abort = () => controller.abort()
    const close = () => { if (!res.writableEnded) abort() }
    req.once('aborted', abort); res.once('close', close)
    const lang = req.headers['x-ofm-lang'] === 'en' ? 'en' : 'zh'
    try {
      if (!authenticated) fail('LH_UNAUTHORIZED', 401)
      if (!privileged) fail('LH_FORBIDDEN', 403)
      // Never reveal a private storage failure to a caller without a management session.
      if (unavailable) fail(unavailable, 503)
      if (ctx.signal.aborted) fail('LH_CLOSED', 503)
      const path = pathname.slice(API_PREFIX.length) || '/status'
      if (path === '/events' && req.method === 'GET') {
        assertKeys(Object.fromEntries(target.searchParams), ['after'])
        ctx.events.serve(req, res, { afterId: req.headers['last-event-id'] ?? target.searchParams.get('after'), headers: security })
        return true
      }
      let pathExists = false
      for (const route of routes) {
        const params = matchRoute(route.path, path)
        if (!params) continue
        pathExists = true
        if (route.method !== req.method) continue
        const body = ['GET', 'HEAD'].includes(req.method) ? null : await readJson(req, route.bodyKeys ?? [], route.maxBodyBytes ?? 64 * 1024, controller.signal)
        controller.signal.throwIfAborted()
        const value = await route.handle({ ctx, params, query: target.searchParams, body, req, res, signal: controller.signal, lang })
        if (!res.headersSent && !res.writableEnded) {
          const body = route.privateResponse === true
            ? privateJson(value ?? {}, { maxBytes: 16 * 1024 * 1024 })
            : publicJson(value ?? {})
          json(res, 200, body, lang)
        }
        return true
      }
      fail(pathExists || path === '/events' ? 'LH_METHOD_NOT_ALLOWED' : 'LH_NOT_FOUND', pathExists || path === '/events' ? 405 : 404)
    } catch (error) { sendHubError(req, res, error); return true }
    finally { req.removeListener('aborted', abort); res.removeListener('close', close) }
  }
}
