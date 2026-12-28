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
    // the way. The account-switch check re-enables them after this fixture.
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
      for (const status of [401, 403, 200]) {
        let renews = 0, sends = 0
        creds.set(defaultRef, { value: JSON.stringify({ ...credential, uid: 'legacy', access_token: 'default-' + status,
          refresh_token: 'legacy-refresh' }) })
        outletState.respond = (input, init) => {
          const path = new URL(input.url ?? input).pathname
          if (path.endsWith('/ExchangeToken')) {
            renews++
            // Keep the replacement outside the one-hour background renewal window.
            return Response.json({ Result: { Token: 'next-' + status, RefreshToken: 'next-refresh', TokenExpireAt: Math.floor(Date.now() / 1000) + 86_400 } })
          }
          if (!path.endsWith('_chat')) return Response.json({})
          sends++
          const token = new Headers(init.headers).get('authorization')
          if (sends === 1) return Response.json({ code: 1001 }, { status })
          assert.ok(token.endsWith('next-' + status))
          return new Response(traeSse('output', { response: 'renewed' }) + traeSse('done', { finish_reason: 'stop' }))
        }
        assert.match(JSON.stringify(await collect(adapter)), /renewed/)
        assert.deepEqual([renews, sends], [1, 2], 'the default login must also renew with an empty selection pool')
      }
      await verifyTraeAccountDetails({ adapter, accounts, pool, creds, outletState, auth })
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

async function verifyTraeNotFound({ adapter, accounts, pool, outletState }) {
  const [a, b] = accounts
  const original = Date.now
  let now = original()
  try {
    Date.now = () => now
    await pool.updateAccount(b.id, { enabled: false })
    for (const [retry, delay] of [[undefined, 60_000], ['1200', 1_200_000], ['7200', 1_800_000], ['0', 0]]) {
      await pool.clearModelRateLimits(a.id)
      let sends = 0
      outletState.respond = input => {
        if (!new URL(input.url ?? input).pathname.endsWith('_chat')) return Response.json({ function_configs: [] })
        if (++sends === 1) return Response.json({ message: 'not found' }, {
          status: 404, headers: retry === undefined ? {} : { 'Retry-After': retry },
        })
        return new Response(traeSse('output', { response: 'back' }) + traeSse('done', { finish_reason: 'stop' }))
      }
      await assert.rejects(collect(adapter), err => {
        assert.equal(err.code, 'INVALID_REQUEST')
        assert.equal(err.failure.status, 404)
        assert.match(err.message, /not found/)
        return true
      })
      assert.equal(pool.findAccount(a.id).modelRateLimits[model], now + delay)
      assert.equal((await pool.getAvailableAccount('trae', 'other-model')).entry.id, a.id)
      if (delay) {
        now += 1000
        await assert.rejects(collect(adapter), err => {
          assert.equal(err.code, 'INVALID_REQUEST')
          assert.match(err.message, /404/)
          assert.equal(err.failure.providerRetryAfterMs, delay - 1000)
          return true
        })
        assert.equal(sends, 1)
        now += delay - 1000
      }
      assert.match(JSON.stringify(await collect(adapter)), /back/)
      assert.equal(sends, 2)
    }
  } finally {
    Date.now = original
    await pool.updateAccount(b.id, { enabled: true })
  }
}

async function verifyTraePoolWait({ adapter, accounts, pool, creds, outletState }) {
  const original = Date.now
  const spread = pool.rateLimitSpread()
  const extra = ['c', 'd'].map(uid => ({ ...accounts[0], nickname: uid, id: 'trae-wait-' + uid,
    credentialRef: 'TRAE_WAIT_' + uid, modelRateLimits: {} }))
  const [a, b] = accounts
  const d = extra[1]
  const sent = []
  let now = original(), reply, missing
  const http = (code, seconds) => Response.json({ code }, { status: code === 4011 ? 403 : 429,
    headers: { 'Retry-After': String(seconds) } })
  const stream = (prefix = '', seconds = 45) => new Response(prefix + traeSse('error', { code: 4011 }),
    { headers: { 'Content-Type': 'text/event-stream', 'Retry-After': String(seconds) } })
  const wait = (seconds, why, code = 'RATE_LIMIT', status) => assert.rejects(collect(adapter), err => {
    assert.equal(err.code, code)
    if (status !== undefined) assert.equal(err.failure.status, status)
    assert.equal(err.failure.providerRetryAfterMs, seconds * 1000)
    assert.match(err.message, new RegExp(seconds + ' 秒后可重试'))
    assert.match(err.message, why)
    return true
  })
  const reset = async () => {
    sent.length = 0
    for (const entry of [...accounts, ...extra]) await pool.clearModelRateLimits(entry.id)
  }
  try {
    Date.now = () => now
    for (const entry of extra) {
      const uid = entry.nickname
      creds.set(entry.credentialRef, { value: JSON.stringify({ ...credential, uid, access_token: 'fixture-' + uid }) })
      await pool.addAccount(entry)
    }
    outletState.respond = (input, init) => {
      const uid = new Headers(init.headers).get('authorization').replace(/^Cloud-IDE-JWT fixture-/, '')
      if (new URL(input.url ?? input).pathname.endsWith('/batch_get_detail_param')) {
        return Response.json({ function_configs: [{ function: 'chat_v3',
          config_info_list: uid === missing ? [] : [{ config_name: model }] }] })
      }
      sent.push(uid)
      return reply(uid)
    }
    // C has no such model and D is disabled. Their shorter marks cannot win.
    missing = 'c'
    await pool.updateAccount(d.id, { enabled: false })
    await adapter.refreshCatalog()
    for (const [first, last, delays, why, code] of [
      [() => http(4011, 45), () => http(4011, 1200), [45, 1200], /4011/],
      [() => http(4011, 1200), () => http(4011, 45), [1200, 45], /4011/],
      [() => http(0, 45), () => http(4008, 45), [45, 3600], /受到限流/],
      [() => http(4011, 15), () => stream(), [15, 45], /4011/],
      [() => stream(), () => http(4011, 1200), [45, 1200], /4011/],
      [() => new Response('not found', { status: 404 }), () => http(4008, 45), [60, 3600], /404/, 'INVALID_REQUEST'],
    ]) {
      await reset()
      for (const entry of extra) await pool.updateModelRateLimit(entry.id, model, now + 5000)
      reply = uid => uid === 'a' ? first() : last()
      const earliest = Math.min(...delays)
      await wait(earliest, why, code)
      assert.deepEqual(accounts.map(row => pool.findAccount(row.id).modelRateLimits[model] - now), delays.map(s => s * 1000))
      now += 1000
      await wait(earliest - 1, why, code)
      assert.deepEqual(sent, ['a', 'b'])
    }
    // #1328: both accounts return 4008. Keep the last refusal and the pool's earliest deadline.
    for (const gap of [375, 0]) {
      for (const status of [429, 404, undefined]) {
        await reset()
        reply = uid => {
          if (uid === 'b') now += gap
          const body = { code: 4008, message: 'refused-' + uid }
          return status === undefined
            ? new Response(traeSse('error', body), { headers: { 'Content-Type': 'text/event-stream' } })
            : Response.json(body, { status, headers: { 'Retry-After': '15' } })
        }
        const earliest = 3_600_000 - gap
        await assert.rejects(collect(adapter), err => {
          assert.equal(err.code, 'QUOTA_EXCEEDED')
          assert.equal(err.failure.status, status)
          assert.match(err.message, /code=4008.*官方客户端/)
          assert.match(err.message, /refused-b/)
          assert.match(err.message, /3600 秒后可重试/)
          assert.equal(err.failure.providerRetryAfterMs, earliest)
          return true
        })
        assert.deepEqual(accounts.map(row => pool.findAccount(row.id).modelRateLimits[model] - now), [earliest, 3_600_000])
        now += 1000
        await assert.rejects(collect(adapter), err => {
          assert.equal(err.code, 'QUOTA_EXCEEDED')
          assert.equal(err.failure.providerRetryAfterMs, earliest - 1000)
          return true
        })
        assert.deepEqual(sent, ['a', 'b'])
      }
    }
    // A business code may be in the error message, even behind an HTTP wrapper code.
    for (const [first, last, status, gap] of [
      [{ msg: 'code=4008' }, { code: 4008 }, 404, 375],
      [{ code: 4008 }, { code: 403, msg: 'code=4008' }, 429, 0],
      [{ code: 4008 }, { error: { message: 'code=4008' } }, undefined, 375],
      [{ msg: 'code=4008' }, { code: 4008 }, undefined, 0],
    ]) {
      await reset()
      reply = uid => {
        if (uid === 'a') return Response.json(first, { status: status ?? 429 })
        now += gap
        return status === undefined ? new Response(traeSse('error', last)) : Response.json(last, { status })
      }
      await assert.rejects(collect(adapter), err => {
        assert.equal(err.code, 'QUOTA_EXCEEDED')
        assert.equal(err.failure.status, status)
        assert.equal(err.failure.providerRetryAfterMs, 3_600_000 - gap)
        assert.match(err.message, /code=4008.*官方客户端/)
        return true
      })
      assert.deepEqual(sent, ['a', 'b'])
    }
    for (const first of [{ message: 'quota', trace: 'code=4008' }, { msg: 'quota request id4008' }]) {
      await reset()
      reply = uid => {
        if (uid === 'a') return Response.json(first, { status: 429 })
        now += 375
        return http(4008, 15)
      }
      await assert.rejects(collect(adapter), err => {
        assert.equal(err.code, 'QUOTA_EXCEEDED')
        assert.equal(err.failure.providerRetryAfterMs, 3_599_625)
        assert.doesNotMatch(err.message, /code=4008/)
        return true
      })
      assert.deepEqual(sent, ['a', 'b'])
    }
    // Hold both requests on A, then control the order of the two replies from B.
    // The pool keeps the longer deadline even when a shorter refusal arrives last.
    for (const asStream of [false, true]) {
      for (const shortFirst of [false, true]) {
        await reset()
        const gates = Array.from({ length: 4 }, () => ({
          started: Promise.withResolvers(), response: Promise.withResolvers(),
        }))
        reply = () => {
          const gate = gates[sent.length - 1]
          gate.started.resolve()
          return gate.response.promise
        }
        const first = wait(shortFirst ? 15 : 45, /4011/)
        await gates[0].started.promise
        const second = wait(45, shortFirst ? /4011/ : /code=4011/, 'RATE_LIMIT', !shortFirst && !asStream ? 403 : undefined)
        await gates[1].started.promise
        gates[0].response.resolve(http(4011, 45))
        await gates[2].started.promise
        gates[1].response.resolve(http(4011, 45))
        await gates[3].started.promise
        const refusal = seconds => asStream ? stream('', seconds) : http(4011, seconds)
        gates[2].response.resolve(refusal(shortFirst ? 15 : 1200))
        await first
        gates[3].response.resolve(refusal(shortFirst ? 1200 : 15))
        await second
        assert.deepEqual(accounts.map(row => pool.findAccount(row.id).modelRateLimits[model] - now), [45_000, 1_200_000])
        now += 1000
        await wait(44, /4011/)
        assert.deepEqual(sent, ['a', 'a', 'b', 'b'])
      }
    }
    await reset()
    reply = uid => uid === 'a' ? http(4011, 1200) : new Response('not found', { status: 404 })
    await assert.rejects(collect(adapter), err => {
      assert.equal(err.code, 'INVALID_REQUEST')
      assert.equal(err.failure.status, 404)
      assert.match(err.message, /not found/)
      assert.match(err.message, /60 秒后可重试/)
      assert.equal(err.failure.providerRetryAfterMs, 60_000)
      return true
    })
    now += 1000
    await wait(59, /404/, 'INVALID_REQUEST')
    assert.deepEqual(sent, ['a', 'b'])
    await reset()
    // A is already cooling when B is selected. Use the pool's remaining time,
    // not the original header, and retain quota classification near expiry.
    reply = uid => uid === 'a' ? http(4008, 45) : http(4011, 45)
    await wait(45, /4011/)
    now += 3_570_000
    sent.length = 0
    await wait(30, /额度/, 'QUOTA_EXCEEDED')
    assert.deepEqual(sent, ['b'])
    await reset()
    await pool.setRateLimitSpread({ primaryOnly: true })
    await pool.updateModelRateLimit(b.id, model, now + 5000)
    reply = () => http(4011, 1200)
    await assert.rejects(collect(adapter), err => {
      assert.equal(err.failure.status, 403)
      assert.match(err.message, /code=4011/)
      assert.equal(err.failure.providerRetryAfterMs, 1_200_000)
      return true
    })
    await wait(1200, /4011/)
    assert.deepEqual(sent, ['a'])
    await pool.setRateLimitSpread(spread)
    await reset()
    missing = undefined
    await pool.updateAccount(d.id, { enabled: true })
    await adapter.refreshCatalog()
    // The rotation budget stops after C. D is still ready, so keep C's own refusal.
    reply = uid => http(4011, uid === 'c' ? 1200 : 45)
    await wait(1200, /code=4011/)
    assert.deepEqual(sent, ['a', 'b', 'c'])
    assert.equal((await pool.getAvailableAccount('trae', model)).entry.id, d.id)
    await reset()
    reply = () => stream(traeSse('output', { response: 'sent' }))
    await assert.rejects(collect(adapter), { code: 'STREAM_CUT' })
    assert.deepEqual(sent, ['a'], 'never replay after output')
    assert.ok(!pool.findAccount(a.id).modelRateLimits?.[model])
    await reset()
    await pool.updateModelRateLimit(d.id, model, now + 5000)
    await pool.updateModelRateLimit(d.id, 'another-model', now + 600_000, true)
    reply = uid => http(4011, uid === 'a' ? 45 : 1200)
    await wait(45, /4011/)
    assert.deepEqual(sent, ['a', 'b', 'c'])
  } finally {
    Date.now = original
    await pool.setRateLimitSpread(spread)
    for (const entry of extra) {
      await pool.removeAccount(entry.id)
      creds.delete(entry.credentialRef)
    }
  }
}

async function verifyTraeAccountDetails({ adapter, accounts, pool, creds, outletState, auth }) {
  const enabled = process.env.DSH_TRAE_MAX_MODE
  const id = 'deepseek-v4.1-flash-1214'
  try {
    process.env.DSH_TRAE_MAX_MODE = '1'
    for (const entry of accounts) {
      const uid = entry.nickname
      creds.set(entry.credentialRef, { value: JSON.stringify({ ...credential, uid, access_token: 'fixture-' + uid }) })
      await pool.updateAccount(entry.id, { enabled: true })
    }
    const attempts = []
    let devOnly = false
    outletState.respond = (input, init) => {
      const headers = new Headers(init.headers)
      const uid = headers.get('authorization').replace(/^Cloud-IDE-JWT (?:fixture-|token-)?/, '').replace('-token-', '-')
      const path = new URL(input.url ?? input).pathname
      if (path.endsWith('/batch_get_detail_param')) {
        return Response.json({ function_configs: [{ function: uid === 'a' ? 'chat_v3' : 'solo_agent', config_info_list: [{
          config_name: id, config_switch: true, usage: 'chat_completion',
          context_window_tokens: { dev: 200_000, max: 1_000_000 },
          display_config: { display_name: id, is_custom_model: false, max_mode: !devOnly },
          reasoning_effort_config: { support_thinking: true, options: [uid === 'a' ? 'high' : 'low'] },
          model_detail_list: [{ model_name: uid + (devOnly ? '__dev' : '__max'), max_tokens: uid === 'a' ? 64_000 : 16_000 }],
        }] }] })
      }
      assert.equal(path, '/api/ide/v2/llm_raw_chat')
      const body = JSON.parse(init.body)
      assert.equal(headers.get('x-ide-function'), body.function)
      attempts.push([uid, body.function, body.model_name, body.max_tokens, body.prompt_max_tokens, body.reasoning_effort])
      if (uid === 'a') return new Response('rate limited', { status: 429 })
      return new Response(traeSse('output', { response: 'ok' }) + traeSse('done', { finish_reason: 'stop' }))
    }
    assert.equal(await adapter.refreshCatalog(), true)
    const request = async () => {
      const chunks = []
      for await (const row of adapter.stream({ ...options, model: id, maxTokens: 64_000, reasoningEffort: 'high' })) chunks.push(row)
      assert.equal(chunks.at(-1).reason.kind, 'stop')
    }
    await request()
    assert.deepEqual(attempts, [
      ['a', 'chat_v3', 'a__max', 64_000, 936_000, 'high'],
      ['b', 'solo_agent', 'b__max', 16_000, 984_000, undefined],
    ], 'account rotation must rebuild the route from the selected account catalog')
    // A new login invalidates the shared catalog. The next direct stream must reload it.
    devOnly = true
    const refName = accounts[1].credentialRef
    await auth.persistLogin({ access: creds.get(refName).value, expires: 0, loginUrl: '', refreshable: false }, { refName })
    await request()
    assert.equal(attempts.length, 3)
    assert.deepEqual(attempts[2], ['b', 'solo_agent', 'b__dev', 16_000, 184_000, undefined])
    // The merged catalog is a list of choices. Only B actually lists 1214.
    for (const entry of accounts) await pool.clearModelRateLimits(entry.id)
    const sent = []
    let stateA, stateB
    const available = { config_name: id, context_window_tokens: { dev: 200_000, max: 1_000_000 },
      display_config: { max_mode: true }, model_detail_list: [{ model_name: 'b__max', max_tokens: 64_000 }] }
    outletState.respond = (input, init) => {
      const uid = new Headers(init.headers).get('authorization').replace(/^Cloud-IDE-JWT fixture-/, '')
      if (new URL(input.url ?? input).pathname.endsWith('/batch_get_detail_param')) {
        const models = uid === 'a' ? stateA : stateB
        if (!models) return new Response('down', { status: 503 })
        return Response.json({ function_configs: [{ function: 'solo_agent', config_info_list: models }] })
      }
      const body = JSON.parse(init.body)
      sent.push([uid, body.model_name, body.max_tokens])
      return new Response(traeSse('output', { response: 'ok' }) + traeSse('done', { finish_reason: 'stop' }))
    }
    stateB = [available]
    for (const missing of [[], [{ config_name: 'unrelated' }], [{ ...available, status: false }]]) {
      stateA = missing
      await adapter.refreshCatalog()
      await request()
    }
    stateB = undefined
    await adapter.refreshCatalog()
    await request()
    assert.deepEqual(sent, Array.from({ length: 4 }, () => ['b', 'b__max', 64_000]))
    stateB = []
    await adapter.refreshCatalog()
    await assert.rejects(request, { code: 'INVALID_REQUEST' })
    assert.equal(sent.length, 4)
    // The queue can re-enter the adapter before the normal refusal loop runs.
    // A has only Dev, B has an explicitly empty catalog, C can send Max.
    const third = { ...accounts[0], nickname: 'c', id: 'trae-limited-c', credentialRef: 'TRAE_LIMIT_FIXTURE_C', modelRateLimits: {} }
    creds.set(third.credentialRef, { value: JSON.stringify({ ...credential, uid: 'c', access_token: 'fixture-c' }) })
    await pool.addAccount(third)
    const beforeQueue = outletState.respond
    try {
      for (const mode of ['queue', 'zero-queue', 'disabled', 'limit', 'none']) {
        const calls = []
        await pool.updateAccount(accounts[0].id, { enabled: true })
        for (const entry of [...accounts, third]) await pool.clearModelRateLimits(entry.id)
        outletState.respond = async (input, init) => {
          const uid = new Headers(init.headers).get('authorization').replace(/^Cloud-IDE-JWT fixture-/, '')
          if (new URL(input.url ?? input).pathname.endsWith('/batch_get_detail_param')) {
            const list = uid === 'a' ? [{ config_name: id, context_window_tokens: { dev: 200_000 },
              model_detail_list: [{ model_name: 'a__dev', max_tokens: 12_000 }] }]
              : uid === 'c' && mode !== 'none' ? [{ ...available, model_detail_list: [{ model_name: 'c__max', max_tokens: 64_000 }] }] : []
            return Response.json({ function_configs: [{ function: uid === 'a' ? 'chat_v3' : 'solo_agent', config_info_list: list }] })
          }
          const body = JSON.parse(init.body)
          assert.match(new URL(input.url ?? input).pathname, /_chat$/)
          calls.push([uid, body.function, body.model_name, body.max_tokens])
          if (uid === 'a') {
            if (mode === 'disabled' || mode === 'none') await pool.updateAccount(accounts[0].id, { enabled: false })
            if (mode === 'limit') return Response.json({ code: 4011 })
            if (mode === 'zero-queue') return new Response(traeSse('token_usage', { prompt_tokens: 0, completion_tokens: 0 })
              + traeSse('error', { isQueued: true, retryAfterSeconds: 0 }))
            return Response.json({ isQueued: true, retryAfterSeconds: 0 })
          }
          return new Response(traeSse('output', { response: 'ok' }) + traeSse('done', { finish_reason: 'stop' }))
        }
        assert.equal(await adapter.refreshCatalog(), true)
        if (mode === 'none') await assert.rejects(request, err => ['QUEUE', 'INVALID_REQUEST'].includes(err.code))
        else await request()
        const expected = Array.from({ length: mode === 'queue' || mode === 'zero-queue' ? 3 : 1 }, () => ['a', 'chat_v3', 'a__dev', 12_000])
        if (mode !== 'none') expected.push(['c', 'solo_agent', 'c__max', 64_000])
        assert.deepEqual(calls, expected, mode)
      }
    } finally {
      await pool.removeAccount(third.id)
      creds.delete(third.credentialRef)
      await pool.updateAccount(accounts[0].id, { enabled: true })
      outletState.respond = beforeQueue
    }
    stateA = stateB = [{ config_name: model }]
    assert.equal(await adapter.refreshCatalog(), true)
    // #1345 / #1372. A long Retry-After is not proof of exhausted credits,
    // and the last minute of a real quota hold is not a short rate limit.
    for (const entry of accounts) await pool.clearModelRateLimits(entry.id)
    let sends = 0
    let code = 4011
    const original = Date.now
    let now = original()
    try {
      Date.now = () => now
      outletState.respond = input => {
        if (!new URL(input.url ?? input).pathname.endsWith('_chat')) return Response.json({ function_configs: [] })
        sends++
        return Response.json({ code }, { status: 403, headers: { 'Retry-After': '1200' } })
      }
      await assert.rejects(collect(adapter), { code: 'RATE_LIMIT' })
      assert.equal(sends, 2)
      now += 60_000
      await assert.rejects(collect(adapter), err => {
        assert.equal(err.code, 'RATE_LIMIT')
        assert.equal(err.failure.providerRetryAfterMs, 1_140_000)
        assert.match(err.message, /4011/)
        return true
      })
      assert.equal(sends, 2, 'do not send during a known hold')
      code = 4008
      now += 1_200_000
      await assert.rejects(collect(adapter), { code: 'QUOTA_EXCEEDED' })
      assert.equal(sends, 4)
      now += 3_570_000
      await assert.rejects(collect(adapter), { code: 'QUOTA_EXCEEDED' })
      assert.equal(sends, 4)
    } finally { Date.now = original }
    await verifyTraeNotFound({ adapter, accounts, pool, outletState })
    await verifyTraePoolWait({ adapter, accounts, pool, creds, outletState })
  } finally {
    if (enabled === undefined) delete process.env.DSH_TRAE_MAX_MODE
    else process.env.DSH_TRAE_MAX_MODE = enabled
  }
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
    { label: '#1372 HTTP 403 with explicit 4011', status: 403, body: '{"code":4011,"message":"slow down"}', retryAfter: '45', delay: 45_000, code: 'RATE_LIMIT' },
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
  await verifyTraeRefusalWindows(TraeAdapter)
  await verifyTraeExpiredSession(TraeAdapter)
  await verifyTraeMixedFrames(TraeAdapter)
  await verifyTraeInterruptedRejections(TraeAdapter)
  await verifyTraeCancellation(TraeAdapter)
  await verifyTraeToolArguments(TraeAdapter)
  await verifyTraeHostTerminals()
  await verifyTraeCredentialRefreshPath(TraeAdapter)
  await verifyTraeRawChat(TraeAdapter)
  await verifyTraeRawChannelPrefix(TraeAdapter)
  await verifyTraeReasoningOnlyOutcome(TraeAdapter)
  await verifyTraeStagedReasoning(TraeAdapter)
  await verifyTraeMixedFailureRotation(TraeAdapter)
  await verifyTraeCatalogRefresh(TraeAdapter)
  console.log('ok  #1183: TRAE honours Retry-After or falls back to 60 seconds for soft limits; quota stays at one hour')
}

async function verifyTraeMixedFailureRotation(TraeAdapter) {
  const success = traeSse('output', { response: 'ok' }) + traeSse('done', { finish_reason: 'stop' })
  const quota = traeSse('error', { code: 4008, message: 'out of credits' })
  const stream = body => new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })

  const run = async ({ label, answerFor, expectedMarks, expectedCode }) => {
    const accounts = ['a', 'b', 'c'].map(id => ({
      id,
      token: `token-${id}`,
      credential: { ...credential, uid: id, access_token: `token-${id}` },
    }))
    const remaining = new Set(accounts.map(row => row.id))
    const calls = []
    const rotations = []
    const marks = []
    const adapter = new TraeAdapter({
      credentialRef: 'FIXTURE',
      resolveCredential: async () => accounts[0].credential,
      refresh: async () => assert.fail('mixed rotation must not refresh'),
      accountPool: {
        findAccountIdByCredential: async (_provider, token) => accounts.find(row => row.token === token)?.id ?? '',
        getAvailableAccount: async (_provider, _model, tried) => {
          const row = accounts.find(candidate => remaining.has(candidate.id) && !tried?.has(candidate.id))
          if (row === undefined) return undefined
          remaining.delete(row.id)
          rotations.push(row.id)
          return { entry: { id: row.id }, credential: row.credential }
        },
        updateModelRateLimit: async (...args) => { marks.push(args) },
      },
      fetchImpl: async (_url, init) => {
        const uid = new Headers(init.headers).get('authorization').replace(/^Cloud-IDE-JWT (?:fixture-|token-)?/, '').replace('-token-', '-')
        calls.push(uid)
        return answerFor(uid)
      },
    })

    let error
    const chunks = []
    try {
      for await (const chunk of adapter.stream({ ...options, model: 'glm-5' })) chunks.push(chunk)
    } catch (caught) {
      error = caught
    }

    assert.deepEqual(calls, ['a', 'b', 'c'], label)
    assert.deepEqual(rotations, ['b', 'c'], label)
    assert.deepEqual(marks.map(row => row[0]), expectedMarks, label)
    if (expectedCode !== undefined) {
      assert.equal(error?.code, expectedCode, label)
    } else {
      assert.equal(error, undefined, label)
      assert.ok(chunks.some(row => row.type === 'text-delta' && row.text === 'ok'), label)
      assert.equal(chunks.at(-1)?.reason?.kind, 'stop', label)
    }
  }

  await run({
    label: 'HTTP failure followed by a pre-content SSE quota error must continue to the next account',
    answerFor: uid => uid === 'a'
      ? new Response('rate limited', { status: 429 })
      : uid === 'b' ? stream(quota) : stream(success),
    expectedMarks: ['a', 'b'],
  })
  await run({
    label: 'pre-content SSE quota error followed by an HTTP failure must continue to the next account',
    answerFor: uid => uid === 'a'
      ? stream(quota)
      : uid === 'b' ? new Response('rate limited', { status: 429 }) : stream(success),
    expectedMarks: ['a', 'b'],
  })
  await run({
    label: 'the last HTTP-failing account is recorded before the rotation budget is exhausted',
    answerFor: () => new Response('rate limited', { status: 429 }),
    expectedMarks: ['a', 'b', 'c'],
    expectedCode: 'RATE_LIMIT',
  })
}

async function verifyTraeCatalogRefresh(TraeAdapter) {
  // The API also accepts a persisted TRAE session ID. Only a known function
  // followed by an ordinal is a route qualifier; __dev and __max are suffixes.
  {
    const { transformToSOLOBody } = await import('../vendor/channel-pack/src/trae.ts')
    const alias = 'solo_agent_remote_1__deepseek-v4.1-flash'
    const id = 'deepseek-v4.1-flash'
    const old = transformToSOLOBody({ model: alias })
    assert.deepEqual([old.function, old.model, old.config_name], ['solo_agent_remote', id, id])
    for (const suffix of ['__dev', '__max']) assert.equal(transformToSOLOBody({ model: id + suffix }).model, id)
    assert.equal(transformToSOLOBody({ model: 'unknown_1__probe' }).model, 'unknown_1__probe')
    const nested = 'solo_agent_1__' + alias
    assert.equal(transformToSOLOBody({ model: nested }).model, nested, 'an alias cannot contain another route')
    assert.equal(transformToSOLOBody({ model: alias + '__max' }).model, id)
    assert.equal(transformToSOLOBody({ model: 'literal__suffix' }).model, 'literal__suffix')
    assert.equal(transformToSOLOBody({ model: alias }, 'mapped', 'chat_v3').model, 'mapped')
    const calls = [], selected = [], disabled = new Set()
    const adapter = new TraeAdapter({
      credentialRef: 'FIXTURE', resolveCredential: async key => { selected.push(key); return credential },
      accountPool: { disabledModelsFor: () => disabled, findAccountIdByCredential: async () => 'a' },
      refresh: async () => assert.fail('unexpected refresh'),
      fetchImpl: async (_url, init) => {
        calls.push(JSON.parse(init.body))
        return new Response(traeSse('output', { response: 'ok' }) + traeSse('done', { finish_reason: 'stop' }))
      },
    })
    const send = async () => { for await (const _ of adapter.stream({ ...options, model: alias })) { /* consume */ } }
    await send()
    assert.deepEqual(selected, [id])
    assert.deepEqual([calls[0].function, calls[0].config_name], ['solo_agent_remote', id])
    disabled.add(id)
    await assert.rejects(send, { code: 'INVALID_REQUEST' })
    for (const suffix of ['__dev', '__max']) {
      await assert.rejects(async () => {
        for await (const _ of adapter.stream({ ...options, model: id + suffix })) { /* consume */ }
      }, { code: 'INVALID_REQUEST' })
    }
    assert.equal(calls.length, 1)
  }
  const { TraeAuth } = await import('../vendor/channel-pack/src/trae-auth.ts')
  const { TRAE } = await import('../vendor/channel-pack/src/trae-product.ts')
  const { parseTraeBatchModelList } = await import('../vendor/channel-pack/src/trae.ts')

  // #1389: settings show the union of eligible routes. A placeholder must not
  // win a tie or overshadow a real 1214 route with its own output budget.
  {
    const id = 'deepseek-v4.1-flash-1214'
    const row = (config_name, extra = {}) => ({ config_name, config_switch: true, usage: 'chat_completion',
      context_window_tokens: { dev: 200_000, max: 1_000_000 }, display_config: { max_mode: true }, ...extra })
    const details = row(id, { model_detail_list: [{ model_name: id + '__dev', max_tokens: 32_000 },
      { model_name: id + '__max', max_tokens: 64_000 }] })
    const slots = [row('custom_model_placeholder'), row('custom_model_gpt-5'), row('custom-flag', { is_custom_model: true }),
      row('retired-status', { status: false }),
      row('mixed', { is_custom_model: true, display_config: { is_custom_model: false } }),
      row('retired', { config_switch: 'false' }), row('helper', { usage: 'summary' }), row('hidden', { is_invisible_to_user: true })]
    const groups = [
      { function: 'chat_v3', config_info_list: [row(id), ...slots] },
      { function: 'solo_agent', config_info_list: [details, row('available'), row('restricted-twin')] },
      { function: 'solo_work_lite', config_info_list: [row(id), row('available', { display_config: { is_custom_model: true } }),
        row('restricted-twin', { display_contact_config: { access: { data: { identity_list: ['5'] } } } })] },
    ]
    const offline = new TraeAdapter({ product: TRAE, credentialRef: 'FIXTURE' })
    const converted = row('custom_model_now_builtin', { is_custom_model: false })
    assert.equal(parseTraeBatchModelList({ function_configs: [{ function: 'chat_v3',
      config_info_list: [row('numeric', { status: 0 })] }] }).length, 1, 'only an explicit false status retires a route')
    assert.equal(parseTraeBatchModelList({ function_configs: [{ function: 'chat_v3', config_info_list: [converted] }] }).length, 1)
    assert.equal(offline.listAllModels().some(row => /^custom_model/i.test(row.id)), false, 'fallback must not advertise IDE slots')
    for (const order of [groups, [...groups].reverse()]) {
      const remote = parseTraeBatchModelList({ data: { function_configs: order } })
      assert.deepEqual(remote.map(r => r.id).sort(), ['available', id, 'restricted-twin'])
      for (const maxMode of [false, true]) {
        const calls = []
        const adapter = new TraeAdapter({ product: { ...TRAE, maxMode, maxModeModels: ['*'] },
          credentialRef: 'FIXTURE', resolveCredential: async () => credential, refresh: async () => assert.fail('refresh'),
          fetchRemoteModels: async () => remote, fetchImpl: async (url, init) => {
            calls.push([new URL(url).pathname, JSON.parse(init.body)])
            return new Response(traeSse('output', { response: 'ok' }) + traeSse('done', { finish_reason: 'stop' }))
          } })
        assert.deepEqual((await adapter.listModels('trae')).map(r => r.id).sort(), ['available', id, 'restricted-twin'])
        assert.equal((await adapter.resolveModel('trae', id)).defaultMaxTokens, maxMode ? 64_000 : 32_000)
        for await (const _ of adapter.stream({ ...options, model: id, maxTokens: 64_000 })) { /* consume */ }
        assert.equal(calls.length, 1)
        assert.equal(calls[0][0], '/api/ide/v2/llm_raw_chat')
        assert.equal(calls[0][1].function, 'solo_agent')
        assert.equal(calls[0][1].max_tokens, maxMode ? 64_000 : 32_000)
      }
    }
  }

  {
    const accountA = { id: 'a', enabled: true, credentialRef: 'REF_A' }
    const accountB = { id: 'b', enabled: true, credentialRef: 'REF_B' }
    const pool = { listAccountsByProvider: () => [accountA, accountB], disabledModelsFor: () => new Set() }
    const state = { a: ['shared', 'only-a'], b: ['shared', 'only-b'] }
    const auth = new TraeAuth({
      credentials: { resolve: async ref => {
        const uid = String(ref) === 'REF_A' ? 'user-a' : 'user-b'
        return { value: JSON.stringify({ ...credential, uid, access_token: 'fixture-' + uid }) }
      } },
      logger: { warn() {} }, provide() {},
    }, { fetcher: async (_url, init) => {
      const uid = new Headers(init.headers).get('authorization').replace(/^Cloud-IDE-JWT fixture-/, '')
      const ids = uid === 'user-a' ? state.a : state.b
      if (ids === null) return Response.json({ code: 1001, message: 'sign in again' })
      if (ids === false) return new Response('unavailable', { status: 503 })
      if (typeof ids === 'function') return ids()
      if (!Array.isArray(ids)) return Response.json(ids)
      return Response.json({ function_configs: [{ function: 'solo_agent', config_info_list: ids.map(id => ({ config_name: id })) }] })
    } })
    const adapter = new TraeAdapter({ product: TRAE, credentialRef: 'TEST',
      accountPool: pool,
      fetchRemoteModels: force => auth.fetchModels(pool, force),
      isCatalogCurrent: rows => auth.isCatalogCurrent(rows, pool), freshCatalog: rows => auth.freshCatalog(rows),
      hasCatalogSnapshot: rows => auth.hasCatalogSnapshot(rows) })
    try {
      const listed = async () => (await adapter.listModels('trae')).map(x => x.id).sort()
      assert.deepEqual(await listed(), ['only-a', 'only-b', 'shared'])
      assert.equal(auth.modelForAccount('user-a', 'only-a', 'a')?.id, 'only-a')
      assert.equal(auth.modelForAccount('user-a', 'only-a', 'b'), undefined,
        'a mismatched pool slot cannot use another account’s route')
      const originalCounts = auth.catalogAccounts?.(new Set(['shared', 'only-b']))
      state.a = null
      state.b = ['shared']
      assert.equal(await adapter.refreshCatalog(), true)
      assert.deepEqual(await listed(), ['only-a', 'shared'], 'an error envelope is not a successful empty catalog')
      assert.deepEqual(originalCounts, [
        { accountId: 'a', count: 1 }, { accountId: 'b', count: 2 },
      ], 'pruned IDs do not count, no upstream uid should escape')
      assert.deepEqual(auth.catalogAccounts(new Set(['only-a', 'shared'])), [
        { accountId: 'a', count: 2, retained: true }, { accountId: 'b', count: 1 },
      ])
      state.b = false
      assert.equal(await adapter.refreshCatalog(), false, 'reusing all snapshots is not a successful refresh')
      assert.deepEqual(await listed(), ['only-a', 'shared'])
      accountA.enabled = false
      state.b = ['shared', 'updated']
      assert.deepEqual(await listed(), ['shared', 'updated'], 'disabling an account immediately removes its private models')
      const empty = { function_configs: [{ function: 'chat_v3', config_info_list: [] }] }
      for (const rejected of [{ ...empty, success: false }, { ...empty, error: { message: 'denied' } },
        { ...empty, error: { code: 'insufficient_quota' } }, { data: { ...empty, success: false, error: 'refused' } },
        { function_configs: [...empty.function_configs, { function: 'solo_agent', config_info_list: [null] }] }]) {
        state.b = rejected
        assert.equal(await adapter.refreshCatalog(), false)
        assert.deepEqual(await listed(), ['shared', 'updated'])
      }
      state.b = []
      assert.equal(await adapter.refreshCatalog(), true)
      assert.deepEqual(await listed(), [], 'a valid empty group must not resurrect yesterday’s or static models')
      state.b = false
      assert.equal(await adapter.refreshCatalog(), false)
      assert.deepEqual(await listed(), [])
      assert.deepEqual(auth.catalogAccounts(new Set()), [{ accountId: 'b', count: 0, retained: true }])
      let complete, started
      const waiting = new Promise(resolve => { started = resolve })
      state.b = () => new Promise(resolve => { complete = resolve; started() })
      const pending = adapter.refreshCatalog()
      await waiting
      accountB.enabled = false
      complete(Response.json({ function_configs: [{ function: 'solo_agent', config_info_list: [{ config_name: 'late' }] }] }))
      assert.equal(await pending, false)
      assert.deepEqual(adapter.listAllModels(), [])
      accountB.enabled = true
      state.b = ['private']
      await adapter.refreshCatalog()
      pool.listAccountsByProvider = () => []
      pool.hasLoggedInAccount = async () => false
      assert.deepEqual(await listed(), [])
      assert.equal(auth.catalogAccounts(new Set(), pool), null)
      assert.equal(adapter.listAllModels().some(row => row.id === 'private'), false)
    } finally { auth.stop() }
  }

  {
    const accounts = Array.from({ length: 10 }, (_, index) => ({
      id: `catalog-${index}`, provider: TRAE.id, enabled: true, credentialRef: `TRAE_CATALOG_${index}`,
    }))
    const creds = new Map(accounts.map((entry, index) => [entry.credentialRef, {
      ...credential, access_token: `token-${index}`, uid: `catalog-user-${index}`,
    }]))
    const pool = { listAccountsByProvider: provider => provider === TRAE.id ? accounts : [] }
    let active = 0, peak = 0
    const auth = new TraeAuth({
      credentials: { resolve: async ref => creds.has(String(ref)) ? { value: JSON.stringify(creds.get(String(ref))) } : undefined },
      logger: { warn() {} },
      provide() {},
    }, {
      catalogConcurrency: 3,
      fetcher: async (_url, init) => {
        active += 1
        peak = Math.max(peak, active)
        const index = Number(new Headers(init.headers).get('authorization').replace(/^Cloud-IDE-JWT (?:fixture-|token-)?/, '').replace('-token-', '-').split('-').at(-1))
        await new Promise(resolve => setTimeout(resolve, 5))
        active -= 1
        return Response.json({ function_configs: [{ function: 'solo_agent', config_info_list: [
          { config_name: 'shared-catalog-model', config_switch: true, usage: 'chat_completion',
            context_window_tokens: { dev: 100_000 + index * 1_000 },
            display_config: { display_name: 'Shared', is_custom_model: false } },
          { config_name: `unique-catalog-${index}`, config_switch: true, usage: 'chat_completion',
            context_window_tokens: { dev: 128_000 },
            display_config: { display_name: `Unique ${index}`, is_custom_model: false } },
        ] }] })
      },
    })
    try {
      const models = await auth.fetchModels(pool, true)
      assert.equal(peak, 3, 'catalog refresh uses bounded concurrency instead of serial account fetches')
      assert.ok(models.some(model => model.id === 'unique-catalog-9'), 'all enabled accounts contribute, not only the first eight')
      assert.equal(models.find(model => model.id === 'shared-catalog-model').contextWindow, 109_000)
      assert.equal(auth.modelForAccount('catalog-user-9', 'unique-catalog-9')?.id, 'unique-catalog-9')
      assert.equal(auth.modelForAccount('catalog-user-0', 'shared-catalog-model')?.contextWindow, 100_000)
      assert.equal(auth.isCatalogCurrent(models), true)
    } finally {
      auth.stop()
    }
  }

  {
    const accounts = [0, 1, 2, 3].map(index => ({
      id: `deadline-${index}`, provider: TRAE.id, enabled: true, credentialRef: `TRAE_DEADLINE_${index}`,
    }))
    const creds = new Map(accounts.map((entry, index) => [entry.credentialRef, {
      ...credential, access_token: `deadline-token-${index}`, uid: `deadline-${index}`,
    }]))
    const pool = { listAccountsByProvider: provider => provider === TRAE.id ? accounts : [] }
    const signals = new Map()
    const auth = new TraeAuth({
      credentials: { resolve: async ref => creds.has(String(ref)) ? { value: JSON.stringify(creds.get(String(ref))) } : undefined },
      logger: { warn() {} },
      provide() {},
    }, {
      catalogConcurrency: 2,
      catalogTimeoutMs: 200,
      fetcher: async (_url, init) => {
        const uid = new Headers(init.headers).get('authorization').replace(/^Cloud-IDE-JWT (?:fixture-|token-)?/, '').replace('-token-', '-')
        signals.set(uid, init.signal)
        if (uid === 'deadline-0' || uid === 'deadline-1') {
          return Response.json({ function_configs: [{ function: 'solo_agent', config_info_list: [{
            config_name: `fast-${uid}`, config_switch: true, usage: 'chat_completion',
            context_window_tokens: { dev: 128_000 }, display_config: { display_name: uid, is_custom_model: false },
          }] }] })
        }
        if (uid === 'deadline-2') {
          return await new Promise((_, reject) => {
            init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true })
          })
        }
        return new Promise(() => {})
      },
    })
    try {
      const started = Date.now()
      const models = await auth.fetchModels(pool, true)
      const elapsed = Date.now() - started
      assert.ok(elapsed < 1500, `a stalled account must not defeat the catalog deadline (took ${elapsed}ms)`)
      assert.deepEqual(models.map(model => model.id).sort(), ['fast-deadline-0', 'fast-deadline-1'])
      assert.equal(signals.get('deadline-2')?.aborted, true, 'catalog deadline aborts in-flight account requests')
      assert.ok(signals.has('deadline-3'), 'second worker starts the remaining account before the deadline')
    } finally {
      auth.stop()
    }
  }

  {
    const accounts = [0, 1].map(index => ({
      id: `partial-${index}`, provider: TRAE.id, enabled: true, credentialRef: `TRAE_PARTIAL_${index}`,
    }))
    const creds = new Map(accounts.map((entry, index) => [entry.credentialRef, {
      ...credential, access_token: `partial-token-${index}`, uid: `partial-${index}`,
    }]))
    const pool = { listAccountsByProvider: provider => provider === TRAE.id ? accounts : [] }
    let partial = false
    const auth = new TraeAuth({
      credentials: { resolve: async ref => creds.has(String(ref)) ? { value: JSON.stringify(creds.get(String(ref))) } : undefined },
      logger: { warn() {} },
      provide() {},
    }, {
      catalogConcurrency: 2,
      fetcher: async (_url, init) => {
        const uid = new Headers(init.headers).get('authorization').replace(/^Cloud-IDE-JWT (?:fixture-|token-)?/, '').replace('-token-', '-')
        if (uid === 'partial-0' && partial) return new Response('upstream down', { status: 503 })
        const ids = partial && uid === 'partial-1' ? ['fresh-partial-1'] : [`model-${uid}-a`, `model-${uid}-b`]
        return Response.json({ function_configs: [{ function: 'solo_agent', config_info_list: ids.map(id => ({
          config_name: id, config_switch: true, usage: 'chat_completion',
          context_window_tokens: { dev: 200_000 }, display_config: { display_name: id, is_custom_model: false },
        })) }] })
      },
    })
    try {
      const first = await auth.fetchModels(pool, true)
      assert.ok(first.some(model => model.id === 'model-partial-0-a'))
      assert.ok(auth.modelForAccount('partial-0', 'model-partial-0-a'))
      partial = true
      const second = await auth.fetchModels(pool, true)
      assert.ok(second.some(model => model.id === 'model-partial-0-a'), 'a failed account keeps its last known merged models')
      assert.ok(second.some(model => model.id === 'model-partial-0-b'))
      assert.ok(auth.modelForAccount('partial-0', 'model-partial-0-a'), 'the failed account keeps its last known snapshot by uid')
      assert.ok(second.some(model => model.id === 'fresh-partial-1'), 'successful accounts still refresh')
      assert.ok(!second.some(model => model.id === 'model-partial-1-a'), 'models removed from a successful account disappear')
      assert.equal(auth.modelForAccount('partial-1', 'model-partial-1-a'), undefined)
    } finally {
      auth.stop()
    }
  }

  {
    const id = 'fallback-meta-model'
    const batch = parseTraeBatchModelList({ function_configs: [{ function: 'solo_agent', config_info_list: [{
      config_name: id, config_switch: true, usage: 'chat_completion',
      context_window_tokens: { dev: 200_000, max: 1_000_000 },
      display_config: { display_name: id, is_custom_model: false, max_mode: true },
      model_detail_list: [
        { model_name: id + '__dev', max_tokens: 16_000 },
        { model_name: id + '__max', max_tokens: 64_000 },
      ],
    }] }] })
    for (const uid of ['account-without-snapshot', undefined]) {
      let request
      const adapter = new TraeAdapter({
        credentialRef: 'FIXTURE',
        product: { ...TRAE, maxMode: true },
        resolveCredential: async () => ({ ...credential, access_token: 'fixture', ...(uid === undefined ? { uid: undefined } : { uid }) }),
        refresh: async () => { assert.fail('unexpected refresh') },
        fetchRemoteModels: async () => batch,
        modelForAccount: () => undefined,
        fetchImpl: async (url, init) => {
          request = { url: String(url), body: JSON.parse(init.body) }
          return new Response(traeSse('output', { response: 'ok' }) + traeSse('done', { finish_reason: 'stop' }))
        },
      })
      assert.equal(await adapter.refreshCatalog(), true)
      for await (const _chunk of adapter.stream({ ...options, model: id, maxTokens: 64_000 })) { /* consume */ }
      assert.equal(new URL(request.url).pathname, '/api/ide/v2/llm_raw_chat', 'missing account metadata falls back to the merged catalog instead of the legacy chat endpoint')
      assert.equal(request.body.function, 'solo_agent')
      assert.equal(request.body.model_name, id + '__max')
      assert.equal(request.body.context_window_size, 1_000_000)
      assert.equal(request.body.max_tokens, 64_000)
    }
  }

  console.log('ok  TRAE catalog: all accounts, bounded concurrency, deadline, snapshot retention and metadata fallback')
}

async function verifyTraeCancellation(TraeAdapter) {
  // A refresh can be shared with a different request. Cancellation only prevents an
  // exchange that has not started and no longer has a live caller.
  const { TraeAuth } = await import('../vendor/channel-pack/src/trae-auth.ts')
  for (const mode of ['alone', 'shared', 'both', 'started']) {
    const ready = Promise.withResolvers(), resume = Promise.withResolvers()
    const one = new AbortController(), two = new AbortController()
    let reads = 0, renewals = 0, writes = 0
    const auth = new TraeAuth({ provide() {}, credentials: {
      async resolve() {
        if (++reads === 2 && mode !== 'started') { ready.resolve(); await resume.promise }
        return { value: JSON.stringify({ ...credential, refresh_token: 'fixture' }) }
      },
      async set() { writes++ },
    } }, { fetcher: async () => {
      renewals++
      if (mode === 'started') { ready.resolve(); await resume.promise }
      return Response.json({ Result: { Token: 'renewed', RefreshToken: 'next', TokenExpireAt: Math.floor(Date.now() / 1000) + 7200 } })
    } })
    try {
      const refresh = ctrl => auth.refreshAccountCredential('TEST', undefined, undefined, undefined, ctrl.signal)
      const first = refresh(one)
      await Promise.race([ready.promise, first])
      const pending = [first]
      if (mode === 'shared' || mode === 'both') pending.push(refresh(two))
      await Promise.resolve()
      one.abort()
      if (mode === 'both') two.abort()
      resume.resolve()
      const results = await Promise.allSettled(pending)
      const expected = mode === 'shared' || mode === 'started' ? 1 : 0
      assert.deepEqual([renewals, writes], [expected, expected], mode)
      if (mode === 'shared') assert.equal(results[1].status, 'fulfilled')
      if (!expected) assert.ok(results.every(r => r.status === 'rejected' && r.reason.name === 'AbortError'))
    } finally { resume.resolve(); auth.stop() }
  }

  for (const phase of ['before', 'catalog', 'expired', 'missing', 'lookup']) {
    const ctrl = new AbortController(), reason = new Error('cancel ' + phase), actions = []
    const adapter = new TraeAdapter({
      credentialRef: 'TEST',
      fetchRemoteModels: async () => {
        actions.push('catalog')
        if (phase === 'catalog') ctrl.abort(reason)
        return []
      },
      resolveCredential: async () => {
        actions.push('read')
        if (phase !== 'lookup') ctrl.abort(reason)
        return phase === 'missing' ? undefined : { ...credential, refresh_token: 'test', expires_at: String(Date.now() - 60_000) }
      },
      accountPool: { findAccountIdByCredential: async () => { actions.push('lookup'); ctrl.abort(reason); return 'a' } },
      refresh: async () => { actions.push('refresh') }, fetchImpl: async () => { actions.push('send') },
    })
    if (phase === 'before') ctrl.abort(reason)
    await assert.rejects(Array.fromAsync(adapter.stream({ ...options, signal: ctrl.signal })), e => e === reason)
    assert.deepEqual(actions, phase === 'before' ? [] : phase === 'catalog' ? ['catalog']
      : phase === 'lookup' ? ['catalog', 'read', 'lookup'] : ['catalog', 'read'])
  }

  // The reader can finish asynchronously after the last event, before a buffered tool has a public ID.
  for (const id of [undefined, 'known']) {
    const ctrl = new AbortController(), after = []
    const wire = traeSse('output', { tool_calls: [{ id, index: 0, function: { name: 'inspect', arguments: '{}' } }] })
      + traeSse('token_usage', { prompt_tokens: 20, completion_tokens: 5 })
      + traeSse('done', { finish_reason: 'tool_calls' })
    let sends = 0
    const adapter = new TraeAdapter({
      credentialRef: 'TEST', resolveCredential: async () => credential, refresh: async () => assert.fail('renewed'),
      fetchImpl: async () => {
        sends++
        return new Response(new ReadableStream({
          start(c) { c.enqueue(new TextEncoder().encode(wire)) },
          async cancel() { await Promise.resolve(); ctrl.abort() },
        }))
      },
    })
    await assert.rejects(async () => {
      for await (const c of adapter.stream({ ...options, signal: ctrl.signal })) {
        if (ctrl.signal.aborted) after.push([c.type, c.usage?.totalTokens])
      }
    }, { code: 'ABORTED' })
    assert.equal(sends, 1)
    assert.deepEqual(after, [['usage', 25]])
  }

  // A consumer may cancel on receipt of the terminal event and still drain the iterator.
  // This must be indistinguishable from closing it immediately, including in the ledger.
  const { wrapAdapterWithTokenLedger } = await import('../vendor/channel-pack/src/llm-register-compat.ts')
  const { readTokenLedger } = await import('../vendor/channel-pack/src/token-ledger.ts')
  const tool = args => ({ tool_calls: [{ index: 0, id: 't', function: { name: 'inspect', arguments: args } }] })
  for (const [output, finish, expected] of [
    [{ response: 'answer' }, 'stop', 'stop'],
    [{ response: 'partial' }, 'length', 'max-tokens'],
    [tool('{}'), 'tool_calls', 'tool-calls'],
    [tool('{"key":'), 'tool_calls', 'TOOL_ARGUMENTS_INVALID'],
    [{ reasoning_content: 'thought' }, 'stop', 'TRAE_REASONING_ONLY'],
  ]) for (const drain of [false, true]) {
    const ctrl = new AbortController(), ends = []
    const wire = traeSse('output', output) + traeSse('token_usage', { prompt_tokens: 20, completion_tokens: 5 })
      + traeSse('done', { finish_reason: finish })
    let sends = 0
    const adapter = wrapAdapterWithTokenLedger(['trae'], new TraeAdapter({
      credentialRef: 'TEST', resolveCredential: async () => credential, refresh: async () => assert.fail('renewed'),
      accountPool: { findAccountIdByCredential: async () => 'finish-test' },
      fetchImpl: async () => { sends++; return new Response(wire) },
    }))
    for await (const c of adapter.stream({ ...options, model: 'deepseek-v4.1-flash-1214', signal: ctrl.signal })) {
      if (c.type !== 'finish') continue
      ends.push(c.reason.failure?.code ?? c.reason.kind)
      ctrl.abort()
      if (!drain) break
    }
    assert.deepEqual(ends, [expected])
    const row = readTokenLedger({ limit: 1 }).entries[0]
    assert.deepEqual([sends, row.accountId, row.inputTokens, row.outputTokens, row.error], [1, 'finish-test', 20, 5, undefined])
  }
}

async function verifyTraeInterruptedRejections(TraeAdapter) {
  const usage = { prompt_tokens: 20, completion_tokens: 5, cache_read_input_tokens: 4 }
  const encoder = new TextEncoder()
  for (const status of [401, 429]) for (const abort of [false, true]) for (const [wire, spent] of [
    [traeSse('token_usage', usage), true],
    [JSON.stringify({ code: status === 401 ? 1001 : 4011, usage }), true],
    ['data: {"code":4011,', false],
  ]) {
    const ctrl = new AbortController(), actions = [], chunks = []
    const adapter = new TraeAdapter({ credentialRef: 'TEST', resolveCredential: async () => credential,
      refresh: async () => { actions.push('refresh') },
      accountPool: { findAccountIdByCredential: async () => 'a',
        getAvailableAccount: async () => { actions.push('select'); return null },
        updateModelRateLimit: async () => { actions.push('cooldown') } },
      fetchImpl: async () => {
        actions.push('send')
        return new Response(new ReadableStream({ start(c) {
          c.enqueue(encoder.encode(wire.slice(0, 7)))
          c.enqueue(encoder.encode(wire.slice(7)))
          setTimeout(() => abort ? ctrl.abort() : c.error(new Error('test connection closed')), 15)
        } }), { status })
      } })
    await assert.rejects(async () => {
      for await (const c of adapter.stream({ ...options, signal: ctrl.signal })) chunks.push(c)
    }, abort ? { name: 'AbortError', code: 'ABORTED' } : { code: 'STREAM_CUT' })
    assert.deepEqual(actions, ['send'])
    assert.deepEqual(chunks.map(c => [c.usage.inputTokens, c.usage.cacheReadTokens, c.usage.outputTokens]), spent ? [[16, 4, 5]] : [])
  }
}

async function verifyTraeMixedFrames(TraeAdapter) {
  const { parseTraeSSELine } = await import('../vendor/channel-pack/src/trae.ts')
  assert.equal(parseTraeSSELine('output', '{"code":200,"response":"ok"}').response, 'ok')
  const tool = { tool_calls: [{ index: 0, id: 't', function: { name: 'read', arguments: '{}' } }] }
  const charge = { prompt_tokens: 20, completion_tokens: 5 }
  const tail = traeSse('token_usage', charge) + traeSse('done', { finish_reason: 'stop' })
  const encoder = new TextEncoder()
  for (const [status, wire, expected] of [
    [200, traeSse('message', { code: 1001, response: 'partial' }) + tail, 25],
    [200, traeSse('message', { code: 4011, ...tool }) + tail, 25],
    [200, traeSse('message', { code: 4008, ...tool }) + tail, 25],
    [200, 'data: {"code":1001,"reasoning_content":"partial"}\n\n' + tail, 25],
    [200, traeSse('output', { isQueued: true, ...tool }) + tail, 25],
    [200, traeSse('error', { code: 1001 }) + tail, 25],
    [200, traeSse('output', { input_tokens_details: { cached_tokens: 12 } }) + traeSse('error', { code: 1001 }), 12],
    [401, traeSse('token_usage', charge) + traeSse('error', { code: 1001 }), 25],
    [401, JSON.stringify({ code: 1001, response: 'partial' })],
    [403, JSON.stringify({ error: { code: 4011, usage: charge } }), 25],
    [200, JSON.stringify({ code: 4011, data: { usage: charge } }), 25],
    [429, JSON.stringify({ isQueued: true, ...tool })],
  ]) {
    let sends = 0, renewals = 0
    const adapter = new TraeAdapter({
      credentialRef: 'TEST', resolveCredential: async () => ({ ...credential, refresh_token: 'fixture' }),
      refresh: async () => { renewals++ },
      fetchImpl: async () => {
        sends++
        return new Response(new ReadableStream({ start(c) {
          for (let i = 0; i < wire.length; i += 11) c.enqueue(encoder.encode(wire.slice(i, i + 11)))
          c.close()
        } }), { status })
      },
    })
    const chunks = []
    await assert.rejects(async () => { for await (const c of adapter.stream(options)) chunks.push(c) }, { code: 'STREAM_CUT' })
    assert.deepEqual([sends, renewals], [1, 0])
    assert.ok(chunks.every(c => c.type === 'usage'), 'a mixed refusal cannot dispatch its tool call')
    assert.deepEqual(chunks.map(c => c.usage.totalTokens), expected ? [expected] : [])
  }
}

async function verifyTraeToolArguments(TraeAdapter) {
  const full = '{"path":"demo.txt"}', other = '{"path":"nested"}', part = '{"path":"de'
  const tool = (args, id = 'x', index = 0, name = 'read') => ({ id, index, function_call: { name, arguments: args } })
  for (const [frames, expected] of [
    [[tool(part), tool('mo.txt"}')], [['x', full]]],
    [[tool('{"path":"a\\'), tool('"b"}')], [['x', '{"path":"a\\"b"}']]],
    [[tool(part), tool(full)], [['x', full]]],
    [[tool('{"path":"d'), tool(part), tool(full)], [['x', full]]],
    [[tool('{"path":"d'), tool(part), tool('mo.txt"}')], [['x', full]]],
    [[tool(full), tool(full)], [['x', full]]],
    [[tool({ path: 'demo.txt' })], [['x', full]]],
    [[tool('{"path":'), tool(other), tool('}')], [['x', '{"path":' + other + '}']]],
    [[tool('{"steps":['), tool('{"'), tool('title":1}]}')], [['x', '{"steps":[{"title":1}]}']]],
    [[tool('{"path":"'), tool('*'), tool('*'), tool('"}')], [['x', '{"path":"**"}']]],
    [[tool(part, 'x', 0, ''), tool(full)], [['x', full]]],
    [[tool(part, null, 0), tool('mo.txt"}', 'x', null)], [['x', full]]],
    [[tool(part, null, 0, ''), tool('mo.txt"}', 'x', null)], [['x', full]]],
    [[tool('', null, 0), tool(full, 'x', null)], [['x', full]]],
    [[tool(full, null, 2), tool(full, 'x', null)], [['x', full]]],
    [[tool(full, null, 0), tool('', 'x', null)], [['x', full]]],
    [[tool(part, 'x', null), tool('mo.txt"}', null, 2)], [['x', full]]],
    [[tool(full, 'x', null), tool(full, 'y', null)], [['x', full], ['y', full]]],
    [[tool('', 'x', null)], [['x', '{}']]],
    [[tool(part, null, 0), tool(part, null, 1), tool('mo.txt"}', 'x', null)], null],
    [[tool(part, 'x', null), tool(part, 'y', null), tool('mo.txt"}', null, 0)], null],
    [[tool(full), tool(other)], null],
    [[tool(['unsafe'])], null],
    [[{ ...tool(full), tool_call_id: 'y' }], null],
    [[tool(part, 'x', null), tool(other, 'y', null), tool('mo.txt"}', 'x', null)], [['x', full], ['y', other]]],
    [[tool(part), tool('{"path":', 'y', 1), tool('mo.txt"}', null), tool('"nested"}', null, 1)], [['x', full], ['y', other]]],
    [[tool(part), tool(other, 'y')], null],
    [[tool(part, 'x', null), tool(other, 'y', null), tool('mo.txt"}', null, null)], null],
  ]) {
    const wire = frames.map(call => traeSse('output', { tool_calls: [call] })).join('')
      + traeSse('token_usage', { prompt_tokens: 12 }) + traeSse('done', { finish_reason: 'tool_calls' })
    let count = 0
    const adapter = new TraeAdapter({ credentialRef: 'TEST', resolveCredential: async () => credential,
      refresh: async () => assert.fail('unexpected refresh'), fetchImpl: async () => { count++; return new Response(wire) } })
    const chunks = []
    const stream = async () => { for await (const c of adapter.stream(options)) chunks.push(c) }
    if (expected === null) await assert.rejects(stream, { code: 'STREAM_CUT' })
    else await stream()
    assert.equal(count, 1)
    assert.deepEqual(chunks.filter(c => c.type === 'usage').map(c => c.usage.totalTokens), [12])
    const final = chunks.filter(c => c.block?.type === 'tool-call').map(c => [c.block.id, c.block.arguments])
    assert.deepEqual(final, expected ?? [])
    if (expected) {
      const text = new Map()
      for (const c of chunks.filter(c => c.type === 'tool-call-delta')) text.set(c.id, (text.get(c.id) ?? '') + c.argumentsDelta)
      assert.deepEqual([...text], expected)
      assert.equal(chunks.at(-1).reason.kind, 'tool-calls')
    }
  }
}

async function verifyTraeExpiredSession(TraeAdapter) {
  // An old qualified session may queue before the upstream notices expiry.
  // Check the actual registered wrapper, including its request-scoped budget.
  {
    const { registerTraeLlm } = await import('../vendor/channel-pack/src/trae-adapter.ts')
    const active = { ...credential, refresh_token: 'can-renew' }
    const replacement = { ...active, access_token: 'fresh' }
    const entry = { id: 'a', provider: 'trae', enabled: true, credentialRef: 'SLOT' }
    const seen = [], refreshed = [], requests = []
    let registered
    registerTraeLlm({ llm: { registerAdapter(_ids, adapter) { registered = adapter } } }, {
      credentialRef: 'FIXTURE', resolveCredential: async id => { seen.push(id); return active },
      accountPool: {
        findAccountIdByCredential: async () => 'a', findAccountIdByIdentityField: async () => 'a',
        findAccount: () => entry, listAccountsByProvider: () => [entry],
        getAvailableAccount: async (_provider, id) => { seen.push(id); return { entry, credential: active } },
        resolveCredentialForAccount: async () => replacement,
      },
      refresh: async (...args) => { refreshed.push(args) },
      fetchImpl: async (_url, init) => {
        requests.push(JSON.parse(init.body).config_name)
        if (requests.length === 1) return Response.json({ isQueued: true, retryAfterSeconds: 0 })
        if (requests.length === 2) return Response.json({ code: 1001 }, { status: 401 })
        return new Response(traeSse('output', { response: 'ok' }) + traeSse('done', { finish_reason: 'stop' }))
      },
    })
    const { signal } = new AbortController()
    for await (const _ of registered.stream({ ...options, model: 'solo_agent_1__' + model, signal })) { /* consume */ }
    assert.deepEqual(requests, [model, model, model])
    assert.deepEqual(seen, [model, model])
    assert.deepEqual(refreshed, [['a', 'auth', active, signal]])
  }
  // Re-selecting from the pool may return the next account. A 1001 exchange
  // must stay with the rejected session, even with round robin enabled.
  for (const mode of ['ok', 'removed', 'disabled', 'switched', 'cooldown', 'lost-before-renewal']) {
    const active = { ...credential, refresh_token: 'can-renew' }
    let row = { provider: 'trae', enabled: true, credentialRef: 'SLOT', id: 'a' }
    let renewals = 0, sends = 0
    const adapter = new TraeAdapter({
      credentialRef: 'FIXTURE', resolveCredential: async () => renewals ? { ...active, uid: 'another' } : active,
      accountPool: { findAccountIdByCredential: async () => 'a', findAccount: () => row,
        resolveCredentialForAccount: async id => {
          assert.equal(id, 'a')
          if (mode === 'removed') row = undefined
          if (mode === 'disabled') row.enabled = false
          if (mode === 'switched') row.credentialRef = 'NEW'
          if (mode === 'cooldown') row.modelRateLimits = { [options.model]: Date.now() + 10_000 }
          return { ...active, access_token: 'renewed' }
        } },
      refresh: async (id, reason, rejected) => {
        assert.deepEqual([id, reason, rejected], ['a', 'auth', active])
        renewals++
      },
      fetchImpl: async () => {
        if (mode === 'lost-before-renewal') row = undefined
        return ++sends === 1 ? Response.json({ code: 1001 })
          : new Response(traeSse('output', { response: 'ok' }) + traeSse('done', { finish_reason: 'stop' }))
      },
    })
    if (mode === 'ok') await collect(adapter)
    else await assert.rejects(collect(adapter), { code: 'AUTH' })
    assert.equal(renewals, mode === 'lost-before-renewal' ? 0 : 1)
    assert.equal(sends, mode === 'ok' ? 2 : 1)
  }
  for (const format of ['json', 'sse', 401, 403]) for (const outcome of ['ok', 'denied', 'unchanged', 'replaced', 'nonrenewable', 'failure']) {
    let sends = 0, refreshed = 0
    const active = { ...credential, refresh_token: outcome === 'nonrenewable' ? '' : 'refresh-fixture' }
    const adapter = new TraeAdapter({
      credentialRef: 'FIXTURE',
      resolveCredential: async () => refreshed && outcome !== 'unchanged'
        ? { ...active, access_token: 'replacement', uid: outcome === 'replaced' ? 'u2' : active.uid } : active,
      refresh: async () => { refreshed++; if (outcome === 'failure') throw new Error('sensitive fixture') },
      fetchImpl: async () => {
        sends++
        if (sends > 1 && outcome === 'ok') return new Response(traeSse('output', { response: 'ok' }) + traeSse('done', { finish_reason: 'stop' }))
        const body = { code: 1001, message: 'We are not able to authenticate you.' }
        if (typeof format === 'number') return Response.json(body, { status: format })
        return format === 'json' ? Response.json(body) : new Response(traeSse('error', body))
      },
    })
    if (outcome === 'ok') assert.match(JSON.stringify(await collect(adapter)), /ok/)
    else await assert.rejects(collect(adapter), e => {
      assert.equal(e.code, 'AUTH')
      assert.doesNotMatch(e.message, /sensitive fixture/)
      return true
    })
    assert.equal(refreshed, outcome === 'nonrenewable' ? 0 : 1, outcome)
    assert.equal(sends, ['ok', 'denied'].includes(outcome) ? 2 : 1, outcome)
  }
}

async function verifyTraeRefusalWindows(TraeAdapter) {
  const original = Date.now
  let now = Date.parse('2026-12-21T05:00:00Z')
  Date.now = () => now
  try {
    const refusal = { code: 4011, message: 'Your requests have exceeded the rate limit. Please wait and try again later.' }
    const formats = [
      ['application/json', JSON.stringify(refusal, null, 2)],
      ['text/event-stream', JSON.stringify({ error: refusal })],
      ['text/event-stream', 'data: ' + JSON.stringify(refusal) + '\n\n'],
      ['text/event-stream', 'event: message\ndata: ' + JSON.stringify(refusal) + '\n\n'],
      ['text/event-stream', traeSse('error', refusal)],
    ]
    for (const [contentType, wire] of formats) {
      let attempts = 0
      const adapter = new TraeAdapter({ credentialRef: 'FIXTURE', resolveCredential: async () => credential,
        refresh: async () => assert.fail('rate limits never renew a token'),
        fetchImpl: async () => {
          attempts++
          return new Response(new ReadableStream({ start(c) {
            for (let i = 0; i < wire.length; i += 7) c.enqueue(new TextEncoder().encode(wire.slice(i, i + 7)))
            c.close()
          } }), { headers: { 'content-type': contentType } })
        } })
      await assert.rejects(collect(adapter), e => {
        assert.equal(e.code, 'RATE_LIMIT', wire)
        assert.match(e.message, /4011/)
        assert.equal(e.failure.providerRetryAfterMs, 60_000)
        return true
      })
      assert.equal(attempts, 1, 'a JSON refusal is not an empty stream')
    }
    // A queue or refusal in a JSON response can already carry billable input.
    for (const [status, fields] of [[401, { code: 1001 }], [403, { code: 4011 }], [429, { isQueued: true }]]) {
      const chunks = []
      let sends = 0
      const adapter = new TraeAdapter({ credentialRef: 'FIXTURE', resolveCredential: async () => credential,
        refresh: async () => assert.fail('known usage must not be replayed'),
        fetchImpl: async () => { sends++; return Response.json({ ...fields, usage: { input_tokens: 12 } }, { status }) } })
      await assert.rejects(async () => {
        for await (const part of adapter.stream(options)) chunks.push(part)
      }, { code: 'STREAM_CUT' })
      assert.deepEqual([sends, chunks.map(c => c.usage?.inputTokens)], [1, [12]])
    }
    for (const body of [
      JSON.stringify({ code: 1001, usage: { total_tokens: 13 } }),
      traeSse('output', { totalTokens: '13' }) + traeSse('error', { code: 1001 }),
      traeSse('token_usage', { total_tokens: 13 }) + traeSse('error', { code: 4011 }),
      traeSse('done', { finish_reason: 'stop', total_tokens: 13 }),
      JSON.stringify({ isQueued: true, totalTokens: 13 }),
    ]) {
      let sends = 0, renewals = 0
      const adapter = new TraeAdapter({ credentialRef: 'FIXTURE',
        resolveCredential: async () => ({ ...credential, refresh_token: 'fixture' }), refresh: async () => { renewals++ },
        fetchImpl: async () => { sends++; return new Response(body) } })
      const chunks = []
      await assert.rejects(async () => {
        for await (const part of adapter.stream(options)) chunks.push(part)
      }, { code: 'STREAM_CUT' })
      assert.deepEqual([sends, renewals], [1, 0])
      assert.ok(!chunks.some(c => c.type === 'usage'), 'a total alone cannot prove an input/output split')
    }
    for (const tail of [{ code: 4011 }, { code: 1001 }, { code: 4008 }, { isQueued: true, retryAfterSeconds: 0 }]) {
      let sends = 0
      const adapter = new TraeAdapter({ credentialRef: 'FIXTURE', resolveCredential: async () => credential,
        refresh: async () => assert.fail('known usage must not be replayed'),
        fetchImpl: async () => { sends++; return Response.json({ ...tail, usage: { prompt_tokens: 20 } }) } })
      const chunks = []
      await assert.rejects(async () => {
        for await (const part of adapter.stream(options)) chunks.push(part)
      }, { code: 'STREAM_CUT' })
      assert.equal(sends, 1)
      assert.deepEqual(chunks.filter(c => c.type === 'usage').map(c => c.usage.inputTokens), [20])
    }
    const marked = []
    let id = 'a', mode = 'sse', hint
    const adapter = new TraeAdapter({ credentialRef: 'FIXTURE', resolveCredential: async () => ({ ...credential, uid: id }),
      refresh: async () => assert.fail('do not refresh on 4011'),
      accountPool: {
        findAccountIdByCredential: async () => id, getAvailableAccount: async () => null,
        updateModelRateLimit: async (account, model, until) => marked.push([account, model, until - now]),
      },
      fetchImpl: async () => {
        const headers = hint === undefined ? {} : { 'Retry-After': hint }
        if (mode === 'ok') return new Response(traeSse('output', { response: 'ok' }) + traeSse('done', { finish_reason: 'stop' }))
        if (mode === 'http') return Response.json(refusal, { status: 403, headers })
        return new Response(traeSse('error', refusal), { headers })
      } })
    const reject = async (expected, persistent = false, target = model) => {
      await assert.rejects(async () => {
        for await (const _ of adapter.stream({ ...options, model: target })) { /* consume */ }
      }, err => {
        assert.equal(err.code, 'RATE_LIMIT')
        assert.equal(err.failure.providerRetryAfterMs, expected)
        assert.equal(err.message.includes('持续'), persistent)
        assert.match(err.message, /4011/)
        return true
      })
      assert.deepEqual(marked.at(-1), [id, target, expected])
    }
    await reject(60_000)
    now += 15 * 60_000
    mode = 'http'
    await reject(60_000)
    now += 15 * 60_000
    await reject(30 * 60_000, true)
    await reject(60_000, false, 'other-model')
    id = 'b'
    await reject(60_000)
    id = 'a'
    now += 30 * 60_000
    hint = '75'
    await reject(75_000, true)
    now += 75_000
    hint = undefined
    mode = 'ok'
    assert.match(JSON.stringify(await collect(adapter)), /ok/)
    mode = 'sse'
    await reject(60_000)
  } finally { Date.now = original }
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
  // The outer HTTP envelope may carry its own status. The inner refusal is what
  // determines whether asking the same account to authenticate again is useful.
  for (const [detail, kind, expected, seconds] of [
    [{ code: 403, error: { code: 4008 } }, 'quota-exceeded', 'QUOTA_EXCEEDED', 3600],
    [{ code: '403', error: { code: '4008' } }, 'quota-exceeded', 'QUOTA_EXCEEDED', 3600],
    [{ code: 403, msg: 'code=4008' }, 'quota-exceeded', 'QUOTA_EXCEEDED', 3600],
    [{ code: 'insufficient_quota' }, 'quota-exceeded', 'QUOTA_EXCEEDED', 3600],
    [{ error: { code: 'insufficient_quota' } }, 'quota-exceeded', 'QUOTA_EXCEEDED', 3600],
    [{ code: 403, error: { code: '4011' } }, 'identity', 'RATE_LIMIT', 60],
    [{ code: 403, error: { code: 1005 } }, 'hard-plan', 'PERMISSION_DENIED'],
    [{ code: 403, ResponseMetadata: { Error: { Code: '4008', Message: 'Request failed' } } }, 'quota-exceeded', 'QUOTA_EXCEEDED', 3600],
    [{ code: 403, error: { Code: '4011' } }, 'identity', 'RATE_LIMIT', 60],
    [{ code: 403, error: { code: '4008', msg: 'HTTP 413 Payload Too Large' } }, 'body-too-large', 'INVALID_REQUEST'],
    [{ code: 403, message: 'HTTP 403', msg: 'HTTP 413' }, 'body-too-large', 'INVALID_REQUEST'],
  ]) {
    const refusal = { message: 'Request failed', ...detail }
    let sends = 0, refreshes = 0
    const holds = []
    const adapter = new TraeAdapter({
      credentialRef: 'FIXTURE', resolveCredential: async () => credential,
      refresh: async () => { refreshes++ },
      fetchImpl: async () => { sends++; return Response.json(refusal, { status: 403 }) },
      accountPool: {
        findAccountIdByCredential: async () => 'a', getAvailableAccount: async () => null,
        updateModelRateLimit: async (_id, _model, at) => holds.push(Math.round((at - Date.now()) / 1000)),
      },
    })
    assert.equal(classifyTraeError(403, JSON.stringify(refusal)), kind, JSON.stringify(detail))
    await assert.rejects(collect(adapter), { code: expected })
    assert.deepEqual([sends, refreshes, holds], [1, 0, seconds ? [seconds] : []])
    await assert.rejects(collectTraeBody(TraeAdapter, traeSse('error', refusal)), { code: expected })
  }
  for (const detail of [{ error: 'insufficient_quota' }, { error: { message: 'quota exceeded' } }, { msg: 'code=4008' }]) {
    const response = { message: 'Request failed', ...detail }
    let sends = 0
    const adapter = new TraeAdapter({
      credentialRef: 'FIXTURE', resolveCredential: async () => credential,
      refresh: async () => assert.fail('an additional summary must not turn a quota rejection into an auth refresh'),
      fetchImpl: async () => { sends++; return Response.json(response, { status: 403 }) },
    })
    assert.equal(classifyTraeError(403, JSON.stringify(response)), 'quota-exceeded')
    await assert.rejects(collect(adapter), { code: 'QUOTA_EXCEEDED' })
    assert.equal(sends, 1)
    await assert.rejects(collectTraeBody(TraeAdapter, traeSse('error', response)), { code: 'QUOTA_EXCEEDED' })
  }
  const { classifyTraeCheckinError, claimTraeDailyCheckin } = await import('../vendor/channel-pack/src/trae-credits.ts')
  const authRefusal = "We're sorry, but we are not able to authenticate you. If you continue to experience issues, please contact our support team for assistance."
  assert.equal(classifyTraeError(403, '{"message":"access token expired"}'), 'client',
    '403 expired token keeps the existing refreshable client classification')
  assert.equal(classifyTraeError(403, '{"request_id":"trace-4011-99","message":"access token expired"}'), 'client',
    'a request ID must not be treated as an explicit business code')
  assert.equal(classifyTraeError(403, 'access token expired; request_id=trace-4011-99'), 'client',
    'a hyphenated request ID must not be treated as an explicit business code')
  assert.equal(classifyTraeError(403, '{"code":"4011-abc","message":"access token expired"}'), 'client',
    'a non-integer code string must not be truncated into a business code')
  assert.equal(classifyTraeError(429, '{"code":4011,"message":"rate limit","trace":"id4008"}'), 'identity')
  assert.equal(classifyTraeError(429, '{"code":4011,"message":"rate limit for quota service"}'), 'identity')
  assert.equal(classifyTraeError(429, '{"code":4008,"message":"4011"}'), 'quota-exceeded')
  assert.equal(classifyTraeError(429, '{"code":4011,"meta":{"code":4008}}'), 'identity',
    'debug metadata must not override the top-level business code')
  assert.equal(classifyTraeError(400, '{"message":"code=4008"}'), 'quota-exceeded',
    'an explicit code in a supported error message remains a quota error')
  assert.equal(classifyTraeError(400, '4008 and 4011'), 'quota-exceeded',
    'plain text business codes keep the established quota precedence')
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
  for (const extra of [
    { request_id: 4011 }, { request_id: '4011' }, { trace: '4008' }, { meta: { code: 1005 } },
    { meta: { quota: 42 } }, { meta: { code: 4008 } }, { meta: { message: 'HTTP 413 Payload Too Large' } },
    { code: 4011.5 }, { code: '4011-abc' }, { code: '4.011e3' }, { code: '1005.0' },
  ]) {
    const body = JSON.stringify({ message: 'access token expired', ...extra })
    assert.equal(classifyTraeError(403, body), 'client', body)
    let sent = 0, refreshed = 0
    const adapter = new TraeAdapter({
      credentialRef: 'FIXTURE', resolveCredential: async () => credential, refresh: async () => { refreshed++ },
      accountPool: { findAccountIdByCredential: async () => 'a', getAvailableAccount: async () => null,
        updateModelRateLimit: async () => assert.fail('metadata must never cool a model') },
      fetchImpl: async () => { sent++; return new Response(body, { status: 403 }) },
    })
    await assert.rejects(collect(adapter), { code: 'AUTH' })
    assert.deepEqual([sent, refreshed], [2, 1])
  }
  for (const text of ['request_id=4011', 'trace-4011-99', 'request_id: 4011', '4011-abc', '4011.5', 'x4008']) {
    assert.equal(classifyTraeError(403, 'access token expired; ' + text), 'client', text)
  }
  assert.equal(classifyTraeError(403, JSON.stringify({ error: { code: '4011', msg: 'HTTP 429' } })), 'identity')
  assert.equal(classifyTraeError(403, JSON.stringify({ error: { message: 'code=4008' } })), 'quota-exceeded')
  assert.equal(classifyTraeError(413, JSON.stringify({ code: 4011 })), 'body-too-large')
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
    [403, { code: '1001' }, 'Identity', 60],
    [200, { code: 1001 }, 'Identity', 60],
    [200, { code: 9095 }, 'BusinessError', 300],
    [444, { message: '' }, 'EdgeBlocked', 300],
  ]) {
    let calls = 0
    const outcome = await claimTraeDailyCheckin(credential, {}, async () => {
      calls++
      return Response.json(body, { status })
    }, 0, undefined, undefined, 0)
    assert.deepEqual([outcome.kind, outcome.errorType, outcome.cooldownSecs, calls],
      ['failed', errorType, cooldown, 1], 'no claim credit or follow-up request on failure')
    if (body.code) assert.equal(outcome.code, Number(body.code))
  }
  {
    let calls = 0
    const outcome = await claimTraeDailyCheckin(credential, {}, async () => {
      calls += 1
      return new Response('', { status: 444 })
    })
    assert.deepEqual([outcome.kind, outcome.errorType, outcome.cooldownSecs, calls],
      ['failed', 'EdgeBlocked', 300, 1], '#1458 HTTP 444 is an edge rejection, not a login failure, and is never retried')
    assert.match(outcome.message, /上游边缘节点拒绝/)
    assert.match(outcome.message, /不是登录失效/)
    assert.match(outcome.message, /HTTP 444/)
  }
  for (const status of [401, 429]) {
    let calls = 0
    const outcome = await claimTraeDailyCheckin(credential, {}, async () => {
      calls++
      return new Response(new ReadableStream({ start(controller) { controller.error(new Error('private fixture detail')) } }), { status })
    })
    assert.equal(calls, 1)
    assert.equal(outcome.kind, 'failed')
    assert.equal(outcome.errorType, status === 401 ? 'SessionDead' : 'SoftRate')
    assert.doesNotMatch(outcome.message, /private fixture detail/)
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
  for (const [delta, event] of [
    [{ response: 'partial' }, 'text-delta'],
    [{ reasoning_content: 'partial thought' }, 'reasoning-delta'],
    [{ tool_calls: [{ index: 0, id: 'call_a', function: { name: 'read', arguments: '{}' } }] }, 'tool-call-delta'],
  ]) {
    let rotations = 0
    let fetches = 0
    const adapter = new TraeAdapter({
      credentialRef: 'FIXTURE',
      resolveCredential: async () => credential,
      refresh: async () => { assert.fail('unexpected refresh') },
      accountPool: {
        findAccountIdByCredential: async () => 'a',
        updateModelRateLimit: async () => {},
        getAvailableAccount: async () => { rotations++; return null },
      },
      fetchImpl: async () => {
        fetches += 1
        return new Response(
          traeSse('output', delta) + traeSse('error', { code: 4008, message: quotaText }),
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
    assert.ok(seen.some(chunk => chunk.type === event), 'content is delivered before the in-band error')
    assert.equal(rotations, 0, event + ' must prevent account rotation')
    assert.equal(caught?.code, 'QUOTA_EXCEEDED', 'a post-content in-band 4008 keeps the quota code')
    assert.match(caught?.message ?? '', /code=4008/, 'the post-content message keeps the upstream code')
    assert.match(caught?.message ?? '', /官方客户端/, 'the post-content message states the next step')
    assert.equal(fetches, 1, 'content already emitted must not be replayed after in-band 4008')
  }
  // 其它错误码的文案不变：4001 仍指向自定义模型，4011 / 1005 不加额度提示。
  const identityError = await inBandError(4011, 'slow down')
  assert.equal(identityError.code, 'RATE_LIMIT')
  assert.doesNotMatch(identityError.message, /官方客户端/)
  for (const [code, message, expected] of [
    ['4011', 'HTTP 429 Too Many Requests', 'RATE_LIMIT'], [4011, undefined, 'RATE_LIMIT'],
    ['4008', 'HTTP 429', 'QUOTA_EXCEEDED'], [4008, undefined, 'QUOTA_EXCEEDED'],
    ['1005', 'HTTP 429', 'PERMISSION_DENIED'], [4011, 'HTTP 413 Payload Too Large', 'INVALID_REQUEST'],
    [undefined, 'HTTP 413 Payload Too Large', 'INVALID_REQUEST'], [undefined, 'HTTP 429 Too Many Requests', 'RATE_LIMIT'],
  ]) {
    const failure = await inBandError(code, message)
    assert.equal(failure.code, expected, 'preserve explicit stream error ' + code)
    if (code) assert.ok(failure.message.includes('code=' + code))
    else assert.doesNotMatch(failure.message, /code=-1/)
    assert.doesNotMatch(failure.message, /undefined/)
  }
  for (const [payload, expected] of [
    [{ code: 4008, msg: 'HTTP 429' }, 'QUOTA_EXCEEDED'], [{ code: '1005', msg: 'HTTP 429' }, 'PERMISSION_DENIED'],
    [{ error: { code: '4011', message: 'HTTP 429' } }, 'STREAM_CUT'], [{ msg: 'HTTP 413' }, 'INVALID_REQUEST'],
  ]) {
    await assert.rejects(collectTraeBody(TraeAdapter, traeSse('output', { reasoning_content: 'checkpoint' })
      + traeSse('error', payload)), { code: expected })
  }
  const planError = await inBandError(1005, 'permission denied')
  assert.equal(planError.code, 'PERMISSION_DENIED')
  assert.doesNotMatch(planError.message, /官方客户端/)
  const paramError = await inBandError(4001, "We're sorry, the param is invalid.")
  assert.match(paramError.message, /自定义模型/)
  assert.doesNotMatch(paramError.message, /官方客户端/)
  console.log('ok  #1328-guard: 401/403 credential failures still refresh, 5xx auth failures stay server errors, and check-in auth refusal is a short Identity error')
}

// Real TRAE stream -> account bridge -> host, with only the network and fallback model stubbed.
async function verifyTraeHostTerminals() {
  const { FreeModelAdapter, createAccountChannelBridge, accountChannelCatalog } = await import('../src/adapter.js')
  const { registerTraeLlm } = await import('../vendor/channel-pack/src/trae-adapter.ts')
  const { markGatewayChannel } = await import('../vendor/channel-pack/src/openai-gateway/channel.ts')
  const { TRAE } = await import('../vendor/channel-pack/src/trae-product.ts')
  const { parseTraeBatchModelList } = await import('../vendor/channel-pack/src/trae.ts')
  const id = 'deepseek-v4.1-flash-1214'
  const models = parseTraeBatchModelList({ function_configs: [{ function: 'chat_v3', config_info_list: [{
    config_name: id, config_switch: true, usage: 'chat_completion',
    context_window_tokens: { dev: 200_000, max: 1_000_000 },
    display_config: { display_name: id, is_custom_model: false, max_mode: true },
    ModelDetailList: [{ model_name: id + '__dev', max_tokens: 16_000 }, { model_name: id + '__max', max_tokens: 64_000 }],
  }] }] })
  const thought = traeSse('output', { reasoning_content: 'checkpoint' })
  const text = traeSse('output', { response: 'partial' })
  const tool = traeSse('output', { tool_calls: [{ index: 0, id: 'fixture', function: { name: 'read', arguments: '{}' } }] })
  const usage = traeSse('token_usage', { prompt_tokens: 60, completion_tokens: 16000, reasoning_tokens: 16000 })
  const length = traeSse('done', { finish_reason: 'length' })
  const answer = traeSse('output', { response: 'final' }) + traeSse('done', { finish_reason: 'stop' })
  async function run(first, { combo = false, maxMode = true, maxTokens = 32_000, second = answer, disabled = false,
    direct = false, gateway = false, purpose, otherModel = false, backupAccount = false, alias, signal } = {}) {
    const calls = [], providers = [], samples = []
    const directHost = new FreeModelAdapter({ state: () => ({ settings: { streamRecovery: !disabled } }), recordUsage: row => samples.push(row) })
    let registered
    registerTraeLlm({ llm: { registerAdapter(_ids, target) { registered = target } } }, {
      wrapRegistered: (target, channelOf) => directHost.withTraeRecovery(target, channelOf),
      ...backupAccount ? { accountPool: {
        findAccountIdByCredential: async () => 'a', findAccountIdByIdentityField: async () => 'a',
        listAccountsByProvider: () => [{ id: 'a', enabled: true }, { id: 'b', enabled: true }],
        getAvailableAccount: async () => ({ entry: { id: 'b' }, credential: { ...credential, uid: 'b', access_token: 'other' } }),
        updateModelRateLimit: async () => {},
      } } : {},
      credentialRef: 'FIXTURE', product: { ...TRAE, maxMode, maxModeModels: ['*'] },
      resolveCredential: async () => credential, refresh: async () => assert.fail('unexpected refresh'),
      fetchRemoteModels: async () => models,
      fetchImpl: async (_url, init) => {
        calls.push(JSON.parse(init.body))
        return new Response(calls.length === 1 ? first : second, { headers: { 'content-type': 'text/event-stream' } })
      },
    })
    const requestedModel = alias ?? (otherModel ? 'glm-5' : id)
    const prepared = await registered.prepareCall('trae', requestedModel)
    const bridge = createAccountChannelBridge({
      listModels: async provider => provider === 'trae' ? [{ id, contextWindow: 1_000_000, maxOutput: 64_000 }]
        : provider === 'qoder' ? [{ id: 'backup' }] : [],
      async *stream(request) {
        providers.push(request.provider)
        if (request.provider === 'trae') yield* prepared.stream(request)
        else {
          yield { type: 'text-delta', index: 0, text: 'backup' }
          yield { type: 'finish', reason: { kind: 'stop' } }
        }
      },
    })
    await bridge.refresh()
    const single = 'account:trae/' + id
    const chain = { id: 'combo:trae-fixture', name: 'fixture', channel: 'combo', combo: [single, 'account:qoder/backup'] }
    const snapshot = { catalog: [...accountChannelCatalog(bridge), chain], settings: { streamRecovery: !disabled } }
    const host = new FreeModelAdapter({ accountChannelRuntime: bridge, state: () => snapshot, recordUsage: row => samples.push(row) })
    const chunks = []
    try {
      const input = { ...options, model: requestedModel, maxTokens, purpose, signal }
      const stream = direct ? prepared.stream(gateway ? markGatewayChannel(input) : input)
        : host.stream({ ...options, provider: 'our-free-model', model: combo ? chain.id : single, maxTokens, signal })
      try {
        for await (const chunk of stream) chunks.push(chunk)
      } catch (error) {
        // The DSH adapter boundary converts an LlmError to this terminal chunk.
        if (!direct || !error.failure) throw error
        chunks.push({ type: 'finish', reason: { kind: 'error', failure: error.failure } })
      }
    } finally { bridge.dispose() }
    assert.equal(chunks.filter(row => row.type === 'finish').length, 1)
    return { calls, providers, samples, end: chunks.at(-1).reason, chunks }
  }
  // #1392: DSH also exposes the registered TRAE provider directly, without the account bridge.
  const stopped = thought + usage + traeSse('done', { finish_reason: 'stop' })
  // An explicit zero from the rejected attempt must not claim the next account's usage.
  const { readTokenLedger } = await import('../vendor/channel-pack/src/token-ledger.ts')
  const zero = { prompt_tokens: 0, completion_tokens: 0 }
  for (const rejected of [traeSse('token_usage', zero) + traeSse('error', { code: 4011 }),
    traeSse('error', { code: 4008, usage: zero })]) {
    for (const reported of [false, true]) {
      const second = (reported ? traeSse('token_usage', { prompt_tokens: 20, cache_read_input_tokens: 4, completion_tokens: 5 }) : '') + answer
      const result = await run(rejected, { direct: true, backupAccount: true, second })
      assert.equal(result.calls.length, 2)
      assert.equal(result.end.kind, 'stop')
      const last = readTokenLedger({ limit: 1 }).entries[0]
      assert.deepEqual([last.accountId, last.usageReported, last.inputTokens, last.cacheReadTokens ?? 0, last.outputTokens],
        reported ? ['b', true, 16, 4, 5] : ['b', false, 0, 0, 0])
    }
  }
  for (const direct of [true, false]) {
    const ctrl = new AbortController()
    const first = new ReadableStream({
      start(c) { c.enqueue(new TextEncoder().encode(traeSse('error', { code: 4011 }) + usage)) },
      pull() { setTimeout(() => ctrl.abort(), 75) },
    })
    const cancelled = await run(first, { direct, signal: ctrl.signal })
    assert.equal(cancelled.calls.length, 1)
    assert.equal(cancelled.end.kind, 'aborted')
    assert.deepEqual(cancelled.samples.map(s => [s.input, s.output, s.noUsage, s.aborted]), [[60, 16_000, false, true]])
  }
  // The host must not turn an interrupted tool into a completed tool block on cancellation.
  for (const direct of [true, false]) {
    const ctrl = new AbortController()
    const first = new ReadableStream({
      start(c) { c.enqueue(new TextEncoder().encode(tool + usage + traeSse('done', { finish_reason: 'tool_calls' }))) },
      async cancel() { await Promise.resolve(); ctrl.abort() },
    })
    const cancelled = await run(first, { direct, signal: ctrl.signal })
    assert.equal(cancelled.calls.length, 1)
    assert.equal(cancelled.end.kind, 'aborted')
    assert.ok(!cancelled.chunks.some(c => c.type === 'block-end' && c.block?.type === 'tool-call'))
    assert.deepEqual(cancelled.samples.map(s => [s.input, s.output, s.aborted]), [[60, 16_000, true]])
  }
  const limit = traeSse('error', { msg: 'HTTP 429 Too Many Requests' })
  const inputOnly = [
    { prompt_tokens: 20, completion_tokens: 0 }, { prompt_tokens: 20 },
    { prompt_tokens: 20, completion_tokens: 0, cache_read_input_tokens: 10 },
  ]
  const refused = [limit, traeSse('error', { code: '4011', msg: 'slow down' }),
    traeSse('error', { code: '4008', message: 'quota exceeded' })]
  for (const settings of [{ direct: true }, { direct: false }, { direct: true, otherModel: true }, { direct: true, disabled: true }]) {
    for (const usage of inputOnly) for (const tail of refused) {
      const result = await run(traeSse('token_usage', usage) + tail, { ...settings, backupAccount: true })
      assert.equal(result.calls.length, 1, 'the first account already reported input usage')
      assert.equal(result.end.failure?.code, 'STREAM_CUT')
      const cached = usage.cache_read_input_tokens ?? 0
      assert.deepEqual(result.chunks.filter(row => row.type === 'usage').map(({ usage: u }) =>
        [u.inputTokens, u.cacheReadTokens ?? 0, u.outputTokens, u.totalTokens]), [[20 - cached, cached, 0, 20]])
    }
  }
  const initial = { prompt_tokens: 20, cache_read_input_tokens: 10, completion_tokens: 234, reasoning_tokens: 234 }
  // Top-level counters and nested usage can coexist. A second spelling is
  // neither a new bill nor proof that omitted counters were zero.
  for (const [frame, expected] of [
    [{ prompt_tokens: 20, usage: {} }, [20, 0, 0, 0]],
    [{ ...initial, usage: {} }, [10, 10, 234, 234]],
    [{ ...initial, usage: { input_tokens: 0, completion_tokens: 0 } }, [10, 10, 234, 234]],
    [{ prompt_tokens: 20, usage: { completion_tokens: 5 } }, [20, 0, 5, 0]],
    [{ completion_tokens: 5, usage: { prompt_tokens: 20 } }, [20, 0, 5, 0]],
    [{ prompt_tokens: 20, cache_read_input_tokens: 10, usage: { completion_tokens: 0 } }, [10, 10, 0, 0]],
    [{ input_tokens: 20, usage: { cache_read_input_tokens: 10, outputTokens: 5 } }, [10, 10, 5, 0]],
    [{ ...initial, usage: { ...initial } }, [10, 10, 234, 234]],
    [{ prompt_tokens: 0, usage: { input_tokens: 20, completion_tokens: 5 } }, [20, 0, 5, 0]],
    [{ cache_read_input_tokens: 10, usage: { prompt_tokens: 20, completion_tokens: 5 } }, [10, 10, 5, 0]],
  ]) {
    for (const settings of [{ direct: true }, { direct: false }, { direct: true, otherModel: true }]) {
      for (const tail of refused) {
        const result = await run(traeSse('token_usage', frame) + tail, { ...settings, backupAccount: true })
        assert.equal(result.calls.length, 1, 'mixed usage must not replay ' + JSON.stringify(frame))
        assert.equal(result.end.failure?.code, 'STREAM_CUT')
        const rows = result.chunks.filter(row => row.type === 'usage')
        assert.deepEqual(rows.map(({ usage: u }) => [u.inputTokens, u.cacheReadTokens ?? 0, u.outputTokens, u.reasoningTokens ?? 0]), [expected])
        assert.equal(rows[0].usage.totalTokens, expected[0] + expected[1] + expected[2])
      }
    }
  }
  // TRAE includes cache hits in prompt_tokens. Reject impossible readings before
  // choosing among aliases. A cache-only update is a lower bound, not a prompt cap.
  const prompt = { prompt_tokens: 20, completion_tokens: 5 }
  const hits = n => ({ cache_read_input_tokens: n })
  const valid = { ...prompt, ...hits(10) }
  const cacheCases = [
    [[{ ...valid, prompt_tokens_details: { cached_tokens: 30 }, usage: valid }], [10, 10, 5]],
    [[{ ...valid, cacheReadInputTokens: 30 }], [10, 10, 5]],
    [[{ ...valid, usage: hits(30) }], [10, 10, 5]],
    [[{ ...prompt, ...hits(30), usage: { input_tokens_details: { cached_tokens: '10' } } }], [10, 10, 5]],
    [[{ ...prompt, ...hits(30) }], [20, 0, 5]],
    [[{ ...prompt, ...hits(20), cached_tokens: 30 }], [0, 20, 5]],
    [[{ ...valid, cacheReadInputTokens: Number.MAX_SAFE_INTEGER + 1, usage: { cached_tokens: '15.5' } }], [10, 10, 5]],
    [[{ ...valid, usage: { prompt_cache_hit_tokens: 15 } }], [5, 15, 5]],
    [[{ ...hits(10), cached_tokens: 30 }, prompt], [10, 10, 5]],
    [[prompt, { ...hits(10), cached_tokens: 30 }], [10, 10, 5]],
    [[hits(10), hits(15), prompt], [5, 15, 5]],
    [[prompt, hits(10), hits(15)], [5, 15, 5]],
    [[hits(10), hits(30), prompt], [10, 10, 5]],
    [[hits(30), valid], [10, 10, 5]],
    [[{ prompt_tokens: 10 }, hits(15), prompt], [5, 15, 5]],
    [[{ ...valid, cacheReadInputTokens: 30 }, { prompt_tokens: 40 }], [30, 10, 5]],
    [[hits(10), hits(15)], [0, 15, 0]],
    [[{ ...hits(15), prompt_tokens: 0 }, hits(10), {}], [0, 15, 0]],
    [[{ ...valid, prompt_tokens_details: { cached_tokens: -1 } }, { ...hits(30), prompt_tokens: 0 }], [10, 10, 5]],
  ]
  for (const [frames, expected] of cacheCases) {
    const prefix = frames.slice(0, -1).map(row => traeSse('token_usage', row)).join('')
    const last = frames.at(-1)
    const body = prefix + traeSse('token_usage', last)
    for (const direct of [true, false]) for (const [stream, ok] of [
      [text + body + traeSse('done', { finish_reason: 'stop' }), true],
      [text + prefix + traeSse('done', { ...last, finish_reason: 'stop' }), true],
      [prefix + traeSse('token_usage', { ...last, isQueued: true, retryAfterSeconds: 0 }), false],
      [prefix + traeSse('error', { ...last, code: '4008', message: 'quota' }), false],
      [body + limit, false],
    ]) {
      const context = JSON.stringify({ frames, direct, ok })
      const result = await run(stream, { direct, backupAccount: true })
      assert.equal(result.calls.length, 1, context)
      if (ok) assert.equal(result.end.kind, 'stop', context)
      else assert.equal(result.end.failure?.code, 'STREAM_CUT', context)
      const rows = result.chunks.filter(row => row.type === 'usage')
      assert.deepEqual(rows.map(({ usage: u }) => [u.inputTokens, u.cacheReadTokens ?? 0, u.outputTokens]), [expected], context)
      assert.equal(rows[0].usage.totalTokens, expected[0] + expected[1] + expected[2], context)
      assert.deepEqual(result.samples.map(row => [row.input, row.cacheRead, row.output]), [expected], context)
    }
  }
  for (const single of [
    traeSse('error', { ...initial, isQueued: true, retryAfterSeconds: 0, usage: {} }),
    traeSse('done', { ...initial, finish_reason: 'stop', usage: {} }),
    traeSse('error', { isQueued: true, retryAfterSeconds: 0, usage: initial }),
    traeSse('token_usage', { ...initial, isQueued: true, retryAfterSeconds: 0 }),
    traeSse('error', { error: { code: '4008' }, usage: initial }),
    traeSse('done', { finish_reason: 'stop', usage: initial }),
  ]) {
    const result = await run(single, { direct: true, backupAccount: true })
    assert.equal(result.calls.length, 1, 'an error or queue may carry the only usage frame')
    assert.equal(result.end.failure?.code, 'STREAM_CUT')
    assert.deepEqual(result.chunks.filter(row => row.type === 'usage').map(row => row.usage.totalTokens), [254])
  }
  for (const [frames, output, reasoning] of [
    [[initial, { completion_tokens: 234 }], 234, 234],
    [[initial, { completion_tokens: 240 }, { completion_tokens: 5, prompt_tokens: 0 }], 240, 234],
    [[initial, {}, { completion_tokens: -1, prompt_tokens: -1, reasoning_tokens: -5 }], 234, 234],
    [[{ usage: { input_tokens: 20, input_tokens_details: { cached_tokens: 10 }, output_tokens: 234, reasoning_tokens: 234 } }], 234, 234],
    [[{ promptTokens: 20, cacheReadInputTokens: 10, completionTokens: 234, reasoningTokens: 234 }], 234, 234],
    [[{ prompt_tokens: 20, cache_read_input_tokens: 10, reasoning_tokens: 234 }, {}], 0, 234],
  ]) {
    const body = frames.map(row => traeSse('token_usage', row)).join('')
    const result = await run(body + limit, { direct: true, backupAccount: true })
    assert.equal(result.calls.length, 1)
    assert.deepEqual(result.chunks.filter(row => row.type === 'usage').map(({ usage: u }) =>
      [u.inputTokens, u.cacheReadTokens, u.outputTokens, u.reasoningTokens]), [[10, 10, output, reasoning]])
  }
  for (const ending of ['', traeSse('done', { finish_reason: 'stop' }), traeSse('error', { isQueued: true, retryAfterSeconds: 0 })]) {
    const result = await run(traeSse('token_usage', inputOnly[1]) + ending, { direct: true, backupAccount: true })
    assert.equal(result.calls.length, 1)
    assert.equal(result.end.failure?.code, 'STREAM_CUT')
    assert.deepEqual(result.chunks.filter(row => row.type === 'usage').map(row => row.usage.inputTokens), [20])
  }
  for (const empty of [{}, { prompt_tokens: 0, completion_tokens: 0 }]) {
    const result = await run(traeSse('token_usage', empty) + limit, { direct: true, backupAccount: true })
    assert.equal(result.calls.length, 2, 'an empty usage frame alone does not establish a charge')
    assert.equal(result.end.kind, 'stop')
  }
  const accounted = await run(thought + traeSse('token_usage', initial) + traeSse('token_usage', { completion_tokens: 234 }) + length, { direct: true })
  assert.equal(accounted.calls.length, 2, 'an incomplete repetition must not erase a known reasoning count')
  assert.equal(accounted.end.kind, 'stop')
  for (const settings of [{ otherModel: true }, { disabled: true }, { gateway: true }]) {
    for (const prefix of [text, tool]) {
      const partial = await run(prefix + limit, { direct: true, ...settings })
      assert.equal(partial.calls.length, 1)
      assert.equal(partial.end.failure.code, 'STREAM_CUT', 'already delivered output must stop DSH retry: ' + JSON.stringify(settings))
    }
  }
  for (const direct of [true, false]) {
    for (const tail of [limit, traeSse('error', { code: '4011', msg: 'slow down' }), traeSse('error', { code: '4008', message: 'quota' })]) {
      const charged = traeSse('token_usage', { prompt_tokens: 20, completion_tokens: 234, reasoning_tokens: 234 })
      const result = await run(charged + tail, { direct, backupAccount: true })
      assert.equal(result.calls.length, 1, 'reported output usage prevents another account from repeating the request')
      assert.equal(result.end.kind, 'error')
      assert.deepEqual(result.samples.map(row => [row.ok, row.output]), [[false, 234]])
      assert.deepEqual(result.chunks.filter(row => row.type === 'usage').map(row => row.usage.outputTokens), [234])
    }
    const used = traeSse('token_usage', { prompt_tokens: 60, completion_tokens: 47 })
    const resumed = await run(text + used + length, { direct })
    assert.deepEqual(resumed.calls.map(body => body.max_tokens), [32_000, 8192])
    assert.equal(resumed.end.kind, 'stop')
    for (const tail of [traeSse('error', { isQueued: true, retryAfterSeconds: 0 }), traeSse('done', { finish_reason: 'stop' }),
      traeSse('token_usage', {}) + limit]) {
      const billed = await run(used + tail, { direct })
      assert.equal(billed.calls.length, 1, 'no replay after an output-usage report, even without a content chunk')
      assert.equal(billed.end.failure.code, 'STREAM_CUT')
      assert.deepEqual(billed.samples.map(row => [row.ok, row.output]), [[false, 47]])
    }
    for (const first of [stopped, thought + usage + length]) {
      for (const next of [tool + used, used + tool]) {
        const second = next + traeSse('done', { finish_reason: 'tool_calls' })
        const result = await run(first, { direct, second })
        assert.equal(result.calls.length, 2)
        assert.equal(result.end.failure.code, 'STREAM_CUT')
        assert.ok(!result.chunks.some(row => row.type === 'tool-call-delta' || row.blockType === 'tool-call' || row.block?.type === 'tool-call'))
        assert.deepEqual(result.samples.map(row => row.output), [16_000, 47])
        assert.deepEqual(result.chunks.filter(row => row.type === 'usage').map(row => row.usage.outputTokens), [16_047])
      }
    }
  }
  for (const alias of ['solo_agent_remote_1__' + id, id + '__dev']) {
    const result = await run(thought + usage + length, { direct: true, alias })
    assert.deepEqual(result.calls.map(body => body.max_tokens), [32_000, 8192], 'old sessions keep the same bounded recovery')
    assert.ok(result.calls.every(body => body.config_name === id && body.function === 'chat_v3'))
    assert.equal(result.end.kind, 'stop')
    const gateway = await run(thought + usage + length, { direct: true, alias, gateway: true })
    assert.equal(gateway.calls.length, 1, 'gateway requests never start a new turn for an alias')
  }
  for (const terminal of [stopped, thought + usage + length]) {
    const result = await run(terminal, { direct: true })
    assert.deepEqual(result.calls.map(body => body.max_tokens), [32_000, 8192], 'prepared direct TRAE also recovers once')
    assert.equal(result.end.kind, 'stop')
    assert.deepEqual(result.samples.map(row => row.ok), [false, true])
    assert.equal(result.chunks.filter(chunk => chunk.type === 'usage').length, 1)
    assert.equal(result.chunks.find(chunk => chunk.type === 'text-delta').text, 'final')
  }
  for (const settings of [{ disabled: true }, { gateway: true }, { maxMode: false }, { maxTokens: 16_000 }, { purpose: 'compaction' }]) {
    const direct = await run(stopped, { direct: true, ...settings })
    assert.equal(direct.calls.length, 1, JSON.stringify(settings))
  }
  const unmeasured = await run(thought + traeSse('done', { finish_reason: 'stop' }), { direct: true })
  assert.equal(unmeasured.calls.length, 1)
  const interrupted = await run(thought + usage + traeSse('error', { code: '4011', msg: 'HTTP 429' }), { direct: true })
  assert.equal(interrupted.end.failure.code, 'STREAM_CUT')
  assert.equal(interrupted.calls.length, 1)
  for (const direct of [false, true]) {
    const malformed = await run(thought + usage + traeSse('done', { finish_reason: 'unknown' }), { direct })
    assert.equal(malformed.calls.length, 1)
    assert.equal(malformed.end.failure?.code, 'STREAM_CUT', 'ambiguous reasoning-only stops must not count as answers')
  }
  const nested = await run(stopped, { second: stopped })
  assert.equal(nested.calls.length, 2, 'bridge and direct recovery cannot stack')
  assert.equal(nested.end.failure.code, 'STREAM_CUT')
  const toolCut = await run(tool + traeSse('error', { msg: 'HTTP 429 Too Many Requests' }), { direct: true })
  assert.equal(toolCut.calls.length, 1)
  assert.equal(toolCut.end.failure.code, 'STREAM_CUT', 'the DSH retry policy must never replay a tool call')
  const directText = await run(text + traeSse('error', { msg: 'HTTP 429 Too Many Requests' }), { direct: true })
  assert.equal(directText.end.failure.code, 'STREAM_CUT', 'the DSH retry policy must never replay partial text')
  const phrase = 'upstream returned no events'
  for (const prefix of [text, thought, tool]) {
    for (const payload of [{ code: 4011, message: phrase }, { message: phrase },
      { code: '4011', msg: phrase }, { msg: 'HTTP 429: ' + phrase }]) {
      const result = await run(prefix + traeSse('error', payload))
      assert.deepEqual(result.calls.map(body => body.max_tokens), [32_000], 'an error message is never proof of an empty stream')
      assert.equal(result.samples.length, 1)
      assert.equal(result.samples[0].ok, false)
      assert.equal(result.end.kind, 'error')
      if (payload.code) assert.equal(result.end.failure.code, 'STREAM_CUT')
    }
  }
  const empty = await run('')
  assert.deepEqual(empty.calls.map(body => body.max_tokens), [32_000, 32_000], 'only a truly empty stream retries once')
  assert.equal(empty.end.kind, 'stop')
  const firstLimit = await run(limit, { backupAccount: true })
  assert.equal(firstLimit.calls.length, 2, 'a genuine first-frame limit can still use another account')
  assert.equal(firstLimit.end.kind, 'stop')
  const spent = thought + usage
  for (const combo of [false, true]) {
    for (const [tail, code] of [[traeSse('error', { code: '4011', msg: 'HTTP 429' }), 'STREAM_CUT'],
      [traeSse('error', { msg: 'HTTP 429 Too Many Requests' }), 'RATE_LIMIT'],
      [traeSse('error', { message: 'quota exceeded' }), 'QUOTA_EXCEEDED']]) {
      const result = await run(spent + tail, { combo })
      const fallback = combo && code !== 'STREAM_CUT'
      assert.deepEqual(result.providers, fallback ? ['trae', 'qoder'] : ['trae'])
      assert.equal(result.calls.length, 1)
      assert.equal(result.samples[0].failure.code, code)
      assert.equal(result.samples[0].output, 16_000, 'usage received before the error is still accounted for')
      assert.equal(result.end.kind, fallback ? 'stop' : 'error')
    }
    const cut = await run(spent, { combo })
    assert.deepEqual(cut.providers, ['trae'], 'EOF is not proof of a length stop')
    assert.equal(cut.end.kind, 'max-tokens')
    const recovered = await run(spent + length, { combo })
    assert.deepEqual(recovered.calls.map(body => body.max_tokens), [32_000, 8192])
    assert.deepEqual(recovered.providers, ['trae', 'trae'])
    assert.notDeepEqual(recovered.calls[1].messages, recovered.calls[0].messages)
    assert.equal(recovered.end.kind, 'stop')
    assert.deepEqual(recovered.samples.map(row => row.ok), [false, true])
    assert.equal(recovered.samples[0].failure.code, 'OUTPUT_LIMIT')
  }
  for (const [body, settings] of [[spent + length, { maxTokens: 16_000 }], [spent + length, { maxMode: false }],
    [spent + length, { disabled: true }], [thought + length], [text + length], [spent + text + length], [spent + tool + length],
    [spent + 'event: done\ndata: {'], [spent + traeSse('error', null)]]) {
    const result = await run(body, settings)
    assert.equal(result.calls.length, 1, 'no checkpoint replay for unsafe or exhausted turns')
  }
  const twice = await run(spent + length, { second: thought + length })
  assert.equal(twice.calls.length, 2)
  assert.equal(twice.end.failure.code, 'STREAM_CUT')
  console.log('ok TRAE 1214: real bridge distinguishes error frames, missing done, length and zero events')
}

/**
 * #1426：非 solo_ 专用 function（code_review_summary 等）即使带 __dev 明细，
 * 也不能走 RAW 端点 —— RAW 不回缓存计数，glm-4.7 三账号 cacheRead 恒 0。
 * 通道选择与 model_name/config_source 请求体改写必须同源。
 */
async function verifyTraeRawChannelPrefix(TraeAdapter) {
  const { TRAE } = await import('../vendor/channel-pack/src/trae-product.ts')
  const { parseTraeBatchModelList } = await import('../vendor/channel-pack/src/trae.ts')
  const id = 'glm-4.7'
  const dev = { model_name: id + '__dev', max_tokens: 16_000 }
  const stop = traeSse('done', { finish_reason: 'stop' })
  const answer = traeSse('output', { response: 'answer' })
  const run = async (functionName) => {
    const models = parseTraeBatchModelList({ function_configs: [{ function: functionName, config_info_list: [{
      config_name: id, config_switch: true, usage: 'chat_completion',
      context_window_tokens: { dev: 200_000 },
      display_config: { display_name: id, is_custom_model: false, max_mode: false },
      ModelDetailList: [dev],
    }] }] })
    const calls = []
    const adapter = new TraeAdapter({
      credentialRef: 'FIXTURE', product: { ...TRAE, maxMode: false, maxModeModels: ['*'] },
      resolveCredential: async () => credential, refresh: async () => assert.fail('unexpected refresh'),
      fetchRemoteModels: async () => models,
      fetchImpl: async (url, init) => {
        calls.push({ path: new URL(url).pathname, headers: new Headers(init.headers), body: JSON.parse(init.body) })
        return new Response(answer + stop, { headers: { 'content-type': 'text/event-stream' } })
      },
    })
    await adapter.resolveModel('trae', id)
    const chunks = []
    for await (const chunk of adapter.stream({ ...options, model: id })) chunks.push(chunk)
    assert.equal(calls.length, 1)
    return calls[0]
  }
  // IDE 原生通道（chat_v3）+ __dev 明细 → RAW（既有行为，#1357/#1400）
  const ide = await run('chat_v3')
  assert.equal(ide.path, '/api/ide/v2/llm_raw_chat', 'IDE function keeps the RAW route')
  assert.equal(ide.body.model_name, dev.model_name)
  assert.equal(ide.body.config_source, 1)
  // SOLO 工具 function（#1426 的 code_review_summary，无 solo_ 前缀）即使带
  // __dev 明细也走 SOLO，且请求体不被 RAW 化 —— 这是 3.2.6 回归：旧判据
  // `rawModel ? channel` 把它推到零缓存的 RAW 端点。solo_* 对话通道与
  // chat_v3 等 IDE 原生通道保留 RAW（#1357/#1400 钉住的既有行为）。
  const summary = await run('code_review_summary')
  assert.equal(summary.path, '/api/agent/v3/llm_utils_chat', 'code_review_summary stays on the SOLO endpoint')
  assert.equal(summary.headers.has('x-ide-function'), false, 'no RAW headers on the SOLO path')
  assert.equal(summary.body.model_name, undefined, 'SOLO body must not carry the __dev raw model name')
  assert.equal(summary.body.config_source, undefined)
  assert.equal(summary.body.function, 'code_review_summary')
  console.log('ok  #1426: non-IDE SOLO functions (code_review_summary) stay on llm_utils_chat; RAW only for solo_*/IDE channels')
}

async function verifyTraeRawChat(TraeAdapter) {
  const { traeConversationId } = await import('../vendor/channel-pack/src/trae-adapter.ts')
  const { TRAE } = await import('../vendor/channel-pack/src/trae-product.ts')
  const { parseTraeBatchModelList } = await import('../vendor/channel-pack/src/trae.ts')
  const id = 'deepseek-v4.1-flash-1214'
  const dev = { model_name: id + '__dev', max_tokens: 16_000 }
  const max = { model_name: id + '__max', max_tokens: 64_000 }
  const stop = traeSse('done', { finish_reason: 'stop' })
  const reasoning = traeSse('output', { reasoning_content: 'thinking' })
  const answer = traeSse('output', { response: 'answer' })
  const run = async ({ details = [dev, max], maxMode = true, maxTokens, sessionId, stream = answer + stop } = {}) => {
    const models = parseTraeBatchModelList({ function_configs: [{ function: 'chat_v3', config_info_list: [{
      config_name: id, config_switch: true, usage: 'chat_completion',
      context_window_tokens: { dev: 200_000, max: 1_000_000 },
      display_config: { display_name: id, is_custom_model: false, max_mode: true },
      ModelDetailList: details,
    }] }] })
    const calls = []
    const adapter = new TraeAdapter({
      credentialRef: 'FIXTURE', product: { ...TRAE, maxMode, maxModeModels: ['*'] },
      resolveCredential: async () => credential, refresh: async () => assert.fail('unexpected refresh'),
      fetchRemoteModels: async () => models,
      fetchImpl: async (url, init) => {
        calls.push({ path: new URL(url).pathname, headers: new Headers(init.headers), body: JSON.parse(init.body) })
        return new Response(stream, { headers: { 'content-type': 'text/event-stream' } })
      },
    })
    const resolved = await adapter.resolveModel('trae', id)
    const chunks = []
    for await (const chunk of adapter.stream({ ...options, model: id, maxTokens, sessionId })) chunks.push(chunk)
    assert.equal(calls.length, 1, 'never replay a chat request to switch protocols')
    const { path, headers, body } = calls[0]
    assert.equal(body.config_name, id)
    assert.equal(body.max_tokens + body.prompt_max_tokens, body.context_window_size)
    assert.equal(body.context_window_size, maxMode ? 1_000_000 : 200_000)
    const expectedSessionId = sessionId ? traeConversationId(credential, sessionId) : undefined
    assert.equal(body.session_id, expectedSessionId)
    if (body.model_name) {
      assert.equal(path, '/api/ide/v2/llm_raw_chat')
      assert.equal(body.config_source, 1)
      assert.equal(body.conversation_id, expectedSessionId)
      assert.equal(body.function, 'chat_v3')
      assert.equal(headers.get('x-app-function'), body.function)
      assert.equal(headers.get('x-ide-function'), body.function)
      assert.equal(headers.get('x-ide-version'), TRAE.ideVersion)
      assert.equal(headers.get('x-ide-version-code'), TRAE.ideVersionCode)
      assert.equal(headers.get('x-device-brand'), TRAE.deviceBrand)
    } else {
      assert.equal(path, '/api/agent/v3/llm_utils_chat')
      assert.equal(body.config_source, undefined)
      assert.equal(body.conversation_id, undefined)
      assert.equal(headers.has('x-ide-function'), false)
    }
    return { body, chunks, resolved }
  }
  const previous = process.env.DSH_TRAE_MAX_COMPLETION_TOKENS
  try {
    delete process.env.DSH_TRAE_MAX_COMPLETION_TOKENS
    // Synthetic usage verifies decoding. The request body is the evidence for the budget.
    const usage = traeSse('token_usage', { prompt_tokens: 70_000, completion_tokens: 59_539, reasoning_tokens: 29_278 })
    const large = await run({ maxTokens: 131_072, stream: reasoning + answer + usage + stop })
    assert.equal(large.resolved.defaultMaxTokens, 64_000)
    assert.equal(large.body.model_name, max.model_name)
    assert.equal(large.body.max_tokens, 64_000)
    assert.equal(large.chunks.find(row => row.type === 'usage').usage.outputTokens, 59_539)
    assert.equal(large.chunks.find(row => row.type === 'text-delta').text, 'answer')
    assert.equal(large.chunks.at(-1).reason.kind, 'stop')
    const answerLimit = await run({ maxTokens: 131_072, stream: answer + traeSse('done', { finish_reason: 'length' }) })
    assert.equal(answerLimit.chunks.at(-1).reason.kind, 'max-tokens')
    assert.equal(answerLimit.chunks.at(-1).traeRequestBudget, answerLimit.body.max_tokens, '1214 length reports the capped wire budget')
    const answerEof = await run({ stream: answer })
    assert.equal(answerEof.chunks.at(-1).reason.kind, 'max-tokens')
    assert.equal(answerEof.chunks.at(-1).traeRequestBudget, undefined, 'an EOF cut never claims a known token budget')
    const pascal = [dev, max].map(d => ({ ModelName: ' ' + d.model_name + ' ', MaxTokens: String(d.max_tokens) }))
    const alternate = await run({ details: pascal, sessionId: 'fixture-chat' })
    assert.equal(alternate.body.model_name, max.model_name)
    assert.equal(alternate.body.max_tokens, 64_000)
    // #1400：DSH 的 session-<uuid> 必须派生成账号绑定的标准 UUID。
    assert.equal(alternate.body.session_id, traeConversationId(credential, 'fixture-chat'))
    assert.match(alternate.body.session_id, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    assert.notEqual(traeConversationId({ uid: 'other-fixture' }, 'fixture-chat'), alternate.body.session_id)
    assert.equal(traeConversationId(credential, 'fixture-chat'), alternate.body.conversation_id)
    const normal = await run({ details: [max, dev], maxMode: false, maxTokens: 64_000 })
    assert.equal(normal.body.model_name, dev.model_name)
    assert.equal(normal.body.max_tokens, 16_000)
    for (const opts of [{ details: [dev] }, { details: [max], maxMode: false }, { details: [] },
      { details: [null, { model_name: 42, max_tokens: 64_000 }], sessionId: 'fixture-old' }]) {
      const old = await run(opts)
      assert.equal(old.body.model_name, undefined)
      assert.ok(old.body.max_tokens <= 32_000)
    }
    assert.equal((await run({ maxTokens: 2048 })).body.max_tokens, 2048)
    for (const done of [stop, traeSse('done', {})]) {
      const only = await run({ maxTokens: 32_000, stream: reasoning + done })
      assert.equal(only.body.max_tokens, 32_000)
      assert.equal(only.chunks.at(-1).reason.failure.code, 'TRAE_REASONING_ONLY')
      assert.ok(!only.chunks.some(row => row.type === 'text-delta'))
    }
    process.env.DSH_TRAE_MAX_COMPLETION_TOKENS = '8192'
    assert.equal((await run({ maxTokens: 64_000 })).body.max_tokens, 8192)
    assert.equal((await run({ details: [] })).body.max_tokens, 8192)
  } finally {
    if (previous === undefined) delete process.env.DSH_TRAE_MAX_COMPLETION_TOKENS
    else process.env.DSH_TRAE_MAX_COMPLETION_TOKENS = previous
  }
  console.log('ok  #1357: TRAE raw chat matches the selected detail, output budget, session and terminal events')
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
