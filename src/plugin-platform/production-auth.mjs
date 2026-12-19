import http from 'node:http'
import crypto from 'node:crypto'
import { createTransport, readJson, TransportError } from './transport/index.mjs'
import { AuthError } from './auth/errors.mjs'
import { openExternal } from '../open-external.js'
import { authorizeBrowserSession } from './production-browser.mjs'

const fail = code => { throw Object.assign(new Error(code), { code }) }
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const same = (a, b) => typeof a === 'string' && typeof b === 'string' && Buffer.byteLength(a) === Buffer.byteLength(b) && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b))

/** Host-private ports. Profiles and selected imports come from trusted assembly, never RPC input. */
export function createProductionAuthPorts({ packageId, manifest, host, environment = process.env, network, resolveNetwork, browser = openExternal, browserSession = authorizeBrowserSession, browserExecutable, withCredential, refreshAccount, selectedImports = {}, timeoutMs = 180000 } = {}) {
  const sessions = new Map(), controllers = new Set(), browserJobs = new Set()
  let closed = false
  const open = signal => { if (closed) fail('NATIVE_AUTH_CLOSED'); if (signal?.aborted) fail('CANCELLED') }
  const scopeKey = input => JSON.stringify([input.flowId, input.transactionId])
  function targetFor(profile, raw) {
    let pathname = profile.path
    const params = { ...(raw.pathParams ?? {}) }, rules = profile.pathParams ?? {}
    if (raw.url && Object.keys(rules).length) {
      const parts = new URL(raw.url).pathname.split('/'), template = profile.path.split('/')
      if (parts.length !== template.length) fail('NATIVE_AUTH_PATH_DENIED')
      for (let i = 0; i < template.length; i++) {
        const match = /^\{([A-Za-z][A-Za-z0-9]*)\}$/.exec(template[i])
        if (match) { if (params[match[1]] === undefined) params[match[1]] = parts[i] }
        else if (parts[i] !== template[i]) fail('NATIVE_AUTH_PATH_DENIED')
      }
    }
    if (Object.keys(params).some(key => !Object.hasOwn(rules, key))) fail('NATIVE_AUTH_PATH_DENIED')
    for (const [key, rule] of Object.entries(rules)) {
      const value = params[key]
      if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,256}$/.test(value) || typeof rule.pattern !== 'string' || !new RegExp(rule.pattern).test(value) || !pathname.includes(`{${key}}`)) fail('NATIVE_AUTH_PATH_DENIED')
      pathname = pathname.replaceAll(`{${key}}`, value)
    }
    if (/[{}]/.test(pathname)) fail('NATIVE_AUTH_PATH_DENIED')
    return new URL(pathname, profile.origin)
  }
  const profileFor = raw => {
    const profiles = host()?.requestProfiles ?? {}
    if (typeof raw?.endpointId === 'string') {
      const profile = profiles[raw.endpointId]
      if (!profile) fail('NATIVE_AUTH_ENDPOINT_DENIED')
      return { profile, endpointId: raw.endpointId }
    }
    let target
    try { target = new URL(raw?.url) } catch { fail('NATIVE_AUTH_ENDPOINT_DENIED') }
    const matches = Object.entries(profiles).filter(([, row]) => { try { const url = targetFor(row, raw); return url.origin === target.origin && url.pathname === target.pathname && row.method === raw.method } catch { return false } })
    if (matches.length !== 1) fail('NATIVE_AUTH_ENDPOINT_DENIED')
    return { endpointId: matches[0][0], profile: matches[0][1] }
  }
  async function bootstrap(raw, options = {}, format = 'json') {
    open(options.signal)
    const requestTimeout = options.timeoutMs ?? 30000
    if (!Number.isSafeInteger(requestTimeout) || requestTimeout < 1 || requestTimeout > 120000) fail('NATIVE_AUTH_TIMEOUT_INVALID')
    const { profile, endpointId } = profileFor(raw), service = host()
    const accepted = profile.acceptedStatuses ?? []
    if (profile.redirectMode !== undefined && profile.redirectMode !== 'manual' || profile.httpVersion !== undefined && !['1.1', '2'].includes(profile.httpVersion)) fail('NATIVE_AUTH_PROFILE_INVALID')
    if (!Array.isArray(accepted) || accepted.length > 16 || accepted.some(status => !Number.isInteger(status) || status < 200 || status > 599 || status >= 300 && status < 400 && profile.redirectMode !== 'manual')) fail('NATIVE_AUTH_PROFILE_INVALID')
    const target = targetFor(profile, raw)
    if (!manifest.permissions.network.includes(target.origin) || target.username || target.password || target.hash || target.search) fail('NATIVE_AUTH_ENDPOINT_DENIED')
    const query = { ...(raw.query ?? {}) }
    if (raw.url) {
      const requested = new URL(raw.url)
      if (requested.origin !== target.origin || requested.pathname !== target.pathname || requested.username || requested.password || requested.hash) fail('NATIVE_AUTH_ENDPOINT_DENIED')
      for (const [key, value] of requested.searchParams) { if (Object.hasOwn(query, key)) fail('NATIVE_AUTH_QUERY_DENIED'); query[key] = value }
    }
    for (const [key, value] of Object.entries(query)) {
      if ((!(profile.queryKeys ?? []).includes(key) && !Object.hasOwn(profile.queryValues ?? {}, key)) || !['string', 'number'].includes(typeof value) || String(value).length > 4096 || /[\u0000-\u001f\u007f]/.test(String(value)) || Object.hasOwn(profile.queryValues ?? {}, key) && String(profile.queryValues[key]) !== String(value)) fail('NATIVE_AUTH_QUERY_DENIED')
      target.searchParams.set(key, String(value))
    }
    for (const [key, value] of Object.entries(profile.queryValues ?? {})) target.searchParams.set(key, String(value))
    if (raw.method !== undefined && raw.method !== profile.method) fail('NATIVE_AUTH_ENDPOINT_DENIED')
    const headers = { accept: 'application/json', ...profile.staticHeaders, ...profile.fixedHeaders }
    for (const [name, rule] of Object.entries(profile.headers ?? {})) if (rule.const !== undefined) headers[name.toLowerCase()] = rule.const
    for (const [name, value] of Object.entries(raw.headers ?? {})) {
      const lower = name.toLowerCase(), rule = profile.headers?.[lower]
      if (headers[lower] !== undefined && headers[lower] !== value || headers[lower] === undefined && !rule || rule?.enum && !rule.enum.includes(value)) fail('NATIVE_AUTH_HEADER_DENIED')
      headers[lower] = value
    }
    if (raw.body !== undefined && ['GET', 'HEAD'].includes(profile.method)) fail('NATIVE_AUTH_BODY_DENIED')
    const bindings = Array.isArray(profile.credentialBindings) ? profile.credentialBindings : profile.credentialBinding ? [service.credentialBindings?.[profile.credentialBinding]].filter(Boolean) : []
    if (options.credentialBindings && JSON.stringify(options.credentialBindings) !== JSON.stringify(bindings)) fail('NATIVE_AUTH_CREDENTIAL_BINDING_DENIED')
    if (bindings.length && !record(options.credential?.secrets)) fail('NATIVE_AUTH_CREDENTIAL_REQUIRED')
    const providerId = profile.providerId ?? endpointId.split('.')[0]
    const accountRef = { packageId, providerId: manifest.contributes.providers?.some(item => item.id === providerId) ? providerId : manifest.contributes.providers?.[0]?.id ?? packageId, accountId: 'bootstrap' }
    const credentialRef = { id: 'bootstrap-credential', revision: 1 }
    const controller = new AbortController(), abort = () => controller.abort()
    options.signal?.addEventListener('abort', abort, { once: true }); controllers.add(controller)
    if (options.signal?.aborted) abort()
    const transport = createTransport({ allowedOrigins: manifest.permissions.network, environment, network, resolveNetwork,
      withCredential: async (_ref, operation) => operation({ credential: options.credential, signal: controller.signal }),
      signers: service.signers ?? {},
    })
    let response
    try {
      response = await transport.request({ requestId: `auth-${crypto.randomUUID()}`, transport: 'http', url: target.href, method: profile.method, headers, ...(raw.body === undefined && bindings.some(row => row.target === 'body') ? { body: {} } : raw.body === undefined ? {} : { body: structuredClone(raw.body) }), ...(bindings.length || profile.signerId ? { credentialRef } : {}) }, { packageId, accountRef, permissions: manifest.permissions, credentialBindings: bindings, expectedRevision: 1, signal: controller.signal, timeoutMs: requestTimeout, maxRedirects: 0, maxResponseBytes: 4 * 1024 * 1024, retry: { maxAttempts: 1 }, trustedAcceptedStatuses: accepted, trustedRedirectMode: profile.redirectMode, trustedHttpVersion: profile.httpVersion, trustedPrivateQuery: profile.privateQuery === true, ...(profile.signerId ? { requirements: { signer: profile.signerId } } : {}) })
      if ((response.status < 200 || response.status >= 300) && !accepted.includes(response.status) && !(profile.redirectMode === 'manual' && [301, 302, 303, 307, 308].includes(response.status))) throw Object.assign(new Error('NATIVE_AUTH_HTTP_REJECTED'), { code: 'NATIVE_AUTH_HTTP_REJECTED', status: response.status })
      // Authentication responses intentionally stay private: the public transport facade redacts tokens.
      if (format === 'json') { const body = await readJson(response.body, { maxJsonBytes: 4 * 1024 * 1024 }); return profile.responseEnvelope === true ? { status: response.status, body } : body }
      const chunks = []; let size = 0
      for await (const bytes of response.body) { size += bytes.byteLength; if (size > 4 * 1024 * 1024) fail('NATIVE_AUTH_RESPONSE_TOO_LARGE'); chunks.push(bytes) }
      const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size))
      return { text, status: response.status, headers: { ...(response.headers['content-type'] ? { 'content-type': response.headers['content-type'] } : {}), ...(profile.redirectMode === 'manual' && typeof response.headers.location === 'string' ? { location: response.headers.location } : {}), ...(response.headers['set-cookie'] ? { 'set-cookie': Array.isArray(response.headers['set-cookie']) ? [...response.headers['set-cookie']] : [response.headers['set-cookie']] } : {}) } }
    } catch (error) {
      // Only this fixed transport diagnostic may cross the adapter boundary.
      if (error instanceof TransportError && error.code === 'RESPONSE_HEADERS_TOO_LARGE') {
        throw new AuthError('AUTH_RESPONSE_HEADERS_TOO_LARGE')
      }
      throw error
    } finally { await response?.cancel(); await transport.shutdown(); controllers.delete(controller); options.signal?.removeEventListener('abort', abort) }
  }
  async function prepareLoopback(input) {
    open(input.signal)
    if (typeof input.transactionId !== 'string' || typeof input.flowId !== 'string' || typeof input.callbackPath !== 'string' || !/^\/[A-Za-z0-9/_-]{0,128}$/.test(input.callbackPath)) fail('NATIVE_AUTH_CALLBACK_INVALID')
    const key = scopeKey(input)
    if (sessions.has(key)) fail('NATIVE_AUTH_FLOW_EXISTS')
    const ports = input.callbackPorts ?? [0]
    if (!Array.isArray(ports) || !ports.length || ports.length > 16 || ports.some(port => !Number.isInteger(port) || port < 0 || port > 65535)) fail('NATIVE_AUTH_CALLBACK_INVALID')
    const custom = input.responseFields !== undefined
    const fields = input.responseFields ?? ['code', 'state'], required = input.requiredFields ?? fields, correlation = input.correlation
    const callbackMethod = input.callbackMethod ?? 'GET', bodyEncoding = input.bodyEncoding ?? 'json', allowedOrigins = input.allowedOrigins ?? []
    if (!['GET', 'POST'].includes(callbackMethod) || !['json', 'form'].includes(bodyEncoding) || input.responseMode !== undefined && !['text', 'json'].includes(input.responseMode) || !Array.isArray(allowedOrigins) || allowedOrigins.length > 16 || allowedOrigins.some(origin => { try { const value = new URL(origin); return value.protocol !== 'https:' || value.origin !== origin || !manifest.permissions.network.includes(origin) } catch { return true } }) || callbackMethod === 'POST' && !allowedOrigins.length) fail('NATIVE_AUTH_CALLBACK_INVALID')
    if (!Array.isArray(fields) || !fields.length || fields.length > 16 || new Set(fields).size !== fields.length || fields.some(key => typeof key !== 'string' || !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(key)) || !Array.isArray(required) || !required.length || required.some(key => !fields.includes(key))) fail('NATIVE_AUTH_CALLBACK_INVALID')
    const providerProof = correlation?.providerProof === true && typeof correlation.verify === 'function'
    if (custom && (!record(correlation) || Object.keys(correlation).some(key => !['field', 'value', 'pathNonce', 'providerProof', 'verify'].includes(key)) || (!providerProof && (typeof correlation.pathNonce === 'string'
      ? !/^[A-Za-z0-9_-]{32,128}$/.test(correlation.pathNonce) || !input.callbackPath.includes(correlation.pathNonce)
      : typeof correlation.field !== 'string' || !fields.includes(correlation.field) || typeof correlation.value !== 'string' || !/^[A-Za-z0-9_-]{16,256}$/.test(correlation.value))))) fail('NATIVE_AUTH_CALLBACK_CORRELATION_REQUIRED')
    let resolve, reject, timer, expectedState, armed = false, verifying = false, finished = false
    const result = new Promise((done, failed) => { resolve = done; reject = failed }); result.catch(() => {})
    const server = http.createServer({ maxHeaderSize: 128 * 1024 }, async (req, res) => {
      let url
      try { url = new URL(req.url, 'http://127.0.0.1') } catch { res.writeHead(400).end(); return }
      const caller = req.headers.origin
      if (caller !== undefined && (typeof caller !== 'string' || !allowedOrigins.includes(caller)) && callbackMethod === 'POST') { res.writeHead(403).end(); return }
      if (caller && allowedOrigins.includes(caller)) { res.setHeader('access-control-allow-origin', caller); res.setHeader('vary', 'Origin') }
      if (req.method === 'OPTIONS' && callbackMethod === 'POST' && caller && allowedOrigins.includes(caller) && req.headers['access-control-request-method'] === 'POST' && String(req.headers['access-control-request-headers'] ?? '').split(',').every(value => !value.trim() || value.trim().toLowerCase() === 'content-type') && armed && !finished && url.pathname === input.callbackPath) {
        res.writeHead(204, { 'access-control-allow-methods': 'POST', 'access-control-allow-headers': 'content-type', 'cache-control': 'no-store' }).end(); return
      }
      if (!armed || finished || verifying || req.method !== callbackMethod || url.pathname !== input.callbackPath) { res.writeHead(400).end('Invalid authorization callback'); return }
      let params = url.searchParams
      if (callbackMethod === 'POST') {
        try {
          const type = String(req.headers['content-type'] ?? '').split(';', 1)[0].trim().toLowerCase()
          if (type !== (bodyEncoding === 'form' ? 'application/x-www-form-urlencoded' : 'application/json')) throw Error()
          const chunks = []; let length = 0
          for await (const bytes of req) { length += bytes.length; if (length > 128 * 1024) throw Error(); chunks.push(bytes) }
          const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))
          if (bodyEncoding === 'form') params = new URLSearchParams(text)
          else { const value = JSON.parse(text); if (!record(value) || Object.values(value).some(item => typeof item !== 'string')) throw Error(); params = new URLSearchParams(value) }
        } catch { if (!res.destroyed) res.writeHead(400, { 'cache-control': 'no-store' }).end('Invalid authorization callback'); return }
      }
      const values = Object.fromEntries(fields.filter(key => params.has(key)).map(key => [key, params.get(key)]))
      const validFields = fields.every(key => params.getAll(key).length <= 1 && (!Object.hasOwn(values, key) || values[key].length <= 65536 && !/[\u0000-\u001f\u007f]/.test(values[key]))) && required.every(key => values[key])
      const bound = custom ? providerProof || correlation.pathNonce ? true : same(values[correlation.field], correlation.value) : !!expectedState && same(values.state, expectedState) && values.code?.length <= 4096
      if (!armed || finished || verifying || url.href.length > 100000 || !validFields || !bound) { res.writeHead(400, { 'cache-control': 'no-store' }).end('Invalid authorization callback'); return }
      if (providerProof) {
        verifying = true
        let valid = false
        try { valid = await correlation.verify(Object.freeze({ ...values })) === true } catch { /* Invalid provider proof never enters the auth session. */ }
        finally { verifying = false }
        if (!valid || finished || input.signal?.aborted) { if (!res.destroyed) res.writeHead(400, { 'cache-control': 'no-store' }).end('Invalid authorization callback'); return }
      }
      res.writeHead(200, { 'content-type': input.responseMode === 'json' ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'content-security-policy': "default-src 'none'" }).end(input.responseMode === 'json' ? '{"success":true}' : 'Authorization received. You may close this window.')
      resolve(values); cleanup()
    })
    server.requestTimeout = 15000; server.headersTimeout = 15000
    const abort = () => { reject(Object.assign(new Error('CANCELLED'), { code: 'CANCELLED' })); cleanup() }
    const cleanup = () => { finished = true; clearTimeout(timer); input.signal?.removeEventListener('abort', abort); server.close(); server.closeAllConnections?.(); sessions.delete(key) }
    for (let i = 0; i < ports.length; i++) {
      try { await new Promise((done, failed) => { const error = value => { server.removeListener('listening', listening); failed(value) }; const listening = () => { server.removeListener('error', error); done() }; server.once('error', error); server.once('listening', listening); server.listen(ports[i], '127.0.0.1') }); break }
      catch (error) { if (error.code !== 'EADDRINUSE' || i === ports.length - 1) { cleanup(); throw error } }
    }
    server.on('error', abort)
    const navigateUri = `http://127.0.0.1:${server.address().port}${input.callbackPath}`
    sessions.set(key, { navigateUri, result, cleanup, abort, custom, setState: value => { expectedState = value; armed = true } })
    timer = setTimeout(() => { reject(Object.assign(new Error('NATIVE_AUTH_TIMEOUT'), { code: 'NATIVE_AUTH_TIMEOUT' })); cleanup() }, timeoutMs); timer.unref?.()
    input.signal?.addEventListener('abort', abort, { once: true }); if (input.signal?.aborted) abort()
    return { navigateUri }
  }
  async function authorizeLoopback(input) {
    open(input.signal)
    const state = input.expectedState ?? input.state
    const key = scopeKey(input)
    let session = sessions.get(key), url = new URL(input.authorizationUrl)
    if (!session) fail('NATIVE_AUTH_CALLBACK_NOT_PREPARED')
    if (!session.custom && (typeof state !== 'string' || state.length < 16 || state.length > 4096)) fail('NATIVE_AUTH_STATE_REQUIRED')
    if (url.protocol !== 'https:' || url.username || url.password || !session.custom && !same(url.searchParams.get('state'), state)) fail('NATIVE_AUTH_URL_INVALID')
    if (input.navigateUri && input.navigateUri !== session.navigateUri) { session.abort(); fail('NATIVE_AUTH_CALLBACK_INVALID') }
    session.setState(state)
    try { if (!await browser(url.href)) fail('NATIVE_AUTH_BROWSER_FAILED'); return await session.result }
    finally { session.cleanup() }
  }
  async function authorizeBrowser(input) {
    open(input?.signal)
    let url
    try { url = new URL(input?.url) } catch { fail('NATIVE_AUTH_BROWSER_SCOPE_DENIED') }
    const origins = input.allowedOrigins
    if (input.packageId !== packageId || input.isolatedProfile !== true || typeof input.transactionId !== 'string' || !input.transactionId || input.transactionId.length > 256 || typeof input.nonce !== 'string' || input.nonce.length < 16 || input.nonce.length > 4096
      || !Array.isArray(origins) || !origins.length || origins.length > 16 || new Set(origins).size !== origins.length
      || origins.some(origin => { try { const parsed = new URL(origin); return parsed.protocol !== 'https:' || parsed.origin !== origin || !manifest.permissions.network.includes(origin) } catch { return true } })
      || url.protocol !== 'https:' || url.username || url.password || !origins.includes(url.origin)
      || input.token?.storage !== 'localStorage' || typeof input.token.key !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(input.token.key)
      || input.timeoutMs !== undefined && (!Number.isSafeInteger(input.timeoutMs) || input.timeoutMs <= 0 || input.timeoutMs > 600000)) fail('NATIVE_AUTH_BROWSER_SCOPE_DENIED')
    const controller = new AbortController(), abort = () => controller.abort()
    input.signal?.addEventListener('abort', abort, { once: true }); controllers.add(controller)
    if (input.signal?.aborted) abort()
    let task
    try {
      task = Promise.resolve(browserSession({ packageId, transactionId: input.transactionId, nonce: input.nonce, url: url.href, allowedOrigins: [...origins], isolatedProfile: true, token: { storage: 'localStorage', key: input.token.key }, timeoutMs: input.timeoutMs ?? 300000 }, { executable: browserExecutable, signal: controller.signal }))
      browserJobs.add(task)
      const result = await task
      open(controller.signal)
      if (!record(result) || typeof result.token !== 'string' || !result.token.trim() || result.token.length > 65536 || /[\u0000-\u001f\u007f]/.test(result.token)) fail('NATIVE_AUTH_BROWSER_INVALID_RESULT')
      return { token: result.token }
    } finally { browserJobs.delete(task); controllers.delete(controller); input.signal?.removeEventListener('abort', abort) }
  }
  function importPort(name) {
    return { async readSelected(input) {
      open(input.signal)
      const read = selectedImports[name]?.[input.selection]
      if (typeof read !== 'function') fail('NATIVE_AUTH_IMPORT_SELECTION_REQUIRED')
      const result = await read({ maximumBytes: Math.min(input.maximumBytes ?? 262144, 262144), signal: input.signal })
      open(input.signal)
      if (Buffer.byteLength(JSON.stringify(result)) > 262144) fail('NATIVE_AUTH_IMPORT_TOO_LARGE')
      return structuredClone(result)
    } }
  }
  const privateCredential = (ref, handler, options = {}) => {
    open(options.signal)
    if (ref?.packageId !== packageId || !manifest.contributes.providers?.some(row => row.id === ref.providerId) || typeof withCredential !== 'function') fail('NATIVE_AUTH_CREDENTIAL_SCOPE_DENIED')
    return withCredential(ref, handler, options)
  }
  const privateRefresh = (ref, options = {}) => {
    open(options.signal)
    if (ref?.packageId !== packageId || !manifest.contributes.providers?.some(row => row.id === ref.providerId) || typeof refreshAccount !== 'function') fail('NATIVE_AUTH_CREDENTIAL_SCOPE_DENIED')
    return refreshAccount(ref, options)
  }
  const bootstrapJson = (raw, options) => bootstrap(raw, options)
  return { bootstrapJson, bootstrapText: (raw, options) => bootstrap(raw, options, 'text'), brokerJson: bootstrapJson, prepareLoopback, authorizeLoopback, authorizeBrowser, withCredential: privateCredential, refreshAccount: privateRefresh, desktopImport: importPort('desktop'), atomcodeCli: importPort('cli'), async close() { closed = true; for (const controller of controllers) controller.abort(); for (const session of [...sessions.values()]) session.abort(); await Promise.allSettled([...browserJobs]) } }
}
