import assert from 'node:assert/strict'

/** 使用实际已打包 RPC，只提供账号池 ref，禁止真实网络与旧单凭据回退。 */
export async function verifyChannelCreditsRpc({ ctx, call, creds, adapters, outletState }) {
  const originalFetch = globalThis.fetch
  const providers = ['qoder', 'qodercn', 'loomy', 'minimax', 'minimaxintl', 'lobsterai', 'zcode', 'gemini']
  let quotaRequests = 0, quotaFailed = true
  const originalResolve = ctx.credentials.resolve
  const resolvedRefs = []
  ctx.credentials.resolve = async ref => { resolvedRefs.push(ref); return originalResolve(ref) }
  try {
    for (const provider of providers) {
      const ref = `FIXTURE_CREDITS_${provider.toUpperCase()}`
      creds.set(ref, { value: JSON.stringify({
        access_token: 'fixture-credits-token', token_type: 'Bearer', user_id: 'fixture-user',
        zcode_jwt: 'fixture-credits-jwt', device_mid: 'fixture-device', account_label: '隔离账号',
      }) })
      await ctx.accountPool.addAccount({
        id: `fixture-credits-${provider}`, provider, nickname: '隔离账号',
        credentialRef: ref, enabled: true, refreshable: false, createdAt: 1,
      })
    }
    globalThis.fetch = async input => {
      const pathname = new URL(String(input)).pathname
      let body
      if (pathname.includes('get-user-resource')) {
        body = { code: 0, data: { Response: { Data: { Accounts: [{
          PackageName: 'fixture', CycleCapacityRemain: 123, Status: 1,
        }] } } } }
      } else if (pathname.includes('/me/usage')) {
        body = { qoderUsage: { userQuota: { total: 123, remaining: 123, used: 0, unit: 'credits' } } }
      } else if (pathname.includes('/points/records')) {
        body = { code: '000000', data: { balance: 123, dailyBalance: 0, availableBalance: 123 } }
      } else if (pathname.includes('/credit/details')) {
        body = { base_resp: { status_code: 0 }, total_count: 1, details: [{ remaining_amount: '123.00' }] }
      } else if (pathname.includes('/profile-summary')) {
        body = { code: 0, success: true, data: { totalCreditsRemaining: 123, creditItems: [] } }
      } else if (pathname.endsWith(':retrieveUserQuotaSummary')) {
        quotaRequests++
        if (quotaFailed) return new Response('本机配额查询失败', { status: 502 })
        body = { groups: [{ buckets: [
          { bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.8, resetTime: new Date(Date.now() + 3600000).toISOString() },
          { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.4, resetTime: new Date(Date.now() + 86400000).toISOString() },
        ] }] }
      } else throw new Error(`未预期的替身端点：${pathname}`)
      return Response.json(body)
    }
    for (const provider of providers.filter(id => id !== 'zcode' && id !== 'gemini')) {
      resolvedRefs.length = 0
      const result = await call('credits.balances', { provider })
      assert.equal(result.ok, true)
      assert.equal(result.value.accounts[0].balance?.total, 123, `${provider} 的账号池凭据应能查询余额`)
      assert.ok(resolvedRefs.includes(`FIXTURE_CREDITS_${provider.toUpperCase()}`))
    }
    assert.equal((await ctx['our-free-model:zcodeAuth'].current()).zcode_jwt, 'fixture-credits-jwt')
    assert.equal((await ctx['our-free-model:zcodeAuth'].status()).configured, true)
    await verifyRaccoonBalanceEnvelope({ ctx, call, creds })
    await verifyLoomyWorkspaceCredits({ ctx, call, creds, adapters })
    creds.delete('FIXTURE_CREDITS_QODER')
    const missing = await call('credits.balances', { provider: 'qoder' })
    assert.equal(missing.value.accounts[0].balance, null)
    assert.equal(missing.value.accounts[0].error, '凭据未配置', '缺失凭据必须返回原因，不能伪造零余额')
    const unavailableQuota = await call('credits.balances', { provider: 'gemini' })
    assert.equal(unavailableQuota.value.accounts[0].balance, null)
    quotaFailed = false
    const cachedQuota = await call('credits.balances', { provider: 'gemini' })
    assert.equal(cachedQuota.value.accounts[0].balance, null)
    assert.equal(quotaRequests, 1, '自动查询保留原有缓存')
    const freshQuota = await call('credits.balances', { provider: 'gemini', force: true })
    assert.equal(quotaRequests, 2, '手动重试必须真正查询上游替身')
    assert.equal(freshQuota.value.accounts[0].balance.total, 60)
    await verifyGeminiQuotaUsesChannelFetcher({ call, outletState })
    await verifyRefreshDispatch({ ctx, call })
    for (const provider of ['qoder', 'qodercn']) {
      const service = ctx[`our-free-model:${provider}Auth`], saved = service.refreshAccountCredential, calls = []
      const ref = `FIXTURE_CREDITS_${provider.toUpperCase()}`
      // 默认账号之外的 B 必须由实际注册接线按 id 刷新，不能重新选默认 ref。
      const otherId = `fixture-auth-${provider}-b`, otherRef = `FIXTURE_AUTH_${provider.toUpperCase()}_B`
      try {
        creds.set(otherRef, { value: '{"access_token":"fixture-b"}' })
        await ctx.accountPool.addAccount({ id: otherId, provider, nickname: 'B', credentialRef: otherRef, enabled: true, refreshable: true, createdAt: 1 })
        // qoder 的缺凭据测试刚删除了默认 ref，这里恢复为有效 A，确保错误实现会选中它。
        creds.set(ref, { value: '{"access_token":"fixture-a"}' })
        service.refreshAccountCredential = async (...args) => { calls.push(args) }
        await adapters.get(provider).options.refresh(otherId)
        assert.deepEqual(calls, [[otherRef, ctx.accountPool, otherId]], `${provider}: 实际认证续期绑定 B`)
        const lookup = ctx.accountPool.findAccountIdByCredential
        try {
          assert.equal(await adapters.get(provider).options.queueAccountIdForCredential({ access_token: 'fixture-b' }), otherId)
          ctx.accountPool.findAccountIdByCredential = async () => { throw new Error('fixture strict lookup failed') }
          await assert.rejects(adapters.get(provider).options.queueAccountIdForCredential({ access_token: 'fixture-b' }), /strict lookup failed/)
        } finally { ctx.accountPool.findAccountIdByCredential = lookup }
        await assert.rejects(adapters.get(provider).options.refresh('missing-account'), /当前请求的账号已移除/)
        assert.equal(calls.length, 1, '账号删除后不得退回 A 续期')
      } finally {
        service.refreshAccountCredential = saved
        await ctx.accountPool.removeAccount(otherId)
        creds.delete(otherRef)
      }
    }
  } finally {
    ctx.credentials.resolve = originalResolve
    globalThis.fetch = originalFetch
    for (const provider of providers) {
      await ctx.accountPool.removeAccount(`fixture-credits-${provider}`)
      creds.delete(`FIXTURE_CREDITS_${provider.toUpperCase()}`)
    }
  }
}

/**
 * #1479：商汤余额读取必须同时校验 HTTP 状态与业务码。
 *
 * 非 2xx 即使响应体带 code:0，或 2xx 带字符串非零码（如 "200109"），都不能
 * 展示有效余额；保留历史缺码成功、合法 0 与正常余额，单行失败不影响同批其他行。
 */
async function verifyRaccoonBalanceEnvelope({ ctx, call, creds }) {
  const originalFetch = globalThis.fetch
  const balanceUrl = 'https://xiaohuanxiong.com/api/web/points/v1/balance'
  const cases = [
    ['http403-code0', 403, { code: 0, data: { available_points: 37 } }, null],
    ['http503-code0', 503, { code: 0, data: { available_points: 37 } }, null],
    ['http401-missing-code', 401, { data: { available_points: 37 } }, null],
    ['http200-string-200109', 200, { code: '200109', message: 'fixture restricted', data: { available_points: 37 } }, null],
    ['http200-string-500', 200, { code: '500', message: 'fixture failure', data: { available_points: 37 } }, null],
    ['http200-string-nonnumeric', 200, { code: 'FIXTURE_FAIL', data: { available_points: 37 } }, null],
    ['http200-number-200109', 200, { code: 200109, data: { available_points: 37 } }, null],
    ['http200-missing-code', 200, { data: { available_points: 37 } }, 37],
    ['http200-string-zero-code', 200, { code: '0', data: { available_points: 21 } }, 21],
    ['http200-zero-balance', 200, { code: 0, data: { available_points: 0 } }, 0],
    ['http200-normal-balance', 200, { code: 0, data: { available_points: 37, reward_points: 12, daily_points: 0, topup_points: 25 } }, 37],
    ['http200-nonjson', 200, 'fixture-not-json', null],
  ]
  const fixtures = cases.map(([suffix, status, body, expectedTotal]) => {
    const key = suffix.toUpperCase().replace(/[^A-Z0-9]/g, '_')
    return {
      suffix, status, body, expectedTotal,
      accountId: `fixture-raccoon-balance-${suffix}`,
      ref: `FIXTURE_RACCOON_BALANCE_${key}`,
      token: `fixture-raccoon-token-${suffix}`,
    }
  })
  const byToken = new Map(fixtures.map(fixture => [fixture.token, fixture]))
  const requests = []
  try {
    for (const fixture of fixtures) {
      creds.set(fixture.ref, { value: JSON.stringify({ access_token: fixture.token, token_type: 'Bearer' }) })
      await ctx.accountPool.addAccount({
        id: fixture.accountId, provider: 'raccoon', nickname: `隔离账号 ${fixture.suffix}`,
        credentialRef: fixture.ref, enabled: true, refreshable: false, createdAt: 1,
      })
    }
    globalThis.fetch = async (input, init = {}) => {
      const url = new URL(String(input instanceof Request ? input.url : input))
      const headers = init.headers ?? {}
      const auth = typeof headers.get === 'function'
        ? headers.get('authorization')
        : (headers.Authorization ?? headers.authorization)
      const token = String(auth ?? '').replace(/^Bearer /, '')
      requests.push({ url: url.href, method: init.method ?? 'GET', token })
      if (url.href !== balanceUrl) throw new Error(`商汤余额替身收到未预期端点：${url.pathname}`)
      const fixture = byToken.get(token)
      if (fixture === undefined) throw new Error('商汤余额替身收到未预期凭据')
      if (typeof fixture.body === 'string') return new Response(fixture.body, { status: fixture.status })
      return Response.json(fixture.body, { status: fixture.status })
    }
    const result = await call('credits.balances', { provider: 'raccoon' })
    assert.equal(result.ok, true)
    const rows = new Map(result.value.accounts.map(row => [row.accountId, row]))
    for (const fixture of fixtures) {
      const row = rows.get(fixture.accountId)
      assert.ok(row, `缺少 ${fixture.suffix} 的余额行`)
      if (fixture.expectedTotal === null) {
        assert.equal(row.balance, null, `${fixture.suffix}: 失败响应不得展示有效余额`)
        assert.equal(row.error, '积分查询失败（凭据失效或响应异常）', `${fixture.suffix}: 失败行保留既有原因`)
      } else {
        assert.equal(row.balance?.total, fixture.expectedTotal, `${fixture.suffix}: 应保留有效余额或合法 0`)
        assert.equal(row.error, undefined, `${fixture.suffix}: 成功行不应带错误`)
      }
    }
    assert.equal(requests.length, fixtures.length, '每个商汤账号只应发起一次余额查询')
    for (const request of requests) {
      assert.equal(request.url, balanceUrl)
      assert.equal(request.method, 'GET')
      assert.ok(byToken.has(request.token), '余额查询应携带对应账号的 Bearer 凭据')
    }
    console.log('ok  #1479 Raccoon balance: non-2xx and string non-zero code rejected; missing code, zero and normal balances kept per row')
  } finally {
    globalThis.fetch = originalFetch
    for (const fixture of fixtures) {
      await ctx.accountPool.removeAccount(fixture.accountId)
      creds.delete(fixture.ref)
    }
  }
}

/**
 * issue #762：Gemini 配额查询必须复用注入的渠道出口 fetcher。
 *
 * 做法：把出口替身打开，同时把 `globalThis.fetch` 换成**只记录并抛错**的毒药。
 * 旧实现没有把 fetcher 传进 `fetchGeminiCreditBalance`，会回落到裸 fetch，
 * 配额结果立刻变成「配额查询网络失败」；修复后两个 Gemini 端点都必须经过出口。
 */
async function verifyGeminiQuotaUsesChannelFetcher({ call, outletState }) {
  const originalFetch = globalThis.fetch
  const seen = []
  let bareFetchCalls = 0
  outletState.active = true
  outletState.requests.length = 0
  outletState.respond = async (input) => {
    const url = new URL(String(input instanceof Request ? input.url : input))
    seen.push(url.pathname)
    if (url.pathname.endsWith(':retrieveUserQuotaSummary')) {
      return Response.json({ groups: [{ buckets: [
        { bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.8, resetTime: new Date(Date.now() + 3600000).toISOString() },
        { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.4, resetTime: new Date(Date.now() + 86400000).toISOString() },
      ] }] })
    }
    if (url.pathname.endsWith(':loadCodeAssist')) {
      return Response.json({ paidTier: { id: 'g1-pro-tier', name: 'Google AI Pro' } })
    }
    throw new Error(`fixture outlet 收到未预期请求：${url.pathname}`)
  }
  // 任何绕过出口的调用都会撞到这个毒药，并让配额结果变成网络失败。
  globalThis.fetch = async input => {
    bareFetchCalls++
    throw new Error(`Gemini 配额查询不得使用裸 fetch：${String(input)}`)
  }
  try {
    const result = await call('credits.balances', { provider: 'gemini', force: true })
    assert.equal(result.ok, true)
    assert.equal(result.value.accounts[0].balance?.total, 60)
    assert.equal(result.value.accounts[0].extra?.accountTier?.label, 'Pro')
    assert.equal(bareFetchCalls, 0, 'Gemini 配额查询不得调用裸 fetch')
    assert.ok(seen.some(path => path.endsWith(':retrieveUserQuotaSummary')), '配额请求必须经过出口')
    assert.ok(seen.some(path => path.endsWith(':loadCodeAssist')), '档位请求也必须经过出口')
    console.log('ok  Gemini 配额查询复用注入的出口 fetcher，裸 fetch 零调用')
  } finally {
    outletState.active = false
    outletState.respond = undefined
    outletState.requests.length = 0
    globalThis.fetch = originalFetch
  }
}

async function verifyRefreshDispatch({ ctx, call }) {
  const providers = [
    'lobsterai', 'qoder', 'qodercn', 'trae',
    'cline', 'loomy', 'raccoon', 'minimax', 'minimaxintl', 'zcode', 'gemini',
  ]
  for (const provider of providers) {
    const service = ctx[`our-free-model:${provider}Auth`]
    assert.ok(service, `${provider} auth service is mounted`)
    const saved = service.refreshAccountCredential
    const accountId = `fixture-refresh-${provider}`, ref = `FIXTURE_REFRESH_${provider.toUpperCase()}`
    const calls = []
    try {
      await ctx.accountPool.addAccount({
        id: accountId, provider, nickname: 'offline-refresh', credentialRef: ref,
        enabled: false, refreshable: true, createdAt: 1,
      })
      service.refreshAccountCredential = async (...args) => { calls.push(args) }
      const result = await call('account.refresh', { accountId })
      assert.deepEqual(result, { ok: true, value: { success: true } }, provider)
      assert.equal(calls.length, 1, provider)
      assert.deepEqual(calls[0], [ref, ctx.accountPool, accountId], `${provider}: exact ref, pool and id`)
      service.refreshAccountCredential = async () => { throw new Error('offline refresh rejected') }
      const rejected = await call('account.refresh', { accountId })
      assert.equal(rejected.ok, false, `${provider}: refresh failure is not success`)
      assert.match(rejected.error.message, /offline refresh rejected/)
    } finally {
      service.refreshAccountCredential = saved
      await ctx.accountPool.removeAccount(accountId)
    }
  }
  console.log('ok  refresh RPC: all 11 providers pass exact ref/pool/id; disabled accounts refresh; failures return ok:false')
}

/**
 * #1555: Loomy workspace ledger (`GET /api/workspace/auth/points-summary`),
 * read-only daily check-in status/claim without calling `first-login`, and
 * automatic clearing of stale 402 `modelRateLimits` once check-in recovers.
 */
async function verifyLoomyWorkspaceCredits({ ctx, call, creds, adapters }) {
  const originalFetch = globalThis.fetch
  const accountId = 'fixture-loomy-workspace-1555'
  const ref = 'FIXTURE_LOOMY_WORKSPACE_1555'
  const token = 'fixture-loomy-ws-token-1555'
  const model = 'deepseek-v4-flash-0731'
  const summaryUrl = 'https://loomy.xunfei.cn/api/workspace/auth/points-summary'
  let workspaceMode = 'unclaimed'
  const seenRequests = []
  let chatAttempts = 0
  try {
    creds.set(ref, { value: JSON.stringify({ access_token: token, userid: '123456789012345678', phone: '13800138000' }) })
    await ctx.accountPool.addAccount({
      id: accountId, provider: 'loomy', nickname: 'Loomy 工作区回归',
      credentialRef: ref, enabled: true, refreshable: false, createdAt: 1,
    })
    // Temporarily disable other Loomy fixture accounts so only our isolated #1555 account participates.
    const others = ctx.accountPool.listAccountsByProvider('loomy').filter(a => a.id !== accountId && a.enabled)
    for (const other of others) await ctx.accountPool.updateAccount(other.id, { enabled: false })

    try {
      globalThis.fetch = async (input, init = {}) => {
        const url = new URL(String(input instanceof Request ? input.url : input))
        const method = init.method ?? 'GET'
        const headers = new Headers(init.headers)
        seenRequests.push({ href: url.href, pathname: url.pathname, method, auth: headers.get('authorization') })
        if (url.pathname.includes('first-login') || url.pathname.includes('daily-check-in')) {
          throw new Error(`Loomy 不得调用写签到端点：${url.pathname}`)
        }
        if (url.href === summaryUrl) {
          if (workspaceMode === 'unclaimed') {
            return Response.json({
              permanent: 0,
              daily: 0,
              dailyCheckIn: {
                status: 'available',
                amount: 2000,
                businessDate: '2027-01-02',
                resetsAt: '2027-01-03T00:00:00+08:00',
              },
            })
          }
          if (workspaceMode === 'claimed') {
            return Response.json({
              permanent: 0,
              daily: 1939,
              dailyCheckIn: {
                status: 'claimed',
                amount: 2000,
                businessDate: '2027-01-02',
                resetsAt: '2027-01-03T00:00:00+08:00',
              },
            })
          }
          if (workspaceMode === 'claimed-zero') {
            return Response.json({
              permanent: 0,
              daily: 0,
              dailyCheckIn: {
                status: 'claimed',
                amount: 2000,
                businessDate: '2027-01-02',
                resetsAt: '2027-01-03T00:00:00+08:00',
              },
            })
          }
          if (workspaceMode === 'claimed-permanent-only') {
            return Response.json({
              permanent: 500,
              daily: 0,
              dailyCheckIn: {
                status: 'claimed',
                amount: 2000,
                businessDate: '2027-01-02',
                resetsAt: '2027-01-03T00:00:00+08:00',
              },
            })
          }
          if (workspaceMode === 'unauthorized') return new Response('unauthorized', { status: 401 })
          if (workspaceMode === 'unavailable') return new Response('upstream down', { status: 503 })
        }
        if (url.pathname.includes('/points/records')) {
          return Response.json({ code: '000000', data: { balance: 0, dailyBalance: 1939, availableBalance: 1939 } })
        }
        if (url.pathname.endsWith('/models')) {
          return Response.json({ code: '000000', data: [] })
        }
        if (url.pathname.endsWith('/chat/completions')) {
          chatAttempts += 1
          if (workspaceMode === 'unclaimed') {
            return Response.json({
              code: 402,
              type: 'insufficient_quota',
              message: '积分余额不足，请获取积分后再试',
            }, { status: 402 })
          }
          return new Response(
            'data: {"choices":[{"delta":{"content":"workspace-recovered"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          )
        }
        throw new Error(`Loomy 回归替身收到未预期端点：${url.href}`)
      }

      // 1. Unchecked-in workspace: total is 0 (not legacy 1939), with manual check-in hint and zero fallback calls.
      const balUnclaimed = await call('credits.balances', { provider: 'loomy' })
      assert.equal(balUnclaimed.ok, true)
      const rowUnclaimed = balUnclaimed.value.accounts.find(r => r.accountId === accountId)
      assert.equal(rowUnclaimed.balance?.total, 0)
      assert.deepEqual(rowUnclaimed.balance.packages.map(p => [p.name, p.remaining]), [['永久积分', 0], ['每日赠送', 0]])
      assert.equal(rowUnclaimed.extra?.dailyCheckInHint, '今日签到未领取，请在 Loomy 官方客户端领取')
      assert.equal(seenRequests.some(r => r.pathname.includes('/points/records')), false)
      assert.ok(seenRequests.some(r => r.href === summaryUrl && r.auth === `Bearer ${token}`))

      // 2. credits.status reports actionRequired=true & todayCheckedIn=false.
      const statusUnclaimed = await call('credits.status', { provider: 'loomy' })
      assert.equal(statusUnclaimed.ok, true)
      const stRow = statusUnclaimed.value.accounts.find(r => r.accountId === accountId)
      assert.equal(stRow.status?.todayCheckedIn, false)
      assert.equal(stRow.status?.actionRequired, true)
      assert.equal(stRow.status?.activityName, '今日签到未领取，请在 Loomy 官方客户端领取')

      // 3. credits.claimAll is read-only and tells the user to claim in the official client.
      const claimUnclaimed = await call('credits.claimAll', { provider: 'loomy' })
      assert.equal(claimUnclaimed.ok, true)
      const claimRow = claimUnclaimed.value.results.find(r => r.accountId === accountId)
      assert.equal(claimRow.outcome.kind, 'inactive')
      assert.equal(claimRow.outcome.actionRequired, true)
      assert.equal(claimRow.outcome.coversToday, false)
      assert.equal(claimRow.outcome.message, '今日签到未领取，请在 Loomy 官方客户端领取')
      assert.equal(seenRequests.some(r => r.method === 'POST'), false, 'Loomy 签到状态查询不得发 POST')

      // 4. 402 insufficient_quota marks quota-reason cooldown on `model`.
      const loomyAdapter = adapters.get('loomy')
      await assert.rejects(
        (async () => { for await (const _ of loomyAdapter.stream({ provider: 'loomy', model, messages: [{ role: 'user', content: 'hi' }] })) {} })(),
        error => error.code === 'QUOTA_EXCEEDED',
      )
      const after402 = ctx.accountPool.listAccountsByProvider('loomy').find(a => a.id === accountId)
      assert.ok((after402?.modelRateLimits?.[model] ?? 0) > Date.now())
      assert.equal(after402?.modelRateLimitReasons?.[model], 'quota')

      // 4a. Claimed-but-zero balance MUST NOT clear cooldowns via credits.status, credits.claimAll, credits.balances, or chat.
      workspaceMode = 'claimed-zero'
      const stZero = await call('credits.status', { provider: 'loomy' })
      assert.equal(stZero.value.accounts.find(r => r.accountId === accountId).status?.todayCheckedIn, true)
      assert.ok((ctx.accountPool.listAccountsByProvider('loomy').find(a => a.id === accountId)?.modelRateLimits?.[model] ?? 0) > Date.now(),
        'credits.status must NOT clear cooldown when claimed balance is 0')

      const claimZero = await call('credits.claimAll', { provider: 'loomy' })
      assert.equal(claimZero.value.results.find(r => r.accountId === accountId).outcome.kind, 'already-claimed')
      assert.ok((ctx.accountPool.listAccountsByProvider('loomy').find(a => a.id === accountId)?.modelRateLimits?.[model] ?? 0) > Date.now(),
        'credits.claimAll must NOT clear cooldown when claimed balance is 0')

      const balZero = await call('credits.balances', { provider: 'loomy' })
      assert.equal(balZero.value.accounts.find(r => r.accountId === accountId).balance?.total, 0)
      assert.ok((ctx.accountPool.listAccountsByProvider('loomy').find(a => a.id === accountId)?.modelRateLimits?.[model] ?? 0) > Date.now(),
        'credits.balances must NOT clear cooldown when balance is 0')

      await assert.rejects(
        (async () => { for await (const _ of loomyAdapter.stream({ provider: 'loomy', model, messages: [{ role: 'user', content: 'hi' }] })) {} })(),
        error => error.code === 'QUOTA_EXCEEDED',
      )
      assert.ok((ctx.accountPool.listAccountsByProvider('loomy').find(a => a.id === accountId)?.modelRateLimits?.[model] ?? 0) > Date.now(),
        'chat recovery must NOT clear cooldown when claimed balance is 0')

      // 4b. Claimed permanent-only balance while permanentLocked is true MUST NOT clear cooldowns.
      workspaceMode = 'claimed-permanent-only'
      await ctx.accountPool.setPermanentLocked('loomy', true)
      try {
        await call('credits.status', { provider: 'loomy' })
        await call('credits.claimAll', { provider: 'loomy' })
        await call('credits.balances', { provider: 'loomy' })
        assert.ok((ctx.accountPool.listAccountsByProvider('loomy').find(a => a.id === accountId)?.modelRateLimits?.[model] ?? 0) > Date.now(),
          'permanent-only balance must NOT clear cooldown while permanentLocked is true')
      } finally {
        await ctx.accountPool.setPermanentLocked('loomy', false)
      }

      // 4c. Seed unrelated model and non-quota reason cooldowns alongside `model` before spendable recovery.
      const otherQuotaModel = 'GLM-5.3-Flash'
      const rateLimitModel = 'MiniMax-M3'
      const untaggedModel = 'Kimi-k2.6'
      const futureMs = Date.now() + 3_600_000
      await ctx.accountPool.updateModelRateLimit(accountId, otherQuotaModel, futureMs, false, 'quota')
      await ctx.accountPool.updateModelRateLimit(accountId, rateLimitModel, futureMs, false, 'rate-limit')
      await ctx.accountPool.updateModelRateLimit(accountId, untaggedModel, futureMs)

      // Chat recovery for `model` clears ONLY `model` (quota) and preserves unrelated models & non-quota markers.
      workspaceMode = 'claimed'
      const chunks = []
      for await (const chunk of loomyAdapter.stream({ provider: 'loomy', model, messages: [{ role: 'user', content: 'hi' }] })) {
        chunks.push(chunk)
      }
      assert.ok(chunks.some(c => c.type === 'text-delta' && c.text === 'workspace-recovered'))
      const afterChatRecovery = ctx.accountPool.listAccountsByProvider('loomy').find(a => a.id === accountId)
      assert.equal(afterChatRecovery?.modelRateLimits?.[model], undefined,
        'chat recovery must clear stale 402 quota cooldown for the requested model')
      assert.ok((afterChatRecovery?.modelRateLimits?.[otherQuotaModel] ?? 0) > Date.now(),
        'chat recovery for one model must preserve unrelated model markers')
      assert.ok((afterChatRecovery?.modelRateLimits?.[rateLimitModel] ?? 0) > Date.now(),
        'chat recovery must preserve non-quota rate-limit markers')
      assert.ok((afterChatRecovery?.modelRateLimits?.[untaggedModel] ?? 0) > Date.now(),
        'chat recovery must preserve untagged/non-quota cooldown markers')
      assert.equal(chatAttempts, 2)

      // Non-quota marker on `rateLimitModel` must NOT be bypassed by chat recovery even with spendable balance.
      await assert.rejects(
        (async () => { for await (const _ of loomyAdapter.stream({ provider: 'loomy', model: rateLimitModel, messages: [{ role: 'user', content: 'hi' }] })) {} })(),
        error => error.code === 'QUOTA_EXCEEDED',
      )
      assert.ok((ctx.accountPool.listAccountsByProvider('loomy').find(a => a.id === accountId)?.modelRateLimits?.[rateLimitModel] ?? 0) > Date.now(),
        'chat recovery must not clear non-quota rate-limit markers')

      // 5. Refreshing credits.balances clears ONLY quota-reason markers (`otherQuotaModel`) and preserves non-quota markers.
      const balClaimed = await call('credits.balances', { provider: 'loomy' })
      const rowClaimed = balClaimed.value.accounts.find(r => r.accountId === accountId)
      assert.equal(rowClaimed.balance?.total, 1939)
      assert.equal(rowClaimed.extra?.dailyCheckInHint, undefined)
      const afterBalRecovery = ctx.accountPool.listAccountsByProvider('loomy').find(a => a.id === accountId)
      assert.equal(afterBalRecovery?.modelRateLimits?.[otherQuotaModel], undefined,
        'credits.balances must clear quota-reason cooldown once workspace balance is spendable')
      assert.ok((afterBalRecovery?.modelRateLimits?.[rateLimitModel] ?? 0) > Date.now(),
        'credits.balances must preserve non-quota rate-limit markers')
      assert.ok((afterBalRecovery?.modelRateLimits?.[untaggedModel] ?? 0) > Date.now(),
        'credits.balances must preserve untagged/non-quota cooldown markers')

      // 6. credits.claimAll after official-client check-in reports already-claimed (still read-only) and preserves non-quota markers.
      const claimClaimed = await call('credits.claimAll', { provider: 'loomy' })
      const claimClaimedRow = claimClaimed.value.results.find(r => r.accountId === accountId)
      assert.equal(claimClaimedRow.outcome.kind, 'already-claimed')
      assert.match(claimClaimedRow.outcome.message, /1939\/2000/)
      const afterClaimRecovery = ctx.accountPool.listAccountsByProvider('loomy').find(a => a.id === accountId)
      assert.ok((afterClaimRecovery?.modelRateLimits?.[rateLimitModel] ?? 0) > Date.now(),
        'credits.claimAll must preserve non-quota rate-limit markers')
      assert.ok((afterClaimRecovery?.modelRateLimits?.[untaggedModel] ?? 0) > Date.now(),
        'credits.claimAll must preserve untagged/non-quota cooldown markers')

      // 7. Workspace 401 fails closed without falling back; workspace 503 falls back to legacy records (and does NOT clear quota markers).
      await ctx.accountPool.updateModelRateLimit(accountId, model, Date.now() + 3_600_000, false, 'quota')
      workspaceMode = 'unauthorized'
      const bal401 = await call('credits.balances', { provider: 'loomy' })
      assert.equal(bal401.value.accounts.find(r => r.accountId === accountId).balance, null)

      workspaceMode = 'unavailable'
      const bal503 = await call('credits.balances', { provider: 'loomy' })
      assert.equal(bal503.value.accounts.find(r => r.accountId === accountId).balance?.total, 1939)
      assert.ok((ctx.accountPool.listAccountsByProvider('loomy').find(a => a.id === accountId)?.modelRateLimits?.[model] ?? 0) > Date.now(),
        'legacy fallback balance must NOT clear quota cooldown')

      console.log('ok  #1555 Loomy workspace ledger: points-summary balance, manual check-in hint, read-only claim, claimed-zero guard, and scoped quota recovery')
    } finally {
      for (const other of others) await ctx.accountPool.updateAccount(other.id, { enabled: true })
    }
  } finally {
    globalThis.fetch = originalFetch
    await ctx.accountPool.removeAccount(accountId)
    creds.delete(ref)
  }
}
