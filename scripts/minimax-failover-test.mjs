/**
 * MiniMax 402（余额不足）与 429（短时限流）换号回归。
 *
 * 真实账号池 + 真实适配器，只替换 `fetch`：
 * 402：第一个账号回 402，第二个账号回正常的 Anthropic SSE。断言：
 * 1. 第一次请求先试空账号、再试有余额账号并成功（仅国际站换号；国内站不换号、不标记）；
 * 2. 空账号被标记「该模型」受限（UTC+8 当日 24:00）；
 * 3. 第二次请求直接从有余额账号开始；
 * 4. 两个账号都无余额时各试一次、各标记一次，抛原 402 错误并带「已尝试」计数。
 *
 * 429：国内站与国际站都必须冷却并换号。断言：
 * 5. A 回 429（无 Retry-After）→ A 冷却约 60s、切到 B 成功；下一轮直接跳过 A 从 B 开始；
 * 6. Retry-After 秒数与 HTTP 日期都换算成冷却截止时间；
 * 7. 全部账号 429 → 各试一次、各标记一次，抛 RATE_LIMIT（status 429、providerRetryAfterMs > 0）并带尝试计数。
 *
 * 桌面端/其他宿主没有这两条渠道时不会调用本函数。
 */
import assert from 'node:assert/strict'


const MODEL = 'MiniMax-M3'

const SSE = [
  ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }],
  ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } }],
  ['content_block_stop', { type: 'content_block_stop', index: 0 }],
  ['message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } }],
  ['message_stop', { type: 'message_stop' }],
].map(([event, data]) => `${event ? `event: ${event}\n` : ''}data: ${JSON.stringify(data)}\n\n`).join('')

const QUOTA_BODY = JSON.stringify({
  type: 'error',
  error: { type: 'insufficient_balance_error', message: 'insufficient balance (1008)' },
  request_id: 'fixture-402',
})

const RATE_LIMIT_BODY = JSON.stringify({
  type: 'error',
  error: { type: 'rate_limit_error', message: 'rate limited fixture (429)' },
  request_id: 'fixture-429',
})

export async function verifyMinimaxFailover({ ctx, adapters, creds }) {
  for (const provider of ['minimax', 'minimaxintl']) await checkSite(ctx, adapters, creds, provider)
}

async function checkSite(ctx, adapters, creds, PROVIDER) {
  const pool = ctx.accountPool
  const adapter = adapters.get(PROVIDER)
  assert.ok(adapter, 'minimaxintl adapter is mounted')

  const accounts = [
    { id: 'fixture-failover-empty', ref: 'FIXTURE_FAILOVER_EMPTY', token: 'fixture-token-empty' },
    { id: 'fixture-failover-funded', ref: 'FIXTURE_FAILOVER_FUNDED', token: 'fixture-token-funded' },
  ]
  for (const account of accounts) {
    creds.set(account.ref, {
      value: JSON.stringify({
        access_token: account.token,
        refresh_token: `refresh-${account.id}`,
        token_type: 'Bearer',
        expires_at: String(Date.now() + 3_600_000),
      }),
    })
    await pool.addAccount({
      id: account.id,
      provider: PROVIDER,
      nickname: account.id,
      enabled: true,
      credentialRef: account.ref,
      refreshable: true,
      createdAt: 1,
    })
  }

  const savedFetch = globalThis.fetch
  const calls = []
  let failAll = false
  let rateLimitMode = false
  let plain402 = false
  let rateLimitHeaders = () => ({})
  let onReadErrorBody
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input instanceof Request ? input.url : input)
    // 模型目录：让它失败并回退兜底表，避免测试依赖远端目录形状。
    if (url.includes('/models')) return new Response('{}', { status: 500, headers: { 'content-type': 'application/json' } })
    const token = new Headers(init.headers ?? {}).get('authorization')?.replace(/^Bearer /, '') ?? ''
    calls.push(token)
    if (rateLimitMode) {
      if (failAll || token === 'fixture-token-empty') {
        const response = new Response(RATE_LIMIT_BODY, {
          status: 429,
          headers: { 'content-type': 'application/json', ...rateLimitHeaders() },
        })
        if (onReadErrorBody) response.text = onReadErrorBody
        return response
      }
      return new Response(SSE, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }
    if (failAll || token === 'fixture-token-empty') {
      return new Response(plain402 ? '{}' : QUOTA_BODY, { status: 402, headers: { 'content-type': 'application/json' } })
    }
    return new Response(SSE, { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }

  const collect = async signal => {
    const chunks = []
    for await (const chunk of adapter.stream({
      provider: PROVIDER,
      model: MODEL,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      system: '',
      maxTokens: 16,
      signal,
    })) chunks.push(chunk)
    return chunks
  }
  const marksOf = accountId => pool.listAccountsByProvider(PROVIDER).find(entry => entry.id === accountId)?.modelRateLimits?.[MODEL]

  try {
    if (PROVIDER === 'minimax') {
      plain402 = true
      await assert.rejects(collect(), { code: 'QUOTA_EXCEEDED' })
      assert.deepEqual(calls, ['fixture-token-empty'], '国内站 402 不换号')
      assert.equal(marksOf(accounts[0].id), undefined)
      plain402 = false
      calls.length = 0
    }
    {
      const first = await collect()
      assert.deepEqual(calls, ['fixture-token-empty', 'fixture-token-funded'],
        'empty account answers 402 first, then the funded account answers')
      assert.ok(first.some(chunk => chunk.type === 'text-delta' && chunk.text === 'ok'), 'funded account streamed a reply')
      assert.ok(marksOf(accounts[0].id) > Date.now(), 'empty account is marked for this model')

      calls.length = 0
      const second = await collect()
      assert.deepEqual(calls, ['fixture-token-funded'], 'the marked account is skipped on the next attempt')
      assert.ok(second.some(chunk => chunk.type === 'text-delta' && chunk.text === 'ok'))

      // 两个账号都无余额：各试一次、各标记一次，抛原 402 错误并带尝试计数。
      failAll = true
      await pool.clearModelRateLimits(accounts[0].id)
      await pool.clearModelRateLimits(accounts[1].id)
      calls.length = 0
      await assert.rejects(
        async () => collect(),
        error => {
          assert.equal(error.code, 'QUOTA_EXCEEDED')
          assert.match(error.message, /insufficient balance/)
          assert.match(error.message, /已尝试 2 个账号/)
          return true
        },
      )
      assert.deepEqual(calls, ['fixture-token-empty', 'fixture-token-funded'], 'each account is tried exactly once')
      assert.ok(marksOf(accounts[0].id) > Date.now())
      assert.ok(marksOf(accounts[1].id) > Date.now())
    }
    console.log('ok  MiniMax 402 failover: empty account marked and skipped, funded account answers, all-empty throws with tried count')

    // ── 429（短时限流）回归：国内站与国际站都必须冷却并换号 ──
    rateLimitMode = true
    failAll = false
    rateLimitHeaders = () => ({})
    await pool.clearModelRateLimits(accounts[0].id)
    await pool.clearModelRateLimits(accounts[1].id)
    calls.length = 0

    // 429 到达时请求被取消：不能继续选取备用账号，或给后续请求留下冷却。
    const controller = new AbortController()
    rateLimitHeaders = () => {
      controller.abort()
      return {}
    }
    await assert.rejects(collect(controller.signal), { name: 'AbortError' })
    assert.deepEqual(calls, [accounts[0].token], 'cancelled request does not send a second attempt')
    assert.equal(marksOf(accounts[0].id), undefined, 'cancelled request does not persist a new cooldown')
    calls.length = 0
    rateLimitHeaders = () => ({})

    const reading = new AbortController()
    onReadErrorBody = async () => {
      reading.abort()
      throw reading.signal.reason
    }
    await assert.rejects(collect(reading.signal), { name: 'AbortError' })
    assert.deepEqual(calls, [accounts[0].token])
    assert.equal(marksOf(accounts[0].id), undefined, 'aborting the error body does not persist a cooldown')
    calls.length = 0
    onReadErrorBody = undefined

    const defaultStarted = Date.now()
    const first429 = await collect()
    assert.deepEqual(calls, ['fixture-token-empty', 'fixture-token-funded'],
      '429 without Retry-After cools down A and rotates to B')
    assert.ok(first429.some(chunk => chunk.type === 'text-delta' && chunk.text === 'ok'),
      'B streamed a reply after A returned 429')
    const defaultMark = marksOf(accounts[0].id)
    assert.ok(defaultMark > defaultStarted + 55_000 && defaultMark < defaultStarted + 75_000,
      '429 without Retry-After uses the ~60s fallback cooldown')

    calls.length = 0
    const second429 = await collect()
    assert.deepEqual(calls, ['fixture-token-funded'],
      'the next turn skips cooled-down A and starts directly on B')
    assert.ok(second429.some(chunk => chunk.type === 'text-delta' && chunk.text === 'ok'))

    // Retry-After 秒数：120s 冷却截止时间。
    await pool.clearModelRateLimits(accounts[0].id)
    await pool.clearModelRateLimits(accounts[1].id)
    calls.length = 0
    rateLimitHeaders = () => ({ 'retry-after': '120' })
    const secondsStarted = Date.now()
    await collect()
    assert.deepEqual(calls, ['fixture-token-empty', 'fixture-token-funded'],
      'Retry-After seconds: A is cooled down and the request rotates to B')
    const secondsMark = marksOf(accounts[0].id)
    assert.ok(secondsMark > secondsStarted + 110_000 && secondsMark < secondsStarted + 130_000,
      'Retry-After seconds header is honored for the cooldown deadline')

    // Retry-After HTTP 日期：约 90s 后冷却。
    await pool.clearModelRateLimits(accounts[0].id)
    await pool.clearModelRateLimits(accounts[1].id)
    calls.length = 0
    const dateStarted = Date.now()
    rateLimitHeaders = () => ({ 'retry-after': new Date(dateStarted + 90_000).toUTCString() })
    await collect()
    assert.deepEqual(calls, ['fixture-token-empty', 'fixture-token-funded'],
      'Retry-After HTTP date: A is cooled down and the request rotates to B')
    const dateMark = marksOf(accounts[0].id)
    assert.ok(dateMark > dateStarted + 80_000 && dateMark < dateStarted + 100_000,
      'Retry-After HTTP date header is honored for the cooldown deadline')

    // 全部账号 429（无 Retry-After）：各试一次、各标记一次，抛带默认 60s 的 RATE_LIMIT。
    await pool.clearModelRateLimits(accounts[0].id)
    await pool.clearModelRateLimits(accounts[1].id)
    calls.length = 0
    failAll = true
    rateLimitHeaders = () => ({})
    await assert.rejects(
      async () => collect(),
      error => {
        assert.equal(error.code, 'RATE_LIMIT')
        assert.equal(error.failure?.status, 429)
        assert.equal(error.failure?.providerRetryAfterMs, 60_000, 'default 429 cooldown is surfaced as providerRetryAfterMs')
        assert.match(error.message, /rate limited fixture/)
        assert.match(error.message, /已尝试 2 个账号/)
        return true
      },
    )
    assert.deepEqual(calls, ['fixture-token-empty', 'fixture-token-funded'], 'each account is tried exactly once on 429')
    assert.ok(marksOf(accounts[0].id) > Date.now(), 'A is marked after 429')
    assert.ok(marksOf(accounts[1].id) > Date.now(), 'B is marked after 429')

    // 全部账号 429（Retry-After 秒数）：providerRetryAfterMs 取最后响应头的 45s。
    await pool.clearModelRateLimits(accounts[0].id)
    await pool.clearModelRateLimits(accounts[1].id)
    calls.length = 0
    const allSecondsStarted = Date.now()
    rateLimitHeaders = () => ({ 'retry-after': '45' })
    await assert.rejects(
      async () => collect(),
      error => {
        assert.equal(error.code, 'RATE_LIMIT')
        assert.equal(error.failure?.status, 429)
        assert.equal(error.failure?.providerRetryAfterMs, 45_000, 'Retry-After seconds is surfaced as providerRetryAfterMs')
        assert.match(error.message, /已尝试 2 个账号/)
        return true
      },
    )
    assert.deepEqual(calls, ['fixture-token-empty', 'fixture-token-funded'], 'each account is tried exactly once on 429 (seconds)')
    const allSecondsMark = marksOf(accounts[0].id)
    assert.ok(allSecondsMark > allSecondsStarted + 40_000 && allSecondsMark < allSecondsStarted + 55_000,
      'all-429 cooldown uses the Retry-After seconds deadline')
    assert.ok(marksOf(accounts[1].id) > allSecondsStarted + 40_000)

    // 全部账号 429（Retry-After HTTP 日期）：providerRetryAfterMs 取日期换算值。
    await pool.clearModelRateLimits(accounts[0].id)
    await pool.clearModelRateLimits(accounts[1].id)
    calls.length = 0
    const allDateStarted = Date.now()
    rateLimitHeaders = () => ({ 'retry-after': new Date(allDateStarted + 90_000).toUTCString() })
    await assert.rejects(
      async () => collect(),
      error => {
        assert.equal(error.code, 'RATE_LIMIT')
        assert.equal(error.failure?.status, 429)
        assert.ok(error.failure?.providerRetryAfterMs > 80_000 && error.failure.providerRetryAfterMs <= 90_000,
          'Retry-After HTTP date is surfaced as providerRetryAfterMs')
        assert.match(error.message, /已尝试 2 个账号/)
        return true
      },
    )
    assert.deepEqual(calls, ['fixture-token-empty', 'fixture-token-funded'], 'each account is tried exactly once on 429 (date)')
    assert.ok(marksOf(accounts[0].id) > allDateStarted + 80_000)
    assert.ok(marksOf(accounts[1].id) > allDateStarted + 80_000)

    console.log('ok  MiniMax 429 failover: both sites cool down and rotate, honor Retry-After, and throw RATE_LIMIT after all accounts')
  } finally {
    globalThis.fetch = savedFetch
    for (const account of accounts) {
      await pool.removeAccount(account.id)
      creds.delete(account.ref)
    }
  }

}
