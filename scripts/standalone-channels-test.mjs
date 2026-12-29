import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { openSeal } from '../src/vault.js'
import { signSealedRequest, lane } from '../src/eac.js'
import { createStandaloneEac } from '../packages/standalone/eac.mjs'
import { createCredentials } from '../packages/standalone/channels/credentials.mjs'
import { attachments } from '../packages/standalone/channels/images.mjs'
// This suite exercises the legacy llm_utils_chat route; the agent-v3 task
// transport defaults to off and is covered by trae-agent-v3-test.mjs.
process.env.DSH_TRAE_AGENT_V3 = '0'
process.env.DSH_TRAE_AGENT_V5 = '0'

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-channels-'))
const dataDir = path.join(scratch, 'app')
const dshHome = path.join(scratch, 'dsh')
const otherDir = path.join(scratch, 'other')
const warnings = []
const requests = []
let traeDelay
let loomyFailure
let service, other
let checks = 0, failures = 0
let hold
let cancelled = false
let loginReady = true
let miniScenario = 'cancel', miniPolls = 0
let legacyEacWorker = false
const eacBindings = new Map()
const bindingHeaders = { 'x-ofm-login-binding': 's256' }
const matchesVerifier = (link, verifier) => typeof verifier === 'string'
  && eacBindings.get(link) === createHash('sha256').update(verifier).digest('base64url')
const check = async (name, body) => {
  checks++
  try { await body(); console.log(`ok   ${name}`) }
  catch (error) { failures++; console.error(`FAIL ${name}: ${error.stack}`) }
}
const json = (res, body, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)) }
const frames = (text, tool = false, toolName = 'lookup') => {
  const parts = [{ choices: [{ delta: { content: text } }] }]
  if (tool) {
    parts.push({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_fixture', type: 'function', function: { name: toolName, arguments: '{"q":' } }] } }] })
    parts.push({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"fixture"}' } }] } }] })
  }
  parts.push({ choices: [{ delta: {}, finish_reason: tool ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 } })
  return parts.map(part => `data: ${JSON.stringify(part)}\n\n`).join('') + 'data: [DONE]\n\n'
}
const token = domain => ({
  access_token: `fixture-${domain}`, refresh_token: 'fixture-refresh', domain,
  expires_at: String(Date.now() + 86400000), refresh_expires_at: String(Date.now() + 7 * 86400000),
  user_id: 'fixture-user', nickname: '替身账号', account_type: 'personal',
})
const upstream = http.createServer(async (req, res) => {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const url = new URL(req.url, 'http://localhost')
  const { pathname } = url
  const link = url.searchParams.get('link')
  const raw = Buffer.concat(chunks).toString()
  const body = raw ? req.headers['content-type']?.includes('application/x-www-form-urlencoded')
    ? Object.fromEntries(new URLSearchParams(raw)) : JSON.parse(raw) : {}
  requests.push({ pathname, link, body, headers: req.headers })
  if (traeDelay && pathname.endsWith('/batch_get_detail_param')) {
    json(res, { function_configs: [{ function: 'solo_agent',
      config_info_list: ['seconds', 'date', 'invalid'].map(label => ({ config_name: 'fixture-delay-' + label, config_switch: true })),
    }] })
    return
  }
  if (traeDelay && /\/llm_(?:utils|raw)_chat$/.test(pathname)) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Retry-After': traeDelay })
    res.end('event: error\ndata: {"code":4011,"message":"slow down"}\n\n')
    return
  }
  const signed = typeof req.headers['x-ofm-signature'] === 'string'
  if (signed) {
    const expected = signSealedRequest(openSeal().signingSecret, { method: req.method, path: pathname.replace(/^\/remote/, ''), body: raw }, Number(req.headers['x-ofm-timestamp']))
    if (expected['x-ofm-signature'] !== req.headers['x-ofm-signature']) { json(res, { error: 'bad-signature' }, 401); return }
  }
  if (pathname.endsWith('/auth/status')) {
    json(res, { configured: true, required: true, authorized: req.headers['x-ofm-user'] === 'fixture-eac-user', starred: true, login: 'fixture-github', repo: 'Ebony-Vinyl/dsh-our-free-model' })
  } else if (pathname.endsWith('/auth/github/start')) {
    if (legacyEacWorker) return json(res, { error: 'bad link code' }, 400)
    const challenge = req.headers['x-ofm-login-challenge']
    if (!/^s256\.[A-Za-z0-9_-]{32}$/.test(link ?? '') || !/^[A-Za-z0-9_-]{43}$/.test(challenge ?? '')) {
      return json(res, { error: 'invalid bound registration' }, 400)
    }
    eacBindings.set(link, challenge)
    res.writeHead(302, { location: 'https://github.com/login/oauth/authorize', ...bindingHeaders }); res.end()
  } else if (pathname.endsWith('/auth/poll')) {
    if (!matchesVerifier(link, req.headers['x-ofm-login-verifier'])) return json(res, { error: 'login verifier required' }, 403)
    res.setHeader('x-ofm-login-binding', bindingHeaders['x-ofm-login-binding'])
    json(res, { status: 'ok', token: 'fixture-eac-user', login: 'fixture-github', avatar: '', ackRequired: true })
  } else if (pathname.endsWith('/auth/ack')) {
    if (req.headers['x-ofm-user'] !== 'fixture-eac-user' || !matchesVerifier(link, req.headers['x-ofm-login-verifier'])) {
      return json(res, { error: 'invalid delivery confirmation' }, 401)
    }
    eacBindings.delete(link)
    json(res, { ok: true })
  } else if (pathname.endsWith('/auth/logout')) {
    json(res, { ok: true })
  } else if (pathname.endsWith('/pool')) {
    json(res, { ok: true, inflight: 3, pool: 100, active24h: 5, poolSource: 'configured' })
  } else if (pathname.endsWith('/oauth2/device/code')) {
    miniPolls = 0
    json(res, { user_code: 'fixture-mini', verification_url: fixture + '/mini', expired_in: Date.now() + 60_000, interval: 100 })
  } else if (pathname.endsWith('/oauth2/token')) {
    miniPolls++
    if (miniScenario === 'cancel') json(res, { error: 'authorization_pending' }, 400)
    else if (miniScenario === 'denied') json(res, { error: 'access_denied', error_description: 'private fixture detail' }, 400)
    else if (miniPolls === 1) { res.writeHead(400); res.end('temporary upstream failure') }
    else json(res, { access_token: 'fixture-mini-access', refresh_token: 'fixture-mini-refresh', expires_in: 3600 })
  } else if (pathname.endsWith('/checkin_credits/status')) {
    if (req.headers.authorization?.endsWith('fixture-trae-a')) json(res, { code: '1001' }, 403)
    else json(res, { enable: true, checked_in: requests.some(row => row.pathname.endsWith('/checkin_credits/claim')
      && row.headers.authorization === req.headers.authorization), credits: 17 })
  } else if (pathname.endsWith('/checkin_credits/claim')) {
    json(res, { code: 0, message: 'success' })
  } else if (pathname.endsWith('/user_management/authorize/device')) {
    json(res, { device_code: 'fixture-device', user_code: 'FIXTURE', verification_uri: `${fixture}/login`, verification_uri_complete: `${fixture}/login?code=FIXTURE`, expires_in: 300, interval: 1 })
  } else if (pathname.endsWith('/user_management/authenticate')) {
    assert.equal(body.device_code, 'fixture-device')
    assert.equal(body.grant_type, 'urn:ietf:params:oauth:grant-type:device_code')
    if (!loginReady) { json(res, { error: 'authorization_pending' }, 400); return }
    json(res, { access_token: 'fixture-workos', refresh_token: 'fixture-workos-refresh' })
  } else if (pathname.endsWith('/api/v1/auth/register')) {
    assert.equal(body.accessToken, 'fixture-workos')
    assert.equal(body.refreshToken, 'fixture-workos-refresh')
    json(res, { success: true, data: { accessToken: 'fixture-new', refreshToken: 'fixture-refresh', expiresAt: new Date(Date.now() + 86400000).toISOString(), userInfo: { clineUserId: 'fixture-user', email: 'fixture@example.invalid' } } })
  } else if (pathname.endsWith('/recommended-models')) {
    json(res, { free: [{ id: 'cline-free/mimo-v2.6-flash', name: '本机 Cline 模型' }], recommended: [], clinePass: [] })
  } else if (pathname.endsWith('/api.json')) {
    json(res, {})
  } else if (pathname.endsWith('/points/records')) {
    json(res, { code: '000000', data: { balance: 500, dailyBalance: 0, availableBalance: 500 } })
  } else if (pathname === '/kilo/models') {
    json(res, { data: [
      { id: 'loomy/fixture-free', isFree: true },
      { id: 'loomy/fixture:free', isFree: true },
      { id: 'cohere/north-mini-code:free', isFree: true },
    ] })
  } else if (pathname.endsWith('/models')) {
    if (signed) json(res, { data: [{ id: 'fixture-eac-model' }] })
    else if (req.headers['x-ofm-fixture-host'] === 'api.cline.bot') json(res, { data: [{ id: 'cline-free/mimo-v2.6-flash' }] })
    else if (req.headers['x-ofm-fixture-host'] === 'loomyad.xunfei.cn') {
      assert.equal(req.headers.token, 'fixture-loomy')
      json(res, { data: [{ id: 'fixture-free', name: '本机 Loomy 模型', type: 'chat', context_length: 128000, capabilities: { input_modalities: ['text', 'image'], reasoning: true }, reasoning_efforts: ['low', 'high'], default_reasoning_effort: 'high' }] })
    } else json(res, { data: [] })
  } else if (pathname.endsWith('/chat/completions')) {
    if (req.headers['x-ofm-fixture-host'] === 'api.cline.bot') {
      assert.match(req.headers.authorization ?? '', /^Bearer workos:fixture-/)
      assert.equal(body.model, 'cline-free/mimo-v2.6-flash')
    }
    if (req.headers['x-ofm-fixture-host'] === 'loomyad.xunfei.cn') {
      assert.equal(req.headers.authorization, 'Bearer fixture-loomy')
      assert.equal(req.headers.token, 'fixture-loomy')
      assert.equal(body.model, 'fixture-free')
      if (loomyFailure === 'reject') return json(res, { error: { message: 'private-rejection' } }, 422)
      if (loomyFailure === 'context') return json(res, { error: { message: '内容过长 private-context' } }, 413)
      if (loomyFailure === 'invalid-status') return json(res, { error: { message: 'private-status' } }, 700)
      if (loomyFailure === 'empty' || loomyFailure === 'partial') {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        if (loomyFailure === 'partial') {
          res.write('data: {"choices":[{"delta":{"content":"first"}}]}\n\n')
          return res.end('data: {"error":{"message":"private-interruption","code":503}}\n\ndata: [DONE]\n\n')
        }
        return res.end('data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":1}}\n\ndata: [DONE]\n\n')
      }
    }
    if (signed && req.headers['x-ofm-user'] !== 'fixture-eac-user') { json(res, { error: { message: 'AuthorizationRequired' } }, 401); return }
    if (JSON.stringify(body.messages).includes('cancel-fixture')) {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'first' } }] })}\n\n`)
      hold?.()
      res.on('close', () => { cancelled = true })
      return
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const firstTool = body.tools?.find(t => t?.function?.name === 'multi_agent_v1__spawn_agent')?.function?.name ?? 'lookup'
    res.end(frames(signed ? 'eac-ok' : 'account-ok', Array.isArray(body.tools) && body.tools.length > 0, firstTool))
  } else json(res, { data: { Response: { Data: { Accounts: [] } } } })
})
await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve))
const fixture = `http://127.0.0.1:${upstream.address().port}`
process.env.OFM_TEST_UPSTREAM = fixture
process.env.OUR_FREE_MODEL_BASE = fixture
process.env.OUR_FREE_MODEL_KILO_BASE = fixture + '/kilo'
process.env.DSH_HOME = dshHome
fs.mkdirSync(path.join(dshHome, 'our-free-model'), { recursive: true })
fs.writeFileSync(path.join(dshHome, 'our-free-model', 'eac-user.json'), JSON.stringify({ token: 'dsh-sentinel', login: 'dsh-user' }))
fs.writeFileSync(path.join(dshHome, '.credentials.yaml'), 'SENTINEL_DO_NOT_READ')
const fixtureImport = new URL('./lib/standalone-channel-fixture.mjs', import.meta.url).href
process.execArgv.push('--import', fixtureImport)
await import('./lib/standalone-channel-fixture.mjs')
const { startStandalone } = await import('../packages/standalone/service.mjs')
fs.mkdirSync(path.join(dataDir, 'channel-pack'), { recursive: true })
const unsupportedProviders = ['unsupported-alpha', 'unsupported-beta']
const unsupportedAccounts = unsupportedProviders.map(provider => ({
  id: `${provider}-fixture`, provider, nickname: '历史账号保留', enabled: true, refreshable: false,
  createdAt: Date.now(), expiresAt: Date.now() + 86400000, credentialRef: `${provider.toUpperCase()}_ACCOUNT_FIXTURE`,
}))
const activeAccounts = ['cline', 'loomy'].map(provider => ({
  id: `${provider}-fixture`, provider, nickname: '本机替身账号', enabled: true, refreshable: false,
  createdAt: Date.now(), expiresAt: Date.now() + 86400000, credentialRef: `${provider.toUpperCase()}_ACCOUNT_FIXTURE`,
}))
const reauthAccounts = ['a', 'b'].map(id => ({
  id: `trae-${id}`, provider: 'trae', nickname: `TRAE ${id}`, enabled: true, refreshable: false,
  createdAt: Date.now(), credentialRef: `TRAE_ACCOUNT_${id.toUpperCase()}`,
}))
fs.writeFileSync(path.join(dataDir, 'channel-pack', 'state.json'), JSON.stringify({
  accounts: [...unsupportedAccounts, ...activeAccounts, ...reauthAccounts], disabledModels: {},
}))
const unsupportedCredentials = Object.fromEntries(unsupportedAccounts.map(account => [account.credentialRef,
  JSON.stringify(token(account.provider === 'unsupported-alpha' ? 'unsupported.invalid' : 'unsupported-beta.invalid'))]))
const seed = createCredentials(dataDir)
for (const [ref, value] of Object.entries(unsupportedCredentials)) await seed.set(ref, value)
await seed.set('CLINE_ACCOUNT_FIXTURE', JSON.stringify({ access_token: 'workos:fixture-cline', expire_time: Date.now() + 86400000, account_id: 'fixture-user' }))
await seed.set('LOOMY_ACCOUNT_FIXTURE', JSON.stringify({ access_token: 'fixture-loomy', userid: 'fixture-user', phone: '13000000000', expires_at: String(Date.now() + 86400000) }))
for (const account of reauthAccounts) await seed.set(account.credentialRef, JSON.stringify({
  access_token: `fixture-${account.id}`, refresh_token: 'fixture-trae-refresh', uid: account.id, machine_id: 'fixture', device_id: 'fixture',
  expires_at: String(Date.now() + 86400000),
}))
seed.dispose()
const assertUnsupportedDataPreserved = () => {
  const state = JSON.parse(fs.readFileSync(path.join(dataDir, 'channel-pack/state.json'), 'utf8'))
  const credentials = JSON.parse(fs.readFileSync(path.join(dataDir, 'channel-credentials.json'), 'utf8'))
  for (const account of unsupportedAccounts) assert.deepEqual(state.accounts.find(row => row.id === account.id), account)
  for (const [ref, value] of Object.entries(unsupportedCredentials)) assert.equal(credentials[ref], value)
}

let key, privilegedCookie
const api = async (suffix, body, extra = {}) => {
  const response = await fetch(service.url + suffix, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { authorization: `Bearer ${key}`, ...body === undefined ? {} : { 'content-type': 'application/json' }, ...extra },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(15000),
  })
  const value = await response.json()
  return { response, value }
}
const rpc = async (method, payload = {}) => {
  const { response, value } = await api('/api/management/channels/rpc', { method, payload }, { authorization: '', cookie: privilegedCookie })
  assert.equal(response.status, 200)
  if (!value.ok) throw new Error(value.error.message)
  return value.value
}
const rpcRaw = (method, payload = {}) => api('/api/management/channels/rpc', { method, payload }, { authorization: '', cookie: privilegedCookie })
const loginPrivileged = async () => {
  const managementKey = JSON.parse(fs.readFileSync(service.keyFile)).managementKey
  const response = await fetch(service.url + '/api/management/session', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ key: managementKey }),
  })
  assert.equal(response.status, 200)
  privilegedCookie = response.headers.get('set-cookie').split(';')[0]
}
try {
  await check('独立版错误保留 status 与 Retry-After 结构', async () => {
    const { LlmError } = await import('../packages/standalone/channels/contracts.mjs')
    const error = new LlmError('fixture', 'RATE_LIMIT', { status: 429, providerRetryAfterMs: 2_000 })
    assert.equal(error.failure?.status, 429)
    assert.equal(error.failure?.providerRetryAfterMs, 2_000)
  })
  await check('独立业务产物的 Chat / Responses 保留工具调用关联与结果', async () => {
    const { toGenerateOptions, toResponsesGenerateOptions } = await import('../packages/standalone/channels/business.mjs')
    const signal = new AbortController().signal
    const chat = await toGenerateOptions({ model: 'fixture/model', messages: [
      { role: 'assistant', content: null, tool_calls: [{ id: 'call-result', type: 'function', function: { name: 'lookup', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'call-result', content: 'fixture-tool-output' },
    ] }, signal)
    const responses = await toResponsesGenerateOptions({ model: 'fixture/model', input: [
      { type: 'function_call', call_id: 'call-result', name: 'lookup', arguments: '{}' },
      { type: 'function_call_output', call_id: 'call-result', output: 'fixture-tool-output' },
    ] }, signal)
    for (const result of [chat, responses]) {
      assert.equal(result.messages[0].content[0].id, 'call-result')
      const answer = result.messages[1]
      assert.equal(answer.role, 'tool')
      assert.equal(answer.toolCallId, 'call-result')
      assert.deepEqual(answer.source, { kind: 'tool', callId: 'call-result' })
      assert.deepEqual(answer.content, [{ type: 'text', text: 'fixture-tool-output' }])
      assert.notEqual(answer.id, result.messages[0].id)
    }
  })
  service = await startStandalone({ dataDir, port: 0, refresh: false, logger: { warn: message => warnings.push(message), info() {} } })
  await service.ready
  key = JSON.parse(fs.readFileSync(service.keyFile)).forwardKey
  await loginPrivileged()
  await check('十一个真实渠道注册，独立目录、统一模型目录和机读能力可用', async () => {
    assert.equal(service.channels.providers.length, 11)
    assert.ok(service.channels.providers.includes('minimaxintl'))
    assert.equal(service.channels.providers.includes('opencode'), false)
    assert.equal((await rpc('account.list', { provider: 'cline' })).accounts.length, 1)
    const { value } = await api('/v1/models')
    assert.ok(value.data.some(row => row.id === 'cline/cline-free/mimo-v2.6-flash'))
    assert.ok(value.data.some(row => row.id === 'loomy/fixture-free'))
    assert.ok(value.data.find(row => row.id === 'cline/cline-free/mimo-v2.6-flash').input.includes('image'))
    assert.equal(value.data.find(row => row.id === 'cline/cline-free/mimo-v2.6-flash').context_window, 1048576)
    assert.equal(value.data.find(row => row.id === 'cline/cline-free/mimo-v2.6-flash').max_tokens, 131072)
    const summary = (await api('/api/management/summary')).value
    assert.equal(summary.networkMode, 'fixture')
    assert.equal(summary.catalog.find(row => row.id === 'cline/cline-free/mimo-v2.6-flash').maxOutput, 131072)
    assert.equal(summary.channels.state, 'ready')
    assert.equal(JSON.stringify(summary).includes('fixture-refresh'), false)
    assert.equal(fs.readFileSync(path.join(dshHome, '.credentials.yaml'), 'utf8'), 'SENTINEL_DO_NOT_READ')
    assert.equal(fs.existsSync(path.join(dshHome, 'channel-pack')), false)
    assert.equal((await api('/api/management/eac/status')).value.local, false)
  })
  await check('TRAE Max 使用独立渠道数据目录，设置立即可读', async () => {
    const file = path.join(dataDir, 'channel-pack/trae-max-context.json')
    const hostFile = path.join(dshHome, 'channel-pack/trae-max-context.json')
    const provider = { provider: 'trae' }
    const get = () => rpc('model.getMaxContext', provider)
    const set = on => rpc('model.setMaxContext', { ...provider, on })
    assert.deepEqual(await get(), { on: false, overriddenByEnv: false })
    assert.equal(fs.existsSync(file), false)
    assert.deepEqual(await set(true), { on: true, overriddenByEnv: false })
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { on: true })
    assert.equal(fs.existsSync(hostFile), false)
    assert.deepEqual(await get(), { on: true, overriddenByEnv: false })
    assert.deepEqual(await set(false), { on: false, overriddenByEnv: false })
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { on: false })
  })
  await check('TRAE Agent v3 使用独立渠道数据目录，设置立即可读', async () => {
    const file = path.join(dataDir, 'channel-pack/trae-agent-v3.json')
    const hostFile = path.join(dshHome, 'channel-pack/trae-agent-v3.json')
    const provider = { provider: 'trae' }
    const get = () => rpc('model.getAgentV3', provider)
    const set = on => rpc('model.setAgentV3', { ...provider, on })
    try {
      // 渠道在 worker 线程里跑，worker 继承的是启动时的环境变量快照，
      // 主线程 delete 不会影响它，所以这里验证环境变量优先与文件落盘。
      assert.deepEqual(await get(), { on: false, overriddenByEnv: true })
      assert.equal(fs.existsSync(file), false)
      assert.deepEqual(await set(true), { on: false, overriddenByEnv: true })
      assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { on: true })
      assert.equal(fs.existsSync(hostFile), false)
      assert.deepEqual(await set(false), { on: false, overriddenByEnv: true })
      assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { on: false })
    } finally {
      fs.rmSync(file, { force: true })
    }
  })
  await check('OAuth 全部失效公开 needsReauth 且退出路由，部分可用恢复路由 (#716)', async () => {
    const read = async () => {
      await service.channels.refresh()
      return (await api('/api/management/summary')).value
    }
    let summary = await read()
    const traeRows = summary.catalog.filter(row => row.channel === 'trae')
    assert.ok(traeRows.length > 0)
    assert.ok(traeRows.every(row => row.needsReauth === true && row.routable === false))
    assert.equal(summary.channels.providers.trae.needsReauth, true)
    assert.equal(summary.channels.accounts.filter(row => row.provider === 'trae').length, 2)
    assert.ok(summary.channels.accounts.every(row => JSON.stringify(Object.keys(row).sort()) === JSON.stringify(['enabled', 'id', 'needsReauth', 'provider'])))
    for (const provider of ['cline', 'loomy']) {
      assert.equal(summary.channels.accounts.find(row => row.provider === provider).needsReauth, false)
      assert.ok(summary.catalog.some(row => row.channel === provider && row.routable && !row.needsReauth))
    }
    assert.equal((await api('/v1/models')).value.data.some(row => row.owned_by === 'trae'), false)
    await rpc('account.update', { accountId: 'trae-b', patch: { refreshable: true } })
    summary = await read()
    assert.equal(summary.channels.providers.trae.needsReauth, false)
    assert.ok(summary.catalog.some(row => row.channel === 'trae' && !row.needsReauth && row.routable))
    assert.ok((await api('/v1/models')).value.data.some(row => row.owned_by === 'trae'))
    await rpc('account.update', { accountId: 'trae-b', patch: { refreshable: false } })
    await service.channels.refresh()
  })
  await check('routing save reaches the real channel worker, with exact tool constraints and one accounting owner', async () => {
    const login = await fetch(service.url + '/api/management/session', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key: JSON.parse(fs.readFileSync(service.keyFile, 'utf8')).managementKey }),
    })
    assert.equal(login.status, 200)
    const cookie = login.headers.get('set-cookie').split(';')[0]
    const manage = (suffix, body) => api('/api/management' + suffix, body, { cookie })
    const member = 'account:cline/cline-free/mimo-v2.6-flash'
    const before = (await manage('/routing')).value
    assert.ok(before.models.some(row => row.id === member))
    const saved = await manage('/routing/save', { combo: {
      name: 'Account worker fixture', models: [member], strategy: 'fallback', stickyLimit: 1, enabled: true,
    } })
    assert.equal(saved.response.status, 200)
    const id = saved.value.combos.find(row => row.name === 'Account worker fixture').id
    const tools = [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object', properties: { q: { type: 'string' } } } } }]
    const invoke = tool_choice => api('/v1/chat/completions', {
      model: id, messages: [{ role: 'user', content: 'worker routing fixture' }], tools, tool_choice,
    })
    try {
      const first = requests.length
      const automatic = await invoke('auto')
      assert.equal(automatic.response.status, 200)
      assert.equal(automatic.value.choices[0].message.tool_calls[0].function.name, 'lookup')
      const outgoing = requests.slice(first).filter(row => row.pathname.endsWith('/chat/completions'))
      assert.equal(outgoing.length, 1)
      assert.equal(outgoing[0].body.model, 'cline-free/mimo-v2.6-flash')
      const noTools = await invoke('none')
      assert.equal(noTools.response.status, 200)
      assert.equal(noTools.value.choices[0].message.content, 'account-ok')
      assert.equal(noTools.value.choices[0].message.tool_calls, undefined)
      assert.equal(requests.at(-1).body.tools, undefined)
      for (const choice of ['required', { type: 'function', function: { name: 'lookup' } }]) {
        const count = requests.length
        const rejected = await invoke(choice)
        assert.equal(rejected.response.status, 400)
        assert.match(JSON.stringify(rejected.value), /tool_choice/)
        assert.equal(requests.length, count, 'unsupported constraints must fail before upstream dispatch')
      }
    } finally {
      assert.equal((await manage('/routing/remove', { id })).response.status, 200)
    }
  })
  await check('management tests the account model under both ids and reports its measured availability', async () => {
    const model = 'cline/cline-free/mimo-v2.6-flash'
    const qualified = 'account:' + model
    const listed = (await api('/v1/models')).value.data.find(row => row.id === model)
    const defaultEffort = listed.reasoning.default
    const otherEffort = listed.reasoning.efforts.find(level => level.id !== defaultEffort).id
    const dispatched = () => requests.filter(row => row.pathname.endsWith('/chat/completions')
      && row.body.model === 'cline-free/mimo-v2.6-flash')

    const before = dispatched().length
    const denied = await api('/api/management/models/test', { model }, { authorization: '' })
    assert.equal(denied.response.status, 401)
    assert.equal(dispatched().length, before)

    for (const [id, effort, expected] of [[model, undefined, defaultEffort], [qualified, otherEffort, otherEffort]]) {
      const tested = await api('/api/management/models/test', { model: id, effort })
      assert.equal(tested.response.status, 200, JSON.stringify(tested.value))
      assert.equal(tested.value.ok, true)
      assert.equal(tested.value.model, qualified)
      assert.equal(tested.value.effort, expected)
      assert.equal(dispatched().at(-1).body.reasoning_effort, expected)
    }
    assert.equal(dispatched().length, before + 2)
    const summary = (await api('/api/management/summary')).value
    const measured = summary.catalog.find(row => row.id === model)
    assert.equal(measured.testModelId, qualified)
    assert.equal(measured.availability, 'available')
    assert.equal(measured.availabilitySource, 'manual')
  })
  await check('账号渠道与 Kilo 共用完整 ID 时精确匹配，并在账号离场后重算资格', async () => {
    const shared = 'loomy/fixture-free'
    const sibling = 'loomy/fixture:free'
    let loomyAccount
    const view = async () => {
      const summary = (await api('/api/management/summary')).value
      const watched = [shared, sibling]
      return {
        summary,
        rows: summary.catalog.filter(row => watched.includes(row.id)),
        publicIds: (await api('/v1/models')).value.data.map(row => row.id).filter(id => watched.includes(id)),
      }
    }
    try {
      await api('/api/management/settings', { hiddenModelIds: [] })
      await api('/api/management/models/refresh', { probe: false })
      loomyAccount = (await rpc('account.list', { provider: 'loomy' })).accounts[0]
      assert.ok(loomyAccount, 'the Loomy account fixture is present')

      const before = await view()
      assert.deepEqual(before.rows.filter(row => row.id === shared).map(row => row.channel).sort(), ['kilo', 'loomy'])
      const accountRowBefore = before.rows.find(row => row.id === shared && row.channel === 'loomy')
      const kiloRowBefore = before.rows.find(row => row.id === shared && row.channel === 'kilo')
      assert.equal(accountRowBefore.testModelId, 'account:' + shared)
      assert.equal(kiloRowBefore.testModelId, undefined)
      const tested = await api('/api/management/models/test', { model: accountRowBefore.testModelId })
      assert.equal(tested.response.status, 200, JSON.stringify(tested.value))
      assert.equal(tested.value.ok, true)
      assert.equal(tested.value.effort, 'high')
      const afterTest = (await view()).rows.filter(row => row.id === shared)
      assert.equal(afterTest.find(row => row.channel === 'loomy').availabilitySource, 'manual')
      assert.notEqual(afterTest.find(row => row.channel === 'kilo').availabilitySource, 'manual')
      assert.equal(before.rows.find(row => row.id === sibling)?.channel, 'kilo')
      assert.ok(before.rows.every(row => row.hiddenByUser === false && row.hiddenIds.join() === ''))
      assert.equal(before.publicIds.filter(id => id === shared).length, 2)
      assert.ok(before.publicIds.includes(sibling))

      assert.equal((await api('/api/management/settings', { hiddenModelIds: [sibling] })).response.status, 200)
      const hideSibling = await view()
      assert.equal(hideSibling.rows.find(row => row.id === sibling)?.hiddenByUser, true)
      assert.deepEqual(hideSibling.rows.find(row => row.id === sibling)?.hiddenIds, [sibling])
      for (const row of hideSibling.rows.filter(row => row.id === shared)) {
        assert.equal(row.hiddenByUser, false, 'saving the distinct Kilo alias must not hide either shared row')
        assert.deepEqual(row.hiddenIds, [])
      }
      assert.equal(hideSibling.publicIds.filter(id => id === shared).length, 2)
      assert.equal(hideSibling.publicIds.includes(sibling), false)

      assert.equal((await api('/api/management/settings', { hiddenModelIds: [shared] })).response.status, 200)
      const hideShared = await view()
      for (const row of hideShared.rows.filter(row => row.id === shared)) {
        assert.equal(row.hiddenByUser, true)
        assert.deepEqual(row.hiddenIds, [shared])
      }
      assert.equal(hideShared.rows.find(row => row.id === sibling)?.hiddenByUser, false)
      assert.deepEqual(hideShared.rows.find(row => row.id === sibling)?.hiddenIds, [])
      assert.equal(hideShared.publicIds.includes(shared), false)
      assert.deepEqual(hideShared.publicIds, [sibling])

      await rpc('provider.setEnabled', { provider: 'loomy', enabled: false })
      await api('/api/management/models/refresh', { probe: false })
      const accountGone = await view()
      assert.equal(accountGone.rows.some(row => row.channel === 'loomy'), false)
      assert.deepEqual(accountGone.rows.map(row => [row.id, row.hiddenByUser, row.hiddenIds]), [
        [shared, true, [shared]], [sibling, true, [shared]],
      ])
      assert.deepEqual(accountGone.publicIds, [], 'without the account duplicate the shared id regains family matching')

      await rpc('provider.setEnabled', { provider: 'loomy', enabled: true })
      await api('/api/management/models/refresh', { probe: false })
      const accountBack = await view()
      assert.equal(accountBack.rows.filter(row => row.id === shared).length, 2)
      assert.ok(accountBack.rows.filter(row => row.id === shared).every(row => row.hiddenByUser && row.hiddenIds.join() === shared))
      assert.deepEqual([
        accountBack.rows.find(row => row.id === sibling)?.hiddenByUser,
        accountBack.rows.find(row => row.id === sibling)?.hiddenIds,
      ], [false, []])
      assert.deepEqual(accountBack.publicIds, [sibling])

      await api('/api/management/settings', { hiddenModelIds: [], hideFreeModels: true, hideEacModels: false })
      const groupOnly = await view()
      const sharedRows = groupOnly.rows.filter(row => row.id === shared)
      const accountRow = sharedRows.find(row => row.channel === 'loomy')
      const kiloRow = sharedRows.find(row => row.channel === 'kilo')
      assert.deepEqual([kiloRow.hiddenByGroup, kiloRow.hiddenByUser, kiloRow.hiddenIds, kiloRow.routable],
        [true, false, [], false], 'group hiding is reported separately from exact-id hiding')
      assert.deepEqual([accountRow.hiddenByGroup, accountRow.hiddenByUser, accountRow.hiddenIds, accountRow.routable],
        [false, false, [], true])
      assert.deepEqual(groupOnly.publicIds, [shared], 'a public account row must not re-advertise its group-hidden Kilo duplicate')
    } finally {
      await api('/api/management/settings', { hiddenModelIds: [], hideFreeModels: false, hideEacModels: false })
      if (loomyAccount) await rpc('provider.setEnabled', { provider: 'loomy', enabled: true })
      await api('/api/management/models/refresh', { probe: false })
    }
  })
  await check('独立版重算只屏蔽账号行占用的 ID，保留核心去重前 Cohere 冲突', async () => {
    const shared = 'cohere/north-mini-code:free'
    const login = await fetch(service.url + '/api/management/session', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key: JSON.parse(fs.readFileSync(service.keyFile, 'utf8')).managementKey }),
    })
    assert.equal(login.status, 200)
    const cookie = login.headers.get('set-cookie').split(';')[0]
    const management = (suffix, body) => api('/api/management' + suffix, body, { cookie })
    try {
      assert.equal((await management('/providers/save', {
        providerId: 'cohere', enabled: true, apiKey: 'local-fixture-only',
        baseUrl: fixture + '/provider/v1', models: ['north-mini-code:free'],
      })).response.status, 200)
      await api('/api/management/models/refresh', { probe: false })
      const state = service.runtime.state()
      assert.equal(state.visibility.familyKeysById.has(shared), false,
        'the service must preserve the core pre-dedupe aggregate/Kilo collision')
      assert.deepEqual(state.catalog.filter(row => row.id === shared).map(row => row.channel), ['kilo'])
    } finally {
      await management('/providers/remove', { providerId: 'cohere' })
      await api('/api/management/models/refresh', { probe: false })
    }
  })
  await check('未知渠道保留历史账号与凭据，但不注册、不列模型、不允许旧 RPC 或网关请求', async () => {
    assertUnsupportedDataPreserved()
    const models = (await api('/v1/models')).value.data
    for (const provider of unsupportedProviders) {
      assert.equal(service.channels.providers.includes(provider), false)
      assert.equal(models.some(row => row.id.startsWith(`${provider}/`)), false)
    }
    const before = requests.length
    for (const provider of unsupportedProviders) {
      const accountId = `${provider}-fixture`
      for (const [method, payload] of [
        ['account.list', { provider }], ['account.create', { provider }],
        ['model.list', { provider }], ['provider.setEnabled', { provider, enabled: false }],
        ['credits.permanentLock', { provider, locked: true }],
        ['login.poll', { accountId }], ['account.update', { accountId, patch: { nickname: '不得修改' } }],
        ['account.delete', { accountId }], ['account.test', { accountId }], ['account.reset', { accountId }],
      ]) {
        const reply = await rpcRaw(method, payload)
        assert.equal(reply.response.status, 200)
        assert.equal(reply.value.ok, false, `${provider} ${method}: ${JSON.stringify(reply.value)}`)
        assert.equal(reply.value.error.code, 'provider-unsupported', `${provider} ${method}`)
      }
      for (const [endpoint, payload] of [
        ['/v1/chat/completions', { messages: [{ role: 'user', content: 'unsupported fixture' }] }],
        ['/v1/responses', { input: 'unsupported fixture' }],
        ['/v1/messages', { max_tokens: 16, messages: [{ role: 'user', content: 'unsupported fixture' }] }],
      ]) assert.equal((await api(endpoint, { model: `${provider}/fixture-free`, ...payload })).response.status, 404)
    }
    assert.equal(requests.length, before, '未知渠道请求不得触达任何上游端点')
    assertUnsupportedDataPreserved()
  })
  await check('同源鉴权覆盖渠道与 EAC 操作，跨域和无密钥访问失败', async () => {
    for (const endpoint of ['/api/management/eac/status', '/api/management/channels/rpc']) {
      const noAuth = await fetch(service.url + endpoint, { method: endpoint.endsWith('rpc') ? 'POST' : 'GET', headers: { 'content-type': 'application/json' }, ...endpoint.endsWith('rpc') ? { body: '{}' } : {} })
      assert.equal(noAuth.status, 401)
    }
    assert.equal((await api('/api/management/channels/rpc', { method: 'account.list', payload: { provider: 'cline' } }, { origin: 'http://evil.invalid' })).response.status, 403)
    assert.equal((await api('/api/management/channels/rpc', { method: 'gateway.getEnabled', payload: {} })).value.value.apiKey.value, key)
    assert.equal((await api('/api/management/channels/rpc', { method: 'backup.export', payload: {} })).response.status, 403)
    assert.equal((await api('/api/management/channels/rpc', { method: 'account.update', payload: { accountId: 'cline-fixture', patch: { nickname: 'denied' } } })).response.status, 403)
    assert.equal((await api('/api/management/channels/rpc', { method: 'model.getMaxContext', payload: { provider: 'trae' } })).response.status, 200)
    for (const key of ['AgentV3', 'AgentV5', 'AgentIncremental']) {
      const call = method => api('/api/management/channels/rpc', { method, payload: { provider: 'trae', on: true } })
      assert.equal((await call('model.get' + key)).response.status, 200)
      assert.equal((await call('model.set' + key)).response.status, 403)
    }
  })
  await check('真实 Cline / Loomy 适配器非流式、SSE、Responses、工具及用量链路', async () => {
    const before = (await api('/api/management/stats')).value
    const healthFor = async provider => (await rpc('account.list', { provider })).accounts.find(row => row.id === provider + '-fixture').health
    const prior = { cline: await healthFor('cline'), loomy: await healthFor('loomy') }
    const body = { model: 'cline/cline-free/mimo-v2.6-flash', messages: [{ role: 'user', content: 'hi' }], tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object' } } }] }
    const reply = await api('/v1/chat/completions', body)
    assert.equal(reply.response.status, 200)
    assert.equal(reply.value.choices[0].message.content, 'account-ok')
    assert.deepEqual(JSON.parse(reply.value.choices[0].message.tool_calls[0].function.arguments), { q: 'fixture' })
    const response = await fetch(`${service.url}/v1/chat/completions`, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify({ ...body, model: 'loomy/fixture-free', stream: true }) })
    assert.equal(response.status, 200)
    const stream = await response.text()
    assert.ok(stream.includes('account-ok') && stream.includes('call_fixture') && stream.includes('[DONE]'))
    const responses = await api('/v1/responses', { model: 'cline/cline-free/mimo-v2.6-flash', input: 'hi', tools: [{ type: 'function', name: 'lookup', parameters: {} }] })
    assert.equal(responses.response.status, 200, JSON.stringify(responses.value))
    assert.ok(JSON.stringify(responses.value).includes('call_fixture'))
    const stats = (await api('/api/management/stats')).value
    assert.equal(stats.turns - before.turns, 3)
    assert.equal(stats.grand.input - before.grand.input, 33)
    for (const sample of stats.samples.slice(-3)) {
      assert.equal(sample.ok, true)
      assert.ok(!('code' in sample || 'status' in sample || 'detail' in sample))
    }
    for (const [provider, count] of [['cline', 2], ['loomy', 1]]) {
      const health = await healthFor(provider)
      assert.ok(health, provider + ' account.list should include local request health')
      assert.equal(health.calls - (prior[provider]?.calls ?? 0), count)
      assert.ok(health.totalP95 >= 0)
      assert.doesNotMatch(JSON.stringify(health), /[0-9a-f]{32}|fixture|account-ok/)
    }
    const ledger = await rpc('usage.tokenLedger', {})
    assert.ok(JSON.stringify(ledger).includes('cline-free/mimo-v2.6-flash'))
    assert.ok(JSON.stringify(ledger).includes('fixture-free'))
  })
  const readStats = async () => (await api('/api/management/stats')).value
  const singleFailure = async before => {
    const after = await readStats()
    for (const key of ['requests', 'requestFailures', 'turns', 'failedTurns']) assert.equal(after[key] - before[key], 1, key)
    assert.equal(after.samples.length, before.samples.length + 1)
    const row = after.samples.at(-1)
    assert.equal(row.ok, false)
    assert.doesNotMatch(JSON.stringify(row), /private-|fixture-loomy|loomy-fixture/)
    return row
  }
  const checkLoomy = (scenario, name, run) => check(name, async () => {
    loomyFailure = scenario
    try { await run() } finally { loomyFailure = undefined }
  })
  const model = 'loomy/fixture-free'
  const openAi = { messages: [{ role: 'user', content: 'failure stats' }] }
  await checkLoomy('reject', '管理测试由上层记录一次，直接转发保留 worker 的错误分类', async () => {
    const before = await readStats()
    const tested = await api('/api/management/models/test', { model: 'account:' + model })
    assert.equal(tested.response.status, 502)
    const managed = await singleFailure(before)
    assert.equal(managed.code, 'CLIENT_ERROR')
    assert.equal(managed.status, 422)
    assert.equal(managed.aborted, undefined)
    const prior = await readStats()
    const reply = await api('/v1/chat/completions', { model, ...openAi })
    assert.equal(reply.response.status, 422)
    assert.equal(reply.value.error.code, 'CLIENT_ERROR')
    const row = await singleFailure(prior)
    assert.equal(row.code, 'CLIENT_ERROR')
    assert.equal(row.status, 422)
    assert.equal(row.detail, 'The upstream service rejected the request.')
    assert.equal(row.aborted, undefined)
  })
  for (const [scenario, code, input, output] of [['empty', 'EMPTY_RESPONSE', 3, 1], ['partial', 'STREAM_CUT', 0, 0]]) {
    await checkLoomy(scenario, '管理测试收到失败结束帧不算主动取消 ' + scenario, async () => {
      const before = await readStats()
      const from = requests.length
      const tested = await api('/api/management/models/test', { model: 'account:' + model })
      assert.equal(tested.response.status, 502)
      assert.equal(requests.slice(from).filter(row => row.pathname.endsWith('/chat/completions')).length, 1)
      const row = await singleFailure(before)
      assert.deepEqual([row.code, row.status, row.input, row.output], [code, undefined, input, output])
      assert.equal(row.aborted, undefined)
    })
  }
  await checkLoomy('reject', 'recordUsage:false 不重复记请求和轮次，worker 原错误继续抛出', async () => {
    const before = await readStats()
    await assert.rejects(service.channels.complete({ model, openAi, recordUsage: false }), { code: 'CLIENT_ERROR', statusCode: 422 })
    const after = await readStats()
    assert.deepEqual(after.samples, before.samples)
    for (const key of ['requests', 'requestFailures', 'turns', 'failedTurns']) assert.equal(after[key], before[key])
  })
  await checkLoomy('empty', '流内错误保留已报告用量，不推测 HTTP 状态', async () => {
    const before = await readStats()
    const outcome = await service.channels.complete({ model, openAi })
    assert.equal(outcome.failure.code, 'EMPTY_RESPONSE')
    const row = await singleFailure(before)
    assert.deepEqual([row.input, row.output], [3, 1])
    assert.equal(row.code, 'EMPTY_RESPONSE')
    assert.equal(row.detail, 'The provider returned no usable answer.')
    assert.equal(row.status, undefined)
  })
  await checkLoomy('partial', '已有输出后流中断只记录一次，错误正文不进统计', async () => {
    const before = await readStats()
    const from = requests.length
    let output = ''
    await assert.rejects(service.channels.complete({ model, openAi }, chunk => {
      if (chunk.type === 'text-delta') output += chunk.text
    }), { code: 'SERVER' })
    assert.equal(output, 'first')
    assert.equal(requests.slice(from).filter(row => row.pathname.endsWith('/chat/completions')).length, 1)
    const row = await singleFailure(before)
    assert.equal(row.code, 'SERVER')
    assert.equal(row.status, undefined)
    assert.equal(row.detail, 'The upstream service failed.')
  })
  await checkLoomy('context', '未列入白名单的分类保留已知状态，说明仅用固定文案', async () => {
    const before = await readStats()
    await assert.rejects(service.channels.complete({ model, openAi }), { code: 'CONTEXT_WINDOW_EXCEEDED', statusCode: 413 })
    const row = await singleFailure(before)
    assert.equal(row.code, 'UNKNOWN')
    assert.equal(row.status, 413)
    assert.equal(row.detail, 'The request failed without a recognized classification.')
  })
  await checkLoomy('invalid-status', 'worker 仍抛原错误，越界状态不进统计', async () => {
    const before = await readStats()
    await assert.rejects(service.channels.complete({ model, openAi }), { code: 'SERVER', statusCode: 700 })
    const row = await singleFailure(before)
    assert.equal(row.code, 'SERVER')
    assert.equal(row.status, undefined)
  })
  await check('本地回调抛出的错误不能冒充上游原因', async () => {
    const before = await readStats()
    const error = Object.assign(new Error('private-message'), { code: 'RATE_LIMIT', statusCode: 429, account: 'private-account' })
    await assert.rejects(service.channels.complete({ model, openAi }, () => { throw error }), thrown => thrown === error)
    const row = await singleFailure(before)
    assert.equal(row.code, 'UNKNOWN')
    assert.equal(row.status, undefined)
    assert.equal(row.detail, 'The request failed without a recognized classification.')
  })
  await check('Responses namespace 工具经独立渠道展开并还原 name 与 namespace', async () => {
    const res = await fetch(`${service.url}/v1/responses`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'cline/cline-free/mimo-v2.6-flash',
        input: 'spawn',
        stream: true,
        tools: [{
          type: 'namespace',
          name: 'multi_agent_v1',
          tools: [{ type: 'function', name: 'spawn_agent', parameters: { type: 'object', properties: {} } }],
        }],
      }),
      signal: AbortSignal.timeout(15000),
    })
    assert.equal(res.status, 200)
    const frames = (await res.text()).split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)))
    const added = frames.find(frame => frame.type === 'response.output_item.added' && frame.item?.type === 'function_call')
    const done = frames.find(frame => frame.type === 'response.output_item.done' && frame.item?.type === 'function_call')
    assert.equal(added?.item?.name, 'spawn_agent')
    assert.equal(added?.item?.namespace, 'multi_agent_v1')
    assert.equal(done?.item?.name, 'spawn_agent')
    assert.equal(done?.item?.namespace, 'multi_agent_v1')
  })
  await check('Anthropic Messages 经真实渠道适配器保留消息、系统提示、工具与生成参数', async () => {
    const before = requests.length
    const body = {
      model: 'cline/cline-free/mimo-v2.6-flash',
      max_tokens: 123,
      temperature: 0.2,
      system: 'be brief',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi anthropic' }] }],
      tools: [{ name: 'lookup', description: 'look up', input_schema: { type: 'object', properties: { q: { type: 'string' } } } }],
    }
    const reply = await api('/v1/messages', body)
    assert.equal(reply.response.status, 200, JSON.stringify(reply.value))
    assert.equal(reply.value.type, 'message')
    assert.ok(reply.value.content.some(block => block.type === 'text' && block.text === 'account-ok'), JSON.stringify(reply.value))
    assert.ok(reply.value.content.some(block => block.type === 'tool_use' && block.name === 'lookup'), JSON.stringify(reply.value))
    const sent = requests.slice(before).find(row => row.pathname.endsWith('/chat/completions'))
    assert.ok(sent, 'the channel must receive the converted Anthropic request')
    assert.equal(sent.body.max_tokens, 123)
    assert.equal(sent.body.temperature, 0.2)
    const text = JSON.stringify(sent.body.messages)
    assert.ok(text.includes('be brief'), text)
    assert.ok(text.includes('hi anthropic'), text)
    assert.equal(sent.body.tools[0].function.name, 'lookup')
  })
  await check('内联图片真实传到渠道，远程 URL 与伪造图片被拒绝', async () => {
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg=='
    const reply = await api('/v1/chat/completions', { model: 'cline/cline-free/mimo-v2.6-flash', messages: [{ role: 'user', content: [{ type: 'text', text: 'what' }, { type: 'image_url', image_url: { url: `data:image/png;base64,${png}` } }] }] })
    assert.equal(reply.response.status, 200)
    assert.ok(JSON.stringify(requests.at(-1).body).includes(png))
    const before = requests.length
    const remote = await api('/v1/chat/completions', { model: 'cline/cline-free/mimo-v2.6-flash', messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'http://127.0.0.1/private' } }] }] })
    assert.equal(remote.response.status, 400)
    assert.equal(requests.length, before, '远程图片不得触发抓取或推理请求')
    await assert.rejects(attachments.saveImage({ data: Buffer.from('not-an-image'), mediaType: 'image/png' }))
  })
  await check('模型开关、供应商开关与永久积分锁定保留业务且立即阻止调用', async () => {
    await rpc('credits.permanentLock', { provider: 'loomy', locked: true })
    assert.equal((await rpc('credits.permanentLock', { provider: 'loomy' })).locked, true)
    const loomyBefore = requests.filter(row => row.pathname.endsWith('/chat/completions')).length
    const locked = await api('/v1/chat/completions', { model: 'loomy/fixture-free', messages: [{ role: 'user', content: 'permanent-only fixture' }] })
    assert.ok(locked.response.status >= 400, JSON.stringify(locked.value))
    assert.match(JSON.stringify(locked.value), /锁定永久积分/)
    assert.equal(requests.filter(row => row.pathname.endsWith('/chat/completions')).length, loomyBefore, '锁定必须阻止仅有永久积分的账号发起推理')
    await rpc('credits.permanentLock', { provider: 'loomy', locked: false })
    const unlocked = await api('/v1/chat/completions', { model: 'loomy/fixture-free', messages: [{ role: 'user', content: 'unlocked fixture' }] })
    assert.equal(unlocked.response.status, 200, JSON.stringify(unlocked.value))
    await rpc('credits.permanentLock', { provider: 'loomy', locked: true })
    await rpc('model.setDisabled', { provider: 'cline', modelId: 'cline-free/mimo-v2.6-flash', disabled: true })
    const before = requests.filter(row => row.pathname.endsWith('/chat/completions')).length
    assert.equal((await api('/v1/chat/completions', { model: 'cline/cline-free/mimo-v2.6-flash', messages: [{ role: 'user', content: 'hi' }] })).response.status, 404)
    assert.equal(requests.filter(row => row.pathname.endsWith('/chat/completions')).length, before)
    await rpc('provider.setEnabled', { provider: 'cline', enabled: false })
    assert.equal((await rpc('account.list', { provider: 'cline' })).accounts[0].enabled, false)
    await rpc('provider.setEnabled', { provider: 'cline', enabled: true })
    assert.equal((await rpc('account.list', { provider: 'cline' })).accounts[0].enabled, true)
    assert.equal((await rpc('credits.permanentLock', { provider: 'loomy' })).locked, true)
  })
  await check('批量模型开关仅作用于当前渠道，目录更新且关闭状态落盘', async () => {
    await rpc('model.setAllDisabled', { provider: 'cline', disabled: false })
    const listed = (await rpc('model.list', { provider: 'cline' })).models
    assert.ok(listed.length > 0 && listed.every(model => model.disabled === false))
    const otherBefore = (await rpc('model.list', { provider: 'loomy' })).models
    await rpc('model.setAllDisabled', { provider: 'cline', disabled: true })
    assert.ok((await rpc('model.list', { provider: 'cline' })).models.every(model => model.disabled === true))
    const stored = JSON.parse(fs.readFileSync(path.join(dataDir, 'channel-pack/state.json'), 'utf8'))
    assert.ok(Object.keys(stored.disabledModels.cline).length > 0, '批量关闭必须持久化')
    assert.deepEqual((await rpc('model.list', { provider: 'loomy' })).models, otherBefore)
    await service.channels.refresh()
    assert.ok(!(await api('/v1/models')).value.data.some(model => model.id.startsWith('cline/')))
    assert.ok((await api('/v1/models')).value.data.some(model => model.id === 'loomy/fixture-free'))
    await rpc('model.setAllDisabled', { provider: 'cline', disabled: false })
    await service.channels.refresh()
    assert.ok((await api('/v1/models')).value.data.some(model => model.id === 'cline/cline-free/mimo-v2.6-flash'))
    const restored = JSON.parse(fs.readFileSync(path.join(dataDir, 'channel-pack/state.json'), 'utf8'))
    assert.equal(Object.keys(restored.disabledModels.cline ?? {}).length, 0)
    assert.equal((await rpc('credits.permanentLock', { provider: 'loomy' })).locked, true)
  })
  await check('EAC 旧网关明确拒绝新版登录，升级后原登录、签名、清单及退出链路可用', async () => {
    legacyEacWorker = true
    try {
      const old = await api('/api/management/eac/login/start', {})
      assert.equal(old.response.status, 409)
      assert.deepEqual(old.value, { error: 'binding-unavailable', code: 'EAC_BINDING_UNCONFIRMED' })
      assert.equal(eacBindings.size, 0)
      assert.equal(fs.existsSync(path.join(dataDir, 'eac-user.json')), false)
    } finally {
      legacyEacWorker = false
    }
    const before = requests.length
    const start = await api('/api/management/eac/login/start', {})
    assert.equal(start.response.status, 200)
    assert.match(start.value.link, /^s256_[A-Za-z0-9_-]{32}$/)
    assert.equal(start.value.opened, false)
    const poll = await api(`/api/management/eac/login/poll?link=${start.value.link}`)
    assert.equal(poll.response.status, 200)
    assert.equal(poll.value.status, 'ok')
    assert.equal(JSON.stringify(poll.value).includes('fixture-eac-user'), false)
    const wireLink = new URL(start.value.url).searchParams.get('link')
    assert.equal(wireLink, 's256.' + start.value.link.slice(5))
    const login = requests.slice(before).filter(row => row.link === wireLink)
    assert.deepEqual(login.map(row => row.pathname.split('/').at(-1)), ['start', 'poll', 'ack'])
    assert.equal(eacBindings.has(wireLink), false, '匹配 verifier 和 token 的 ACK 必须消费交付')
    await service.runtime.refreshCatalog()
    assert.ok(service.runtime.catalog.some(row => row.channel === 'eac'))
    const model = service.runtime.catalog.find(row => row.channel === 'eac').id
    const reply = await api('/v1/chat/completions', { model, messages: [{ role: 'user', content: 'hi' }] })
    assert.equal(reply.response.status, 200)
    assert.equal(reply.value.choices[0].message.content, 'eac-ok')
    assert.equal(requests.at(-1).headers['x-ofm-user'], 'fixture-eac-user')
    assert.equal((await api('/api/management/eac/pool')).value.inflight, 3)
    assert.equal((await api('/api/management/eac/logout', {})).value.ok, true)
    await service.runtime.refreshSealedLane()
    assert.equal(service.runtime.catalog.some(row => row.channel === 'eac'), false)
    assert.equal(fs.existsSync(path.join(dataDir, 'eac-user.json')), false)
    assert.equal(JSON.parse(fs.readFileSync(path.join(dshHome, 'our-free-model/eac-user.json'))).token, 'dsh-sentinel')
  })
  await check('TRAE 签到预检被拒后只处理剩余账号', async () => {
    const from = requests.length
    const { results } = await rpc('credits.claimAll', { provider: 'trae' })
    assert.deepEqual(results.map(row => [row.accountId, row.outcome.kind]), [['trae-a', 'failed'], ['trae-b', 'claimed']])
    assert.equal(results[0].outcome.code, 1001)
    assert.equal(results[1].outcome.credit, 17)
    const claims = requests.slice(from).filter(row => row.pathname.endsWith('/checkin_credits/claim'))
    assert.equal(claims.length, 1)
    assert.ok(claims[0].headers.authorization.endsWith('fixture-trae-b'))
  })
  await check('TRAE 独立端向客户端传递 4011 的等待秒数，冷却期间不重复调用', async () => {
    try {
      traeDelay = '1200'
      for (const accountId of ['trae-a', 'trae-b']) await rpc('account.update', { accountId, patch: { refreshable: true } })
      await rpc('model.refresh', { provider: 'trae' })
      await service.channels.refresh()
      const models = (await api('/v1/models')).value.data.filter(row => row.owned_by === 'trae')
      for (const [kind, seconds] of [['seconds', 1200], ['date', 90], ['invalid', 60]]) {
        const model = models.find(row => row.id.endsWith('fixture-delay-' + kind))?.id
        assert.ok(model)
        traeDelay = kind === 'date' ? new Date(Date.now() + seconds * 1000).toUTCString() : kind === 'invalid' ? 'oops' : String(seconds)
        for (const sent of [2, 0]) {
          const from = requests.length
          const { response, value } = await api('/v1/chat/completions', { model, messages: [{ role: 'user', content: 'fixture' }] })
          assert.equal(response.status, 429)
          assert.equal(value.error.code, 'RATE_LIMIT')
          const wait = Number(response.headers.get('retry-after'))
          assert.ok(wait > seconds - 10 && wait <= seconds, kind + ': ' + wait)
          assert.equal(requests.slice(from).filter(row => /\/llm_(?:utils|raw)_chat$/.test(row.pathname)).length, sent)
        }
      }
    } finally {
      traeDelay = undefined
      for (const accountId of ['trae-a', 'trae-b']) await rpc('account.update', { accountId, patch: { refreshable: false } })
      await service.channels.refresh()
    }
  })
  await check('MiniMax 国际版在独立端完成授权、拒绝及取消，临时错误沿用同一设备码', async () => {
    const provider = 'minimaxintl'
    const list = async () => (await rpc('account.list', { provider })).accounts
    for (const scenario of ['cancel', 'denied', 'success']) {
      miniScenario = scenario
      const from = requests.length
      const { accountId, loginUrl } = await rpc('account.create', { provider })
      assert.equal(loginUrl, fixture + '/mini')
      const payload = { accountId, provider }
      if (scenario === 'cancel') {
        assert.equal((await rpc('login.poll', payload)).done, false)
        await rpc('login.cancel', payload)
      } else {
        const deadline = Date.now() + 8000
        let result
        do {
          result = await rpc('login.poll', payload)
          if (!result.done) await new Promise(resolve => setTimeout(resolve, 100))
        } while (!result.done && Date.now() < deadline)
        assert.equal(result.done, true)
        assert.equal(result.success, scenario === 'success')
        assert.doesNotMatch(JSON.stringify(result), /fixture-mini|private fixture/)
        if (scenario === 'denied') assert.deepEqual(await rpc('login.poll', payload), result)
        else {
          await rpc('login.cancel', payload)
          const saved = (await list()).find(row => row.id === accountId)
          assert.ok(saved?.refreshable)
          const values = JSON.parse(fs.readFileSync(path.join(dataDir, 'channel-credentials.json'), 'utf8'))
          assert.equal(JSON.parse(values[saved.credentialRef]).access_token, 'fixture-mini-access')
          await rpc('account.delete', { accountId })
        }
      }
      const oauth = requests.slice(from).filter(row => row.pathname.includes('/oauth2/'))
      assert.ok(oauth.every(row => row.headers['x-ofm-fixture-host'] === 'account.minimax.io'))
      assert.equal(oauth.filter(row => row.pathname.endsWith('/device/code')).length, 1)
      if (scenario === 'success') {
        const polls = oauth.filter(row => row.pathname.endsWith('/token'))
        assert.equal(polls.length, 2)
        assert.ok(polls.every(row => row.body.user_code === 'fixture-mini' && row.body.code_verifier))
        assert.equal(polls[0].body.code_verifier, polls[1].body.code_verifier)
      }
      assert.equal((await list()).some(row => row.id === accountId), false)
    }
  })
  await check('账号轮询完成后凭据只在后端落盘，可修改、备份和删除', async () => {
    const started = await rpc('account.create', { provider: 'cline' })
    assert.ok(started.accountId && started.loginUrl)
    assert.equal(new URL(started.loginUrl).origin, fixture)
    assert.equal(JSON.stringify(started).includes('fixture-workos'), false)
    const deadline = Date.now() + 12000
    let completed
    while (Date.now() < deadline) {
      completed = await rpc('login.poll', { accountId: started.accountId, provider: 'cline' })
      if (completed.done) break
      await new Promise(resolve => setTimeout(resolve, 150))
    }
    assert.equal(completed.done, true)
    assert.equal(completed.success, true)
    assert.equal(JSON.stringify(completed).includes('fixture-new'), false)
    const loggedIn = (await rpc('account.list', { provider: 'cline' })).accounts.find(row => row.id === started.accountId)
    const credentials = JSON.parse(fs.readFileSync(path.join(dataDir, 'channel-credentials.json'), 'utf8'))
    assert.equal(JSON.parse(credentials[loggedIn.credentialRef]).access_token, 'workos:fixture-new')
    await rpc('account.update', { accountId: started.accountId, patch: { nickname: '新昵称', enabled: false } })
    await rpc('account.reorder', { provider: 'cline', orderedIds: [started.accountId, 'cline-fixture'] })
    const backup = await rpc('backup.export')
    assert.ok(Object.keys(backup.payload.credentials).length > 0)
    await rpc('account.delete', { accountId: started.accountId })
    assert.equal(JSON.parse(fs.readFileSync(path.join(dataDir, 'channel-credentials.json'), 'utf8'))[loggedIn.credentialRef], undefined)
    assert.equal((await rpc('account.list', { provider: 'cline' })).accounts.length, 1)
    await rpc('backup.import', { payload: backup.payload })
    assert.equal((await rpc('account.list', { provider: 'cline' })).accounts[0].nickname, '新昵称')
    assertUnsupportedDataPreserved()
  })
  await check('并行独立实例不共享账号、目录、授权或账本，重启保存设置', async () => {
    other = await startStandalone({ dataDir: otherDir, port: 0, refresh: false, logger: { warn() {}, info() {} } })
    await other.ready
    assert.equal((await other.channels.rpc({ method: 'account.list', payload: { provider: 'cline' } })).value.accounts.length, 0)
    assert.equal(other.channels.publicModelRows().length, 0)
    await service.close()
    service = await startStandalone({ dataDir, port: 0, refresh: false, logger: { warn() {}, info() {} } })
    await service.ready
    key = JSON.parse(fs.readFileSync(service.keyFile)).forwardKey
    await loginPrivileged()
    assert.equal((await rpc('account.list', { provider: 'cline' })).accounts[0].nickname, '新昵称')
    assert.equal((await rpc('credits.permanentLock', { provider: 'loomy' })).locked, true)
    assertUnsupportedDataPreserved()
    assert.equal(service.channels.providers.some(provider => unsupportedProviders.includes(provider)), false)
    assert.equal((await api('/v1/models')).value.data.some(row => unsupportedProviders.some(provider => row.id.startsWith(`${provider}/`))), false)
  })
  await check('客户端取消传播到真实渠道网络请求，服务关闭不会迟到写入凭据', async () => {
    const prior = await readStats()
    const controller = new AbortController()
    const started = new Promise(resolve => { hold = resolve })
    const request = service.runtime.complete({ model: 'cline/cline-free/mimo-v2.6-flash', signal: controller.signal, openAi: { messages: [{ role: 'user', content: 'cancel-fixture' }] } })
    request.catch(() => {})
    await Promise.race([started, new Promise((_, reject) => { const timer = setTimeout(() => reject(new Error('取消测试未收到上游请求')), 10000); timer.unref() })])
    controller.abort()
    await assert.rejects(request)
    const row = await singleFailure(prior)
    assert.equal(row.aborted, true)
    assert.equal(row.code, 'ABORTED')
    assert.equal(row.status, undefined)
    loginReady = false
    await rpc('account.create', { provider: 'cline' })
    await service.close()
    loginReady = true
    const before = fs.readFileSync(path.join(dataDir, 'channel-credentials.json'), 'utf8')
    await new Promise(resolve => setTimeout(resolve, 1300))
    assert.equal(cancelled, true)
    assert.equal(fs.readFileSync(path.join(dataDir, 'channel-credentials.json'), 'utf8'), before)
    assert.equal(fs.existsSync(path.join(dataDir, 'service.lock')), false)
  })
  await check('EAC 退出后迟到的状态响应不能恢复页面授权状态', async () => {
    const dir = path.join(scratch, 'status-eac')
    fs.mkdirSync(dir)
    fs.writeFileSync(path.join(dir, 'eac-user.json'), JSON.stringify({ token: 'fixture-old', login: 'fixture-old-user' }))
    let answer
    const eac = createStandaloneEac({
      dataDir: dir, credentialOf: () => ({ mode: 'worker', base: 'https://example.invalid/v1' }),
      fetch: async url => url.endsWith('/auth/status')
        ? new Promise(resolve => { answer = resolve })
        : new Response('{"ok":true}', { headers: { 'content-type': 'application/json' } }),
    })
    const reading = eac.status()
    assert.equal((await eac.logout()).ok, true)
    answer(new Response('{"authorized":true,"login":"fixture-old-user"}', { headers: { 'content-type': 'application/json' } }))
    assert.equal((await reading).authorized, false)
    assert.equal(eac.cached().login, '')
    assert.equal(eac.credential(), null)
    eac.dispose()
  })
  await check('EAC 取消会中断正在 prepare 的网络，不保存迟到授权', async () => {
    let resolveStarted
    const began = new Promise(resolve => { resolveStarted = resolve })
    let stored = false
    const dir = path.join(scratch, 'cancel-eac')
    fs.mkdirSync(dir)
    const eac = createStandaloneEac({
      dataDir: dir, credentialOf: () => ({ mode: 'worker', base: 'https://example.invalid/v1', signingSecret: 's'.repeat(32) }),
      fetch: async (_url, { signal }) => new Promise((resolve, reject) => {
        stored = true; resolveStarted(); signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true })
      }),
    })
    const starting = eac.start()
    await began
    eac.dispose()
    assert.equal((await starting).error, 'cancelled')
    assert.equal(stored, true)
    assert.equal(fs.existsSync(path.join(dir, 'eac-user.json')), false)
  })
  await check('EAC 浏览器首跳走 http，独立端自己登记仍走 https（#965）', async () => {
    const dir = path.join(scratch, 'browser-scheme')
    fs.mkdirSync(dir)
    const seen = []
    let opened = null
    const eac = createStandaloneEac({
      dataDir: dir, credentialOf: () => ({ mode: 'worker', base: 'https://64.178.100.105/eac/v1', signingSecret: 's'.repeat(32) }),
      fetch: async (url, { headers, redirect }) => {
        assert.equal(redirect, 'manual')
        assert.match(headers['x-ofm-login-challenge'], /^[A-Za-z0-9_-]{43}$/)
        seen.push(url)
        return new Response(null, { status: 302, headers: bindingHeaders })
      },
      openExternal: async url => { opened = url; return true },
    })
    const started = await eac.start()
    // The browser never holds the gateway's private CA, so the URL it opens
    // must be http even though the seal only ever stores an https base; the
    // product's own registration hop keeps https and the embedded root.
    assert.match(opened, /^http:\/\//, '系统浏览器拿到 http 首跳')
    assert.match(seen[0], /^https:\/\//, '独立端自己登记仍走 https')
    assert.equal(new URL(opened).host, new URL(seen[0]).host, '两跳指向同一网关')
    assert.equal(new URL(opened).pathname, new URL(seen[0]).pathname, '且同一路径')
    assert.equal(new URL(opened).searchParams.get('link'), new URL(seen[0]).searchParams.get('link'), '浏览器使用登记过的同一会话')
    assert.equal(started.url, opened)
    eac.dispose()
  })
} finally {
  await service?.close()
  await other?.close()
  upstream.closeAllConnections()
  await new Promise(resolve => upstream.close(resolve))
  lane.fetch = undefined
  fs.rmSync(scratch, { recursive: true, force: true })
}
console.log(`\nstandalone-channels: ${checks - failures}/${checks} checks passed`)
if (failures) process.exitCode = 1
