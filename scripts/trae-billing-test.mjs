/**
 * `trae-billing` 的对账语义回归。
 *
 * 覆盖的不是「能不能发出请求」，而是**哪些数字可以被采纳**。这一层的全部风险
 * 都在「采纳错的数据」上：账单按 `session_id` 累计，并发与重试会串账，把别的
 * turn 的命中算到这轮头上比不报更糟。因此每个用例都锁一条判据。
 *
 * 运行：node scripts/trae-billing-test.mjs
 */
import assert from 'node:assert/strict'

const { TraeBillingClient, TRAE_BILLING_PATH, usageWithCacheRead } = await import('../vendor/channel-pack/src/trae-billing.ts')

/** 构造一个可控的账单后端；`plan` 决定第 n 次查询返回什么。 */
function makeServer(plan) {
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body), headers: init.headers })
    const index = calls.length - 1
    const entry = plan(index, calls[index])
    if (entry === 'network-error') throw new TypeError('fetch failed')
    return new Response(JSON.stringify(entry), { status: 200 })
  }
  return { fetchImpl, calls }
}

/** 账单响应外壳。 */
function bill({ input, cacheRead = 0, cacheWrite = 0, output = 0 }) {
  return {
    user_usage_group_by_session: {
      extra_info: {
        input_token: input,
        cache_read_token: cacheRead,
        cache_write_token: cacheWrite,
        output_token: output,
      },
    },
  }
}

const lookup = overrides => ({
  base: 'https://trae-api-cn.mchost.guru',
  accessToken: 'token-fixture',
  uid: '1061506434483946',
  sessionId: 'session-fixture',
  promptTokens: 1000,
  ...overrides,
})

const tests = []
const test = (name, fn) => tests.push({ name, fn })

test('首轮：账单 input 精确等于本轮 prompt 时采纳命中量', async () => {
  const { fetchImpl, calls } = makeServer(() => bill({ input: 1000, cacheRead: 900, output: 40 }))
  const client = new TraeBillingClient({ fetchImpl })
  const delta = await client.fetchDelta(lookup({}))
  assert.deepEqual(delta, { cacheReadTokens: 900 })
  assert.equal(calls.length, 1, '首查即命中，不该重试')
  assert.equal(calls[0].url, `https://trae-api-cn.mchost.guru${TRAE_BILLING_PATH}`)
  assert.equal(calls[0].body.session_id, 'session-fixture')
  assert.equal(calls[0].headers.Authorization, 'Cloud-IDE-JWT token-fixture')
})

test('多轮差值：第二轮报的是增量，而不是账单累计值', async () => {
  // 真实形态（本机实测）：轮1 prompt=1728 命中 0；轮2 prompt=1742，
  // 账单累计 input=3470 / cache_read=1664。第二轮该报 1664（差值），不是 1664 累计重复计。
  const plan = index => (index === 0
    ? bill({ input: 1728, cacheRead: 0 })
    : bill({ input: 3470, cacheRead: 1664 }))
  const { fetchImpl } = makeServer(plan)
  const client = new TraeBillingClient({ fetchImpl })
  const first = await client.fetchDelta(lookup({ promptTokens: 1728 }))
  assert.deepEqual(first, { cacheReadTokens: 0 }, '首轮命中 0 也要如实返回（那是真值）')
  const second = await client.fetchDelta(lookup({ promptTokens: 1742 }))
  assert.deepEqual(second, { cacheReadTokens: 1664 }, '第二轮必须是累计差值')
  // 第三轮：账单累计继续增长，差值继续可归属
  const third = await client.fetchDelta(lookup({ promptTokens: 1800 }))
  assert.equal(third, undefined, '本轮账单还没落账（夹具停止推进）→ 不报数')
})

test('账单落后（input < want）：不采纳，但轮次留在 pending 里下轮再对', async () => {
  // 首轮始终是旧账单，第二轮一次追平两轮，第三轮才有可归属的单轮差值。
  let phase = 0
  const plan = () => {
    phase += 1
    // 前 3 次（本轮内部的 0/300/900 重试）都给旧值；之后给追平值
    if (phase <= 3) return bill({ input: 800, cacheRead: 700 })
    return phase === 4 ? bill({ input: 2000, cacheRead: 1500 }) : bill({ input: 3000, cacheRead: 1750 })
  }
  const { fetchImpl } = makeServer(plan)
  const client = new TraeBillingClient({ fetchImpl })
  const first = await client.fetchDelta(lookup({ promptTokens: 1000 }))
  assert.equal(first, undefined, '账单没追上就不报数')
  assert.equal(phase, 3, '最多三次请求')
  assert.equal(await client.fetchDelta(lookup({})), undefined, '两轮的合计不能归到第二轮')
  assert.deepEqual(await client.fetchDelta(lookup({})), { cacheReadTokens: 250 })
})

test('账单跑在前头（input > want）：整体重对齐且不报数（防串账）', async () => {
  const { fetchImpl, calls } = makeServer(() => bill({ input: 9999, cacheRead: 8000 }))
  const client = new TraeBillingClient({ fetchImpl })
  const delta = await client.fetchDelta(lookup({ promptTokens: 1000 }))
  assert.equal(delta, undefined, '账单里有未登记的轮次，绝不能把它的命中算进来')
  assert.ok(calls.length >= 1)
  assert.equal(client.failures().reconcile >= 1, true, '必须记 reconcile 诊断')
})

test('cache_read 增量超过本轮 prompt：丢弃并重对齐（防账单被重置）', async () => {
  const { fetchImpl } = makeServer(() => bill({ input: 1000, cacheRead: 5000 }))
  const client = new TraeBillingClient({ fetchImpl })
  assert.equal(await client.fetchDelta(lookup({ promptTokens: 1000 })), undefined)
})

test('空记录（input_token=0）不算错误，只是没落账', async () => {
  const { fetchImpl } = makeServer(() => bill({ input: 0 }))
  const client = new TraeBillingClient({ fetchImpl })
  assert.equal(await client.fetchDelta(lookup({})), undefined)
  assert.equal(client.failures().empty >= 1, true)
})

test('网络失败静默返回 undefined，绝不抛错', async () => {
  const { fetchImpl } = makeServer(() => 'network-error')
  const client = new TraeBillingClient({ fetchImpl })
  assert.equal(await client.fetchDelta(lookup({})), undefined)
  assert.equal(client.failures().network >= 1, true)
})

test('非 2xx 静默降级（401/404 都只是跳过）', async () => {
  for (const status of [401, 404, 500]) {
    const client = new TraeBillingClient({
      fetchImpl: async () => new Response('nope', { status }),
    })
    assert.equal(await client.fetchDelta(lookup({})), undefined)
    assert.equal(client.failures().status >= 1, true)
  }
})

test('账单失败不重放鉴权或限流错误，不会因诊断日志出错中断对话', async () => {
  for (const status of [401, 403, 429, 500]) {
    let calls = 0
    const client = new TraeBillingClient({
      fetchImpl: async () => { calls++; return new Response('no', { status }) },
      warn: () => { throw new Error('fixture logger is closed') },
    })
    assert.equal(await client.fetchDelta(lookup({})), undefined)
    assert.equal(calls, 1)
  }
})

test('回显的会话不一致或计数非法时不采纳', async () => {
  for (const entry of [
    { user_usage_group_by_session: { ...bill({ input: 1000, cacheRead: 100 }).user_usage_group_by_session, session_id: 'different' } },
    bill({ input: 1000, cacheRead: 123.5 }),
    bill({ input: 1000, cacheRead: -1 }),
  ]) {
    const { fetchImpl } = makeServer(() => entry)
    assert.equal(await new TraeBillingClient({ fetchImpl }).fetchDelta(lookup({})), undefined)
  }
})

test('取消、超时、过大的响应均有界，不依赖 fetch 或 cancel 自行结束', async () => {
  for (const kind of ['caller', 'timeout', 'oversize']) {
    const controller = new AbortController()
    let calls = 0, cancelled = false
    const client = new TraeBillingClient({ fetchImpl: async () => {
      calls++
      if (kind === 'caller') queueMicrotask(() => controller.abort())
      if (kind !== 'oversize') return new Promise(() => {})
      return new Response(new ReadableStream({
        start(stream) { stream.enqueue(new Uint8Array(256 * 1024 + 1)) },
        cancel() { cancelled = true; return new Promise(() => {}) },
      }))
    } })
    let timer
    try {
      const result = await Promise.race([client.fetchDelta(lookup({ signal: controller.signal })),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('billing deadline exceeded')), kind === 'timeout' ? 2500 : 500) })])
      assert.equal(result, undefined)
      assert.equal(calls, 1)
      if (kind === 'oversize') assert.ok(cancelled)
    } finally { clearTimeout(timer) }
  }
})

test('并发上限包含排队任务，超额请求直接跳过且不发 HTTP', async () => {
  let waiting = 0
  const controller = new AbortController()
  const client = new TraeBillingClient({ fetchImpl: async () => { waiting++; return new Promise(() => {}) } })
  const active = Array.from({ length: 16 }, (_, i) =>
    client.fetchDelta(lookup({ sessionId: 'pending-' + i, signal: controller.signal })))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(waiting, 16)
  assert.equal(await client.fetchDelta(lookup({})), undefined)
  assert.equal(client.failures().skipped, 1)
  controller.abort()
  assert.ok((await Promise.all(active)).every(value => value === undefined))
  assert.equal(waiting, 16)
})

test('非法入参不产生请求', async () => {
  const { fetchImpl, calls } = makeServer(() => bill({ input: 1000 }))
  const client = new TraeBillingClient({ fetchImpl })
  assert.equal(await client.fetchDelta(lookup({ sessionId: '' })), undefined)
  assert.equal(await client.fetchDelta(lookup({ accessToken: '' })), undefined)
  assert.equal(await client.fetchDelta(lookup({ promptTokens: 0 })), undefined)
  assert.equal(await client.fetchDelta(lookup({ base: '' })), undefined)
  assert.equal(await client.fetchDelta(lookup({ uid: ' ' })), undefined)
  assert.equal(await client.fetchDelta(lookup({ promptTokens: 1000.25 })), undefined)
  assert.equal(await client.fetchDelta(lookup({ signal: AbortSignal.abort() })), undefined)
  assert.equal(calls.length, 0, '缺关键字段时一个请求都不该发')
})

test('同一 (账号, session) 的并发调用被串行化，不会各拿一份快照互相覆盖', async () => {
  // 账单是累计的：两轮并发发出，账单最终会同时追上两轮。
  // 若没有串行化，两次查询都会看到「只追上第一轮」的账单，第二次就会被
  // 判成 bill-lagging 而漏报。
  let input = 0
  const { fetchImpl, calls } = makeServer(() => {
    // 每次查询推进一点，模拟落账
    input += 1000
    return bill({ input, cacheRead: input === 1000 ? 0 : 900 })
  })
  const client = new TraeBillingClient({ fetchImpl })
  const [a, b] = await Promise.all([
    client.fetchDelta(lookup({ promptTokens: 1000 })),
    client.fetchDelta(lookup({ promptTokens: 1000 })),
  ])
  assert.equal(calls.length, 2, '两轮各查一次（串行后不需要额外重试）')
  assert.deepEqual(a, { cacheReadTokens: 0 })
  assert.deepEqual(b, { cacheReadTokens: 900 }, '第二轮拿到的是差值 900-0')
})

test('不同 session 互不影响（各自的累计独立）', async () => {
  const seen = new Map()
  const { fetchImpl } = makeServer((index, call) => {
    const sid = call.body.session_id
    const next = (seen.get(sid) ?? 0) + 1000
    seen.set(sid, next)
    return bill({ input: next, cacheRead: next === 1000 ? 0 : 500 })
  })
  const client = new TraeBillingClient({ fetchImpl })
  await client.fetchDelta(lookup({ sessionId: 's1' }))
  await client.fetchDelta(lookup({ sessionId: 's2' }))
  // s2 的首轮必须按「它自己的首轮」判定（input=1000），而不是受 s1 影响
  const again = await client.fetchDelta(lookup({ sessionId: 's2' }))
  assert.deepEqual(again, { cacheReadTokens: 500 })
})

test('不同账号即使 session 相同也各自独立（账单按账号分表）', async () => {
  const seen = new Map()
  const { fetchImpl } = makeServer((index, call) => {
    const key = `${call.body.session_id}|${call.headers.Authorization}`
    const next = (seen.get(key) ?? 0) + 1000
    seen.set(key, next)
    return bill({ input: next, cacheRead: next === 1000 ? 0 : 777 })
  })
  const client = new TraeBillingClient({ fetchImpl })
  await client.fetchDelta(lookup({ uid: 'uid-a', accessToken: 'tok-a', sessionId: 'same' }))
  await client.fetchDelta(lookup({ uid: 'uid-b', accessToken: 'tok-b', sessionId: 'same' }))
  const secondA = await client.fetchDelta(lookup({ uid: 'uid-a', accessToken: 'tok-a', sessionId: 'same' }))
  assert.deepEqual(secondA, { cacheReadTokens: 777 }, 'A 账号的第二轮不受 B 账号影响')
})

/**
 * DSH 契约校验的复刻（`dsh-token-meter` 的 `normalizeUsage`，`turn-usage.ts:78-124`）。
 *
 * 为什么要在本文件里复刻：这里锁的不是「数值对不对」，而是「这条 usage 会不会被
 * DSH 整条丢弃」。丢一条比报 0 更糟 —— 该轮 token 全部记为不可用，命中率、成本、
 * 上下文占用三条投影同时失真。
 */
function isCount(v) { return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 }
function safeSum(list) { let t = 0; for (const v of list) { t += v; if (!Number.isSafeInteger(t)) return undefined } return t }
function normalizeUsage(usage) {
  const { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, reasoningTokens, totalTokens } = usage
  if (!isCount(inputTokens) || !isCount(outputTokens)) return undefined
  if (cacheReadTokens !== undefined && !isCount(cacheReadTokens)) return undefined
  if (cacheWriteTokens !== undefined && !isCount(cacheWriteTokens)) return undefined
  if (reasoningTokens !== undefined && (!isCount(reasoningTokens) || reasoningTokens > outputTokens)) return undefined
  const knownPrompt = safeSum([
    inputTokens,
    ...cacheReadTokens === undefined ? [] : [cacheReadTokens],
    ...cacheWriteTokens === undefined ? [] : [cacheWriteTokens],
  ])
  if (knownPrompt === undefined) return undefined
  let exactTotal
  if (totalTokens !== undefined) {
    if (!isCount(totalTokens)) return undefined
    const exactPrompt = totalTokens - outputTokens
    if (!isCount(exactPrompt) || exactPrompt < knownPrompt) return undefined
    if (cacheReadTokens !== undefined && cacheWriteTokens !== undefined && exactPrompt !== knownPrompt) return undefined
    exactTotal = totalTokens
  } else {
    if (cacheReadTokens === undefined || cacheWriteTokens === undefined) return undefined
    exactTotal = knownPrompt + outputTokens
  }
  return { inputTokens, outputTokens, totalTokens: exactTotal, cacheReadTokens, reasoningTokens }
}

test('产出的 usage 能通过 DSH 的 normalizeUsage（命中 > 0）', () => {
  const usage = usageWithCacheRead({ inputTokens: 1902, outputTokens: 31, reasoningTokens: 29 }, 1792).usage
  const normalized = normalizeUsage(usage)
  assert.notEqual(normalized, undefined, '命中形态不得被 DSH 丢弃')
  assert.equal(normalized.cacheReadTokens, 1792)
  assert.equal(normalized.uncachedInputTokens ?? normalized.inputTokens + normalized.cacheReadTokens, 1902)
})

test('产出的 usage 能通过 DSH 的 normalizeUsage（命中 = 0 / 回查失败降级）', () => {
  // 这是最容易漏的一条：没有命中时若不补 totalTokens，normalizeUsage 的 else
  // 分支要求 cacheRead 与 cacheWrite 同时存在，整条会被丢弃。
  const usage = usageWithCacheRead({ inputTokens: 1902, outputTokens: 31 }, 0).usage
  assert.notEqual(normalizeUsage(usage), undefined, '零命中形态同样不得被丢弃')
  assert.equal(usage.cacheReadTokens, undefined, '零命中不该写出 cacheReadTokens 字段')
  assert.equal(usage.totalTokens, 1902 + 31)
})

test('旧实现的 usage 形态确实会被 DSH 丢弃（回归锁）', () => {
  // 只给 input/output、不给 total —— 这正是本插件改造前 Trae 的产出形态。
  assert.equal(normalizeUsage({ inputTokens: 1902, outputTokens: 31 }), undefined)
  // 只塞 cacheRead 不给 total —— 常见的错误改法。
  assert.equal(normalizeUsage({ inputTokens: 110, outputTokens: 31, cacheReadTokens: 1792 }), undefined)
})

let failed = 0
for (const { name, fn } of tests) {
  try {
    await fn()
    console.log(`ok   ${name}`)
  } catch (error) {
    failed += 1
    console.error(`FAIL ${name}`)
    console.error(`     ${error?.message ?? error}`)
  }
}

if (failed > 0) {
  console.error(`\n${failed}/${tests.length} 个用例失败`)
  process.exit(1)
}
console.log(`\n全部 ${tests.length} 个用例通过`)
