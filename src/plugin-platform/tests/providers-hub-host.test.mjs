// governance: not-registered Requires sibling ofm-extensions providers-hub candidate sources and loopback port 443; run locally.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import https from 'node:https'
import net from 'node:net'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { assertContract, validateContract } from '../../../packages/plugin-sdk/src/index.mjs'
import { createExtensionRuntime } from '../../extensions.js'
import { CANDIDATE_CAPABILITIES, prepareCandidateDirectory, openCandidateHost } from '../candidate.mjs'
import { createProductionNativeCandidate } from '../production.mjs'

const fixtureDir = fileURLToPath(new URL('../../../test-fixtures/transport/', import.meta.url))
const ca = fs.readFileSync(path.join(fixtureDir, 'loopback-cert.pem'))
const serverKey = fs.readFileSync(path.join(fixtureDir, 'providers-hub-loopback-key.pem'))
const serverCert = fs.readFileSync(path.join(fixtureDir, 'providers-hub-loopback-cert.pem'))
const extensionsRoot = fileURLToPath(new URL('../../../../ofm-extensions/', import.meta.url))

const providerSecrets = {
  'hub-astudio': { apiKey: 'astudio-session-key', sessionCookie: 'sso=fixture-cookie' },
  'hub-accio': { accessToken: 'accio-access-token' },
  'hub-lobsterai': { accessToken: 'lobster-access-token' },
  'hub-magicrew': { token: 'magic-jwt-token', organizationCode: 'org-cn', apiKey: 'magic-gateway-key' },
  'hub-magicrew-intl': { token: 'magic-intl-jwt', organizationCode: 'org-intl', apiKey: 'magic-intl-key' },
  'hub-autoclaw': { accessToken: 'autoclaw-global-token' },
  'hub-autoclaw-cn': { accessToken: 'autoclaw-cn-token' },
  'hub-loomy': { accessToken: 'loomy-access-token' },
  'hub-monkeycode': { apiKey: 'monkey-api-key', signingSecret: 'monkey-hmac-secret' },
  'hub-monkeycode-intl': { apiKey: 'monkey-intl-key', signingSecret: 'monkey-intl-secret' },
  'hub-qiniu': { apiKey: 'qiniu-bearer-key' },
}

const ssePayload = {
  'hub-astudio': { choices: [{ index: 0, delta: { content: 'astudio-ok' }, finish_reason: null }] },
  'hub-accio': { content: { parts: [{ text: 'accio-ok' }] }, usage_metadata: { prompt_token_count: 3, candidates_token_count: 2, total_token_count: 5 }, turn_complete: true },
  'hub-lobsterai': { choices: [{ index: 0, delta: { content: 'lobster-ok' }, finish_reason: null }] },
  'hub-magicrew': { choices: [{ index: 0, delta: { content: 'magic-ok' }, finish_reason: null }] },
  'hub-magicrew-intl': { choices: [{ index: 0, delta: { content: 'magic-intl-ok' }, finish_reason: null }] },
  'hub-autoclaw': { choices: [{ index: 0, delta: { content: 'autoclaw-ok' }, finish_reason: null }] },
  'hub-autoclaw-cn': { choices: [{ index: 0, delta: { content: 'autoclaw-cn-ok' }, finish_reason: null }] },
  'hub-loomy': { choices: [{ index: 0, delta: { content: 'loomy-ok' }, finish_reason: null }] },
  'hub-monkeycode': null,
  'hub-monkeycode-intl': null,
  'hub-qiniu': { choices: [{ index: 0, delta: { content: 'qiniu-ok' }, finish_reason: null }] },
}

function streamBody(providerId) {
  if (providerId.startsWith('hub-monkeycode')) {
    return [
      { type: 'message_start', message: { id: 'msg-1', usage: { input_tokens: 4, output_tokens: 1 } } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: providerId === 'hub-monkeycode' ? 'monkey-ok' : 'monkey-intl-ok' } },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } },
      { type: 'message_stop' },
    ].map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('')
  }
  const first = ssePayload[providerId]
  return [
    `data: ${JSON.stringify(first)}\n\n`,
    ...(providerId === 'hub-accio' ? [] : [`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } })}\n\n`]),
    'data: [DONE]\n\n',
  ].join('')
}

async function portAvailable(port) {
  const server = net.createServer()
  try {
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve) })
    await new Promise(resolve => server.close(resolve))
    return true
  } catch { return false }
}

test('providers-hub executes all eleven providers through real production candidate host', { skip: !(await portAvailable(443)) && 'loopback port 443 is busy' }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-hub-host-'))
  const requests = []
  let server
  let candidate, options, runtime, extensions
  t.after(async () => {
    await candidate?.close?.().catch(() => {})
    extensions?.dispose()
    await runtime?.native?.shutdown?.().catch(() => {})
    await options?.close?.().catch(() => {})
    if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) }
    fs.rmSync(root, { recursive: true, force: true })
  })

  server = https.createServer({ key: serverKey, cert: serverCert }, async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const rawBody = Buffer.concat(chunks).toString('utf8')
    const body = rawBody ? JSON.parse(rawBody) : undefined
    const host = req.headers.host
    requests.push({ host, url: req.url, method: req.method, headers: { ...req.headers }, body })
    if (host === 'agent.xfyun.cn' && req.url === '/xingchen-studio/bot/models/configs') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ code: 0, data: [
        { model: 'spark-x', base_url: 'https://maas-api.cn-huabei-1.xf-yun.com/v2', api_key: 'row-dynamic-key-spark' },
        { model: 'xopdsv4flash0731in', base_url: 'https://maas-api.cn-huabei-1.xf-yun.com/model-gateway/v1', api_key: 'row-dynamic-key-dsv4' },
      ] }))
      return
    }
    if (host === 'phoenix-gw.alibaba.com' && req.url === '/api/llm/config/v2') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: [{ modelList: [{ visible: true, modelCode: '1Drift-live-code-99', modelDisplayName: 'Live Qwen', contextWindow: 64000 }] }] }))
      return
    }
    if (host === 'lobsterai-server.youdao.com' && req.url === '/api/user/profile-summary') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ totalCreditsRemaining: 42 }))
      return
    }
    if (host === 'lobsterai-server.youdao.com' && req.url.startsWith('/fail/')) {
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end('{"error":"upstream internal"}')
      return
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(streamBody(Object.keys(providerSecrets).find(id => hostMatches(id, host)) ?? 'hub-lobsterai'))
  })
  server.on('tlsClientError', () => {})
  server.listen(443, '127.0.0.1')
  await once(server, 'listening')

  const resolveMap = Object.fromEntries(['astronstudio-api-volces-prod.xf-yun.com', 'maas-api.cn-huabei-1.xf-yun.com', 'agent.xfyun.cn', 'phoenix-gw.alibaba.com', 'lobsterai-server.youdao.com', 'i-magic-service.letsmagic.cn', 'magic-service.magicrew.ai', 'autoglm-api.autoglm.ai', 'autoglm-acceleration-api.zhipuai.cn', 'loomyad.xunfei.cn', 'proxy.monkeycode-ai.com', 'proxy.monkeycode-ai.net', 'api.qnaigc.com', 'api.qiniu.com'].map(host => [host, '127.0.0.1']))
  const network = { resolve: resolveMap, tls: { ca } }
  options = await createProductionNativeCandidate({
    extensionsRoot, packageIds: ['providers-hub'], dataDir: path.join(root, 'native'), logger: {},
    auth: { network, environment: {} },
  })
  options.network = network
  const directory = path.join(root, 'candidate')
  prepareCandidateDirectory(directory, options)
  extensions = createExtensionRuntime({ dataDir: directory, hostVersion: '2.9.3', nativeHost: CANDIDATE_CAPABILITIES, nativeSnapshot: options.snapshot })
  runtime = extensions
  candidate = await openCandidateHost({ directory, options, extensions, ready: extensions.init(), hostVersion: '2.9.3' })

  const accountRefs = {}
  for (const providerId of Object.keys(providerSecrets)) {
    const session = await candidate.dispatch({
      method: 'auth.begin', packageId: 'providers-hub', providerId,
      params: { methodId: 'api-key', input: providerSecrets[providerId] },
    })
    accountRefs[providerId] = session.accountRef
  }

  // Prime Accio live catalog so model slug maps to modelCode routeId.
  const accioModels = await candidate.dispatch({ method: 'models.list', packageId: 'providers-hub', providerId: 'hub-accio', params: { accountRef: accountRefs['hub-accio'] } })
  assert.equal(accioModels[0].upstreamId, '1Drift-live-code-99')

  const expectedText = {
    'hub-astudio': 'astudio-ok', 'hub-accio': 'accio-ok', 'hub-lobsterai': 'lobster-ok', 'hub-magicrew': 'magic-ok',
    'hub-magicrew-intl': 'magic-intl-ok', 'hub-autoclaw': 'autoclaw-ok', 'hub-autoclaw-cn': 'autoclaw-cn-ok',
    'hub-loomy': 'loomy-ok', 'hub-monkeycode': 'monkey-ok', 'hub-monkeycode-intl': 'monkey-intl-ok', 'hub-qiniu': 'qiniu-ok',
  }
  for (const providerId of Object.keys(providerSecrets)) {
    requests.length = 0
    const stream = await candidate.dispatch({
      method: 'request.execute', packageId: 'providers-hub', providerId,
      params: { request: { requestId: `exec-${providerId}`, accountRef: accountRefs[providerId], kind: 'chat', modelId: providerId === 'hub-accio' ? 'hub-accio/live-qwen' : `${providerId}/spark-x`, sessionId: 'session-1', turnId: 'turn-1', input: { model: providerId === 'hub-accio' ? 'hub-accio/live-qwen' : `${providerId}/spark-x`, messages: [{ role: 'user', content: 'hello hub' }], stream: true } } },
    })
    const events = []
    for await (const event of stream) {
      const valid = validateContract('ExecuteEvent', event)
      if (!valid.ok) throw new Error(`${providerId} invalid ExecuteEvent: ${JSON.stringify(event)} issues=${JSON.stringify(valid.issues)}`)
      events.push(event)
    }
    assert.equal(events.at(-1).type, 'finish', `${providerId} did not finish: ${JSON.stringify(events)}`)
    assert.deepEqual(events.map(event => event.sequence), events.map((_event, index) => index))
    const text = events.filter(event => event.type === 'text').map(event => event.payload.text).join('')
    assert.equal(text, expectedText[providerId], `${providerId} text mismatch`)

    const chatRequests = requests.filter(row => row.method === 'POST' && !(providerId === 'hub-accio' && row.url === '/api/llm/config/v2'))
    assert.equal(chatRequests.length, 1, `${providerId} expected one chat POST, got ${JSON.stringify(requests.map(row => [row.method, row.host, row.url]))}`)
    const sent = chatRequests[0]
    if (providerId === 'hub-astudio') {
      assert.equal(sent.url, '/v2/chat/completions')
      assert.equal(sent.headers.authorization, 'Bearer row-dynamic-key-spark')
    } else if (providerId === 'hub-accio') {
      assert.match(sent.url, /^\/api\/adk\/llm\/generateContent\?sg_k=[a-f0-9]{32}$/)
      assert.equal(sent.body.model, '1Drift-live-code-99')
      assert.equal(sent.body.token, providerSecrets['hub-accio'].accessToken)
      assert.match(sent.headers.utdid, /^accio[A-Za-z0-9]+$/)
      assert.equal(sent.headers.authorization, undefined)
    } else if (providerId.startsWith('hub-magicrew')) {
      assert.equal(sent.headers['organization-code'], providerSecrets[providerId].organizationCode)
      assert.equal(sent.headers.authorization, `Bearer ${providerSecrets[providerId].apiKey}`)
    } else if (providerId.startsWith('hub-autoclaw')) {
      assert.equal(sent.headers['x-authorization'], `Bearer ${providerSecrets[providerId].accessToken}`)
      assert.ok(sent.headers['x-auth-sign'])
      assert.equal(sent.body.model, 'spark-x')
    } else if (providerId.startsWith('hub-monkeycode')) {
      assert.equal(sent.headers['x-api-key'], providerSecrets[providerId].apiKey)
      assert.ok(sent.headers['x-ohmyagent-signature'])
    } else {
      const expectedBearer = providerSecrets[providerId].accessToken ?? providerSecrets[providerId].apiKey
      assert.equal(sent.headers.authorization, `Bearer ${expectedBearer}`)
      assert.equal(sent.body.model, 'spark-x')
    }
  }

  const quota = await candidate.dispatch({ method: 'usage.read', packageId: 'providers-hub', providerId: 'hub-lobsterai', params: { accountRef: accountRefs['hub-lobsterai'] } })
  assert.doesNotThrow(() => assertContract('UsageSnapshot', quota))
  assert.equal(quota.state, 'known')
  assert.equal(quota.windows.find(row => row.id === 'credits')?.remaining, 42)
})

function hostMatches(providerId, host) {
  const suffixes = {
    'hub-astudio': 'xf-yun.com', 'hub-accio': 'alibaba.com', 'hub-lobsterai': 'youdao.com', 'hub-magicrew': 'letsmagic.cn',
    'hub-magicrew-intl': 'magicrew.ai', 'hub-autoclaw': 'autoglm.ai', 'hub-autoclaw-cn': 'zhipuai.cn', 'hub-loomy': 'xunfei.cn',
    'hub-monkeycode': '.com', 'hub-monkeycode-intl': '.net', 'hub-qiniu': 'qnaigc.com',
  }
  if (providerId === 'hub-autoclaw') return host === 'autoglm-api.autoglm.ai'
  if (providerId === 'hub-monkeycode') return host === 'proxy.monkeycode-ai.com'
  if (providerId === 'hub-astudio') return host === 'maas-api.cn-huabei-1.xf-yun.com' || host === 'astronstudio-api-volces-prod.xf-yun.com'
  return host.endsWith(suffixes[providerId])
}
