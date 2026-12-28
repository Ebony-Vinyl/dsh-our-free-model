import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const collect = async iterable => {
  const chunks = []
  for await (const chunk of iterable) chunks.push(chunk)
  return chunks
}

async function verifyQueueWaits({ label, wrap, QueuedError, checkResponse, delay }) {
  const deadlineMs = 30 * 60_000
  for (const seconds of [60, 180, 1799, 1801]) {
    const expectedWaitMs = Math.min(seconds * 1000, deadlineMs)
    assert.equal(delay({ isQueued: true, retryAfterSeconds: seconds }), expectedWaitMs)
    for (const field of ['retry_after_ms', 'retryAfterMs']) {
      assert.equal(delay({ isQueued: true, [field]: seconds * 1000 }), expectedWaitMs)
    }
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
                status, headers: { 'retry-after': String(seconds) },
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
        const result = collect(call.stream({ model: 'fixture-model' }))
        if (seconds * 1000 >= deadlineMs) {
          await assert.rejects(result, error => error.code === 'QUEUE')
          assert.equal(attempts, 1)
        } else {
          assert.equal((await result)[0].text, 'ok')
          assert.equal(attempts, 2)
        }
        assert.deepEqual(sleeps, [expectedWaitMs])
        assert.equal(now, expectedWaitMs)
        assert.equal(states[0].model, 'fixture-model')
        assert.equal(states[0].attempt, 1)
        assert.equal(states[0].queueInfo.isQueued, true)
      }
    }
  }
  const controller = new AbortController()
  let cancelledAttempts = 0
  const cancelled = wrap({ onQueueWait: () => controller.abort(new Error('fixture queue cancelled')) }, () => ({
    async *stream() {
      cancelledAttempts++
      throw new QueuedError('queued', { queueInfo: { isQueued: true }, retryAfterMs: 180_000 })
    },
  }))
  await assert.rejects(collect(cancelled.stream({ model: 'fixture', signal: controller.signal })))
  assert.equal(cancelledAttempts, 1)
  let elapsed = 0
  let timeoutAttempts = 0
  const waits = []
  const timed = wrap({}, () => ({
    async *stream() {
      timeoutAttempts++
      throw new QueuedError('queued', { queueInfo: { isQueued: true }, retryAfterMs: 181_000 })
    },
  }), { now: () => elapsed, sleep: async milliseconds => {
    waits.push(milliseconds)
    elapsed += milliseconds
  } })
  await assert.rejects(collect(timed.stream({ model: 'fixture' })), error => error.code === 'QUEUE')
  assert.equal(elapsed, deadlineMs)
  assert.deepEqual(waits, [...Array(9).fill(181_000), 171_000])
  assert.equal(timeoutAttempts, 10)
  console.log(`ok  ${label}: Retry-After 60s/180s/near 30min, 30min cap, visible wait state, direct/prepared, cancellation and deadline`)
}

const anthropicResponse = (ack = false) => new Response([
  ...(ack ? ['data: {"code":0}\n\n'] : []),
  'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}\n\n',
  'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\n',
  'event: message_stop\ndata: {"type":"message_stop"}\n\n',
].join(''), { headers: { 'content-type': 'text/event-stream' } })

async function verifyZcodeAdmission({ label, create, isAcknowledgment, testAccount, rejectionCode, activityCode }) {
  for (const payload of [{ code: 0 }, { code: '0', data: null }, { code: 0, data: {}, msg: 'success' },
    { code: 0, result: { route: null, content: [] }, request_id: 'fixture' }]) {
    assert.equal(isAcknowledgment(200, payload), true)
    assert.equal(isAcknowledgment(403, payload), false)
  }
  for (const payload of [{ code: 1005 }, { code: 0, data: { route: 'fixture-route' } },
    { code: 0, content: [{ type: 'text', text: 'ok' }] }, { code: 0, message: { content: 'ok' } }]) {
    assert.equal(isAcknowledgment(200, payload), false)
  }
  if (testAccount) {
    const ack = { code: 0, msg: '', logid: 'x' }
    for (const [response, expected] of [
      [() => Response.json(ack), 'QUOTA_EXCEEDED'],
      ...['成功', '操作成功', 'accepted', 'denied'].flatMap(text =>
        ['msg', 'message'].map(key => [() => Response.json({ code: 0, [key]: text }), 'QUOTA_EXCEEDED'])),
      [() => Response.json({ code: 0, log_id: 'x' }), 'QUOTA_EXCEEDED'],
      [() => Response.json({ code: 3012, msg: 'unusual activity' }, { status: 405 }), 'PERMISSION'],
      [() => new Response('event: message_stop\ndata: {"type":"message_stop"}\n\n',
        { headers: { 'content-type': 'text/event-stream' } }), 'EMPTY_RESPONSE'],
    ]) {
      const sent = [], marked = []
      const adapter = create({ response, sent, marked })
      await assert.rejects(collect(adapter.stream({ model: 'GLM-5.3', messages: [] })), { code: expected })
      assert.deepEqual(sent, ['Bearer fixture-a'])
      assert.deepEqual(marked, [])
    }
    for (const extra of [{ code: 3012 }, { data: { content: 'ok' } }, { error: 'denied' }]) {
      assert.equal(isAcknowledgment(200, { ...ack, ...extra }), false)
    }
    const [row] = zcodePool([]).rows
    const result = await testAccount({
      findAccount: () => row.entry, resolveCredentialForAccount: async () => row.credential,
    }, 'a', 'GLM-5.3', { fetchImpl: async () => Response.json(ack) })
    assert.equal(result.ok, false)
    assert.match(result.message, /^无法确认：.*准入未完成.*余额.*OFM.*官方 ZCode.*Coding Plan.*渠道/)
  }
  const unsupported = 'Unsupported client. Please use the official ZCode client.'
  const clientHint = /405.*3012.*(?:官方 ZCode 客户端|official ZCode client)/
  for (const [status, body, code, message] of [
    [405, { code: 3012, msg: unsupported, logid: 'fixture-private' }, rejectionCode, clientHint],
    [405, { code: '3012', msg: unsupported }, rejectionCode, clientHint],
    [405, { code: 3012, msg: 'unusual activity' }, activityCode, /unusual activity/],
    [405, { code: 3012, msg: 'unknown reason', logid: unsupported }, rejectionCode, /unknown reason/],
    [405, { code: 13012, msg: unsupported }, 'SERVER', /Unsupported client\./],
    [503, { code: 3012, msg: unsupported }, rejectionCode, /Unsupported client\./],
    [405, 'upstream unavailable', 'SERVER', /upstream unavailable/],
  ]) {
    const sent = [], marked = []
    const response = () => typeof body === 'string' ? new Response(body, { status }) : Response.json(body, { status })
    const adapter = create({ response, sent, marked })
    await assert.rejects(collect(adapter.stream({ model: 'GLM-5.3', messages: [] })), error => {
      assert.equal(error.status, status)
      assert.equal(error.code, code)
      assert.match(error.message, message)
      if (message === clientHint) {
        assert.doesNotMatch(error.message, /unusual activity|风控|logid|fixture-private|[{}]/i)
      } else {
        assert.doesNotMatch(error.message, clientHint)
      }
      return true
    })
    assert.deepEqual(sent, ['Bearer fixture-a'])
    assert.deepEqual(marked, [])
  }
  console.log(`ok  ${label}: HTTP 405 client rejection, unchanged error codes, no log ID, retry or cooldown`)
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

async function verifyZcodeHealth(queue, zcode) {
  const { createAccountHealth } = await import('../src/account-health.js')
  const { recordAccountHealth } = await import('../src/health-stats.js')
  const { summarizeHealth } = await import('../packages/standalone/account-health.mjs')
  const samples = [], sent = [], marked = []
  const now = Date.now()
  const pool = zcodePool(marked)
  pool.findAccountIdByIdentityField = async () => 'a'
  pool.listAccountsByProvider = () => pool.rows.map(row => row.entry)
  const replies = [
    Response.json({ code: 0 }),
    new Response('data: {"code":0}\n\n', { headers: { 'content-type': 'text/event-stream' } }),
    Response.json({ code: 3012, msg: 'unusual activity' }, { status: 405 }),
    anthropicResponse(true),
    Response.json({ code: 1113, msg: '余额不足' }, { status: 429 }),
    anthropicResponse(),
  ]
  const adapter = queue.withQueueAccountRotation('zcode', {
    health: createAccountHealth({ now: () => now, emit: sample => samples.push(sample) }),
    accountPool: pool, currentAccountId: () => 'a',
    credentialRef: 'fixture', resolveCredential: async () => pool.rows[0].credential,
    gate: { run: async (_model, task) => task() },
    fetchImpl: async (_url, init) => {
      sent.push(new Headers(init.headers).get('authorization'))
      return replies.shift()
    },
  }, options => new zcode.ZcodeAdapter(options))
  const run = () => collect(adapter.stream({ model: 'GLM-5.3', messages: [] }))
  let stats = { days: {} }
  for (const count of [1, 2]) {
    await assert.rejects(run(), { code: 'QUOTA_EXCEEDED', status: 200 })
    assert.equal(sent.length, count)
    assert.equal(samples.length, count)
    const sample = samples.at(-1)
    assert.equal(sample.kind, 'unavailable')
    assert.equal(sample.cooldownUntil, 0)
    assert.equal(sample.enforced, false)
    recordAccountHealth({ edit: update => { stats = update(stats) } }, sample)
  }
  assert.deepEqual(summarizeHealth(stats, 1, now).failures, { unavailable: 2 })
  await assert.rejects(run(), { code: 'PERMISSION', status: 405 })
  assert.deepEqual((await run()).filter(chunk => chunk.text).map(chunk => chunk.text), ['ok'])
  assert.deepEqual(sent, Array(4).fill('Bearer fixture-a'))
  assert.deepEqual(marked, [])
  assert.ok((await run()).some(chunk => chunk.text === 'ok'))
  assert.deepEqual(sent.slice(4), ['Bearer fixture-a', 'Bearer fixture-b'])
  assert.deepEqual(samples.map(sample => sample.kind), ['unavailable', 'unavailable', 'client', 'ok', 'quota', 'ok'])
  assert.equal(marked.length, 1)
  console.log('ok  ZCode health: empty admissions, 405, content and real 1113 remain distinct')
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
  await verifyZcodeHealth(queue, zcode)
  await verifyQueueWaits({
    label: 'legacy queue',
    wrap: (options, create, timing) => queue.withQueueAccountRotation('fixture', options, create, timing),
    QueuedError: signals.ModelQueuedError, checkResponse: signals.checkQueuedResponse, delay: signals.queueDelayMs,
  })
  await verifyZcodeAdmission({
    testAccount: (await import('../vendor/channel-pack/src/account-probe.ts')).testAccount,
    label: 'legacy ZCode', isAcknowledgment: zcode.isZcodeEmptyAcknowledgment,
    rejectionCode: 'PERMISSION', activityCode: 'PERMISSION',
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
  for (const seconds of [60, 180, 1799, 1801]) {
    const expectedWaitMs = Math.min(seconds * 1000, 30 * 60_000)
    for (const header of [false, true]) {
      const sleeps = []
      const failure = new Error('fixture second dispatch')
      let sent = 0
      const adapter = qoder.createQoderAdapter({
        fetch: async () => {
          if (++sent > 1) throw failure
          return Response.json({ code: '10605', message: JSON.stringify({ isQueued: true, ...(header ? {} : { retryAfterSeconds: seconds }) }) }, {
            status: 403, headers: header ? { 'retry-after': String(seconds) } : {},
          })
        },
        credentials: { resolve: async () => ({ value: '{"access_token":"fixture"}' }) }, credentialRef: ref => ref,
        encrypt: async () => ({ url: 'fixture:', headers: {}, body: '{}' }), sleep: async milliseconds => sleeps.push(milliseconds),
      })
      const iterator = adapter.stream({ model: 'qfmodel', messages: [] })
      assert.deepEqual((await iterator.next()).value, { type: 'queue-wait', delayMs: expectedWaitMs })
      assert.deepEqual(sleeps, [], 'the queue state must be visible before waiting')
      await assert.rejects(iterator.next(), error => error.cause === failure)
      assert.deepEqual(sleeps, [expectedWaitMs])
    }
  }
  console.log('ok  native Qoder HTTP: body/header Retry-After 60s/180s/near 30min, 30min cap, queue status before sleep, second dispatch after wait')
  await verifyZcodeAdmission({
    label: 'native ZCode', isAcknowledgment: zcodeProduct.isEmptyAcknowledgment,
    rejectionCode: 'SERVER', activityCode: 'PERMISSION_DENIED',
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
