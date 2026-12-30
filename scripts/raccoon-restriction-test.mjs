import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createAccountHealth } from '../src/account-health.js'
import { createRaccoonAdapter } from '../src/accounts/providers/raccoon/adapter.js'
import { createOpenAiChatChannel } from '../src/accounts/core/openai-chat-channel.js'
import { classifyHttp, classifyInBand, isAccountRestricted } from '../src/accounts/providers/raccoon/product.js'

const model = 'restriction-fixture'
const payload = { code: 200109, message: '检测到异常调用或非官方客户端访问' }
const credential = { access_token: 'fixture-access', refresh_token: 'fixture-refresh' }
const collect = async iterable => { const chunks = []; for await (const chunk of iterable) chunks.push(chunk); return chunks }
const options = { model, messages: [{ role: 'user', content: 'hi' }] }
const sse = frames => new Response(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('') + 'data: [DONE]\n\n', {
  headers: { 'content-type': 'text/event-stream' },
})
const success = () => sse([{ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] }])
function httpFailure(body, status, headers) {
  return typeof body === 'string' ? new Response(body, { status, headers }) : Response.json(body, { status, headers })
}
const failures = [
  ['HTTP 200', () => Response.json(payload)],
  ['HTTP 401', () => Response.json(payload, { status: 401 })],
  ['HTTP 403 nested', () => Response.json({ error: { data: { code: '200109' } } }, { status: 403 })],
  ['HTTP 429 nested', () => Response.json({ error: { code: '200109' } }, { status: 429 })],
  ['SSE error', () => sse([{ error: payload }])],
  ['SSE top-level', () => sse([payload])],
  ['SSE nested', () => sse([{ error: { message: JSON.stringify({ error: { code: '200109' } }) } }])],
  ['SSE partial', () => sse([{ choices: [{ delta: { content: 'partial' } }] }, { error: payload }])],
]

function restricted(error, label) {
  assert.equal(error.code, 'ACCOUNT_RESTRICTED', label)
  assert.match(error.message, /账号暂时受限.*等待/, label)
  assert.equal(error.retryAfterMs, undefined, label)
  assert.equal(error.failure?.providerRetryAfterMs, undefined, label)
  return true
}

export async function verifyRaccoonRestriction() {
  for (const value of [payload, { error: { data: payload } }, { code: 401, message: JSON.stringify(payload) }]) {
    assert.equal(isAccountRestricted(value), true)
    assert.equal(classifyHttp(401, JSON.stringify(value)), 'account-restricted')
    assert.equal(classifyInBand(JSON.stringify(value)), 'account-restricted')
  }
  for (const value of [{ code: 401 }, { code: 429 }, { code: 2001090 }, { message: 'reference 200109' }, { choices: [{ delta: { content: JSON.stringify(payload) } }] }]) {
    assert.equal(isAccountRestricted(value), false)
  }
  const cyclic = {}; cyclic.error = cyclic
  assert.equal(isAccountRestricted(cyclic), false)

  for (const [label, response] of failures) {
    const sent = [], selected = [], marked = [], writes = []
    const samples = []
    const health = createAccountHealth({ emit: sample => samples.push(sample) })
    const adapter = createRaccoonAdapter({
      fetch: async url => { sent.push(String(url)); return response() },
      credentials: { resolve: async () => ({ value: JSON.stringify(credential) }), set: async (...args) => writes.push(args) },
      credentialRef: value => value,
      accountPool: {
        getAvailableAccount: async () => { selected.push('a'); return { entry: { id: 'a' }, credential } },
        updateModelRateLimit: async (...args) => marked.push(args),
      },
    })
    const attempt = health.begin('channel', 'raccoon', 'a', model)
    await assert.rejects(collect(adapter.stream(options)), error => {
      attempt.finish(error)
      return restricted(error, `native ${label}`)
    })
    assert.equal(samples.length, 1, label)
    assert.equal(samples[0].kind, 'restricted', label)
    assert.equal(samples[0].cooldownUntil, 0, label)
    assert.equal(samples[0].enforced, false, label)
    assert.equal(sent.length, 1, label)
    assert.equal(selected.length, 1, label)
    assert.deepEqual(marked, [], label)
    assert.deepEqual(writes, [], label)
  }

  for (const status of [401, 403, 429]) {
    let calls = 0, writes = 0
    const adapter = createRaccoonAdapter({
      credentialRef: value => value,
      credentials: { resolve: async () => ({ value: JSON.stringify(credential) }), set: async () => { writes++ } },
      fetch: async url => {
        calls++
        if (url.endsWith('/refresh')) return Response.json({ data: credential })
        return status !== 429 && calls > 1 ? success() : Response.json({ code: status, message: 'ordinary failure' }, { status })
      },
    })
    if (status === 429) {
      await assert.rejects(collect(adapter.stream(options)), { code: 'RATE_LIMIT' })
      assert.equal(calls, 1)
      assert.equal(writes, 0)
    } else {
      await collect(adapter.stream(options))
      assert.equal(calls, 3)
      assert.equal(writes, 1)
    }
  }

  for (const method of ['refresh', 'balance']) {
    let sent = 0, writes = 0
    const adapter = createRaccoonAdapter({
      credentialRef: value => value,
      credentials: { resolve: async () => ({ value: JSON.stringify(credential) }), set: async () => { writes++ } },
      fetch: async () => { sent++; return Response.json(payload, { status: 401 }) },
    })
    await assert.rejects(adapter[method]({}), error => restricted(error, `native ${method}`))
    assert.equal(sent, 1)
    assert.equal(writes, 0)
  }
  {
    const sent = []
    const adapter = createRaccoonAdapter({
      credentialRef: value => value,
      credentials: { resolve: async () => ({ value: JSON.stringify(credential) }), set: async () => assert.fail('restricted refresh wrote a credential') },
      fetch: async url => { sent.push(url); return Response.json(url.endsWith('/refresh') ? payload : { code: 401 }, { status: 401 }) },
    })
    await assert.rejects(collect(adapter.stream(options)), error => restricted(error, 'native auth then restricted refresh'))
    assert.equal(sent.length, 2)
  }

  const ordinary = createOpenAiChatChannel({
    provider: 'fixture', chatUrl: 'https://fixture.invalid/chat', defaultCredentialRef: 'fixture', headers: () => ({}),
    classifyHttp: () => 'server', classifyInBand: () => 'server', errorCode: () => 'SERVER', shouldRotate: () => false,
    deps: { credentials: { resolve: async () => ({ value: '{}' }) }, credentialRef: value => value, fetch: async () => sse([{ error: payload }]) },
  })
  await assert.rejects(collect(ordinary.stream(options)), { code: 'SERVER' })

  const { RaccoonAdapter } = await import('../vendor/channel-pack/src/raccoon-adapter.ts')
  const { observeStream } = await import('../vendor/channel-pack/src/account-health.ts')
  for (const [label, response] of failures) {
    const sent = [], selected = [], marked = [], refreshed = []
    const samples = []
    const health = createAccountHealth({ emit: sample => samples.push(sample) })
    const adapter = new RaccoonAdapter({
      credentialRef: 'FIXTURE', resolveCredential: async () => credential,
      refresh: async (...args) => { refreshed.push(args); return credential },
      accountPool: { findAccountIdByCredential: async () => 'a', updateModelRateLimit: async (...args) => marked.push(args) },
      nextAccount: async (...args) => { selected.push(args); return { accountId: 'b', credential } },
      fetchImpl: async url => { sent.push(String(url)); return response() },
    })
    const stream = observeStream(health, 'raccoon', model, undefined, () => adapter.stream(options))
    await assert.rejects(collect(stream), error => restricted(error, `pack ${label}`))
    assert.equal(samples.length, 1, label)
    assert.equal(samples[0].kind, 'restricted', label)
    assert.equal(samples[0].cooldownUntil, 0, label)
    assert.equal(samples[0].enforced, false, label)
    assert.equal(sent.length, 1, label)
    assert.deepEqual(selected, [], label)
    assert.deepEqual(marked, [], label)
    assert.deepEqual(refreshed, [], label)
  }
  for (const status of [401, 403, 429]) {
    let sent = 0, refreshed = 0, rotated = 0
    const adapter = new RaccoonAdapter({
      credentialRef: 'FIXTURE', resolveCredential: async () => credential,
      refresh: async () => { refreshed++; return credential },
      nextAccount: async () => { rotated++; return undefined },
      fetchImpl: async () => ++sent === 1 ? Response.json({ code: status, message: 'ordinary failure' }, { status }) : success(),
    })
    if (status === 429) {
      await assert.rejects(collect(adapter.stream(options)), { code: 'RATE_LIMIT' })
      assert.equal(sent, 1)
      assert.equal(refreshed, 0)
      assert.equal(rotated, 1)
    } else {
      await collect(adapter.stream(options))
      assert.equal(sent, 2)
      assert.equal(refreshed, 1)
      assert.equal(rotated, 0)
    }
  }
  const { consumeOpenAiSse } = await import('../vendor/channel-pack/src/openai-compat.ts')
  await assert.rejects(collect(consumeOpenAiSse(sse([{ error: payload }]), {}, {
    label: 'ordinary', firstTokenTimeoutMs: 1000, chunkTimeoutMs: 1000,
  })), { code: 'SERVER' })
  const { LoomyAdapter } = await import('../vendor/channel-pack/src/loomy-adapter.ts')
  const loomy = new LoomyAdapter({
    credentialRef: 'FIXTURE', resolveCredential: async () => credential,
    refresh: async () => assert.fail('ordinary SSE unexpectedly refreshed'), fetchImpl: async () => sse([{ error: payload }]),
  })
  await assert.rejects(collect(loomy.stream(options)), { code: 'SERVER' })
  const { refreshRaccoonCredential } = await import('../vendor/channel-pack/src/raccoon-oauth.ts')
  const { RACCOON } = await import('../vendor/channel-pack/src/raccoon-product.ts')
  for (const status of [200, 401]) {
    let sent = 0
    await assert.rejects(refreshRaccoonCredential(RACCOON, credential, async () => { sent++; return Response.json(payload, { status }) }), error => restricted(error, 'pack refresh'))
    assert.equal(sent, 1)
  }
  console.log('ok  #1037 Raccoon: native/pack HTTP 200/401/403/429 and SSE nested errors stop without refresh, rotation or invented recovery time; ordinary auth/rate and default consumers unchanged')

  // #2768 (magpie raccoon 0.1.37) + S-R2-3: only normalize known object schemas and annotations.
  const schemaBoundaries = [
    ['typed_empty', { type: 'object' }, { type: 'object', properties: {} }],
    ['additional_only', { additionalProperties: false }],
    ['typed_additional', { type: 'object', additionalProperties: false }, { type: 'object', additionalProperties: false, properties: {} }],
    ['required_only', { required: ['q'] }, { type: 'object', required: ['q'], properties: {} }],
    ['annotations', { title: 'Tool', $comment: 'no args', default: {}, examples: [{}], readOnly: true, writeOnly: false, deprecated: false },
      { type: 'object', title: 'Tool', $comment: 'no args', default: {}, examples: [{}], readOnly: true, writeOnly: false, deprecated: false, properties: {} }],
    ['string_constraints', { minLength: 1, pattern: '^x' }],
    ['number_constraints', { minimum: 1 }],
    ['array_constraints', { contains: { type: 'number' }, minItems: 1 }],
    ['dynamic_ref', { $dynamicRef: '#Arg' }],
    ['unknown_keyword', { futureConstraint: true }],
    ['typed_with_constraint', { type: 'object', minProperties: 1 }],
    ['typed_scalar', { type: 'string' }],
    ['typed_union', { type: ['object', 'null'] }],
    ['boolean_schema', false],
  ]
  const toolFixtures = [
    Object.freeze({ name: 'list_agents', description: 'no args', parameters: Object.freeze({}) }),
    Object.freeze({ name: 'with_desc', description: 'desc only', parameters: Object.freeze({ description: 'empty object' }) }),
    Object.freeze({ name: 'typed', description: 'already typed', parameters: Object.freeze({ type: 'object', properties: { q: { type: 'string' } } }) }),
    Object.freeze({ name: 'omitted', description: 'no parameters key' }),
    Object.freeze({ name: 'nested_untyped', description: 'nested untouched', parameters: Object.freeze({ properties: { nested: { anyOf: [{}, {}] } } }) }),
    Object.freeze({ name: 'ref_schema', description: 'ref untouched', parameters: Object.freeze({ $ref: '#/$defs/Arg', $defs: { Arg: { type: 'string' } } }) }),
    Object.freeze({ name: 'one_of', description: 'oneOf untouched', parameters: Object.freeze({ oneOf: [{ type: 'string' }] }) }),
    Object.freeze({ name: 'any_of', description: 'anyOf untouched', parameters: Object.freeze({ anyOf: [{ type: 'string' }] }) }),
    Object.freeze({ name: 'all_of', description: 'allOf untouched', parameters: Object.freeze({ allOf: [{ type: 'string' }] }) }),
    ...schemaBoundaries.map(([name, parameters]) => Object.freeze({ name, description: 'schema boundary', parameters: Object.freeze(parameters) })),
  ]
  const toolFixturesBefore = JSON.stringify(toolFixtures)
  for (const [label, run] of [
    ['native', async capture => {
      const adapter = createRaccoonAdapter({
        credentialRef: value => value,
        credentials: { resolve: async () => ({ value: JSON.stringify(credential) }), set: async () => {} },
        fetch: async (_url, init) => { capture(JSON.parse(init.body)); return success() },
      })
      await collect(adapter.stream({ ...options, tools: toolFixtures }))
    }],
    ['pack', async capture => {
      const adapter = new RaccoonAdapter({
        credentialRef: 'FIXTURE', resolveCredential: async () => credential,
        refresh: async () => assert.fail('unexpected refresh'),
        fetchImpl: async (_url, init) => { capture(JSON.parse(init.body)); return success() },
      })
      await collect(adapter.stream({ ...options, tools: toolFixtures }))
    }],
  ]) {
    let sentBody
    await run(body => { sentBody = body })
    assert.deepEqual(sentBody.tools[0].function.parameters, { type: 'object', properties: {} }, `${label} list_agents`)
    assert.deepEqual(sentBody.tools[1].function.parameters, { type: 'object', description: 'empty object', properties: {} }, `${label} with_desc`)
    assert.deepEqual(sentBody.tools[2].function.parameters, { type: 'object', properties: { q: { type: 'string' } } }, `${label} typed`)
    if (label === 'native') {
      // Shared wire.js toChatTools defaults omitted parameters to an empty object schema.
      assert.deepEqual(sentBody.tools[3].function.parameters, { type: 'object', properties: {} }, `${label} omitted`)
    } else {
      assert.equal('parameters' in sentBody.tools[3].function, false, `${label} omitted`)
    }
    assert.deepEqual(sentBody.tools[4].function.parameters, { type: 'object', properties: { nested: { anyOf: [{}, {}] } } }, `${label} nested untouched`)
    assert.deepEqual(sentBody.tools[5].function.parameters, { $ref: '#/$defs/Arg', $defs: { Arg: { type: 'string' } } }, `${label} ref untouched`)
    assert.deepEqual(sentBody.tools[6].function.parameters, { oneOf: [{ type: 'string' }] }, `${label} oneOf untouched`)
    assert.deepEqual(sentBody.tools[7].function.parameters, { anyOf: [{ type: 'string' }] }, `${label} anyOf untouched`)
    assert.deepEqual(sentBody.tools[8].function.parameters, { allOf: [{ type: 'string' }] }, `${label} allOf untouched`)
    for (const [name, parameters, expected = parameters] of schemaBoundaries) {
      const sentTool = sentBody.tools.find(tool => tool.function.name === name)
      assert.deepEqual(sentTool?.function.parameters, expected, `${label} ${name}`)
    }
    assert.equal(JSON.stringify(toolFixtures), toolFixturesBefore, `${label} caller tools unchanged`)
  }
  console.log('ok  S-R2-3 / #2768 Raccoon: native/pack preserve unknown and non-object constraints; safe object schemas are completed without mutation')

  // #2931 (magpie raccoon 0.1.46) + S2: structured codes + explicit credit/balance text only; native/pack agree.
  const creditShortCases = [
    ['top-level number', 400, { code: 1000007, message: '积分余额不足，请充值后重试' }, true],
    ['nested string', 400, { error: { code: '1000007', message: '积分余额不足' } }, true],
    ['mixed top-level message and nested bad request', 400, { code: 400, message: '积分余额不足', error: { message: 'bad request' } }, true],
    ['plain text credits short', 400, '[1000007] 积分余额不足', true],
    ['plain vendor template', 400, '积分余额不足，请充值后重试', true],
    ['plain personal balance', 400, '您的积分不足', false],
    ['english points', 400, 'insufficient points', false],
    ['english balance', 400, { error: { msg: 'Insufficient balance.' } }, false],
    ['http 402 credit short', 402, { code: '1000007' }, true],
    ['http 422 business 402', 422, { code: 402 }, false],
    ['http 402 empty', 402, {}, false],
    ['http 400 code 402', 400, { code: 402 }, false],
    ['http 400 nested string 402', 400, { error: { code: '402' } }, false],
  ]
  for (const [label, status, body, expectFreeNote] of creditShortCases) {
    let packRefreshes = 0, packRotations = 0, packSent = 0
    const packAdapter = new RaccoonAdapter({
      credentialRef: 'FIXTURE', resolveCredential: async () => credential,
      refresh: async () => { packRefreshes++; return credential },
      accountPool: { findAccountIdByCredential: async () => 'a', updateModelRateLimit: async () => {} },
      nextAccount: async () => { packRotations++; return ++packSent === 1 ? { accountId: 'b', credential } : undefined },
      fetchImpl: async () => httpFailure(body, status),
    })
    await assert.rejects(collect(packAdapter.stream(options)), error => {
      assert.equal(error.code, 'QUOTA_EXCEEDED', `pack ${label}`)
      if (expectFreeNote) assert.match(error.message, /免费/, `pack ${label} note`)
      return true
    })
    assert.equal(packRefreshes, 0, `pack ${label} no refresh`)
    assert.equal(packRotations, 2, `pack ${label} rotates then stops`)

    const nativeAdapter = createRaccoonAdapter({
      credentialRef: value => value,
      credentials: { resolve: async () => ({ value: JSON.stringify(credential) }), set: async () => {} },
      fetch: async () => httpFailure(body, status),
    })
    await assert.rejects(collect(nativeAdapter.stream(options)), { code: 'QUOTA_EXCEEDED' })
  }
  const ordinaryTexts = [
    '不是余额不足，请检查请求参数',
    '无效参数：余额不足提醒阈值必须为正整数',
    '余额不足提醒阈值必须为正整数',
    '积分余额不足，请检查请求参数',
    '非余额不足', '并非您的积分不足', '未提示积分余额不足', '无余额不足提醒',
    'not insufficient balance', 'invalid param: insufficient points',
  ]
  for (const ordinaryBody of [
    ...ordinaryTexts.flatMap(message => [message, { code: 400, message }, { error: { msg: message } }]),
    { code: [1000007], message: 'invalid input' },
    { error: { code: ['1000007'], message: 'invalid input' } },
    { error: { code: { value: 1000007 }, message: 'invalid input' } },
    { code: [402], message: 'invalid input' },
    { code: 400, message: 'invalid parameters' },
    { code: 400, message: 'invalid array index [1000007]' },
    { code: 10000070, message: 'other error' },
    { error: { code: 400, message: 'reference 1000007 in docs' } },
    'invalid array index [1000007]',
  ]) {
    const respond = () => httpFailure(ordinaryBody, 400)
    const marked = []
    const adapter = new RaccoonAdapter({
      credentialRef: 'FIXTURE', resolveCredential: async () => credential,
      refresh: async () => assert.fail('unexpected refresh'),
      fetchImpl: async () => respond(),
      accountPool: { findAccountIdByCredential: async () => 'a', updateModelRateLimit: async (...args) => marked.push(args) },
      nextAccount: async () => assert.fail('ordinary 400 unexpectedly rotated'),
    })
    await assert.rejects(collect(adapter.stream(options)), { code: 'INVALID_REQUEST' }, JSON.stringify(ordinaryBody))
    assert.deepEqual(marked, [], 'ordinary 400 must leave model cooldown unchanged')
    const native = createRaccoonAdapter({
      credentialRef: value => value,
      credentials: { resolve: async () => ({ value: JSON.stringify(credential) }), set: async () => {} },
      fetch: async () => respond(),
    })
    await assert.rejects(collect(native.stream(options)), { code: 'INVALID_REQUEST' }, JSON.stringify(ordinaryBody))
  }
  console.log('ok  S-R2-1 / #2931 Raccoon: native/pack keep ordinary 400 and classify exact quota codes and messages')

  for (const status of [429, 500, 502, 503]) {
    for (const body of ['积分余额不足', { code: 1000007 }, { error: { code: '1000007' } }, { code: 402 }]) {
      const code = status === 429 ? 'RATE_LIMIT' : 'SERVER'
      const label = `HTTP ${status}, ${JSON.stringify(body)}`
      const respond = () => httpFailure(body, status, { 'Retry-After': '2' })
      const native = createRaccoonAdapter({
        credentialRef: value => value,
        credentials: { resolve: async () => ({ value: JSON.stringify(credential) }) },
        fetch: async () => respond(),
        accountPool: {
          getAvailableAccount: async () => ({ entry: { id: 'a' }, credential }),
          updateModelRateLimit: async () => assert.fail('native unexpected daily cooldown: ' + label),
        },
      })
      await assert.rejects(collect(native.stream(options)), { code, status }, label)

      const marked = []
      const pack = new RaccoonAdapter({
        credentialRef: 'FIXTURE', resolveCredential: async () => credential,
        refresh: async () => assert.fail('unexpected refresh: ' + label),
        fetchImpl: async () => respond(),
        accountPool: { findAccountIdByCredential: async () => 'a', updateModelRateLimit: async (...args) => marked.push(args) },
      })
      const started = Date.now()
      await assert.rejects(collect(pack.stream(options)), error => {
        assert.equal(error.code, code, label)
        assert.equal(error.status, status, label)
        assert.equal(error.failure?.providerRetryAfterMs, status === 429 ? 2000 : undefined, label)
        assert.doesNotMatch(error.message, /免费/, label)
        return true
      })
      if (status === 429) {
        assert.equal(marked.length, 1, label)
        const [accountId, modelId, until] = marked[0]
        assert.deepEqual([accountId, modelId], ['a', model], label)
        assert.ok(until >= started + 2000 && until <= Date.now() + 2000, label)
      } else {
        assert.deepEqual(marked, [], label)
      }
    }
  }
  for (const body of ['积分余额不足', { code: 1000007 }]) {
    assert.equal(classifyHttp(422, typeof body === 'string' ? body : JSON.stringify(body)), 'client')
    const pack = new RaccoonAdapter({
      credentialRef: 'FIXTURE', resolveCredential: async () => credential,
      refresh: async () => assert.fail('unexpected refresh'), fetchImpl: async () => httpFailure(body, 422),
    })
    await assert.rejects(collect(pack.stream(options)), { code: 'HTTP_422', status: 422 })
  }
  console.log('ok  S-R2-2 Raccoon: 429 uses the Retry-After cooldown, 5xx never sets daily limits, and 422 preserves the business 402 rule')

  // Normal assistant output containing 1000007 must pass through.
  {
    const adapter = new RaccoonAdapter({
      credentialRef: 'FIXTURE', resolveCredential: async () => credential,
      refresh: async () => assert.fail('unexpected refresh'),
      fetchImpl: async () => sse([{ choices: [{ delta: { content: 'error [1000007]' }, finish_reason: 'stop' }] }]),
    })
    const chunks = await collect(adapter.stream(options))
    assert.ok(chunks.some(c => c.type === 'text-delta' && c.text.includes('1000007')))
  }

  // #2917/#2919 (magpie raccoon 0.1.44) + S1/S-R2-4: log fixed text once per status until valid HTTP 200.
  const { RaccoonAuth } = await import('../vendor/channel-pack/src/raccoon-auth.ts')
  {
    const warnings = []
    let response
    const auth = new RaccoonAuth({
      provide() {},
      logger: { warn: message => warnings.push(message) },
      credentials: { resolve: async () => ({ value: JSON.stringify(credential) }), set: async () => {}, unset: async () => {} },
    }, { fetcher: async () => response })
    const firstRefusal = Response.json({
      error: { code: 200114, message: 'access_token=FAKEVALUE opaque-token-xyz logid=1 Bearer FAKEBEARER' },
    }, { status: 403 })
    const refusal = (status, logid) => Response.json({ code: '200114', message: 'access_token=OTHER logid=' + logid }, { status })
    const empty = (status = 200) => Response.json({ code: 0, data: { categories: [] } }, { status })
    const nonEmpty = Response.json({
      code: 0,
      data: { categories: [{ type: 'chat', models: [{ name: 'sn-sensenova-6-8-flash', visible: true, tags: ['vision'], params: { context_window: 256000, max_tokens: 63999 } }] }] },
    })
    for (const [label, next, count, models = 0] of [
      ['initial 403', firstRefusal, 1],
      ['initial inline 200', refusal(200, 2), 2],
      ['403 with another logid', refusal(403, 3), 2],
      ['200 with another logid', refusal(200, 4), 2],
      ['ordinary 500', Response.json({ code: 123, message: 'server error' }, { status: 500 }), 2],
      ['ordinary 502', new Response('edge error', { status: 502 }), 2],
      ['nonzero code 200', Response.json({ code: 123 }), 2],
      ['invalid refusal code', Response.json({ code: [200114] }), 2],
      ['invalid catalog envelope', Response.json({ code: 0, data: { categories: null } }), 2],
      ['non-JSON 200', new Response('broken JSON'), 2],
      ['non-200 success', empty(201), 2],
      ['403 still deduped', refusal(403, 5), 2],
      ['200 still deduped', refusal(200, 6), 2],
      ['empty 200 recovers', empty(), 2],
      ['403 after empty recovery', refusal(403, 7), 3],
      ['200 after empty recovery', refusal(200, 8), 4],
      ['non-empty 200 recovers', nonEmpty, 4, 1],
      ['403 after non-empty recovery', refusal(403, 9), 5],
      ['200 after non-empty recovery', refusal(200, 10), 6],
    ]) {
      response = next
      assert.equal((await auth.fetchModels()).length, models, label)
      assert.equal(warnings.length, count, label)
    }
    assert.equal(firstRefusal.bodyUsed, true, '403 catalog body consumed')
    assert.deepEqual(warnings, [403, 200, 403, 200, 403, 200].map(status =>
      `[raccoon] 模型目录被拒绝（HTTP ${status} [200114] 当前请求无权访问模型服务）；沿用旧数据或内置清单`),
    'catalog warnings only contain fixed text and status/code')
  }
  console.log('ok  S1 / S-R2-4 / #2917/#2919 Raccoon: 403/200/403/200 warn counts 1,2,2,2; only valid 200 catalogs reset; zero free-text warnings')
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const result = spawnSync(process.execPath, [fileURLToPath(new URL('./channel-pack-test.mjs', import.meta.url)), '--source', '--raccoon-only'], { stdio: 'inherit', windowsHide: true, timeout: 60000 })
  if (result.error) throw result.error
  process.exitCode = result.status ?? 1
}
