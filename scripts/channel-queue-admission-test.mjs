import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const collect = async iterable => {
  const chunks = []
  for await (const chunk of iterable) chunks.push(chunk)
  return chunks
}

async function verifyQueueWaits({ label, wrap, QueuedError, checkResponse, delay }) {
  assert.equal(delay({ isQueued: true, retryAfterSeconds: 60 }), 60_000)
  assert.equal(delay({ isQueued: true, retryAfterSeconds: 120 }), 90_000)
  for (const prepared of [false, true]) {
    for (const status of [200, 403]) {
      let now = 0
      let attempts = 0
      const sleeps = []
      const states = []
      const adapter = wrap({ onQueueWait: state => states.push(state) }, () => {
        const stream = async function* () {
          if (++attempts === 1) {
            const checked = await checkResponse(Response.json({ code: '10605', message: JSON.stringify({ isQueued: true }) }, {
              status, headers: { 'retry-after': '60' },
            }))
            await checked.text()
            assert.fail('queue response was accepted')
          }
          yield { type: 'text-delta', text: 'ok' }
        }
        return { stream, prepareCall: async () => ({ stream }) }
      }, {
        now: () => now,
        sleep: async milliseconds => {
          assert.equal(states.at(-1).retryAfterMs, milliseconds)
          sleeps.push(milliseconds)
          now += milliseconds
        },
      })
      const call = prepared ? await adapter.prepareCall() : adapter
      assert.equal((await collect(call.stream({ model: 'fixture-model' })))[0].text, 'ok')
      assert.deepEqual(sleeps, [60_000])
      assert.equal(attempts, 2)
      assert.equal(states[0].model, 'fixture-model')
      assert.equal(states[0].attempt, 1)
    }
  }
  const controller = new AbortController()
  let cancelledAttempts = 0
  const cancelled = wrap({ onQueueWait: () => controller.abort(new Error('fixture queue cancelled')) }, () => ({
    async *stream() {
      cancelledAttempts++
      throw new QueuedError('queued', { queueInfo: { isQueued: true }, retryAfterMs: 60_000 })
    },
  }))
  await assert.rejects(collect(cancelled.stream({ model: 'fixture', signal: controller.signal })))
  assert.equal(cancelledAttempts, 1)
  let elapsed = 0
  let timeoutAttempts = 0
  const timed = wrap({}, () => ({
    async *stream() {
      timeoutAttempts++
      throw new QueuedError('queued', { queueInfo: { isQueued: true }, retryAfterMs: 120_000 })
    },
  }), { now: () => elapsed, sleep: async milliseconds => {
    assert.equal(milliseconds, 90_000)
    elapsed += milliseconds
  } })
  await assert.rejects(collect(timed.stream({ model: 'fixture' })), error => error.code === 'QUEUE')
  assert.equal(elapsed, 30 * 60_000)
  assert.equal(timeoutAttempts, 20)
  console.log(`ok  ${label}: Retry-After 60s, 90s cap, visible wait state, direct/prepared, cancellation and deadline`)
}

const anthropicResponse = (ack = false) => new Response([
  ...(ack ? ['data: {"code":0}\n\n'] : []),
  'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}\n\n',
  'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\n',
  'event: message_stop\ndata: {"type":"message_stop"}\n\n',
].join(''), { headers: { 'content-type': 'text/event-stream' } })

async function verifyZcodeAdmission({ label, create, isAcknowledgment }) {
  for (const payload of [{ code: 0 }, { code: '0', data: null }, { code: 0, data: {}, msg: 'success' },
    { code: 0, result: { route: null, content: [] }, request_id: 'fixture' }]) {
    assert.equal(isAcknowledgment(200, payload), true)
    assert.equal(isAcknowledgment(403, payload), false)
  }
  for (const payload of [{ code: 1005 }, { code: 0, data: { route: 'fixture-route' } },
    { code: 0, content: [{ type: 'text', text: 'ok' }] }, { code: 0, message: { content: 'ok' } }]) {
    assert.equal(isAcknowledgment(200, payload), false)
  }
  for (const response of [
    () => Response.json({ code: 0 }),
    () => Response.json({ code: 0, data: {}, msg: 'success' }),
    () => new Response('{"code":0}', { headers: { 'content-type': 'text/event-stream' } }),
    () => new Response('data: {"code":0}\n\n', { headers: { 'content-type': 'text/event-stream' } }),
  ]) {
    const sent = []
    const marked = []
    const adapter = create({ response: () => response(), sent, marked })
    await assert.rejects(collect(adapter.stream({ model: 'GLM-5.3', messages: [] })), error =>
      error.code === 'QUOTA_EXCEEDED' && /admission|准入/.test(error.message) && !/明日|次日|重置|tomorrow/.test(error.message))
    assert.deepEqual(sent, ['Bearer fixture-a'])
    assert.deepEqual(marked, [], 'an acknowledgment must not create a daily model lock')
  }
  for (const code of [1005, 1113]) {
    const sent = []
    const marked = []
    const adapter = create({
      sent, marked,
      response: index => index === 1 ? Response.json({ code, msg: code === 1005 ? 'exceed quota limit' : '余额不足' }, { status: 429 }) : anthropicResponse(),
    })
    assert.ok((await collect(adapter.stream({ model: 'GLM-5.3', messages: [] }))).some(chunk => chunk.text === 'ok'))
    assert.deepEqual(sent, ['Bearer fixture-a', 'Bearer fixture-b'])
    assert.equal(marked.length, 1)
    assert.equal(marked[0][0], 'a')
    assert.equal(marked[0][1], 'GLM-5.3')
    assert.ok(marked[0][2] > Date.now())
  }
  const sent = []
  const marked = []
  const adapter = create({ response: () => anthropicResponse(true), sent, marked })
  assert.ok((await collect(adapter.stream({ model: 'GLM-5.3', messages: [] }))).some(chunk => chunk.text === 'ok'))
  assert.deepEqual(marked, [])
  console.log(`ok  ${label}: code:0 JSON/raw/SSE admission failure, no account switch/day lock, real 1005/1113 rotation, ack followed by content`)
}

function zcodePool(marked) {
  const rows = ['a', 'b'].map(id => ({
    entry: { id, provider: 'zcode', enabled: true, modelRateLimits: {} },
    credential: { zcode_jwt: `fixture-${id}`, device_mid: 'fixture', access_token: `fixture-${id}` },
  }))
  return {
    rows,
    getAvailableAccount: async (_provider, _model, excluded = new Set()) => rows.find(row => !excluded.has(row.entry.id)) ?? null,
    updateModelRateLimit: async (...args) => marked.push(args),
  }
}

export async function verifyLegacyQueueAdmission() {
  const queue = await import('../vendor/channel-pack/src/queue-rotation.ts')
  const signals = await import('../vendor/channel-pack/src/model-queue.ts')
  const zcode = await import('../vendor/channel-pack/src/zcode-adapter.ts')
  await verifyQueueWaits({
    label: 'legacy queue',
    wrap: (options, create, timing) => queue.withQueueAccountRotation('fixture', options, create, timing),
    QueuedError: signals.ModelQueuedError, checkResponse: signals.checkQueuedResponse, delay: signals.queueDelayMs,
  })
  await verifyZcodeAdmission({
    label: 'legacy ZCode', isAcknowledgment: zcode.isZcodeEmptyAcknowledgment,
    create: ({ response, sent, marked }) => {
      const pool = zcodePool(marked)
      return new zcode.ZcodeAdapter({
        credentialRef: 'fixture', resolveCredential: async () => pool.rows[0].credential,
        currentAccountId: () => 'a', accountPool: pool,
        gate: { run: async (_model, task) => task() },
        fetchImpl: async (_url, init) => {
          sent.push(new Headers(init.headers).get('authorization'))
          return response(sent.length)
        },
      })
    },
  })
}

export async function verifyNativeQueueAdmission() {
  const queue = await import('../src/accounts/core/queue.js')
  const signals = await import('../src/accounts/core/upstream-signals.js')
  const errors = await import('../src/accounts/core/errors.js')
  const zcode = await import('../src/accounts/providers/zcode/adapter.js')
  const zcodeProduct = await import('../src/accounts/providers/zcode/product.js')
  const qoder = await import('../src/accounts/providers/qoder/adapter.js')
  await verifyQueueWaits({
    label: 'native queue',
    wrap: (options, create, timing) => queue.withQueueRotation({ provider: 'fixture', options, create, timing }),
    QueuedError: errors.ModelQueuedError, checkResponse: signals.checkQueuedResponse, delay: signals.queueDelayMs,
  })
  for (const header of [false, true]) {
    const sleeps = []
    const failure = new Error('fixture second dispatch')
    let sent = 0
    const adapter = qoder.createQoderAdapter({
      fetch: async () => {
        if (++sent > 1) throw failure
        return Response.json({ code: '10605', message: JSON.stringify({ isQueued: true, ...(header ? {} : { retryAfterSeconds: 60 }) }) }, {
          status: 403, headers: header ? { 'retry-after': '60' } : {},
        })
      },
      credentials: { resolve: async () => ({ value: '{"access_token":"fixture"}' }) }, credentialRef: ref => ref,
      encrypt: async () => ({ url: 'fixture:', headers: {}, body: '{}' }), sleep: async milliseconds => sleeps.push(milliseconds),
    })
    const iterator = adapter.stream({ model: 'qfmodel', messages: [] })
    assert.deepEqual((await iterator.next()).value, { type: 'queue-wait', delayMs: 60_000 })
    assert.deepEqual(sleeps, [], 'the queue state must be visible before waiting')
    await assert.rejects(iterator.next(), error => error.cause === failure)
    assert.deepEqual(sleeps, [60_000])
  }
  console.log('ok  native Qoder HTTP: body/header Retry-After 60s, queue status before sleep, second dispatch after wait')
  await verifyZcodeAdmission({
    label: 'native ZCode', isAcknowledgment: zcodeProduct.isEmptyAcknowledgment,
    create: ({ response, sent, marked }) => zcode.createZcodeAdapter({
      credentials: {}, credentialRef: ref => ref, accountPool: zcodePool(marked),
      fetch: async (_url, init) => {
        sent.push(new Headers(init.headers).get('authorization'))
        return response(sent.length)
      },
    }),
  })
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await verifyNativeQueueAdmission()
