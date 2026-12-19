import { createAccountHealth } from '../src/account-health.js'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const model = 'glm-5'
const options = {
  provider: 'trae', model,
  messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
}
const credential = {
  access_token: 'fixture', machine_id: 'fixture', device_id: 'fixture',
  uid: 'fixture', refresh_token: '',
}

async function collect(adapter) {
  const chunks = []
  for await (const chunk of adapter.stream(options)) chunks.push(chunk)
  return chunks
}

export async function verifyTraeAccountRateLimits({ ctx, adapter, creds, outletState }) {
  const pool = ctx.accountPool
  const defaultRef = adapter.options.credentialRef
  const auth = ctx['our-free-model:traeAuth']
  const refreshAccountCredential = auth.refreshAccountCredential
  const softLimit = error => {
    assert.equal(error.code, 'RATE_LIMIT')
    assert.equal(error.failure?.status, 429)
    assert.ok(error.failure?.providerRetryAfterMs > 0 && error.failure.providerRetryAfterMs <= 60_000)
    assert.match(error.message, /无需重新登录/)
    return true
  }
  const accounts = ['a', 'b'].map((name, index) => ({
    id: `trae-limited-${name}`, provider: 'trae', nickname: name, enabled: true,
    refreshable: false, credentialRef: `TRAE_LIMIT_FIXTURE_${name}`, createdAt: 1,
    modelRateLimits: { [model]: Date.now() + (index + 1) * 60_000 },
  }))
  try {
    for (const entry of accounts) {
      creds.set(entry.credentialRef, { value: JSON.stringify(credential) })
      await pool.addAccount(entry)
    }
    let refreshes = 0
    auth.refreshAccountCredential = async () => { refreshes++ }
    await assert.rejects(collect(adapter), softLimit, 'all accounts on cooldown stay a rate-limit error without refreshing')
    assert.equal(refreshes, 0, 'a proven pool cooldown must not trigger a meaningless token refresh')
    auth.refreshAccountCredential = refreshAccountCredential
    await assert.rejects(collect(adapter), softLimit, 'the restored refresh hook still reports the proven pool cooldown')
    // Disabled accounts do not participate in automatic selection, so the
    // single-credential fallback below is reachable only after they are out of
    // the way. Re-enabling is unnecessary: the finally block removes them.
    for (const entry of accounts) await pool.updateAccount(entry.id, { enabled: false })

    const priorOutlet = { ...outletState }
    try {
      creds.set(defaultRef, { value: JSON.stringify(credential) })
      outletState.active = true
      let headers
      outletState.respond = (_input, init) => {
        headers = new Headers(init?.headers)
        assert.match(headers.get('x-device-id'), /^\d{15}$/, 'mounted legacy requests normalize the device id')
        assert.match(headers.get('x-machine-id'), /^[0-9a-f]{64}$/, 'mounted legacy requests normalize the machine id')
        return new Response('event: output\ndata: {"response":"legacy-ok"}\n\nevent: done\ndata: {"finish_reason":"stop"}\n\n')
      }
      assert.match(JSON.stringify(await collect(adapter)), /legacy-ok/, 'a usable legacy credential still works')
      const first = { device: headers.get('x-device-id'), machine: headers.get('x-machine-id') }
      for (const [device_id, machine_id] of [['', ''], ['1234567890123456', 'a'.repeat(32)], ['a'.repeat(32), 'old-machine']]) {
        creds.set(defaultRef, { value: JSON.stringify({ ...credential, device_id, machine_id }) })
        await collect(adapter)
        assert.equal(headers.get('x-device-id'), first.device, 'mounted requests keep one device per account across old credential shapes')
        assert.equal(headers.get('x-machine-id'), first.machine, 'mounted requests keep one machine per account across old credential shapes')
      }
      creds.set(defaultRef, { value: JSON.stringify({ ...credential, uid: 'another-fixture', device_id: '', machine_id: '' }) })
      await collect(adapter)
      assert.notEqual(headers.get('x-device-id'), first.device, 'mounted requests isolate account devices')
      assert.notEqual(headers.get('x-machine-id'), first.machine, 'mounted requests isolate account machines')
    } finally {
      Object.assign(outletState, priorOutlet)
      creds.delete(defaultRef)
    }
  } finally {
    auth.refreshAccountCredential = refreshAccountCredential
    for (const entry of accounts) {
      await pool.removeAccount(entry.id)
      creds.delete(entry.credentialRef)
    }
  }
  await assert.rejects(collect(adapter), { code: 'MISSING_CREDENTIAL' }, 'no credentials still requires login')
  console.log('ok  #1183: mounted TRAE separates limited accounts from no login and preserves refresh and legacy fallback')
}

export async function verifyTraeRateLimitCooldowns(TraeAdapter) {
  const now = Date.parse('2026-01-02T03:04:05Z')
  const { observeStream } = await import('../vendor/channel-pack/src/account-health.ts')
  const date = new Date(now + 1_200_000).toUTCString()
  for (const { label, status, body, retryAfter, delay, code } of [
    { label: 'HTTP 429 with seconds', status: 429, retryAfter: '45', delay: 45_000, code: 'RATE_LIMIT' },
    { label: 'HTTP 429 without header', status: 429, delay: 60_000, code: 'RATE_LIMIT' },
    { label: 'HTTP 429 with date', status: 429, retryAfter: date, delay: 1_200_000, code: 'RATE_LIMIT' },
    { label: 'HTTP 429 with zero', status: 429, retryAfter: '0', delay: 0, code: 'RATE_LIMIT' },
    { label: 'HTTP 429 with invalid header', status: 429, retryAfter: 'invalid', delay: 60_000, code: 'RATE_LIMIT' },
    { label: 'HTTP identity', status: 429, body: '{"code":4011}', delay: 60_000, code: 'RATE_LIMIT' },
    { label: 'HTTP quota', status: 429, body: '{"code":4008}', retryAfter: '45', delay: 3_600_000, code: 'QUOTA_EXCEEDED' },
    { label: 'SSE soft limit', status: 200, body: 'event: error\ndata: {"code":4011,"message":"slow down"}\n\n',
      retryAfter: '45', delay: 45_000, code: 'RATE_LIMIT' },
    { label: 'SSE quota', status: 200, body: 'event: error\ndata: {"code":4008,"message":"out of credits"}\n\n',
      retryAfter: '45', delay: 3_600_000, code: 'QUOTA_EXCEEDED' },
  ]) {
    const marks = []
    const adapter = new TraeAdapter({
      credentialRef: 'FIXTURE',
      resolveCredential: async () => credential,
      refresh: async () => { assert.fail('unexpected refresh') },
      accountPool: {
        findAccountIdByCredential: async () => 'fixture',
        updateModelRateLimit: async (...args) => { marks.push(args) },
        getAvailableAccount: async () => undefined,
      },
      fetchImpl: async () => new Response(body ?? 'slow down', {
        status, headers: retryAfter === undefined ? {} : { 'Retry-After': retryAfter },
      }),
    })
    const dateNow = Date.now
    try {
      Date.now = () => now
      const samples = []
      const health = createAccountHealth({ emit: row => samples.push(row) })
      const stream = () => observeStream(health, 'trae', model, undefined, () => adapter.stream(options))
      await assert.rejects(collect({ stream }), { code }, label)
      assert.deepEqual(samples.map(row => row.kind), [body?.includes('4011') ? 'identity' : body ? 'quota' : 'rate_limit'], label)
      assert.equal(samples[0].cooldownUntil, delay ? now + delay : 0, label)
      assert.deepEqual(marks, [['fixture', model, now + delay]], label)
    } finally {
      Date.now = dateNow
    }
  }
  await verifyTraeCredentialRefreshPath(TraeAdapter)
  await verifyTraeReasoningOnlyOutcome(TraeAdapter)
  await verifyTraeStagedReasoning(TraeAdapter)
  console.log('ok  #1183: TRAE honours Retry-After or falls back to 60 seconds for soft limits; quota stays at one hour')
}

function traeSse(event, data) {
  return 'event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n'
}

async function collectTraeBody(TraeAdapter, body, modelId = model) {
  const adapter = new TraeAdapter({
    credentialRef: 'FIXTURE',
    resolveCredential: async () => credential,
    refresh: async () => { assert.fail('unexpected refresh') },
    fetchImpl: async () => new Response(body, { status: 200 }),
  })
  const chunks = []
  for await (const chunk of adapter.stream({ ...options, model: modelId })) chunks.push(chunk)
  return chunks
}

async function verifyTraeCredentialRefreshPath(TraeAdapter) {
  const { classifyTraeError } = await import('../vendor/channel-pack/src/trae-errors.ts')
  const { classifyTraeCheckinError, claimTraeDailyCheckin } = await import('../vendor/channel-pack/src/trae-credits.ts')
  const authRefusal = "We're sorry, but we are not able to authenticate you. If you continue to experience issues, please contact our support team for assistance."
  assert.equal(classifyTraeError(403, '{"message":"access token expired"}'), 'client',
    '403 expired token keeps the existing refreshable client classification')
  assert.equal(classifyTraeError(403, '{"message":"invalid access token"}'), 'client',
    '403 invalid token keeps the existing refreshable client classification')
  assert.equal(classifyTraeError(500, 'authentication failed'), 'server',
    '5xx authentication failure stays a server error')
  assert.equal(classifyTraeError(503, '{"message":"token expired"}'), 'server',
    '5xx token failure stays a server error')
  assert.equal(classifyTraeError(429, '{"code":4008}'), 'quota-exceeded',
    'chat-side pure 4008 keeps the baseline quota classification')

  // #1328 复审 A-2：额度耗尽的常见写法都要保住 quota-exceeded（不能因为
  // 文案判据收窄而回落成 client / soft-rate，那会把仍可用的账号按另一种错误处理）。
  for (const [status, body] of [
    [429, '{"error":"insufficient_quota"}'],
    [400, '{"error":"quota_exceeded"}'],
    [400, '{"message":"QUOTA_EXCEEDED"}'],
    [200, '{"message":"QUOTA_EXCEEDED"}'],
    [400, '{"message":"quota reached"}'],
    [200, '{"code":4008,"message":"Your requests have exceeded the quota."}'],
    [400, 'Your requests have exceeded the quota.'],
    [200, 'Quota exceeded'],
  ]) {
    assert.equal(classifyTraeError(status, body), 'quota-exceeded', `${status} ${body} stays a quota error`)
  }
  // 5xx 是上游故障：报文里出现 quota 一词不足以证明额度耗尽，不能被锁 1 小时。
  assert.equal(
    classifyTraeError(503, '{"message":"quota service temporarily unavailable"}'),
    'server',
    'a 5xx that merely mentions quota stays a server error instead of a one-hour quota hold',
  )
  assert.equal(
    classifyTraeError(500, '{"code":1005,"message":"permission denied"}'),
    'hard-plan',
    'an explicit 1005 business code still means the plan rejects the model',
  )
  const authCheckin = classifyTraeCheckinError(200, undefined, authRefusal)
  assert.equal(authCheckin.type, 'Identity', '#1328 check-in auth refusal must not fall back to Unknown')
  assert.equal(authCheckin.cooldownSecs, 60, '#1328 check-in auth refusal must not take the 1-hour quota hold')
  const authOutcome = await claimTraeDailyCheckin(credential, {}, async () => new Response(
    JSON.stringify({ code: 1, message: authRefusal }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  ), 0, undefined, undefined, 0)
  assert.equal(authOutcome.kind, 'failed')
  assert.equal(authOutcome.errorType, 'Identity', '#1328 claim passes upstream auth text into classification')
  assert.equal(authOutcome.cooldownSecs, 60)
  for (const [status, body, errorType, cooldown] of [
    [200, { message: authRefusal }, 'Identity', 60],
    [200, { code: 0, msg: authRefusal.toUpperCase() }, 'Identity', 60],
    [403, { metadata: 'x'.repeat(150), message: authRefusal }, 'Identity', 60],
    [401, { message: authRefusal }, 'SessionDead', -1],
    [429, { message: authRefusal }, 'SoftRate', 60],
    [503, { message: authRefusal }, 'Server', 600],
    [200, { code: '1005', message: authRefusal }, 'PlanLimit', 43200],
    [200, { code: '9074', message: 'busy' }, 'BusinessError', 300],
  ]) {
    let calls = 0
    const outcome = await claimTraeDailyCheckin(credential, {}, async () => {
      calls++
      return Response.json(body, { status })
    }, 0, undefined, undefined, 0)
    assert.deepEqual([outcome.kind, outcome.errorType, outcome.cooldownSecs, calls],
      ['failed', errorType, cooldown, 1], 'no claim credit or follow-up request on failure')
  }
  for (const failure of [
    { label: '403 expired token', status: 403, body: '{"message":"access token expired"}' },
    { label: '403 invalid token', status: 403, body: '{"message":"invalid access token"}' },
    { label: '401 unauthorized', status: 401, body: '{"message":"unauthorized"}' },
  ]) {
    let active = { ...credential, access_token: 'stale' }
    let requests = 0
    const refreshes = []
    const adapter = new TraeAdapter({
      credentialRef: 'FIXTURE',
      resolveCredential: async () => active,
      refresh: async (...args) => {
        refreshes.push(args)
        active = { ...active, access_token: 'fresh' }
      },
      fetchImpl: async () => {
        requests += 1
        if (requests === 1) return new Response(failure.body, { status: failure.status })
        return new Response(traeSse('output', { response: 'ok' }) + traeSse('done', { finish_reason: 'stop' }), { status: 200 })
      },
    })
    const chunks = []
    for await (const chunk of adapter.stream(options)) chunks.push(chunk)
    assert.equal(requests, 2, failure.label + ': retries once after refresh')
    assert.equal(refreshes.length, 1, failure.label + ': still calls refresh')
    assert.equal(refreshes[0][1], 'auth', failure.label + ': uses auth refresh reason')
    assert.equal(chunks.at(-1).reason.kind, 'stop', failure.label + ': retried stream completes')
  }

  // #1328：额度错误要给出可核对的下一步，而不是只建议「等额度重置 / 换账号」。
  {
    const adapter = new TraeAdapter({
      credentialRef: 'FIXTURE',
      resolveCredential: async () => credential,
      refresh: async () => { assert.fail('unexpected refresh') },
      fetchImpl: async () => Response.json(
        { code: 4008, message: 'Your requests have exceeded the quota.' },
        { status: 429 },
      ),
    })
    await assert.rejects(collect(adapter), (error) => {
      assert.equal(error.code, 'QUOTA_EXCEEDED')
      assert.match(error.message, /官方客户端/)
      assert.match(error.message, /code=4008/)
      return true
    }, '#1328 quota failure must tell the user what to verify next')
  }

  // #1328 复审 A-1：用户实际看到的是**流内** `event:error` 4008 生成的文案
  // （`trae: Your requests have exceeded the quota. (code=4008)`），只改 HTTP
  // 路径覆盖不到报障本身。
  const inBandError = async (code, message, extra = {}) => {
    const adapter = new TraeAdapter({
      credentialRef: 'FIXTURE',
      resolveCredential: async () => credential,
      refresh: async () => { assert.fail('unexpected refresh') },
      ...extra,
      fetchImpl: async () => new Response(
        'event: error\ndata: ' + JSON.stringify({ code, message }) + '\n\n',
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      ),
    })
    try {
      await collect(adapter)
    } catch (error) {
      return error
    }
    assert.fail(`in-band error ${code} did not throw`)
  }
  const quotaText = 'Your requests have exceeded the quota.'
  for (const [label, accountPool] of [
    ['without an account pool', undefined],
    ['after rotation is exhausted', {
      findAccountIdByCredential: async () => 'fixture',
      updateModelRateLimit: async () => {},
      getAvailableAccount: async () => undefined,
    }],
  ]) {
    const error = await inBandError(4008, quotaText, { accountPool })
    assert.equal(error.code, 'QUOTA_EXCEEDED', `${label}: in-band 4008 keeps the quota code`)
    assert.match(error.message, /code=4008/, `${label}: the message keeps the upstream code`)
    assert.match(error.message, /官方客户端/, `${label}: the message states the next step`)
  }
  // 已产出内容后收到 4008：不换号重放，抛出的 QUOTA_EXCEEDED LlmError 同样带提示。
  {
    let fetches = 0
    const adapter = new TraeAdapter({
      credentialRef: 'FIXTURE',
      resolveCredential: async () => credential,
      refresh: async () => { assert.fail('unexpected refresh') },
      fetchImpl: async () => {
        fetches += 1
        return new Response(
          'event: output\ndata: {"response":"partial"}\n\n'
            + 'event: error\ndata: ' + JSON.stringify({ code: 4008, message: quotaText }) + '\n\n',
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        )
      },
    })
    let caught
    const seen = []
    try {
      for await (const chunk of adapter.stream(options)) seen.push(chunk)
    } catch (error) {
      caught = error
    }
    assert.ok(seen.some(chunk => chunk.type === 'text-delta'), 'content is delivered before the in-band error')
    assert.equal(caught?.code, 'QUOTA_EXCEEDED', 'a post-content in-band 4008 keeps the quota code')
    assert.match(caught?.message ?? '', /code=4008/, 'the post-content message keeps the upstream code')
    assert.match(caught?.message ?? '', /官方客户端/, 'the post-content message states the next step')
    assert.equal(fetches, 1, 'content already emitted must not be replayed after in-band 4008')
  }
  // 其它错误码的文案不变：4001 仍指向自定义模型，4011 / 1005 不加额度提示。
  const identityError = await inBandError(4011, 'slow down')
  assert.equal(identityError.code, 'RATE_LIMIT')
  assert.doesNotMatch(identityError.message, /官方客户端/)
  const planError = await inBandError(1005, 'permission denied')
  assert.equal(planError.code, 'PERMISSION_DENIED')
  assert.doesNotMatch(planError.message, /官方客户端/)
  const paramError = await inBandError(4001, "We're sorry, the param is invalid.")
  assert.match(paramError.message, /自定义模型/)
  assert.doesNotMatch(paramError.message, /官方客户端/)
  console.log('ok  #1328-guard: 401/403 credential failures still refresh, 5xx auth failures stay server errors, and check-in auth refusal is a short Identity error')
}

async function verifyTraeReasoningOnlyOutcome(TraeAdapter) {
  const reasoningOnly = traeSse('output', { reasoning_content: 'Thinking about the question.' })
    + traeSse('token_usage', { prompt_tokens: 10, completion_tokens: 16000, reasoning_tokens: 16000 })
    + traeSse('done', { finish_reason: 'stop' })
  const result = await collectTraeBody(TraeAdapter, reasoningOnly, 'deepseek-v4.1-flash-1214')
  const end = result.at(-1).reason
  assert.equal(end.kind, 'error', '#1309 baseline: reasoning-only stop is not a normal completion')
  assert.equal(end.failure.code, 'TRAE_REASONING_ONLY')
  assert.match(end.failure.message, /正文/)
  assert.match(end.failure.message, /思考预算|截断/)
  assert.ok(result.some(row => row.type === 'reasoning-delta' && row.text === 'Thinking about the question.'))
  const withTool = traeSse('output', {
    reasoning_content: 'Think',
    tool_calls: [{ index: 0, id: 'call_1', function: { name: 'read', arguments: '{}' } }],
  }) + traeSse('done', { finish_reason: 'stop' })
  const legal = await collectTraeBody(TraeAdapter, withTool, 'deepseek-v4.1-flash-1214')
  assert.equal(legal.at(-1).reason.kind, 'tool-calls', 'tool-call remains legal')
  console.log('ok  #1309: baseline reasoning-only termination keeps its actionable diagnostic and tool calls remain valid')
}

async function verifyTraeStagedReasoning(TraeAdapter) {
  const encoder = new TextEncoder()
  let controller
  const body = new ReadableStream({
    start(value) { controller = value },
  })
  const adapter = new TraeAdapter({
    credentialRef: 'FIXTURE',
    resolveCredential: async () => credential,
    refresh: async () => { assert.fail('unexpected refresh') },
    fetchImpl: async () => new Response(body, { status: 200 }),
  })
  const iterator = adapter.stream(options)[Symbol.asyncIterator]()
  const chunks = []
  const next = () => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('#214: staged reasoning was not delivered before the stream ended')), 1000)
    iterator.next().then(step => { clearTimeout(timer); resolve(step) }, error => { clearTimeout(timer); reject(error) })
  })
  const readUntil = async predicate => {
    while (!predicate(chunks)) {
      const step = await next()
      if (step.done) throw new Error('#214: stream ended before staged content arrived')
      chunks.push(step.value)
    }
  }
  try {
    controller.enqueue(encoder.encode(traeSse('output', { reasoning_content: '先想一' })))
    await readUntil(() => chunks.some(row => row.type === 'reasoning-delta'))
    controller.enqueue(encoder.encode(traeSse('output', { reasoning_content: '再想二' })))
    await readUntil(() => chunks.filter(row => row.type === 'reasoning-delta').length >= 2)
    controller.enqueue(encoder.encode(traeSse('output', { response: '最终答复' })))
    await readUntil(() => chunks.some(row => row.type === 'text-delta'))
    controller.enqueue(encoder.encode(traeSse('done', { finish_reason: 'stop' })))
    controller.close()
    for (;;) {
      const step = await next()
      if (step.done) break
      chunks.push(step.value)
    }
  } finally {
    try { await iterator.return?.() } catch {}
  }
  assert.deepEqual(chunks.filter(row => row.type === 'reasoning-delta').map(row => row.text), ['先想一', '再想二'])
  assert.equal(chunks.at(-1).reason.kind, 'stop')
  const secondReasoningAt = chunks.findIndex(row => row.type === 'reasoning-delta' && row.text === '再想二')
  const textAt = chunks.findIndex(row => row.type === 'text-delta')
  const finishAt = chunks.findIndex(row => row.type === 'finish')
  assert.ok(secondReasoningAt >= 0 && secondReasoningAt < textAt && textAt < finishAt,
    '#214: reasoning deltas are emitted stage by stage before final text and finish')
  console.log('ok  #214: TRAE emits reasoning deltas stage by stage before the final text and finish')
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const result = spawnSync(process.execPath, [fileURLToPath(new URL('./channel-pack-test.mjs', import.meta.url)), '--source', '--trae-only'], { stdio: 'inherit', windowsHide: true, timeout: 60000 })
  if (result.error) throw result.error
  process.exitCode = result.status ?? 1
}
