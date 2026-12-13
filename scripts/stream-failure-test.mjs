/** Shared transport and all three forwarding protocols, using loopback-only providers. */
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { getEventListeners } from 'node:events'

await test('classified stream failures survive every local forwarding protocol', async t => {
  const originalBase = process.env.OUR_FREE_MODEL_BASE
  const originalKilo = process.env.OUR_FREE_MODEL_KILO_BASE
  let reply = ': heartbeat\n\n'
  const upstream = http.createServer((req, res) => {
    if (typeof reply === 'function') return reply(req, res)
    req.resume()
    req.on('end', () => { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.end(reply) })
  })
  t.after(async () => {
    if (originalBase === undefined) delete process.env.OUR_FREE_MODEL_BASE
    else process.env.OUR_FREE_MODEL_BASE = originalBase
    if (originalKilo === undefined) delete process.env.OUR_FREE_MODEL_KILO_BASE
    else process.env.OUR_FREE_MODEL_KILO_BASE = originalKilo
    upstream.closeAllConnections()
    await new Promise(resolve => upstream.close(resolve))
  })
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${upstream.address().port}`
  process.env.OUR_FREE_MODEL_BASE = base
  process.env.OUR_FREE_MODEL_KILO_BASE = base
  const { readHead, readRemainder, readSse, postStreamed, classifyFailure } = await import('../src/http.js')
  const { postSealedStreamed, resolveTurnTimeoutMs, DEFAULT_TURN_TIMEOUT_MS, MIN_TURN_TIMEOUT_MS } = await import('../src/eac.js')
  const { postKiloStreamed } = await import('../src/kilo.js')
  const { postAggregateStreamed } = await import('../src/aggregate.js')
  const { foldForwardOutcome } = await import('../src/core/completion.js')
  const { startForwardServer } = await import('../src/forward.js')
  const { readStream } = await import('../src/stream.js')
  const body = { model: 'fixture', messages: [{ role: 'user', content: 'OK' }], stream: true }
  const gate = { error: { type: 'permission_error', code: 'insufficient_quota', message: 'OpenCode free tier rejected this request' } }
  const options = { body, onData: () => {}, timeoutMs: 2000 }
  const posters = {
    anonymous: () => postStreamed({ ...options, path: '/chat/completions', session: 'fixture' }),
    EAC: () => postSealedStreamed({ ...options, credential: { mode: 'direct', base, apiKey: 'fixture' } }),
    Kilo: () => postKiloStreamed(options),
    aggregate: () => postAggregateStreamed({ ...options, config: { enabled: true, providers: { openai_api: { enabled: true, apiKey: 'fixture', baseUrl: base } } }, providerId: 'openai_api', modelId: 'fixture' }),
  }
  for (const [name, post] of Object.entries(posters)) {
    for (const formatted of [false, true]) await t.test(`${name}: heartbeat followed by ${formatted ? 'multiline' : 'compact'} JSON refusal`, async () => {
      reply = ': heartbeat\r\n\r\n' + JSON.stringify(gate, null, formatted ? 2 : undefined)
      await assert.rejects(post, error => error.code === 'PERMISSION_DENIED')
    })
  }
  await t.test('permission, exhausted quota, and temporary rate limit remain distinct', () => {
    assert.equal(classifyFailure(undefined, gate).code, 'PERMISSION_DENIED')
    assert.equal(classifyFailure(undefined, { error: { type: 'insufficient_quota', message: 'budget exhausted' } }).code, 'QUOTA_EXHAUSTED')
    assert.equal(classifyFailure(429, { error: { message: 'try later' } }, 2300).providerRetryAfterMs, 2300)
  })
  await t.test('an embedded error type classifies without a status to lean on', () => {
    for (const status of [200, undefined]) {
      assert.equal(classifyFailure(status, { error: { type: 'invalid_request_error', message: 'fixture refusal' } }).code, 'CLIENT_ERROR')
      assert.equal(classifyFailure(status, { error: { type: 'authentication_error', message: 'fixture refusal' } }).code, 'INVALID_CREDENTIAL')
      assert.equal(classifyFailure(status, { error: { type: 'rate_limit_error', message: 'fixture refusal' } }).code, 'RATE_LIMIT')
    }
    // The status branches keep their existing reading, including 401 and 429.
    assert.equal(classifyFailure(401, { error: { type: 'invalid_request_error', message: 'bad key' } }).code, 'INVALID_CREDENTIAL')
    assert.equal(classifyFailure(401, { error: { type: 'authentication_error', message: 'bad key' } }).code, 'INVALID_CREDENTIAL')
    assert.equal(classifyFailure(429, { error: { type: 'rate_limit_error', message: 'slow down' } }).code, 'RATE_LIMIT')
    assert.equal(classifyFailure(408, { error: { type: 'invalid_request_error', message: 'fixture refusal' } }).code, 'SERVER')
    assert.equal(classifyFailure(425, { error: { type: 'invalid_request_error', message: 'fixture refusal' } }).code, 'SERVER')
    // The dedicated branches stay ahead of the new type mapping.
    assert.equal(classifyFailure(200, { error: { type: 'permission_error', message: 'refused' } }).code, 'PERMISSION_DENIED')
    assert.equal(classifyFailure(200, { error: { type: 'RegionError', message: 'excluded' } }).code, 'REGION_BLOCKED')
    assert.equal(classifyFailure(200, { error: { type: 'FreeTierError', message: 'client gate' } }).code, 'LANE_LOCKED')
    assert.equal(classifyFailure(200, { error: { type: 'AuthorizationRequired', message: 'login' } }).code, 'AUTHORIZATION_REQUIRED')
    assert.equal(classifyFailure(200, { error: { type: 'ModelError', message: 'gone' } }).code, 'SERVER')
    assert.equal(classifyFailure(200, { error: { type: 'FreeUsageLimitError', message: 'spent' } }).code, 'RATE_LIMIT')
    assert.equal(classifyFailure(200, { error: { type: 'insufficient_quota', message: 'spent' } }).code, 'QUOTA_EXHAUSTED')
    assert.equal(classifyFailure(401, { error: { message: '<!doctype html><html>blocked</html>' } }).code, 'CLIENT_ERROR')
    // A generic type must not outrank a dedicated type or description that
    // arrives in the same envelope.
    const unavailable = classifyFailure(200, { error: { type: 'invalid_request_error', message: 'Model is unavailable.' } })
    assert.equal(unavailable.code, 'SERVER')
    assert.equal(unavailable.unavailable, true)
    assert.equal(classifyFailure(201, { error: { type: 'rate_limit_error', message: "OpenCode's free tier can only be used from within OpenCode." } }).code, 'LANE_LOCKED')
    const authorization = classifyFailure(undefined, { error: { type: 'rate_limit_error', message: '需要 GitHub 授权，请先登录', reason: 'missing' } })
    assert.equal(authorization.code, 'AUTHORIZATION_REQUIRED')
    assert.equal(authorization.reason, 'missing')
    // Every 2xx and null classifies by the embedded type; a 5xx never does.
    for (const status of [null, 201]) {
      assert.equal(classifyFailure(status, { error: { type: 'invalid_request_error', message: 'fixture refusal' } }).code, 'CLIENT_ERROR')
      assert.equal(classifyFailure(status, { error: { type: 'authentication_error', message: 'fixture refusal' } }).code, 'INVALID_CREDENTIAL')
      assert.equal(classifyFailure(status, { error: { type: 'rate_limit_error', message: 'fixture refusal' } }).code, 'RATE_LIMIT')
    }
    for (const type of ['invalid_request_error', 'authentication_error', 'rate_limit_error']) {
      assert.equal(classifyFailure(500, { error: { type, message: 'fixture refusal' } }).code, 'SERVER', `500 ${type} keeps its retryable reading`)
    }
  })
  await t.test('TRAE embedded 4xx and body-size errors stay outside server retries (#1055)', () => {
    for (const status of [undefined, null, 200]) {
      for (const message of ['Error code: 413', 'EntryTooBig', 'Request Entity Too Large', 'Payload Too Large']) {
        const error = classifyFailure(status, { error: { code: 3003, message } })
        assert.equal(error.code, 'CLIENT_ERROR')
        assert.equal(error.status, 413)
      }
      assert.equal(classifyFailure(status, { code: 3003, message: 'Error code: 422 invalid body' }).code, 'CLIENT_ERROR')
      for (const message of ['Error code: 503', 'Error code: 408', 'code=3003 temporary failure']) {
        assert.equal(classifyFailure(status, { message }).code, 'SERVER')
      }
    }
    assert.equal(classifyFailure(503, { message: 'EntryTooBig' }).code, 'SERVER')
  })
  await t.test('fragmented UTF-8, BOM, CRLF and multiline data retain complete payloads', async () => {
    const frames = []
    const payload = '\uFEFF: heartbeat\r\n\r\ndata: {"text":\r\ndata: "你好"}\r\n\r\ndata: [DONE]\r\n\r\n'
    const bytes = new TextEncoder().encode(payload)
    async function* source() { for (const byte of bytes) yield Uint8Array.of(byte) }
    await readSse(source(), value => frames.push(JSON.parse(value)))
    assert.deepEqual(frames, [{ text: '你好' }])
  })
  await t.test('DONE cancels a real ReadableStream without waiting for EOF or leaking following frames', async () => {
    let cancelled = false
    const source = new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode('data: {"text":"OK"}\n\ndata: [DONE]\n\ndata: {"text":"late"}\n\n')) },
      cancel() { cancelled = true },
    })
    const output = []
    await readSse(source, value => output.push(JSON.parse(value)), undefined, 2000)
    assert.deepEqual(output, [{ text: 'OK' }])
    assert.equal(cancelled, true)
  })
  await t.test('a held read observes its idle deadline and cancels the reader', async () => {
    let cancelled = false
    const source = new ReadableStream({ cancel() { cancelled = true } })
    await assert.rejects(() => readSse(source, () => {}, undefined, 25), error => error.code === 'TIMEOUT')
    assert.equal(cancelled, true)
  })
  await t.test('non-SSE bodies that stall past the sniff window time out and close the connection', { timeout: 5000 }, async t => {
    const { attachHostLocalProvider } = await import('../src/local-models.js')
    const config = attachHostLocalProvider({}, {
      credential: 'x'.repeat(32), catalog: [{ modelId: 'fixture', kind: 'chat' }],
      withConnection: async (_, use) => use({ baseUrl: base, headers: {} }),
    })
    const local = () => postAggregateStreamed({ ...options, config, providerId: 'ofm_local', modelId: 'fixture' })
    const previous = { reply, timeoutMs: options.timeoutMs }
    t.after(() => { reply = previous.reply; options.timeoutMs = previous.timeoutMs })
    options.timeoutMs = 150
    for (const [name, post] of [['anonymous', posters.anonymous], ['aggregate', posters.aggregate], ['Local Hub', local]]) {
      const closed = new Promise(resolve => {
        reply = (req, res) => {
          req.resume()
          res.once('close', resolve)
          res.writeHead(200, { 'content-type': 'application/json' })
          res.write(`{"id":"stalled","pad":"${'a'.repeat(6000)}`)
        }
      })
      await assert.rejects(post, { code: 'TIMEOUT' }, name)
      await closed
    }
  })
  await t.test('large JSON can outlive one idle interval while bytes keep arriving', async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
    const text = `{"pad":"${'x'.repeat(4087)}界${'y'.repeat(1024 * 1024)}"}`
    const bytes = Buffer.from(text)
    // Byte 4096 splits 界. Deliver a chunk every 80 ms for several idle windows.
    let offset = 4096
    const source = new ReadableStream({
      start(c) { c.enqueue(bytes.subarray(0, offset)) },
      async pull(c) {
        await new Promise(resolve => setImmediate(resolve))
        t.mock.timers.tick(80)
        c.enqueue(bytes.subarray(offset, offset + 262144))
        offset += 262144
        if (offset >= bytes.length) c.close()
      },
    }, { highWaterMark: 0 })
    const head = await readHead(source, 4096, { timeoutMs: 100 })
    assert.ok(await readRemainder(head, undefined, 100) === text, 'preserves the split UTF-8 character and all following bytes')
    assert.equal(source.locked, false)
  })
  await t.test('empty chunks cannot keep a stalled non-SSE body alive', async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
    let remaining = 4
    const source = new ReadableStream({
      start(c) { c.enqueue(Buffer.from('{"x":"' + 'a'.repeat(4096))) },
      async pull(c) {
        await new Promise(resolve => setImmediate(resolve))
        t.mock.timers.tick(60)
        c.enqueue(new Uint8Array(0))
        if (--remaining === 0) c.close()
      },
    }, { highWaterMark: 0 })
    const head = await readHead(source, 4096, { timeoutMs: 100 })
    await assert.rejects(readRemainder(head, undefined, 100), { code: 'TIMEOUT' })
    assert.equal(source.locked, false)
  })
  for (const abort of [false, true]) await t.test(`non-SSE ${abort ? 'abort' : 'timeout'} survives a pending cancel`, { timeout: 2000 }, async () => {
    let cancels = 0
    const source = new ReadableStream({
      start(c) { c.enqueue(Buffer.from('{"x":"' + 'a'.repeat(4096))) },
      cancel() { cancels++; return new Promise(() => {}) },
    })
    const controller = new AbortController()
    const head = await readHead(source, 4096, { timeoutMs: 100 })
    const result = readRemainder(head, controller.signal, 50)
    if (abort) controller.abort()
    await assert.rejects(result, { code: abort ? 'ABORTED' : 'TIMEOUT' })
    assert.equal(cancels, 1)
    assert.equal(source.locked, false)
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
  })
  // Issue #433: the lane's only bound used to be a bare 300s constant. It is now
  // configurable, and what the user reads must be the deadline that actually
  // applied -- not the constant.
  await t.test('the turn deadline resolver honours an override and refuses a disabling one', () => {
    assert.equal(resolveTurnTimeoutMs(undefined), DEFAULT_TURN_TIMEOUT_MS)
    assert.equal(resolveTurnTimeoutMs(''), DEFAULT_TURN_TIMEOUT_MS)
    assert.equal(resolveTurnTimeoutMs('45000'), 45000)
    assert.equal(resolveTurnTimeoutMs('45000.9'), 45000)
    // A zero/negative/non-finite value must not disable the only bound.
    for (const bad of ['0', '-5', 'soon', 'Infinity', 'NaN']) {
      assert.equal(resolveTurnTimeoutMs(bad), DEFAULT_TURN_TIMEOUT_MS, `${bad} falls back`)
    }
    // A positive but absurdly small value is clamped, not honoured literally.
    assert.equal(resolveTurnTimeoutMs('1'), MIN_TURN_TIMEOUT_MS)
  })
  await t.test('the EAC turn reports the deadline it actually applied, not the constant', async () => {
    const server = http.createServer((req, res) => {
      req.resume()
      // Accept the request, send headers, then hold the stream open forever.
      req.on('end', () => { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write(': keepalive\n\n') })
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    try {
      const base = `http://127.0.0.1:${server.address().port}`
      const started = Date.now()
      const failure = await postSealedStreamed({
        credential: { mode: 'direct', base, apiKey: 'fixture' },
        body: { model: 'fixture', messages: [{ role: 'user', content: 'OK' }], stream: true },
        onData: () => {},
        timeoutMs: 1500,
      }).then(() => undefined, error => error)
      const elapsed = Date.now() - started
      assert.equal(failure?.code, 'TIMEOUT')
      // The message must name the applied deadline (2s once rounded from 1500ms),
      // not the 300s constant -- this is the part that failed before the fix.
      assert.match(failure.message, /no progress for 2s/)
      assert.doesNotMatch(failure.message, /no progress for 300s/)
      assert.ok(elapsed < 5000, `bounded by the override, took ${elapsed}ms`)
    } finally {
      server.closeAllConnections()
      await new Promise(resolve => server.close(resolve))
    }
  })
  await t.test('caller abort is preserved while the next read is pending', async () => {
    let start
    const reading = new Promise(resolve => { start = resolve })
    let cancelled = false
    const source = new ReadableStream({ pull() { start() }, cancel() { cancelled = true } })
    const controller = new AbortController()
    const result = readSse(source, () => {}, controller.signal, 2000)
    await reading
    controller.abort()
    await assert.rejects(result, error => error.code === 'ABORTED')
    assert.equal(cancelled, true)
  })
  await t.test('an in-stream invalid_request_error is a client failure, not a retryable server one', async () => {
    async function* frames() {
      yield JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'fixture refusal' } })
    }
    await assert.rejects(
      async () => { for await (const chunk of readStream(frames(), 'chat', new Map())) void chunk },
      error => error.code === 'CLIENT_ERROR' && error.type === 'invalid_request_error',
    )
  })
  await t.test('in-stream generic types leave dedicated judgements in front', async () => {
    const cases = [
      { type: 'invalid_request_error', message: 'Model is unavailable.', code: 'SERVER', unavailable: true },
      { type: 'rate_limit_error', message: "OpenCode's free tier can only be used from within OpenCode.", code: 'LANE_LOCKED' },
      { type: 'rate_limit_error', message: '需要 GitHub 授权，请先登录', reason: 'missing', code: 'AUTHORIZATION_REQUIRED' },
    ]
    for (const fixture of cases) {
      async function* frames() {
        yield JSON.stringify({ type: 'error', error: { type: fixture.type, message: fixture.message, ...(fixture.reason ? { reason: fixture.reason } : {}) } })
      }
      await assert.rejects(
        async () => { for await (const chunk of readStream(frames(), 'chat', new Map())) void chunk },
        error => error.code === fixture.code
          && (fixture.unavailable === undefined || error.unavailable === fixture.unavailable)
          && (fixture.reason === undefined || error.reason === fixture.reason),
      )
    }
  })
  for (const wire of ['chat', 'messages', 'responses']) await t.test(`${wire}: named tool metadata reports progress once without argument deltas`, async () => {
    const event = name => wire === 'chat'
      ? { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_progress', function: { ...(name ? { name } : {}) } }] } }] }
      : wire === 'messages'
        ? { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'call_progress', ...(name ? { name } : {}) } }
        : { type: 'response.output_item.added', output_index: 0, item: { type: 'function_call', call_id: 'call_progress', ...(name ? { name } : {}) } }
    let progress = 0
    const output = []
    async function* frames() { for (const name of ['', 'test_tool', 'test_tool']) yield JSON.stringify(event(name)) }
    for await (const chunk of readStream(frames(), wire, new Map(), undefined, { onProgress: () => progress++ })) output.push(chunk)
    assert.equal(progress, 1, 'incomplete and repeated metadata must not keep an idle call alive')
    assert.equal(output.some(chunk => chunk.type === 'tool-call-delta'), false)
    assert.ok(output.some(chunk => chunk.type === 'block-end' && chunk.block?.name === 'test_tool'))
  })
  let chunks = []
  let thrown
  const forward = await startForwardServer({
    config: () => ({ host: '127.0.0.1', port: 0, enabled: true, key: 'fixture' }),
    modelRows: () => [],
    complete: async (_request, onChunk = () => {}) => {
      const outcome = { text: '', toolCalls: [] }
      for (const chunk of chunks) { onChunk(chunk); foldForwardOutcome(outcome, chunk) }
      if (thrown) throw thrown
      return outcome
    },
  })
  t.after(() => forward.close())
  const protocols = { chat: '/v1/chat/completions', responses: '/v1/responses', messages: '/v1/messages' }
  const cases = [
    ['LANE_LOCKED', 403], ['PERMISSION_DENIED', 403], ['INVALID_CREDENTIAL', 401],
    ['QUOTA_EXHAUSTED', 429], ['RATE_LIMIT', 429], ['TIMEOUT', 504], ['ABORTED', 400], ['EAC_UPSTREAM_FAILED', 502], ['NO_PROGRESS', 504],
  ]
  for (const [protocol, path] of Object.entries(protocols)) for (const stream of [false, true]) {
    await t.test(`${protocol} stream=${stream}: a thrown permission refusal is not an empty answer`, async () => {
      chunks = []
      thrown = Object.assign(new Error('refused'), { code: 'PERMISSION_DENIED' })
      try {
        const response = await fetch(`http://127.0.0.1:${forward.port}${path}`, {
          method: 'POST', headers: { authorization: 'Bearer fixture', 'content-type': 'application/json', origin: 'https://client.example.invalid' },
          body: JSON.stringify({ ...body, input: 'OK', max_tokens: 100, stream }),
        })
        assert.equal(response.status, 403)
        assert.equal(response.headers.get('access-control-allow-origin'), '*')
        assert.equal((await response.json()).error.code, 'PERMISSION_DENIED')
      } finally { thrown = undefined }
    })
    for (const [code, status] of cases) await t.test(`${protocol} stream=${stream}: ${code} keeps its HTTP status and code`, async () => {
      const failure = { message: 'classified fixture', code, ...(code === 'RATE_LIMIT' ? { providerRetryAfterMs: 2300 } : {}), privateField: 'must-not-leak' }
      chunks = [{ type: 'usage', usage: { inputTokens: 0, outputTokens: 0 } }, { type: 'finish', reason: { kind: code === 'ABORTED' ? 'aborted' : 'error', failure } }]
      const response = await fetch(`http://127.0.0.1:${forward.port}${path}`, {
        method: 'POST', headers: { authorization: 'Bearer fixture', 'content-type': 'application/json', origin: 'https://client.example.invalid' },
        body: JSON.stringify({ ...body, input: 'OK', max_tokens: 100, stream }),
      })
      assert.equal(response.status, status)
      assert.equal(response.headers.get('access-control-allow-origin'), '*', 'browser callers can read classified failures')
      const value = await response.json()
      assert.equal(value.error.code, code)
      assert.equal(value.error.privateField, undefined)
      if (code === 'RATE_LIMIT') assert.equal(response.headers.get('retry-after'), '3')
      if (['LANE_LOCKED', 'QUOTA_EXHAUSTED', 'EAC_UPSTREAM_FAILED', 'NO_PROGRESS'].includes(code)) assert.equal(response.headers.get('x-should-retry'), 'false')
    })
    if (stream) await t.test(`${protocol}: a failure after content stays an error event`, async () => {
      chunks = [{ type: 'text-delta', text: 'partial', index: 0 }, { type: 'finish', reason: { kind: 'error', failure: { code: 'LANE_LOCKED', message: 'rejected' } } }]
      const response = await fetch(`http://127.0.0.1:${forward.port}${path}`, {
        method: 'POST', headers: { authorization: 'Bearer fixture', 'content-type': 'application/json' },
        body: JSON.stringify({ ...body, input: 'OK', max_tokens: 100, stream: true }),
      })
      assert.equal(response.status, 200)
      const text = await response.text()
      assert.ok(text.includes('LANE_LOCKED'))
      const payloads = text.split('\n').filter(row => row.startsWith('data: ')).map(row => row.slice(6)).filter(row => row !== '[DONE]')
      async function* frames() { yield* payloads }
      await assert.rejects(async () => { for await (const _ of readStream(frames(), protocol === 'messages' ? 'messages' : protocol === 'responses' ? 'responses' : 'chat', new Map())) {} })
    })
  }
})
