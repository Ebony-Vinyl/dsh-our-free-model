import assert from 'node:assert/strict'
import fs from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import vm from 'node:vm'
import { managementTransport } from '../packages/standalone/frontend/management-transport.ts'

const t = Object.assign(key => ({ 'manage.redacted': '[redacted]', 'manage.failed': 'Request failed' })[key] ?? key, {
  format: (key, { status }) => `${key === 'manage.invalidResponse' ? 'Invalid response' : 'Request failed'} (${status})`,
})
const json = (value, status = 200) => Response.json(value, { status })
const options = { locale: 'en', t }

export async function verifyManagementTransport() {
  await test('GET and POST retain JSON, locale and session request settings', async () => {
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
    const body = { credentials: { token: 'fixture-access-token' }, method: 'account.list' }
    const post = await managementTransport('/api/management/channels/rpc', {
      ...options, body, locale: 'zh',
      fetch: async (_url, request) => { sent = request; return json({ ok: true, value: { saved: true } }) },
    })
    assert.deepEqual(post, { ok: true, value: { saved: true } })
    assert.equal(sent.method, 'POST')
    assert.equal(sent.headers['x-ofm-lang'], 'zh')
    assert.equal(sent.headers['content-type'], 'application/json')
    assert.equal(sent.body, JSON.stringify(body))
  })

  await test('HTTP errors and ok:false use one error envelope with status', async () => {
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
  })

  await test('channel transport returns business failures and convenience RPC unwraps them', async () => {
    const envelope = { ok: false, error: { code: 'authentication_required', message: 'RPC denied', retryable: true } }
    assert.deepEqual(await managementTransport('/rpc', {
      ...options, rejectBusinessEnvelope: false, fetch: async () => json(envelope),
    }), envelope)
    await assert.rejects(managementTransport('/rpc', {
      ...options, rejectBusinessEnvelope: false, fetch: async () => json(envelope, 503),
    }), error => error.message === 'RPC denied' && error.status === 503)
    const source = fs.readFileSync(new URL('../packages/standalone/frontend/channels.mjs', import.meta.url), 'utf8')
    const adapter = source.slice(source.indexOf('let requestLifetime ='), source.indexOf('const lockedProviders ='))
    assert.ok(adapter.startsWith('let requestLifetime =') && adapter.includes('async function rpc('))
    let request
    const context = vm.createContext({
      AbortController, AbortSignal, Error, t, getLocale: () => 'en',
      shared: { validateChannelResult: (_method, value) => value },
      managementTransport: (url, value) => {
        request = value
        return managementTransport(url, { ...value, fetch: async () => json(envelope) })
      },
    })
    vm.runInContext(adapter, context)
    assert.deepEqual(await vm.runInContext("ctx.connection.rpc.call('/api', 'channel-pack', {}, AbortSignal.timeout(1000))", context), envelope)
    assert.equal(request.timeoutMs, 180000)
    await assert.rejects(vm.runInContext("rpc('account.list')", context), error => error.message === 'RPC denied')
    envelope.error = { code: 'authentication_required' }
    await assert.rejects(vm.runInContext("rpc('account.list')", context), error => error.message === 'ct.rpcError')
    envelope.ok = true
    envelope.value = { accounts: [] }
    assert.deepEqual(await vm.runInContext("rpc('account.list')", context), envelope.value)
    vm.runInContext('requestLifetime.abort()', context)
    await assert.rejects(vm.runInContext("rpc('account.list')", context), error => error.name === 'AbortError')
  })

  await test('invalid JSON on success and HTTP failure is a status-bearing error', async () => {
    for (const status of [200, 502]) {
      await assert.rejects(managementTransport('/summary', {
        ...options, fetch: async () => new Response('<html>proxy failure</html>', { status }),
      }), error => error.message === `Invalid response (${status})` && error.status === status)
    }
  })

  await test('JSON and non-JSON 401 notify once, with an opt-out for feedback', async () => {
    let notifications = 0
    const onUnauthorized = error => { notifications++; assert.equal(error.status, 401) }
    for (const response of [json({ error: 'Session expired' }, 401), new Response('Unauthorized', { status: 401 })]) {
      await assert.rejects(managementTransport('/summary', {
        ...options, onUnauthorized, fetch: async () => response,
      }), error => error.status === 401)
    }
    assert.equal(notifications, 2)
    for (const response of [json({ error: 'GitHub authorization expired' }, 401), new Response('Unauthorized', { status: 401 })]) {
      await assert.rejects(managementTransport('/feedback', {
        ...options, body: { title: 'keep-feedback-draft' }, signOutOn401: false, onUnauthorized, fetch: async () => response,
      }), error => error.status === 401)
    }
    assert.equal(notifications, 2)
  })

  await test('management adapter preserves feedback authorization options and error presentation', async () => {
    const source = fs.readFileSync(new URL('../packages/standalone/frontend/management.ts', import.meta.url), 'utf8')
    const adapter = source.slice(source.indexOf('export async function management'), source.indexOf('export function useManagementResource')).replaceAll('export ', '')
    const events = []
    const context = vm.createContext({
      AbortSignal, Error, t, getLocale: () => 'en', managementUrl: value => `/api/management${value}`,
      deduplicate: (_key, send, signal) => send(signal),
      CustomEvent: class { constructor(type) { this.type = type } },
      window: { dispatchEvent: event => events.push(event.type) },
      managementTransport: (url, request) => managementTransport(url, { ...request, fetch: async () => json({ error: 'Authorization expired' }, 401) }),
    })
    vm.runInContext(stripTypeScriptTypes(adapter), context)
    await assert.rejects(vm.runInContext("management('/feedback', { title: 'draft' }, undefined, { signOutOn401: false })", context), error => error.status === 401)
    assert.deepEqual(events, [])
    await assert.rejects(vm.runInContext("management('/summary')", context), error => error.status === 401)
    assert.deepEqual(events, ['ofm:unauthorized'])
    assert.equal(vm.runInContext("failureMessage(Object.assign(new Error(), { name: 'TimeoutError' }))", context), 'manage.timeout')
    assert.equal(vm.runInContext("failureMessage(new Error('failure detail'))", context), 'failure detail')
  })

  await test('app adapter retains login exceptions and generation checks for late responses', async () => {
    const source = fs.readFileSync(new URL('../packages/standalone/frontend/app.tsx', import.meta.url), 'utf8')
    const adapter = source.slice(source.indexOf('  const request = useCallback<Request>'), source.indexOf('  const resources = useMemo'))
    assert.ok(adapter.includes('managementTransport<T>'))
    const generation = { current: 0 }
    const logins = []
    let respond = () => json({ saved: true })
    const context = vm.createContext({
      AbortController, AbortSignal, Error, generation, API: '/api/management', t, locale: () => 'en',
      sessionLifetime: { current: new AbortController() },
      onUnauthorized: { current: reason => { logins.push(reason); generation.current++ } },
      deduplicate: (_key, send, signal) => send(signal),
      useCallback: callback => callback,
      enterLogin: reason => { logins.push(reason); generation.current++ },
      managementTransport: (url, request) => managementTransport(url, { ...request, fetch: async () => respond() }),
    })
    vm.runInContext(stripTypeScriptTypes(adapter.replace(': Request', '')), context)
    assert.deepEqual(await vm.runInContext("request('/summary')", context), { saved: true })
    respond = () => json({ error: 'Invalid login token' }, 401)
    await assert.rejects(vm.runInContext("request('/session', { bootstrapToken: 'fixture-bootstrap' })", context), error => error.status === 401)
    assert.deepEqual(logins, [])
    respond = () => new Response('Unauthorized', { status: 401 })
    await assert.rejects(vm.runInContext("request('/summary')", context), error => error.status === 401)
    assert.deepEqual(logins, ['Invalid response (401)'])
    for (const status of [200, 401]) {
      respond = () => { generation.current++; return json({ error: 'Late response' }, status) }
      await assert.rejects(vm.runInContext("request('/summary')", context), error => status === 200 ? error.message === 'err.sessionChanged' : error.status === 401)
      assert.deepEqual(logins, ['Invalid response (401)'])
    }
  })

  await test('ordinary short feedback text stays intact and one-character secrets are redacted', async () => {
    const detail = 'GitHub authorization expired for provider github and method feedback.submit; title a, body b'
    await assert.rejects(managementTransport('/feedback', {
      ...options, body: { title: 'a', body: 'b', provider: 'github', method: 'feedback.submit' },
      signOutOn401: false, fetch: async () => json({ error: detail }, 401),
    }), error => error.message === detail && error.status === 401)
    await assert.rejects(managementTransport('/submit', {
      ...options, body: { apiKey: '!' }, fetch: async () => json({ error: 'Rejected key !' }, 400),
    }), error => error.message === 'Rejected key [redacted]')
  })

  await test('short login keys are redacted without treating similarly named fields as credentials', async () => {
    await assert.rejects(managementTransport('/session', {
      ...options, body: { key: '!' }, fetch: async () => json({ error: 'Rejected login token !' }, 401),
    }), error => error.message === 'Rejected login token [redacted]' && error.status === 401)
    for (const field of ['clientSecret', 'appSecret']) {
      await assert.rejects(managementTransport('/credentials', {
        ...options, body: { [field]: 'fixture-qq-secret' }, fetch: async () => json({ error: 'Rejected fixture-qq-secret' }, 400),
      }), error => error.message === 'Rejected [redacted]')
    }
    const detail = 'Invalid shortcut a for monkey b and keyword c'
    await assert.rejects(managementTransport('/settings', {
      ...options, body: { shortcut: 'a', monkey: 'b', keyword: 'c' }, fetch: async () => json({ error: detail }, 400),
    }), error => error.message === detail)
  })

  await test('HTTP, business and network error messages redact nested credentials and token patterns', async () => {
    const body = { credentials: { token: 'fixture-access-token', nested: ['fixture-nested-credential'] }, apiKey: 'fixture-api-key', bootstrapToken: 'fixture-bootstrap', title: 'feedback-title', provider: 'lobsterai', method: 'account.list' }
    const detail = `Rejected ${JSON.stringify(body)} ${body.credentials.token} ${body.bootstrapToken} ${body.title} sk-unsubmitted12345`
    for (const fetch of [
      async () => json({ ok: false, error: { message: detail } }),
      async () => json({ error: detail }, 400),
      async () => { throw new Error(detail) },
    ]) {
      await assert.rejects(managementTransport('/submit', { ...options, body, fetch }), error => {
        for (const secret of [JSON.stringify(body), body.credentials.token, body.credentials.nested[0], body.apiKey, body.bootstrapToken, 'sk-unsubmitted12345']) {
          assert.ok(!error.message.includes(secret))
        }
        for (const ordinary of [body.title, body.provider, body.method]) assert.ok(error.message.includes(ordinary))
        assert.match(error.message, /\[redacted\]/)
        assert.deepEqual(Object.keys(error).filter(key => key !== 'status'), [])
        assert.equal(error.cause, undefined)
        return true
      })
    }
  })

  await test('already-cancelled requests never reach fetch', async () => {
    const controller = new AbortController()
    controller.abort()
    await assert.rejects(managementTransport('/summary', {
      ...options, signal: controller.signal, fetch: async () => { assert.fail('Already aborted request must not fetch') },
    }), error => error === controller.signal.reason && error.name === 'AbortError')
  })

  await test('in-flight cancellation retains the caller abort reason', async () => {
    const controller = new AbortController()
    let started
    const fetching = new Promise(resolve => { started = resolve })
    const pending = managementTransport('/summary', {
      ...options, signal: controller.signal,
      fetch: async (_url, { signal }) => new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
        started()
      }),
    })
    await fetching
    controller.abort()
    await assert.rejects(pending, error => error === controller.signal.reason)
  })

  await test('a response completing after channel unmount cannot invalidate a later session', async () => {
    const controller = new AbortController()
    let notifications = 0
    await assert.rejects(managementTransport('/channels/rpc', {
      ...options, signal: controller.signal, onUnauthorized: () => { notifications++ },
      fetch: async () => ({ status: 401, ok: false, json: async () => { controller.abort(); return { error: 'Late unauthorized' } } }),
    }), error => error === controller.signal.reason)
    assert.equal(notifications, 0)
  })

  await test('timeouts remain TimeoutError while a caller signal is composed', async () => {
    await assert.rejects(managementTransport('/summary', {
      ...options, timeoutMs: 0, signal: new AbortController().signal,
      fetch: async (_url, { signal }) => new Promise((_resolve, reject) => {
        const keepAlive = setTimeout(() => assert.fail('Transport did not time out'), 1000)
        signal.addEventListener('abort', () => { clearTimeout(keepAlive); reject(signal.reason) }, { once: true })
      }),
    }), error => error.name === 'TimeoutError')
  })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await verifyManagementTransport()
}
