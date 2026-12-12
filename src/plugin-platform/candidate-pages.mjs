import { randomBytes, timingSafeEqual } from 'node:crypto'
import { exactObject, localId, validateJson } from '../agent-runtime/core/guards.mjs'

const fail = code => { throw Object.assign(new Error(code), { code }) }
const validPath = value => typeof value === 'string' && value.length <= 2048 && /^[A-Za-z0-9._@+-]+(?:\/[A-Za-z0-9._@+-]+)*$/.test(value) && value.split('/').every(part => !['.', '..'].includes(part))
const tokenMatches = (expected, value) => typeof value === 'string' && value.length <= 128 && Buffer.byteLength(value) === Buffer.byteLength(expected) && timingSafeEqual(Buffer.from(value), Buffer.from(expected))
const codeOf = error => /^[A-Z][A-Z0-9_]{1,100}$/.test(error?.code) ? error.code : 'PAGE_BRIDGE_FAILED'
const aborted = signal => { if (signal?.aborted) fail('PAGE_BRIDGE_CANCELLED') }
const publicFields = entry => ({ viewId: entry.viewId, token: entry.token, expiresAt: entry.expiresAt, packageId: entry.packageId, id: entry.id, kind: entry.kind, entry: entry.entry, rpcMethods: [...entry.rpcMethods], resourceTicket: entry.resourceTicket })

/** Owner-only view capabilities stay in the trusted page controller. A separate
 * random ticket grants read access only to this view's declared package assets.
 * Composition must owner-admit open/rpc/close; serveResource is its GET/HEAD-only
 * opaque-origin capability route and never accepts an owner or view token. */
export function createCandidatePagesBridge({ candidate } = {}) {
  const views = new Map(), tickets = new Map()
  let disposed = false
  const resolveCandidate = async () => {
    if (disposed) fail('PAGE_BRIDGE_CLOSED')
    const current = await candidate
    if (!current || typeof current.dispatch !== 'function') fail('NATIVE_CANDIDATE_NOT_ENABLED')
    return current
  }
  const paramsOf = entry => ({ viewId: entry.viewId, token: entry.token, ...(entry.accountRef ? { accountRef: entry.accountRef } : {}) })
  const dispatch = async (entry, method, params, options = {}) => (await resolveCandidate()).dispatch({ method, packageId: entry.packageId, ...(entry.accountRef ? { providerId: entry.accountRef.providerId } : {}), params }, options)
  const revoke = entry => {
    if (!views.delete(entry.viewId)) return
    tickets.delete(entry.resourceTicket); clearTimeout(entry.timer)
    for (const controller of entry.pending) controller.abort()
  }
  const release = async entry => {
    revoke(entry)
    // Candidate lifecycle may already be stale or closed. The local ticket is
    // revoked before attempting host cleanup, even when host cleanup refuses.
    try { const current = await candidate; await current?.dispatch({ method: 'pages.close', packageId: entry.packageId, ...(entry.accountRef ? { providerId: entry.accountRef.providerId } : {}), params: paramsOf(entry) }) } catch {}
    return { closed: true }
  }
  const view = input => {
    exactObject(input, ['viewId', 'token', 'method', 'input'], 'PAGE_BRIDGE_INVALID')
    const entry = views.get(input.viewId)
    if (!entry || !tokenMatches(entry.token, input.token)) fail('PAGE_CAPABILITY_INVALID')
    if (entry.expiresAt <= Date.now()) { void release(entry); fail('PAGE_CAPABILITY_EXPIRED') }
    return entry
  }
  const inView = async (entry, operation, { signal } = {}) => {
    aborted(signal)
    if (entry.pending.size >= 8) fail('PAGE_BRIDGE_BUSY')
    const controller = new AbortController(), abort = () => controller.abort()
    signal?.addEventListener('abort', abort, { once: true }); entry.pending.add(controller)
    try { return await operation(controller.signal) }
    finally { entry.pending.delete(controller); signal?.removeEventListener('abort', abort) }
  }
  const open = async (input, { signal } = {}) => {
    exactObject(input, ['packageId', 'id', 'kind', 'accountRef'], 'PAGE_BRIDGE_INVALID')
    if (!/^[a-z][a-z0-9-]{1,47}$/.test(input.packageId) || !localId(input.id) || !['pages', 'panels'].includes(input.kind ?? 'pages')) fail('PAGE_BRIDGE_INVALID')
    if (views.size >= 128) fail('PAGE_VIEW_LIMIT')
    aborted(signal)
    const current = await resolveCandidate(), kind = input.kind ?? 'pages'
    const scope = { packageId: input.packageId, ...(input.accountRef ? { providerId: input.accountRef.providerId } : {}) }
    const account = input.accountRef ? { accountRef: structuredClone(input.accountRef) } : {}
    const listed = await current.dispatch({ ...scope, method: 'pages.list', params: account }, { signal })
    const row = Array.isArray(listed) ? listed.find(row => row.kind === kind && row.id === input.id && row.packageId === input.packageId) : null
    if (!row || !validPath(row.descriptor?.entry) || !Array.isArray(row.descriptor?.rpcMethods) || row.descriptor.rpcMethods.length > 128 || !row.descriptor.rpcMethods.every(localId)) fail('PAGE_CONTRIBUTION_UNAVAILABLE')
    aborted(signal)
    const opened = await current.dispatch({ ...scope, method: 'pages.open', params: { id: input.id, kind, ...account } }, { signal })
    const entry = { ...opened, packageId: input.packageId, id: input.id, kind, ...account, rpcMethods: [...row.descriptor.rpcMethods], resourceTicket: randomBytes(32).toString('hex'), pending: new Set() }
    if (typeof opened?.viewId !== 'string' || typeof opened?.token !== 'string' || opened.token.length > 128 || opened.entry !== row.descriptor.entry || !Number.isSafeInteger(opened.expiresAt) || opened.expiresAt <= Date.now()) {
      if (opened?.viewId && opened?.token) await release(entry)
      fail('PAGE_BRIDGE_RESPONSE_INVALID')
    }
    if (disposed || signal?.aborted) { await release(entry); fail('PAGE_BRIDGE_CANCELLED') }
    views.set(entry.viewId, entry); tickets.set(entry.resourceTicket, entry.viewId)
    entry.timer = setTimeout(() => { void release(entry) }, entry.expiresAt - Date.now()); entry.timer.unref?.()
    return publicFields(entry)
  }
  const rpc = async (input, options = {}) => {
    const entry = view(input)
    if (!entry.rpcMethods.includes(input.method)) fail('PAGE_RPC_DENIED')
    validateJson(input.input ?? {})
    return inView(entry, signal => dispatch(entry, 'pages.rpc', { ...paramsOf(entry), method: input.method, input: input.input ?? {} }, { signal }), options)
  }
  const close = async input => {
    exactObject(input, ['viewId', 'token'], 'PAGE_BRIDGE_INVALID')
    return release(view(input))
  }
  const serveResource = async (req, res, ticket, resourcePath) => {
    const send = (status, code) => { if (!res.destroyed && !res.headersSent) { res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }); res.end(req.method === 'HEAD' ? undefined : code) } }
    if (!['GET', 'HEAD'].includes(req.method)) { send(405, 'PAGE_RESOURCE_METHOD_DENIED'); return }
    const controller = new AbortController(), abort = () => controller.abort()
    req.once('aborted', abort); res.once('close', abort)
    try {
      if (disposed || typeof ticket !== 'string' || !/^[a-f0-9]{64}$/.test(ticket) || !validPath(resourcePath)) fail('PAGE_RESOURCE_DENIED')
      const entry = views.get(tickets.get(ticket))
      if (!entry || entry.expiresAt <= Date.now()) { if (entry) void release(entry); fail('PAGE_RESOURCE_DENIED') }
      const resource = await inView(entry, signal => dispatch(entry, 'pages.resource', { ...paramsOf(entry), resourcePath }, { signal }), { signal: controller.signal })
      if (!resource || typeof resource.contentBase64 !== 'string' || resource.contentBase64.length > 6 * 1024 * 1024 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(resource.contentBase64) || typeof resource.mimeType !== 'string' || !/^[\w.+-]+\/[\w.+-]+(?:; charset=utf-8)?$/.test(resource.mimeType)) fail('PAGE_RESOURCE_INVALID')
      const bytes = Buffer.from(resource.contentBase64, 'base64')
      if (bytes.toString('base64') !== resource.contentBase64) fail('PAGE_RESOURCE_INVALID')
      const marker = `/native/pages/assets/${ticket}/`, pathname = new URL(req.url, 'http://localhost').pathname, offset = pathname.indexOf(marker)
      const mount = offset >= 0 ? pathname.slice(0, offset) : ''
      if (offset < 0 || !/^(?:\/[A-Za-z0-9_~-][A-Za-z0-9._~-]*)*$/.test(mount) || pathname !== mount + marker + resourcePath || !/^[A-Za-z0-9.[\]:-]+$/.test(String(req.headers.host ?? ''))) fail('PAGE_RESOURCE_DENIED')
      const assetBase = pathname.slice(0, offset) + marker
      const origin = new URL(`${req.socket.encrypted ? 'https' : 'http'}://${req.headers.host}`).origin
      const source = origin + assetBase
      // Forms need their submit event for package-side validation and RPC.
      // form-action:none still forbids navigation/submission to any endpoint.
      const csp = `default-src 'none'; script-src ${source}; style-src ${source}; img-src ${source} data:; font-src ${source}; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'; sandbox allow-scripts allow-forms`
      if (controller.signal.aborted || res.destroyed) return
      res.writeHead(200, { 'content-type': resource.mimeType, 'content-length': bytes.length, 'content-security-policy': csp, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'access-control-allow-origin': '*', 'cross-origin-resource-policy': 'cross-origin' })
      res.end(req.method === 'HEAD' ? undefined : bytes)
    } catch (error) {
      const code = codeOf(error)
      send(/EXPIRED/.test(code) ? 410 : /INVALID/.test(code) ? 400 : /NOT_ENABLED|CLOSED/.test(code) ? 503 : 403, code)
    } finally { req.removeListener('aborted', abort); res.removeListener('close', abort) }
  }
  return { open, rpc, close, serveResource, async dispose() { if (disposed) return; disposed = true; await Promise.allSettled([...views.values()].map(release)) } }
}
