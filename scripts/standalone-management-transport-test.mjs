import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import { pathToFileURL } from 'node:url'
import { managementTransport } from '../packages/standalone/frontend/management-transport.ts'

const t = Object.assign(key => ({ 'manage.redacted': '[redacted]', 'manage.failed': 'Request failed' })[key] ?? key, {
  format: (key, { status }) => `${key === 'manage.invalidResponse' ? 'Invalid response' : 'Request failed'} (${status})`,
})
const json = (value, status = 200) => Response.json(value, { status })

export async function verifyManagementTransport() {
  let notifications = 0
  const options = { locale: 'en', t, onUnauthorized: () => { notifications++ } }
  let sent
  const get = await managementTransport('/api/management/summary', {
    ...options,
    fetch: async (url, request) => { sent = { url, ...request }; return json({ version: 'test' }) },
  })
  assert.deepEqual(get, { version: 'test' })
  assert.equal(sent.url, '/api/management/summary')
  assert.equal(sent.method, 'GET')
  assert.equal(sent.credentials, 'same-origin')
  assert.equal(sent.cache, 'no-store')
  assert.equal(sent.headers['x-ofm-lang'], 'en')
  assert.equal(sent.headers['content-type'], undefined)
  assert.equal(sent.body, undefined)
  assert.ok(sent.signal instanceof AbortSignal)

  const body = { credentials: { token: 'submitted-private-token', nested: ['nested-private-credential'] }, apiKey: 'submitted-api-key', bootstrapToken: 'submitted-bootstrap', title: 'private-feedback-title', provider: 'lobsterai', method: 'account.list' }
  const post = await managementTransport('/api/management/channels/rpc', {
    ...options, body, locale: 'zh',
    fetch: async (_url, request) => { sent = request; return json({ ok: true, value: { saved: true } }) },
  })
  assert.deepEqual(post, { ok: true, value: { saved: true } })
  assert.equal(sent.method, 'POST')
  assert.equal(sent.headers['x-ofm-lang'], 'zh')
  assert.equal(sent.headers['content-type'], 'application/json')
  assert.equal(sent.body, JSON.stringify(body))

  for (const [status, response] of [
    [200, { ok: false, error: { message: 'RPC denied' } }],
    [503, { error: 'Service unavailable' }],
    [400, { message: 'Invalid input' }],
    [500, { error: { code: 'internal' } }],
  ]) {
    const expected = typeof response.error === 'string' ? response.error : response.error?.message ?? response.message ?? `Request failed (${status})`
    await assert.rejects(managementTransport('/rpc', { ...options, fetch: async () => json(response, status) }),
      error => error.message === expected && error.status === status)
  }
  assert.equal(notifications, 0)

  const envelope = { ok: false, error: { code: 'authentication_required', message: 'RPC denied', retryable: true } }
  assert.deepEqual(await managementTransport('/rpc', {
    ...options, rejectBusinessEnvelope: false, fetch: async () => json(envelope),
  }), envelope, 'Channel low-level RPC must return the full HTTP 200 business envelope')
  await assert.rejects(managementTransport('/rpc', {
    ...options, rejectBusinessEnvelope: false, fetch: async () => json(envelope, 503),
  }), error => error.message === 'RPC denied' && error.status === 503,
  'Disabling business-envelope rejection must not suppress HTTP errors')

  // Execute the production adapter and convenience RPC without mounting React or importing CSS.
  const source = fs.readFileSync(new URL('../packages/standalone/frontend/channels.mjs', import.meta.url), 'utf8')
  const adapter = source.slice(source.indexOf('let requestLifetime ='), source.indexOf('const lockedProviders ='))
  assert.ok(adapter.startsWith('let requestLifetime =') && adapter.includes('async function rpc('))
  const context = vm.createContext({
    AbortController, AbortSignal, Error, t, getLocale: () => 'en',
    managementTransport: (url, request) => managementTransport(url, { ...request, fetch: async () => json(envelope) }),
  })
  vm.runInContext(adapter, context)
  assert.deepEqual(await vm.runInContext("ctx.connection.rpc.call('/api', 'channel-pack', {}, AbortSignal.timeout(1000))", context), envelope)
  await assert.rejects(vm.runInContext("rpc('account.list')", context), error => error.message === 'RPC denied')
  envelope.error = { code: 'authentication_required' }
  await assert.rejects(vm.runInContext("rpc('account.list')", context), error => error.message === 'ct.rpcError')
  envelope.ok = true
  envelope.value = { accounts: [] }
  assert.deepEqual(await vm.runInContext("rpc('account.list')", context), envelope.value)

  for (const status of [200, 502]) {
    await assert.rejects(managementTransport('/summary', {
      ...options, fetch: async () => new Response('<html>proxy failure</html>', { status }),
    }), error => error.message === `Invalid response (${status})` && error.status === status)
  }

  await assert.rejects(managementTransport('/summary', {
    ...options, fetch: async () => json({ error: 'Session expired' }, 401),
    onUnauthorized: error => { notifications++; assert.equal(error.status, 401); assert.equal(error.message, 'Session expired') },
  }), error => error.status === 401)
  assert.equal(notifications, 1)
  await assert.rejects(managementTransport('/summary', {
    ...options, fetch: async () => new Response('Unauthorized', { status: 401 }),
  }), error => error.status === 401 && error.message === 'Invalid response (401)')
  assert.equal(notifications, 2, 'Non-JSON 401 still invalidates the management session')
  for (const response of [json({ error: 'GitHub authorization expired' }, 401), new Response('GitHub unauthorized', { status: 401 })]) {
    await assert.rejects(managementTransport('/feedback', {
      ...options, body: { title: 'keep-feedback-draft' }, signOutOn401: false, fetch: async () => response,
    }), error => error.status === 401)
  }
  assert.equal(notifications, 2, 'Feedback 401 must leave the console session and feedback draft active')

  const feedbackError = 'GitHub authorization expired for provider github and method feedback.submit; title a, body b'
  await assert.rejects(managementTransport('/feedback', {
    ...options, body: { title: 'a', body: 'b', provider: 'github', method: 'feedback.submit' },
    signOutOn401: false, fetch: async () => json({ error: feedbackError }, 401),
  }), error => error.message === feedbackError && error.status === 401,
  'Ordinary title/body/provider/method strings must not corrupt the error message')
  await assert.rejects(managementTransport('/submit', {
    ...options, body: { apiKey: '!' }, fetch: async () => json({ error: 'Rejected key !' }, 400),
  }), error => error.message === 'Rejected key [redacted]', 'Even a one-character real secret must be redacted')

  const echo = `Rejected ${JSON.stringify(body)} ${body.credentials.token} ${body.bootstrapToken} ${body.title} sk-unsubmitted12345`
  for (const fetch of [
    async () => json({ ok: false, error: { message: echo } }),
    async () => { throw new Error(echo) },
  ]) {
    await assert.rejects(managementTransport('/submit', { ...options, body, fetch }), error => {
      for (const secret of [JSON.stringify(body), body.credentials.token, body.credentials.nested[0], body.apiKey, body.bootstrapToken, 'sk-unsubmitted12345']) {
        assert.ok(!error.message.includes(secret), 'Returned errors must not expose submitted credentials or tokens')
      }
      for (const ordinary of [body.title, body.provider, body.method]) assert.ok(error.message.includes(ordinary))
      assert.match(error.message, /\[redacted\]/)
      assert.deepEqual(Object.keys(error).filter(key => key !== 'status'), [])
      assert.equal(error.cause, undefined)
      return true
    })
  }

  const aborted = new AbortController()
  aborted.abort()
  await assert.rejects(managementTransport('/summary', {
    ...options, signal: aborted.signal, fetch: async () => { assert.fail('Already aborted request must not fetch') },
  }), error => error === aborted.signal.reason && error.name === 'AbortError')

  const inflight = new AbortController()
  let started
  const fetching = new Promise(resolve => { started = resolve })
  const pending = managementTransport('/summary', {
    ...options, signal: inflight.signal,
    fetch: async (_url, { signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      started()
    }),
  })
  await fetching
  inflight.abort()
  await assert.rejects(pending, error => error === inflight.signal.reason)

  const lifetime = new AbortController()
  await assert.rejects(managementTransport('/channels/rpc', {
    ...options, signal: lifetime.signal,
    fetch: async () => ({ status: 401, ok: false, json: async () => { lifetime.abort(); return { error: 'late unauthorized' } } }),
  }), error => error === lifetime.signal.reason)
  assert.equal(notifications, 2, 'A response arriving after unmount must not invalidate a later session')

  await assert.rejects(managementTransport('/summary', {
    ...options, timeoutMs: 0,
    fetch: async (_url, { signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      // AbortSignal.timeout is unref'd in Node; keep this simulated request alive until it aborts.
      const keepAlive = setTimeout(() => assert.fail('Transport did not time out'), 1000)
      signal.addEventListener('abort', () => clearTimeout(keepAlive), { once: true })
    }),
  }), error => error.name === 'TimeoutError')
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await verifyManagementTransport()
  console.log('standalone-management-transport: success, HTTP/RPC failures, invalid JSON, 401/feedback, redaction, abort and timeout passed')
}
