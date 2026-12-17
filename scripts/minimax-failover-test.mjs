/**
 * MiniMax 402（余额不足）换号回归。
 *
 * 真实账号池 + 真实适配器，只替换 `fetch`：第一个账号回 402，第二个账号回
 * 正常的 Anthropic SSE。断言：
 * 1. 第一次请求先试空账号、再试有余额账号并成功；
 * 2. 空账号被标记「该模型」受限（UTC+8 当日 24:00）；
 * 3. 第二次请求直接从有余额账号开始；
 * 4. 两个账号都无余额时各试一次、各标记一次，抛原 402 错误并带「已尝试」计数。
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
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input instanceof Request ? input.url : input)
    // 模型目录：让它失败并回退兜底表，避免测试依赖远端目录形状。
    if (url.includes('/models')) return new Response('{}', { status: 500, headers: { 'content-type': 'application/json' } })
    const token = new Headers(init.headers ?? {}).get('authorization')?.replace(/^Bearer /, '') ?? ''
    calls.push(token)
    if (failAll || token === 'fixture-token-empty') {
      return new Response(QUOTA_BODY, { status: 402, headers: { 'content-type': 'application/json' } })
    }
    return new Response(SSE, { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }

  const collect = async () => {
    const chunks = []
    for await (const chunk of adapter.stream({
      provider: PROVIDER,
      model: MODEL,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      system: '',
      maxTokens: 16,
    })) chunks.push(chunk)
    return chunks
  }
  const marksOf = accountId => pool.listAccountsByProvider(PROVIDER).find(entry => entry.id === accountId)?.modelRateLimits?.[MODEL]

  try {
    if (PROVIDER === 'minimax') {
      await assert.rejects(collect(), { code: 'QUOTA_EXCEEDED' })
      assert.deepEqual(calls, ['fixture-token-empty'], '国内站 402 不换号')
      assert.equal(marksOf(accounts[0].id), undefined)
      return
    }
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
  } finally {
    globalThis.fetch = savedFetch
    for (const account of accounts) {
      await pool.removeAccount(account.id)
      creds.delete(account.ref)
    }
  }

  console.log('ok  MiniMax 402 failover: empty account marked and skipped, funded account answers, all-empty throws with tried count')
}
