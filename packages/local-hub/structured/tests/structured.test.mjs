import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { createHubApi, API_PREFIX } from '../../api.mjs'
import { createRegistry } from '../../registry.mjs'
import { ERROR_CODES, LocalHubError, publicJson } from '../../contracts.mjs'
import { createStructuredModule, HOSTED_ENDPOINTS } from '../index.mjs'
import { REQUEST_KEYS, createStructuredEnvelope, validateStructuredEnvelope } from '../envelope.mjs'
import { structuredHost } from '../hosted.mjs'
import { DTYPES, isRfc3339Timestamp, validateStructuredSchema } from '../schema.mjs'

function request(model = 'kumo-tabular') {
  const value = {
    model, task: 'binary_classification',
    schema: { instance_table: { columns: { customer_id: { dtype: 'int64' }, active: { dtype: 'bool' }, joined_at: { dtype: 'timestamp[us]' }, churn: { dtype: 'bool' } } } },
    context: { instance_table: { format: 'arrays', columns: ['customer_id', 'active', 'joined_at', 'churn'], rows: [[1, true, '2026-01-10T09:30:00Z', false], [2, false, '2026-01-11T09:30:00+08:00', true]] } },
    predict: { instance_table: { format: 'arrays', columns: ['customer_id', 'active', 'joined_at', 'churn'], rows: [[3, true, '2026-02-01T10:00:00Z', null]] } },
    output: { fields: ['prediction', 'probabilities'] },
  }
  if (model === 'kumo-relational') {
    value.schema.purchases = { columns: { customer_id: { dtype: 'int64' }, amount: { dtype: 'float64' } } }
    value.context.purchases = { format: 'arrays', columns: ['customer_id', 'amount'], rows: [[1, 20.5], [2, 4]] }
  }
  return value
}

function invalidAt(value, path) {
  const result = validateStructuredEnvelope(value)
  assert.equal(result.valid, false)
  assert.equal(result.normalized, null)
  assert.ok(result.errors.some(error => error.path === path), JSON.stringify(result.errors))
  assert.ok(result.errors.every(error => ERROR_CODES.includes(error.code)))
  assert.throws(() => createStructuredEnvelope(value), error => error instanceof LocalHubError && error.code === 'LH_INVALID_INPUT' && error.errors.length > 0)
  return result
}

async function listen(server, context) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  context.after(async () => {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  })
  return `http://127.0.0.1:${server.address().port}`
}

async function management(context, options = {}) {
  const ctx = { signal: new AbortController().signal }
  const registry = await createRegistry(ctx, { factories: [current => createStructuredModule(current, options)] })
  context.after(() => registry.close())
  const api = createHubApi({ ctx, registry, status: () => ({ state: 'ready' }) })
  const server = createServer((req, res) => { void api(req, res, { authenticated: true, privileged: true }) })
  const address = await listen(server, context)
  const call = (path, body) => fetch(`${address}${API_PREFIX}${path}`, {
    method: body === undefined ? 'GET' : 'POST', headers: { 'content-type': 'application/json', 'x-ofm-lang': 'en' },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(5000),
  })
  return { registry, call }
}

test('valid tabular and relational envelopes normalize independently of caller data', () => {
  for (const model of ['kumo-tabular', 'kumo-relational']) {
    const value = request(model), result = validateStructuredEnvelope(value)
    assert.equal(result.valid, true)
    assert.deepEqual(result.errors, [])
    assert.deepEqual(result.normalized, value)
    assert.deepEqual(Object.keys(result.normalized), REQUEST_KEYS)
    value.predict.instance_table.rows[0][0] = 99
    assert.equal(result.normalized.predict.instance_table.rows[0][0], 3)
    publicJson(result)
  }
  assert.deepEqual(DTYPES, ['bool', 'float32', 'float64', 'int32', 'int64', 'string', 'stringlist', 'timestamp[us]'])
})

for (const field of REQUEST_KEYS) {
  test(`missing ${field} is reported with an existing Local Hub error code`, () => {
    const value = request()
    delete value[field]
    invalidAt(value, field)
  })
}

test('envelopes reject unknown top level fields and nonobjects', () => {
  invalidAt({ ...request(), endpoint: 'untrusted' }, 'endpoint')
  invalidAt(null, '$')
  assert.deepEqual(validateStructuredSchema(null), [{ path: '$', code: 'LH_INVALID_INPUT', message: 'A structured prediction envelope is required' }])
})

test('column schemas require dtype dictionary entries from the whitelist', () => {
  const value = request()
  value.schema.instance_table.columns.customer_id.dtype = 'integer'
  invalidAt(value, 'schema.instance_table.columns.customer_id.dtype')
  value.schema.instance_table.columns = ['customer_id']
  invalidAt(value, 'schema.instance_table')
})

test('timestamps require RFC3339 timezone and valid calendar dates', () => {
  for (const timestamp of ['2026-02-01T10:00:00', '2026-02-30T10:00:00Z', '2026-02-01T24:00:00Z', '2026-02-01T10:00:00+25:00', '2026-02-01T10:00:00.1234567Z']) {
    const value = request()
    value.predict.instance_table.rows[0][2] = timestamp
    invalidAt(value, 'predict.instance_table.rows[0][2]')
  }
  for (const timestamp of ['2024-02-29T10:00:00Z', '2026-02-01T10:00:00.123456-03:30']) assert.equal(isRfc3339Timestamp(timestamp), true)
})

test('table rows must match column count and have unique column names', () => {
  const value = request()
  value.predict.instance_table.rows[0].pop()
  invalidAt(value, 'predict.instance_table.rows[0]')
  value.context.instance_table.columns[1] = 'customer_id'
  invalidAt(value, 'context.instance_table.columns')
})

test('predict columns must cover all schema columns in any order', () => {
  const value = request()
  value.predict.instance_table.columns.pop()
  value.predict.instance_table.rows[0].pop()
  invalidAt(value, 'predict.instance_table.columns')
  const reordered = request()
  reordered.predict.instance_table.columns.reverse()
  reordered.predict.instance_table.rows[0].reverse()
  assert.equal(validateStructuredEnvelope(reordered).valid, true)
})

test('relational requests require an associated schema and actual context table', () => {
  const value = request()
  value.model = 'kumo-relational'
  invalidAt(value, 'context')
  value.schema.purchases = { columns: { customer_id: { dtype: 'int64' } } }
  invalidAt(value, 'context.purchases')
})

test('output fields must be supported by the selected task', () => {
  const value = request('kumo-relational')
  value.output.fields = ['logits']
  invalidAt(value, 'output.fields')
  value.task = 'regression'
  value.output.fields = ['probabilities']
  invalidAt(value, 'output.fields')
  value.output.fields = ['prediction']
  assert.equal(validateStructuredEnvelope(value).valid, true)
})

test('management models and validate routes stay local and capability remains hidden', async context => {
  const { registry, call } = await management(context)
  const models = await (await call('/structured/models')).json()
  assert.deepEqual(models.models.map(model => model.id), ['kumo-relational', 'kumo-tabular'])
  assert.ok(models.models.every(model => model.verified === false && model.tasks.includes('regression')))
  assert.deepEqual(registry.capabilities(), [])
  assert.deepEqual(registry.capabilities({ includeHidden: true }), [{ id: 'tabular.predict', state: 'hidden', evidence: { level: 'SOURCE' } }])
  assert.deepEqual(await (await call('/structured/validate', request())).json(), { valid: true, errors: [], normalized: request() })
  const invalid = request()
  delete invalid.schema
  const response = await call('/structured/validate', invalid)
  assert.equal(response.status, 200)
  assert.equal((await response.json()).valid, false)
  const unknown = await call('/structured/validate', { ...request(), extra: true })
  assert.equal(unknown.status, 400)
  assert.equal((await unknown.json()).error.code, 'LH_INVALID_INPUT')
  const snapshot = (await registry.snapshot())[0].state
  assert.equal(snapshot.verified, false)
  assert.match(snapshot.reason, /not been verified/)
})

test('missing invocation port returns actual HTTP 503 with verified:false reason', async context => {
  const { call } = await management(context)
  const response = await call('/structured/predict', request())
  assert.equal(response.status, 503)
  const value = await response.json()
  assert.equal(value.error.code, 'LH_NOT_READY')
  assert.deepEqual(value.error.details, { reason: 'verified:false', verified: false, model: 'kumo-tabular' })
  const module = createStructuredModule({})
  await assert.rejects(module.routes.find(route => route.path === '/structured/predict').handle({ body: request() }), error => error instanceof LocalHubError && error.status === 503 && error.details.reason === 'verified:false')
  module.close()
})

test('injected local HTTP transport forwards a normalized envelope and normalizes real response bytes', async context => {
  const received = []
  const upstream = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    received.push({ method: req.method, path: req.url, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) })
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ predictions: { format: 'arrays', columns: ['prediction', 'probabilities'], rows: [[false, [0.8, 0.2]]] }, warnings: ['Local transport check only'], modelInfo: { verified: true } }))
  })
  const address = await listen(upstream, context)
  const { registry, call } = await management(context, { invoke: (envelope, { signal, endpoint }) => {
    assert.equal(endpoint, HOSTED_ENDPOINTS['kumo-tabular'])
    return fetch(`${address}/v1/predictions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(envelope), signal })
  } })
  const response = await call('/structured/predict', request())
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { rows: [{ prediction: false, probabilities: [0.8, 0.2] }], warnings: ['Local transport check only'], modelInfo: { id: 'kumo-tabular', task: 'binary_classification', verified: false } })
  assert.deepEqual(received, [{ method: 'POST', path: '/v1/predictions', body: request() }])
  assert.equal((await registry.snapshot())[0].state.verified, false)
})

test('local upstream failure and malformed response become fixed LocalHubError projections', async context => {
  const upstream = createServer((req, res) => {
    req.resume()
    if (req.url === '/failed') { res.writeHead(500); res.end('private upstream failure') }
    else { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ predictions: [] })) }
  })
  const address = await listen(upstream, context)
  for (const path of ['/failed', '/malformed']) {
    const module = createStructuredModule({}, { invoke: (envelope, { signal }) => fetch(`${address}${path}`, { method: 'POST', body: JSON.stringify(envelope), signal }) })
    await assert.rejects(module.routes.find(route => route.path === '/structured/predict').handle({ body: request() }), error => error instanceof LocalHubError && error.code === 'LH_OPERATION_FAILED' && error.status === 502)
    module.close()
  }
})

test('closing a module is idempotent and all routes reject further use', async () => {
  const module = createStructuredModule({})
  module.close()
  module.close()
  assert.equal(module.snapshot().state, 'closed')
  for (const route of module.routes) await assert.rejects(Promise.resolve().then(() => route.handle({ body: request() })), error => error instanceof LocalHubError && error.code === 'LH_CLOSED')
})

function tabular() {
  return {
    model: 'kumo-tabular', task: { kind: 'regression', target: { column_name: 'units', dtype: 'float64' } },
    schema: { instance_table: { columns: { hours: { dtype: 'int64', stype: 'numerical' }, units: { dtype: 'float64', stype: 'numerical' } } } },
    context: { instance_table: { format: 'arrays', columns: ['hours', 'units'], rows: [[1, 21], [2, 43]] } },
    predict: { instance_table: { format: 'arrays', columns: ['hours'], rows: [[3], [4]] } },
    output: { fields: ['prediction'] }, metadata: { request_id: 'test-request' },
  }
}

test('SDK scoring rows omit the target and preserve the declared feature schema', () => {
  const sample = tabular()
  assert.deepEqual(createStructuredEnvelope(sample), sample)
  sample.predict.instance_table.columns.push('units')
  invalidAt(sample, 'predict.instance_table.columns')
  const missing = tabular()
  missing.task.target.column_name = 'not_a_column'
  invalidAt(missing, 'task.target')
})

test('hosted predictions use fixed NVIDIA URLs, enforce access and align rows without disclosing a key', async context => {
  const key = 'ofm-test-only-key'
  const config = { enabled: true, providers: { nvidia_nim: { enabled: true, apiKey: key } } }
  const ports = starred => ({ nvidiaAggregate: () => config, nvidiaAccess: () => ({ available: true, mode: 'worker', authorized: true, starred, checkedAt: Date.now() }) })
  let calls = 0, duplicate = false
  const send = async (url, options) => {
    calls++
    assert.equal(url, HOSTED_ENDPOINTS['kumo-tabular'])
    assert.equal(options.headers.authorization, 'Bearer ' + key)
    assert.equal(options.redirect, 'error')
    assert.deepEqual(JSON.parse(options.body), tabular())
    return Response.json({ predictions: [{ row_index: 1, prediction: 80 }, { row_index: duplicate ? 1 : 0, prediction: 62 }], warnings: [key] })
  }
  const denied = await management(context, structuredHost(ports(false), send))
  assert.equal((await denied.call('/structured/predict', tabular())).status, 403)
  const { call, registry } = await management(context, structuredHost(ports(true), send))
  assert.equal(registry.capabilities()[0].state, 'experimental')
  assert.equal((await call('/structured/validate', tabular())).status, 200)
  assert.equal((await call('/structured/predict', request())).status, 400)
  config.providers.nvidia_nim.baseUrl = 'https://custom.invalid/v1'
  assert.equal((await call('/structured/predict', tabular())).status, 503)
  delete config.providers.nvidia_nim.baseUrl
  assert.equal(calls, 0)
  const result = await (await call('/structured/predict', tabular())).json()
  assert.deepEqual(result.rows, [{ prediction: 62 }, { prediction: 80 }])
  assert.equal(result.modelInfo.verified, false)
  assert.ok(!JSON.stringify(result).includes(key))
  duplicate = true
  assert.equal((await call('/structured/predict', tabular())).status, 502)
})
