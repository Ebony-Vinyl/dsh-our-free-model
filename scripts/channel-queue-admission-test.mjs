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

async function verifyZcodeAdmission({
  label, create, isAcknowledgment, isSuspended, testAccount, rejectionCode, activityCode,
  captchaRejected, concurrencyLimited,
}) {
  for (const payload of [{ code: 0 }, { code: '0', data: null }, { code: 0, data: {}, msg: 'success' },
    { code: 0, msg: '', logid: 'fixture-log' }, { code: 0, log_id: 'fixture-log' }, { code: 0, logId: 12345 },
    { code: 0, result: { route: null, content: [] }, request_id: 'fixture' }]) {
    assert.equal(isAcknowledgment(200, payload), true)
    assert.equal(isAcknowledgment(403, payload), false)
  }
  for (const payload of [{ code: 1005 }, { code: 0, data: { route: 'fixture-route' } },
    { code: 0, logid: 'x', data: { logid: 'nested-result' } },
    { code: 0, logid: 'x', data: { code: 1211, msg: 'model gone' } },
    { code: 0, logid: 'x', data: { message: 'ok' } },
    { code: 0, logid: 'x', data: { text: 'ok' } },
    { code: 0, logid: 'x', data: { message: { content: 'ok' } } },
    { code: 0, content: [{ type: 'text', text: 'ok' }] }, { code: 0, message: { content: 'ok' } }]) {
    assert.equal(isAcknowledgment(200, payload), false)
  }
  {
    const sent = [], marked = []
    const adapter = create({ response: () => Response.json({ code: 0, msg: '', logid: 'fixture-1436-log' }), sent, marked })
    await assert.rejects(collect(adapter.stream({ model: 'GLM-5.3', messages: [] })), { code: 'QUOTA_EXCEEDED' })
    assert.deepEqual(sent, ['Bearer fixture-a'])
    assert.deepEqual(marked, [])
  }
  for (const nested of [{ code: 1211, msg: 'model gone' }, { message: 'ok' }]) {
    const sent = [], marked = []
    const adapter = create({ response: () => Response.json({ code: 0, logid: 'x', data: nested }), sent, marked })
    await assert.rejects(collect(adapter.stream({ model: 'GLM-5.3', messages: [] })), error => error.code !== 'QUOTA_EXCEEDED')
    assert.deepEqual(sent, ['Bearer fixture-a'])
    assert.deepEqual(marked, [])
  }
  const unsupported = 'Unsupported client. Please use the official ZCode client.'
  if (isSuspended) {
    const matrix = [
      [{ code: 3012, msg: 'Start Plan suspended' }, true],
      [{ code: 3012, msg: 'Your Start Plan has been suspended due to unusual activity.' }, true],
      [{ error: { code: '3012', message: 'Your account has been suspended for misusing the Start Plan, such as proxying it to non-ZCode clients. Please contact support if you believe this is a mistake.' } }, true],
      [{ code: '3012', msg: '你的start plan 因违规使用（例如将其代理到非zcode客户端）' }, true],
      ['405 code 3012 你的start plan 因违规使用（例如将其代理到非zcode客户端）', true],
      [{ code: 1211, msg: 'suspended' }, false],
      [{ code: 3012, msg: unsupported, message: 'Start Plan suspended', logid: 'suspended' }, false],
      [{ code: 3012, msg: 'Start Plan 已暂停' }, true],
      [{ code: 3012, msg: 'unusual activity', suspended: false }, false],
      [{ code: 3012, msg: 'Start Plan is not suspended' }, false],
      [{ code: '3012-x', msg: 'Start Plan suspended' }, false],
      [{ code: ' 3012 ', msg: 'Start Plan suspended' }, false],
      [{ error: { code: ' 3012 ', message: 'Start Plan suspended' } }, false],
      [{ data: { code: 3012, msg: 'Start Plan suspended' } }, false],
      ...[
        'Your Start Plan has never been suspended.',
        'Start Plan is not currently suspended',
        'Start Plan 没有被暂停',
        'Your Start Plan may be suspended if you continue.',
        'Start Plan is active. No misuse detected.',
        'unusual activity logid=suspended',
        'Start Plan suspended if you continue.',
        'unsupported non-ZCode client',
      ].map(msg => [{ code: 3012, msg }, false]),
      ['<html>suspended "code":3012', false],
      ['Method not allowed', false],
    ]
    for (const [body, expected] of matrix) {
      const text = typeof body === 'string' ? body : JSON.stringify(body)
      assert.equal(isSuspended(405, text), expected, `${label} suspension matrix mismatch for ${text}`)
    }
    console.log(`ok  ${label}: Z-R2-4 suspension matrix rejects negation, hypotheticals, metadata and padded codes`)
  }
  const suspendedPayloads = [
    { code: 3012, msg: 'Your account has been suspended for misusing the Start Plan, such as proxying it to non-ZCode clients. logid=FAKELOG token=FAKEVALUE', logid: 'fixture-private' },
    { code: 3012, message: 'Start Plan suspended logid=FAKELOG token=FAKEVALUE', logid: 'fixture-private' },
    { error: { code: '3012', message: 'Your Start Plan has been suspended due to unusual activity. logid: FAKELOG access_token=FAKEVALUE' } },
    { code: 3012, error: 'Start Plan suspended logid=FAKELOG token=FAKEVALUE' },
    { code: '3012', msg: '你的start plan 因违规使用（例如将其代理到非zcode客户端）', logid: 'fixture-private' },
    { code: 3012, msg: 'Start Plan 已暂停', logid: 'fixture-private' },
    ...['trace1005abc', 'trace1113abc', 'trace3007abc', 'trace3009abc'].map(logid => ({
      code: 3012, msg: 'Start Plan suspended', logid,
    })),
  ]
  for (const body of suspendedPayloads) {
    const sent = [], marked = []
    const adapter = create({ response: () => Response.json(body, { status: 405 }), sent, marked })
    await assert.rejects(collect(adapter.stream({ model: 'GLM-5.3', messages: [] })), error => {
      assert.equal(error.status, 405)
      assert.equal(error.code, activityCode)
      assert.match(error.message, /Start Plan.*(?:暂停|suspended)/i)
      assert.match(error.message, /Coding Plan/i)
      assert.doesNotMatch(error.message, /30\s*分钟|unusual activity|logid|fixture-private|fixture-a|FAKELOG|FAKEVALUE/i)
      return true
    })
    assert.deepEqual(sent, ['Bearer fixture-a'])
    assert.deepEqual(marked, [])
  }
  {
    const sent = [], marked = []
    const adapter = create({
      response: () => Response.json({ code: 3012, msg: unsupported, logid: 'suspended' }, { status: 405 }),
      sent, marked,
    })
    const clientHint = /405.*3012.*(?:官方 ZCode 客户端|official ZCode client)/
    await assert.rejects(collect(adapter.stream({ model: 'GLM-5.3', messages: [] })), error => {
      assert.equal(error.status, 405)
      assert.equal(error.code, rejectionCode)
      assert.match(error.message, clientHint)
      return true
    })
    await assert.rejects(collect(adapter.stream({ model: 'GLM-5.3', messages: [] })), { code: rejectionCode, status: 405 })
    assert.deepEqual(sent, ['Bearer fixture-a', 'Bearer fixture-a'])
    assert.deepEqual(marked, [])
  }
  for (const [status, body, expectedCode] of [
    [405, { code: 1211, msg: '该模型已停用' }, 'SERVER'],
    [405, '<html><title>suspended</title>edge block</html>', 'SERVER'],
  ]) {
    const sent = [], marked = []
    const response = () => typeof body === 'string' ? new Response(body, { status }) : Response.json(body, { status })
    const adapter = create({ response, sent, marked })
    await assert.rejects(collect(adapter.stream({ model: 'GLM-5.3', messages: [] })), error => {
      assert.equal(error.code, expectedCode)
      assert.doesNotMatch(error.message, /Start Plan.*(?:暂停|suspended)/i)
      return true
    })
    assert.deepEqual(sent, ['Bearer fixture-a'])
    assert.deepEqual(marked, [])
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
  const clientHint = /405.*3012.*(?:官方 ZCode 客户端|official ZCode client)/
  for (const [status, body, code, message] of [
    [405, { code: 3012, msg: unsupported, logid: 'fixture-private' }, rejectionCode, clientHint],
    ...['trace1005abc', 'trace1113abc', 'trace3007abc', 'trace3009abc'].map(logid =>
      [405, { code: 3012, msg: unsupported, logid }, rejectionCode, clientHint]),
    [405, { code: 3012, msg: unsupported, log_id: '1005', logId: 1113,
      request_id: '3007', trace_id: 3009, data: { code: 1005 }, error: { trace_id: 1113 } }, rejectionCode, clientHint],
    [405, { code: 3012, msg: unsupported, message: 'quota exhausted 1005', error: { code: 3009 } }, rejectionCode, clientHint],
    [405, { code: '3012', msg: unsupported }, rejectionCode, clientHint],
    [405, { code: 3012, msg: 'unusual activity' }, activityCode, /unusual activity/],
    [405, { code: 3012, msg: 'unusual activity', logid: 'trace1005abc' }, activityCode, /unusual activity/],
    [405, { code: 3012, msg: 'unusual activity logid=1113' }, activityCode, /unusual activity/],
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
  for (const [signal, code] of [[captchaRejected, '3007'], [concurrencyLimited, '3009']]) {
    const message = 'Upstream error (' + code + ')'
    for (const body of [code, message, JSON.stringify({ message }), JSON.stringify({ error: { code } })]) {
      assert.equal(signal(body), true, body)
    }
    assert.equal(signal(JSON.stringify({ trace_id: code, error: { logid: code } })), false)
  }
  console.log(`ok  ${label}: Z-R2-5 metadata rejection cases sent once and wrote zero quota locks`)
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
  for (const body of [
    { code: 1005, msg: 'exceed quota limit' },
    { code: 1113, msg: '余额不足' },
    { error: { code: '1005', message: 'limit reached' } },
    { message: 'Upstream error (1113)' },
    'upstream error code 1005',
    'upstream error code 1113',
  ]) {
    const sent = []
    const marked = []
    const adapter = create({
      sent, marked,
      response: index => {
        if (index !== 1) return anthropicResponse()
        return typeof body === 'string'
          ? new Response(body, { status: 429 })
          : Response.json(body, { status: 429 })
      },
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

async function verifyZcodeStartPlanSuspensionHold(zcode) {
  let nowMs = 1_800_000_000_000
  const calls = []
  let credential = { zcode_jwt: 'jwt-suspend-secret', device_mid: 'dev-1' }
  const adapter = new zcode.ZcodeAdapter({
    credentialRef: 'fixture',
    resolveCredential: async () => credential,
    now: () => nowMs,
    gate: { run: async (_model, task) => task() },
    fetchImpl: async (url, init) => {
      calls.push({ url: String(url), auth: new Headers(init.headers).get('authorization') })
      if (calls.length === 1) {
        return Response.json({
          code: 3012,
          msg: 'Your account has been suspended for misusing the Start Plan. logid=FAKELOG token=FAKEVALUE',
          logid: 'private-suspend-logid',
        }, { status: 405 })
      }
      return anthropicResponse()
    },
  })
  zcode.resetZcodeStartPlanSuspensions()
  try {
    await assert.rejects(collect(adapter.stream({ model: 'GLM-5.4', messages: [] })), error => {
      assert.equal(error.code, 'PERMISSION')
      assert.equal(error.status, 405)
      assert.doesNotMatch(error.message, /jwt-suspend-secret|private-suspend-logid|FAKELOG|FAKEVALUE|30\s*分钟|unusual activity/i)
      assert.match(error.message, /Start Plan.*暂停.*Coding Plan/)
      return true
    })
    assert.equal(calls.length, 1)
    assert.doesNotMatch(
      zcode.describeUpstreamError(405, JSON.stringify({ code: 3012, message: 'Start Plan suspended logid=FAKELOG token=FAKEVALUE' })),
      /FAKELOG|FAKEVALUE/i,
    )
    // Repeated start-plan call stays off zcode.z.ai while suspended.
    await assert.rejects(collect(adapter.stream({ model: 'GLM-5.4', messages: [] })), { code: 'PERMISSION', status: 405 })
    assert.equal(calls.length, 1)
    // Coding Plan on the same account is never blocked by a Start Plan suspension.
    credential = { zcode_jwt: 'jwt-suspend-secret', device_mid: 'dev-1', coding_plan_key_zai: 'cp-key' }
    assert.ok((await collect(adapter.stream({ model: 'GLM-5.3', messages: [] }))).some(chunk => chunk.text === 'ok'))
    assert.equal(calls.length, 2)
    assert.equal(calls[1].auth, 'Bearer cp-key')
    // Re-signing in with a fresh JWT lifts the hold immediately.
    credential = { zcode_jwt: 'jwt-fresh-after-appeal', device_mid: 'dev-1' }
    assert.ok((await collect(adapter.stream({ model: 'GLM-5.4', messages: [] }))).some(chunk => chunk.text === 'ok'))
    assert.equal(calls.length, 3)
    // After 24h, the original JWT hold expires automatically.
    credential = { zcode_jwt: 'jwt-suspend-secret', device_mid: 'dev-1' }
    nowMs += zcode.ZCODE_START_PLAN_SUSPEND_HOLD_MS
    assert.ok((await collect(adapter.stream({ model: 'GLM-5.4', messages: [] }))).some(chunk => chunk.text === 'ok'))
    assert.equal(calls.length, 4)

    // Bidirectional fallback: start -> coding -> (blocked start keeps QUOTA_EXCEEDED)
    zcode.resetZcodeStartPlanSuspensions()
    const dualCred = { zcode_jwt: 'jwt-dual', device_mid: 'dev-1', coding_plan_key_zai: 'cp-dual' }
    let trace = []
    const dual = new zcode.ZcodeAdapter({
      credentialRef: 'fixture', resolveCredential: async () => dualCred, now: () => nowMs,
      gate: { run: async (_model, task) => task() },
      fetchImpl: async url => {
        const coding = !String(url).includes('zcode.z.ai')
        trace.push(coding ? 'coding' : 'start')
        return coding
          ? Response.json({ code: 1005 }, { status: 429 })
          : Response.json({ code: 3012, msg: 'Start Plan suspended' }, { status: 405 })
      },
    })
    await assert.rejects(collect(dual.stream({ model: 'GLM-5.4', messages: [] })), { code: 'PERMISSION', status: 405 })
    await assert.rejects(collect(dual.stream({ model: 'GLM-5.3', messages: [] })), { code: 'QUOTA_EXCEEDED', status: 429 })
    assert.deepEqual(trace, ['start', 'coding'])

    // Reverse fallback: coding -> start (records hold) -> next start stays blocked locally
    zcode.resetZcodeStartPlanSuspensions()
    trace = []
    await assert.rejects(collect(dual.stream({ model: 'GLM-5.3', messages: [] })), { code: 'QUOTA_EXCEEDED', status: 429 })
    await assert.rejects(collect(dual.stream({ model: 'GLM-5.4', messages: [] })), { code: 'PERMISSION', status: 405 })
    assert.deepEqual(trace, ['coding', 'start'])

    zcode.resetZcodeStartPlanSuspensions()
    const primaryQuotaTrace = []
    const primaryQuota = new zcode.ZcodeAdapter({
      credentialRef: 'fixture', resolveCredential: async () => dualCred,
      fetchImpl: async url => {
        const coding = !String(url).includes('zcode.z.ai')
        primaryQuotaTrace.push(coding ? 'coding' : 'start')
        if (coding) return Response.json({ code: 3012, msg: 'Start Plan suspended' }, { status: 405 })
        if (primaryQuotaTrace.length === 1) return Response.json({ code: 1005 }, { status: 429 })
        return anthropicResponse()
      },
    })
    const runPrimary = () => collect(primaryQuota.stream({ model: 'GLM-5.4', messages: [] }))
    await assert.rejects(runPrimary(), { code: 'QUOTA_EXCEEDED', status: 429 })
    assert.deepEqual(primaryQuotaTrace, ['start', 'coding'])
    assert.ok((await runPrimary()).some(chunk => chunk.text === 'ok'))
    assert.deepEqual(primaryQuotaTrace, ['start', 'coding', 'start'])
    console.log('ok  legacy ZCode: Z-R2-2 Start 429 remains QUOTA_EXCEEDED after a Coding suspension reply')

    // Default serialized ModelGate: 3 concurrent calls send exactly once.
    zcode.resetZcodeStartPlanSuspensions()
    let gateHits = 0
    const gated = new zcode.ZcodeAdapter({
      credentialRef: 'fixture',
      resolveCredential: async () => ({ zcode_jwt: 'jwt-gate', device_mid: 'dev-1' }),
      now: () => nowMs,
      fetchImpl: async () => {
        gateHits += 1
        await new Promise(resolve => setTimeout(resolve, 40))
        return Response.json({ code: 3012, msg: 'Start Plan suspended' }, { status: 405 })
      },
    })
    const results = await Promise.all([1, 2, 3].map(() =>
      collect(gated.stream({ model: 'GLM-5.4', messages: [] })).catch(err => err.code)))
    assert.deepEqual(results, ['PERMISSION', 'PERMISSION', 'PERMISSION'])
    assert.equal(gateHits, 1)

    // Queued request released after another instance arms suspension must not dispatch.
    zcode.resetZcodeStartPlanSuspensions()
    let qHits = 0, release, ready
    const wait = new Promise(resolve => { release = resolve })
    const started = new Promise(resolve => { ready = resolve })
    const qCred = { zcode_jwt: 'jwt-queued', device_mid: 'dev-1' }
    const queued = new zcode.ZcodeAdapter({
      credentialRef: 'fixture', resolveCredential: async () => qCred, now: () => nowMs,
      gate: { run: async (_model, task) => { ready(); await wait; return task() } },
      fetchImpl: async () => { qHits += 1; return Response.json({ code: 3012, msg: 'Start Plan suspended' }, { status: 405 }) },
    })
    const fast = new zcode.ZcodeAdapter({
      credentialRef: 'fixture', resolveCredential: async () => qCred, now: () => nowMs,
      gate: { run: async (_model, task) => task() },
      fetchImpl: async () => { qHits += 1; return Response.json({ code: 3012, msg: 'Start Plan suspended' }, { status: 405 }) },
    })
    const pending = collect(queued.stream({ model: 'GLM-5.4', messages: [] })).catch(err => err.code)
    await started
    await assert.rejects(collect(fast.stream({ model: 'GLM-5.4', messages: [] })), { code: 'PERMISSION' })
    release()
    assert.equal(await pending, 'PERMISSION')
    assert.equal(qHits, 1)

    console.log('ok  legacy ZCode: 24h in-memory Start Plan suspension hold, Coding Plan exempt, bidirectional fallback, gate & queue safe, re-login/expiry lift')
  } finally {
    zcode.resetZcodeStartPlanSuspensions()
  }
}

async function verifyZcodeSuspensionDuringSpread(zcode) {
  const { mock } = await import('node:test')
  const { createAccountHealth } = await import('../src/account-health.js')
  const { observeStream, noteAccount } = await import('../vendor/channel-pack/src/account-health.ts')
  const { RateLimitSpread } = await import('../vendor/channel-pack/src/rate-limit-spread.ts')
  const calls = [], samples = []
  const health = createAccountHealth({ emit: sample => samples.push(sample) })
  const input = { model: 'GLM-5.4', messages: [] }
  const credential = { zcode_jwt: 'fixture-spread-suspension', device_mid: 'fixture' }
  const makeAdapter = label => new zcode.ZcodeAdapter({
    credentialRef: 'fixture', resolveCredential: async () => credential,
    fetchImpl: async () => {
      calls.push(label)
      return Response.json({ code: 3012, msg: 'Start Plan suspended' }, { status: 405 })
    },
  })
  const a = makeAdapter('A'), b = makeAdapter('B')
  const run = (adapter, spread) => collect(observeStream(health, 'zcode', input.model, undefined, async function* () {
    noteAccount('zcode', 'fixture-account')
    yield* adapter.stream(input)
  }, spread))
  let enterDelay
  const waiting = new Promise(resolve => { enterDelay = resolve })
  const spread = new RateLimitSpread({ random: () => { enterDelay(); return 0.99 } })
  spread.setConfig({ delay: true })
  const permission = { code: 'PERMISSION', status: 405 }

  zcode.resetZcodeStartPlanSuspensions()
  mock.timers.enable({ apis: ['setTimeout'] })
  try {
    const aRejected = assert.rejects(run(a, spread), permission)
    await waiting
    assert.deepEqual(calls, [])
    await assert.rejects(run(b), permission)
    await assert.rejects(run(b), permission)
    assert.deepEqual(calls, ['B'])
    mock.timers.tick(99)
    await aRejected
    assert.deepEqual(calls, ['B'])
    assert.deepEqual(samples.map(sample => [sample.kind, sample.cooldownUntil]), [['client', 0]])
    console.log('ok  legacy ZCode: Z-R2-1 a 99 ms spread wait allowed only B to dispatch, zero local health failures')
  } finally {
    mock.timers.reset()
    zcode.resetZcodeStartPlanSuspensions()
  }
}

export async function verifyLegacyQueueAdmission() {
  const queue = await import('../vendor/channel-pack/src/queue-rotation.ts')
  const signals = await import('../vendor/channel-pack/src/model-queue.ts')
  const zcode = await import('../vendor/channel-pack/src/zcode-adapter.ts')
  const diag = await import('../vendor/channel-pack/src/zcode-diagnostics.ts')
  await verifyZcodeHealth(queue, zcode)
  await verifyZcodeSuspensionDuringSpread(zcode)
  await verifyZcodeStartPlanSuspensionHold(zcode)
  await verifyQueueWaits({
    label: 'legacy queue',
    wrap: (options, create, timing) => queue.withQueueAccountRotation('fixture', options, create, timing),
    QueuedError: signals.ModelQueuedError, checkResponse: signals.checkQueuedResponse, delay: signals.queueDelayMs,
  })
  await verifyZcodeAdmission({
    testAccount: (await import('../vendor/channel-pack/src/account-probe.ts')).testAccount,
    label: 'legacy ZCode', isAcknowledgment: zcode.isZcodeEmptyAcknowledgment,
    isSuspended: diag.isZcodeStartPlanSuspended,
    captchaRejected: body => zcode.isZcodeCaptchaRejected(400, body),
    concurrencyLimited: body => zcode.isZcodeConcurrencyLimited(429, body),
    rejectionCode: 'PERMISSION', activityCode: 'PERMISSION',
    create: ({ response, sent, marked }) => {
      zcode.resetZcodeStartPlanSuspensions()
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
    isSuspended: zcodeProduct.isStartPlanSuspended,
    captchaRejected: zcodeProduct.isCaptchaRejected,
    concurrencyLimited: zcodeProduct.isConcurrencyLimited,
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
