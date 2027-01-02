/**
 * Regression: the opt-in TRAE remote chat-session transport
 * (`DSH_TRAE_REMOTE_SESSION=1`).
 *
 * Uses a local `node:http` server only — no outbound network. The server
 * asserts the create-session body/headers, then streams synthetic remote SSE
 * frames (`plan_item` with cumulative thoughts, `token_usage`, `done`, `error`).
 * The translated SOLO frames are parsed back with the same shape the adapter's
 * `consumeSse` consumes.
 *
 * Run alone: node scripts/trae-remote-session-test.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import { registerHooks } from 'node:module'
import { fileURLToPath } from 'node:url'

const sourceRoot = new URL('../vendor/channel-pack/src/', import.meta.url).href
const ts = (await import('typescript')).default

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL?.startsWith(sourceRoot) && specifier.endsWith('.js')) {
      const url = new URL(specifier.replace(/\.js$/, '.ts'), context.parentURL).href
      if (fs.existsSync(fileURLToPath(url))) return { url, shortCircuit: true }
    }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    if (url.startsWith(sourceRoot) && url.endsWith('.ts')) {
      const source = fs.readFileSync(fileURLToPath(url), 'utf8')
      return {
        format: 'module',
        source: ts.transpileModule(source, {
          compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
          fileName: fileURLToPath(url),
        }).outputText,
        shortCircuit: true,
      }
    }
    return nextLoad(url, context)
  },
})

const {
  TRAE_REMOTE_SESSION_DEFAULT_BASE_URL,
  buildTraeRemoteSessionBody,
  isTraeRemoteSessionApplicable,
  isTraeRemoteSessionEnabled,
  sendTraeRemoteSession,
  traeRemoteSessionBaseUrl,
} = await import('../vendor/channel-pack/src/trae-remote-session.ts')
const { traeChatDeviceId, traeChatMachineId } = await import('../vendor/channel-pack/src/trae.ts')

const accessToken = 'fixture-access-token-not-a-real-jwt'
const credential = {
  access_token: accessToken,
  refresh_token: '',
  uid: '4056564292660009',
  machine_id: 'a'.repeat(64),
  device_id: 'b'.repeat(32),
}

const requests = []
let mode = 'ok'
let activeClose = Promise.resolve()
let resolveActiveClose = () => {}

function frame(event, data) {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
}

const okFrames = [
  frame('plan_item', { id: 'plan_a', thought: 'Hello' }),
  frame('plan_item', { id: 'plan_a', thought: 'Hello world' }),
  frame('plan_item', { id: 'plan_b', thought: '!' }),
  frame('plan_item', { id: 'plan_b', thought: '! Done' }),
  frame('plan_item', { id: 'plan_c', thought: '' }),
  // Shorter than the previous cumulative thought for plan_a: must be ignored.
  frame('plan_item', { id: 'plan_a', thought: 'Hello wor' }),
  frame('token_usage', { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 }),
  frame('done', { finish_reason: 'stop' }),
]

const server = http.createServer((req, res) => {
  const chunks = []
  req.on('data', (chunk) => chunks.push(chunk))
  req.on('end', () => {
    const url = new URL(req.url, 'http://127.0.0.1')
    const record = {
      method: req.method,
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      headers: req.headers,
      body: Buffer.concat(chunks).toString('utf8'),
    }
    requests.push(record)

    if (req.method === 'POST' && url.pathname.endsWith('/chat_sessions')) {
      if (mode === 'bad-create') {
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end('{"error":{"code":500,"message":"fixture create failure"}}')
        return
      }
      if (mode === 'create-code') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ code: 4008, message: 'quota exceeded' }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        code: 0,
        data: { chat_session_id: 'sess-1', status: 2, message_id: 'msg-1', remote_project_id: 'rp-1' },
        message: 'success',
      }))
      return
    }

    if (req.method === 'GET' && url.pathname.endsWith('/events')) {
      if (mode === 'bad-events') {
        res.writeHead(500)
        res.end()
        return
      }
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      res.flushHeaders()
      if (mode === 'hold' || mode === 'idle') {
        activeClose = new Promise((resolve) => {
          let settled = false
          resolveActiveClose = () => {
            if (settled) return
            settled = true
            resolve()
          }
          res.on('close', resolveActiveClose)
        })
      }
      if (mode === 'idle') return
      if (mode === 'hold') {
        res.write(frame('plan_item', { id: 'hold', thought: 'partial' }))
        return
      }
      if (mode === 'error') {
        res.end(frame('error', { code: 4008, message: 'quota exceeded' }))
        return
      }
      let index = 0
      const writeNext = () => {
        if (index >= okFrames.length) {
          res.end()
          return
        }
        const current = okFrames[index]
        index += 1
        const middle = Math.floor(current.length / 2)
        // Split every frame across two writes to exercise the line buffer.
        res.write(current.slice(0, middle))
        setTimeout(() => {
          res.write(current.slice(middle))
          setTimeout(writeNext, 2)
        }, 2)
      }
      writeNext()
      return
    }

    res.writeHead(404)
    res.end()
  })
})

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const origin = `http://127.0.0.1:${server.address().port}`
const baseUrl = `${origin}/api/remote/v1`

function parseSoloFrames(text) {
  const frames = []
  let event = ''
  let dataLines = []
  for (const line of text.split('\n')) {
    if (line.length === 0) {
      if (event.length > 0 || dataLines.length > 0) {
        frames.push({
          event: event.length > 0 ? event : 'message',
          data: dataLines.length > 0 ? JSON.parse(dataLines.join('\n')) : undefined,
        })
      }
      event = ''
      dataLines = []
      continue
    }
    if (line.startsWith('event:')) event = line.slice(6).trim()
    else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart())
  }
  return frames
}

function makeRequest(overrides = {}) {
  return {
    model: 'deepseek-v4.1-flash',
    configName: 'deepseek-v4.1-flash',
    messages: [{ role: 'user', content: 'hi' }],
    ...overrides,
  }
}

function reset(nextMode = 'ok') {
  mode = nextMode
  requests.length = 0
  activeClose = Promise.resolve()
  resolveActiveClose = () => {}
}

function enable() {
  process.env.DSH_TRAE_REMOTE_SESSION = '1'
  process.env.DSH_TRAE_REMOTE_BASE_URL = baseUrl
}

function warningsFor() {
  const warnings = []
  return { warnings, logger: { warn: (message) => warnings.push(message) } }
}

let passed = 0
function ok(label, detail = '') {
  passed += 1
  console.log(`ok ${passed} - ${label}${detail === '' ? '' : ` (${detail})`}`)
}

try {
  // 1. Default off: no socket, no request.
  delete process.env.DSH_TRAE_REMOTE_SESSION
  delete process.env.DSH_TRAE_REMOTE_BASE_URL
  assert.equal(isTraeRemoteSessionEnabled(), false)
  assert.equal(traeRemoteSessionBaseUrl(), TRAE_REMOTE_SESSION_DEFAULT_BASE_URL)
  for (const value of ['1', 'true', 'yes', ' TRUE ']) {
    process.env.DSH_TRAE_REMOTE_SESSION = value
    assert.equal(isTraeRemoteSessionEnabled(), true, `enabled for ${value}`)
  }
  for (const value of ['0', 'no', '', 'false']) {
    process.env.DSH_TRAE_REMOTE_SESSION = value
    assert.equal(isTraeRemoteSessionEnabled(), false, `disabled for ${value}`)
  }
  delete process.env.DSH_TRAE_REMOTE_SESSION
  reset()
  assert.equal(await sendTraeRemoteSession(credential, makeRequest()), undefined)
  assert.equal(requests.length, 0)
  ok('disabled transport makes no request')

  // 2. Base URL override normalization.
  process.env.DSH_TRAE_REMOTE_BASE_URL = `${baseUrl}/`
  assert.equal(traeRemoteSessionBaseUrl(), baseUrl)
  assert.equal(traeRemoteSessionBaseUrl('http://example.invalid/remote///'), 'http://example.invalid/remote')
  delete process.env.DSH_TRAE_REMOTE_BASE_URL
  ok('base URL env/default normalization')

  // 3. Applicability: pure text only.
  assert.equal(isTraeRemoteSessionApplicable({ messages: [{ role: 'user', content: 'hi' }] }), true)
  assert.equal(isTraeRemoteSessionApplicable({ messages: [] }), false)
  assert.equal(isTraeRemoteSessionApplicable({
    messages: [{ role: 'user', content: 'hi' }],
    tools: [{ name: 'read' }],
  }), false)
  assert.equal(isTraeRemoteSessionApplicable({
    messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } }] }],
  }), false)
  assert.equal(isTraeRemoteSessionApplicable({
    messages: [{ role: 'tool', content: 'result' }],
  }), false)
  assert.equal(isTraeRemoteSessionApplicable({
    messages: [{ role: 'assistant', content: '', tool_calls: [{ id: 'call_1' }] }],
  }), false)
  ok('pure-text applicability gate')

  // 4. Body/header contract + exact cumulative-thought deltas.
  enable()
  reset()
  const { warnings, logger } = warningsFor()
  const response = await sendTraeRemoteSession(credential, makeRequest({ logger }))
  assert.ok(response)
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('content-type'), 'text/event-stream')
  const soloText = await response.text()
  const soloFrames = parseSoloFrames(soloText)

  const outputDeltas = soloFrames
    .filter((item) => item.event === 'output')
    .map((item) => item.data.response)
  assert.deepEqual(outputDeltas, ['Hello', ' world', '!', ' Done'])
  assert.equal(outputDeltas.join(''), 'Hello world! Done')
  assert.deepEqual(
    soloFrames.find((item) => item.event === 'token_usage').data,
    { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 },
  )
  assert.deepEqual(
    soloFrames.find((item) => item.event === 'done').data,
    { finish_reason: 'stop' },
  )
  assert.equal(soloFrames.some((item) => item.event === 'error'), false)
  assert.equal(warnings.length, 0)

  assert.equal(requests.length, 2)
  const post = requests.find((item) => item.method === 'POST')
  const get = requests.find((item) => item.method === 'GET')
  assert.ok(post && get)
  assert.equal(post.path, '/api/remote/v1/chat_sessions')
  assert.equal(get.path, '/api/remote/v1/chat_sessions/sess-1/events')
  assert.equal(get.query.reply_to_message_id, 'msg-1')

  const expectedHeaders = {
    authorization: `Cloud-IDE-JWT ${accessToken}`,
    'x-ide-token': accessToken,
    'content-type': 'application/json',
    accept: 'text/event-stream',
    'x-user-region': 'CN',
    'x-device-id': traeChatDeviceId(credential),
    'x-machine-id': traeChatMachineId(credential),
    'x-app-version': '3.4.38',
    'x-ide-version': '3.4.38',
    'x-ide-version-code': '20261124',
    'package-type': 'stable_cn',
    'user-agent': 'TraeClient/TTNet',
  }
  for (const [name, value] of Object.entries(expectedHeaders)) {
    assert.equal(post.headers[name], value, `POST header ${name}`)
    assert.equal(get.headers[name], value, `GET header ${name}`)
  }
  assert.match(post.headers['x-request-id'], /^req_[0-9a-f-]{36}$/)
  assert.match(get.headers['x-request-id'], /^req_[0-9a-f-]{36}$/)
  assert.notEqual(post.headers['x-request-id'], get.headers['x-request-id'])

  const body = JSON.parse(post.body)
  assert.equal(body.mode, 'code')
  assert.equal(body.environment_id, 'default')
  assert.equal(body.env, 'remote')
  assert.equal(body.auto_create_project, false)
  assert.equal(body.origin, 'web')
  assert.equal(body.initial_message.chat_session_id, '')
  assert.deepEqual(body.initial_message.content, [])
  assert.equal(body.initial_message.model_name, 'deepseek-v4.1-flash')
  assert.equal(body.initial_message.agent_type, 'solo_agent_remote')
  assert.equal(body.initial_message.agent_id, 'solo_agent_remote')
  assert.equal(body.initial_message.model_selection_strategy, 'manual')
  assert.deepEqual(
    JSON.parse(body.initial_message.query),
    [{ type: 'text', data: { content: 'hi' } }],
  )
  assert.equal(body.initial_message.custom_model.config_name, 'deepseek-v4.1-flash')
  assert.equal(body.initial_message.custom_model.is_custom_model, false)
  const common = JSON.parse(body.initial_message.common_params)
  assert.equal(common.user_unique_id, credential.uid)
  assert.equal(common.biz_user_id, credential.uid)
  assert.equal(common.region, 'CN')
  assert.equal(common.scope, 'marscode-cn')
  assert.equal(common.tenant, 'marscode')
  assert.equal(common.web_id, undefined)
  assert.equal(common.solo_chat_mode, 'code')
  assert.equal(common.app_version, '3.4.38')
  assert.equal(post.body.includes(accessToken), false)
  ok('create body/headers and cumulative plan_item translation')

  // 5. Multi-turn transcript + system prompt (no socket).
  const transcriptBody = buildTraeRemoteSessionBody(credential, {
    model: 'alias__dev',
    configName: 'base-model',
    system: 'be brief',
    messages: [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: [{ type: 'text', text: 'hello' }] },
      { role: 'user', content: 'again' },
    ],
  })
  assert.equal(transcriptBody.initial_message.model_name, 'alias__dev')
  assert.equal(transcriptBody.initial_message.custom_model.config_name, 'base-model')
  assert.deepEqual(
    JSON.parse(transcriptBody.initial_message.query),
    [{ type: 'text', data: { content: '[System]\nbe brief\n\nhi\n\n[Assistant]\nhello\n\nagain' } }],
  )
  const overriddenBody = buildTraeRemoteSessionBody(credential, {
    model: 'm',
    messages: [{ role: 'user', content: 'hi' }],
    identity: { web_id: 'web-fixture', region: 'SG', scope: 'marscode-sg' },
  })
  const overriddenCommon = JSON.parse(overriddenBody.initial_message.common_params)
  assert.equal(overriddenCommon.web_id, 'web-fixture')
  assert.equal(overriddenCommon.region, 'SG')
  assert.equal(overriddenCommon.scope, 'marscode-sg')
  assert.equal(overriddenCommon.tenant, 'marscode')
  ok('multi-turn transcript and system prompt')

  // 6. Upstream error mapping.
  reset('error')
  const errorResponse = await sendTraeRemoteSession(credential, makeRequest())
  assert.ok(errorResponse)
  const errorFrames = parseSoloFrames(await errorResponse.text())
  assert.equal(errorFrames.length, 1)
  assert.equal(errorFrames[0].event, 'error')
  assert.deepEqual(errorFrames[0].data, { code: 4008, message: 'quota exceeded' })
  ok('upstream error event maps code/message')

  // 7. Create-session failure falls back without a GET.
  reset('bad-create')
  const createFailure = warningsFor()
  assert.equal(await sendTraeRemoteSession(credential, makeRequest({ logger: createFailure.logger })), undefined)
  assert.equal(requests.length, 1)
  assert.equal(requests[0].method, 'POST')
  assert.equal(createFailure.warnings.length, 1)
  assert.match(createFailure.warnings[0], /create session failed \(HTTP 500\)/)
  assert.equal(createFailure.warnings[0].includes(accessToken), false)
  ok('create failure warns and returns undefined')

  // 8. Non-zero create code falls back with a business code, no body leak.
  reset('create-code')
  const codeFailure = warningsFor()
  assert.equal(await sendTraeRemoteSession(credential, makeRequest({ logger: codeFailure.logger })), undefined)
  assert.equal(requests.length, 1)
  assert.match(codeFailure.warnings[0], /create session failed \(code=4008\)/)
  assert.equal(codeFailure.warnings[0].includes('quota exceeded'), false)
  ok('create business-code failure omits upstream body')

  // 9. Event-stream connection failure falls back.
  reset('bad-events')
  const eventFailure = warningsFor()
  assert.equal(await sendTraeRemoteSession(credential, makeRequest({ logger: eventFailure.logger })), undefined)
  assert.equal(requests.length, 2)
  assert.match(eventFailure.warnings[0], /events stream failed \(HTTP 500\)/)
  ok('event-stream connection failure warns and returns undefined')

  // 10. No request when enabled but inapplicable.
  enable()
  reset()
  assert.equal(await sendTraeRemoteSession(credential, makeRequest({
    tools: [{ name: 'read' }],
  })), undefined)
  assert.equal(await sendTraeRemoteSession(credential, makeRequest({
    messages: [{ role: 'user', content: [{ type: 'image', data: 'AA==' }] }],
  })), undefined)
  assert.equal(requests.length, 0)
  ok('inapplicable request is rejected before any request')

  // 11. External abort during the stream rejects the consumer and closes upstream.
  reset('hold')
  const abortController = new AbortController()
  const abortResponse = await sendTraeRemoteSession(credential, makeRequest({ signal: abortController.signal }))
  assert.ok(abortResponse)
  const abortReader = abortResponse.body.getReader()
  const firstAbortChunk = await abortReader.read()
  assert.equal(firstAbortChunk.done, false)
  const firstAbortText = new TextDecoder().decode(firstAbortChunk.value)
  assert.match(firstAbortText, /event: output/)
  abortController.abort()
  await assert.rejects(abortReader.read(), (error) => error?.name === 'AbortError')
  await Promise.race([
    activeClose,
    new Promise((_, reject) => setTimeout(() => reject(new Error('upstream did not close after abort')), 2_000)),
  ])
  ok('external abort rejects the stream and cancels upstream')

  // 12. Consumer cancellation releases the upstream reader.
  reset('hold')
  const cancelResponse = await sendTraeRemoteSession(credential, makeRequest())
  assert.ok(cancelResponse)
  const cancelReader = cancelResponse.body.getReader()
  await cancelReader.read()
  await cancelReader.cancel()
  await Promise.race([
    activeClose,
    new Promise((_, reject) => setTimeout(() => reject(new Error('upstream did not close after cancel')), 2_000)),
  ])
  ok('consumer cancel releases the upstream reader')

  // 13. Total timeout surfaces an error frame.
  reset('hold')
  const timeoutResponse = await sendTraeRemoteSession(credential, makeRequest({
    timeoutMs: 120,
    idleTimeoutMs: 5_000,
  }))
  assert.ok(timeoutResponse)
  const timeoutFrames = parseSoloFrames(await timeoutResponse.text())
  assert.equal(timeoutFrames[0].event, 'output')
  assert.deepEqual(timeoutFrames[0].data, { response: 'partial' })
  assert.equal(timeoutFrames.at(-1).event, 'error')
  assert.match(timeoutFrames.at(-1).data.message, /timed out/)
  ok('total stream timeout maps to an error frame')

  // 14. Idle timeout surfaces a distinct error frame.
  reset('idle')
  const idleResponse = await sendTraeRemoteSession(credential, makeRequest({
    timeoutMs: 5_000,
    idleTimeoutMs: 100,
  }))
  assert.ok(idleResponse)
  const idleFrames = parseSoloFrames(await idleResponse.text())
  assert.equal(idleFrames.length, 1)
  assert.equal(idleFrames[0].event, 'error')
  assert.match(idleFrames[0].data.message, /idle timeout/)
  ok('idle stream timeout maps to an error frame')
} finally {
  delete process.env.DSH_TRAE_REMOTE_SESSION
  delete process.env.DSH_TRAE_REMOTE_BASE_URL
  server.closeAllConnections?.()
  await new Promise((resolve) => server.close(resolve))
}

console.log(`\n${passed} checks passed`)
