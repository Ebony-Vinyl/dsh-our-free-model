/** Offline source regressions, run by channel-pack-test.mjs --source. */
import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'

const collect = async iterable => {
  const chunks = []
  for await (const chunk of iterable) chunks.push(chunk)
  return chunks
}
const textMessage = (role, text) => ({ role, content: [{ type: 'text', text }] })
const sse = frame => new Response(`data: ${JSON.stringify(frame)}\n\ndata: [DONE]\n\n`)
const answer = text => sse({ choices: [{ delta: { content: text }, finish_reason: 'stop' }] })

async function within(promise, label) {
  let timer
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${label} timed out`)), 1000) }),
    ])
  } finally { clearTimeout(timer) }
}

export async function verifyChannelPrFixes() {
  const { verifyChannelStorageCompatibility } = await import('./channel-storage-compat-test.mjs')
  await verifyChannelStorageCompatibility()
  await verifySystemPrompts()
  await verifyGatewayTeardown()
  await verifyZcodeOfficial4Contract()
  await verifyTraePlanIdentity()
}

async function verifySystemPrompts() {
  const { translateGeminiRequest } = await import('../vendor/channel-pack/src/gemini-messages.ts')
  const { buildMinimaxMessagesPayload } = await import('../vendor/channel-pack/src/minimax-messages.ts')
  const { collectHarnessSystem } = await import('../vendor/channel-pack/src/message-shape.ts')
  assert.equal(collectHarnessSystem([
    null, { role: 'system' }, { role: 'system', content: 'bare' },
    { role: 'system', content: [{ type: 'image' }, { type: 'text', text: 'one' }, { type: 'text', text: 'two' }] },
    textMessage('developer', 'metadata'),
  ]), 'bare\n\none\ntwo')
  const user = textMessage('user', 'hello')
  for (const [name, messages, system, expected] of [
    ['message only', [textMessage('system', 'sentinel'), user], undefined, 'sentinel'],
    ['field only', [user], 'sentinel', 'sentinel'],
    ['identical carriers', [textMessage('system', 'sentinel'), user], 'sentinel', 'sentinel'],
    ['distinct carriers', [textMessage('system', 'history'), user], 'field', 'field\n\nhistory'],
    ['multiple systems', [textMessage('system', 'one'), textMessage('system', 'two'), user], undefined, 'one\n\ntwo'],
    ['identical aggregate', [textMessage('system', 'one'), textMessage('system', 'two'), user], 'one\n\ntwo', 'one\n\ntwo'],
    ['empty carriers', [textMessage('system', ''), user], '', undefined],
    ['absent carriers', [user], undefined, undefined],
  ]) {
    const before = structuredClone(messages)
    const gemini = translateGeminiRequest({
      modelId: 'fixture', spec: { upstream: 'fixture', includeThoughts: false, thinkingBudget: -1 },
      messages, system, requestId: 'fixture-request',
    }).request
    const minimax = buildMinimaxMessagesPayload({ model: 'fixture', messages, system })
    assert.equal(gemini.systemInstruction?.parts.map(part => part.text).join('\n'), expected, `Gemini ${name}`)
    assert.equal(minimax.system, expected, `MiniMax ${name}`)
    assert.deepEqual(gemini.contents, [{ role: 'user', parts: [{ text: 'hello' }] }], `Gemini ${name}: conversation`)
    assert.deepEqual(minimax.messages, [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }], `MiniMax ${name}: conversation`)
    assert.deepEqual(messages, before, `${name}: input is preserved`)
    if (expected === undefined) {
      assert.equal('systemInstruction' in gemini, false)
      assert.equal('system' in minimax, false)
    }
  }
  console.log('ok  source PR #401: message/field/multiple/empty system prompts, identical-carrier deduplication, unchanged conversation')
}

async function verifyGatewayTeardown() {
  const { createOpenAiGateway } = await import('../vendor/channel-pack/src/openai-gateway/server.ts')
  for (const kind of ['idle', 'active-model-list', 'incomplete-headers', 'active-stream']) {
    const reserve = net.createServer()
    await new Promise(resolve => reserve.listen(0, '127.0.0.1', resolve))
    const port = reserve.address().port
    await new Promise(resolve => reserve.close(resolve))
    let entered, ended, streamSignal
    const started = new Promise(resolve => { entered = resolve })
    const streamEnded = new Promise(resolve => { ended = resolve })
    const gateway = createOpenAiGateway({
      env: { DSH_OPENAI_GATEWAY_PORT: String(port), DSH_OPENAI_GATEWAY_API_KEY: 'fixture-local-key' },
      logger: { info() {}, warn() {}, error() {} },
      llm: {
        listProviders: () => [{ id: 'fixture' }],
        listModels: async () => { entered(); return kind === 'active-model-list' ? new Promise(() => {}) : [] },
        resolveModelInfo: async () => ({}),
        async *stream(options) {
          streamSignal = options.signal
          try {
            yield { type: 'text-delta', index: 0, text: 'fixture-stream' }
            await new Promise(resolve => {
              if (streamSignal.aborted) resolve()
              else streamSignal.addEventListener('abort', resolve, { once: true })
              entered()
            })
          } finally { ended() }
        },
      },
    })
    let request, socket, closing
    const agent = new http.Agent({ keepAlive: true })
    try {
      await gateway.start()
      if (kind === 'incomplete-headers') {
        socket = net.connect(port, '127.0.0.1')
        socket.on('error', () => {})
        await within(new Promise(resolve => socket.once('connect', resolve)), `${kind}: connect`)
        socket.write('GET /v1/models HTTP/1.1\r\nHost: localhost\r\n')
        await new Promise(resolve => setTimeout(resolve, 20))
      } else {
        const complete = new Promise((resolve, reject) => {
          request = http.request({
            host: '127.0.0.1', port, agent,
            path: kind === 'active-stream' ? '/v1/chat/completions' : '/v1/models',
            method: kind === 'active-stream' ? 'POST' : 'GET',
            headers: { authorization: 'Bearer fixture-local-key', 'content-type': 'application/json' },
          }, response => {
            response.on('error', () => {})
            response.resume()
            response.once('end', resolve)
          })
          request.on('error', reject)
          request.end(kind === 'active-stream' ? JSON.stringify({
            model: 'fixture/model', messages: [{ role: 'user', content: 'hello' }], stream: true,
          }) : undefined)
        })
        void complete.catch(() => {})
        await within(kind === 'idle' ? complete : started, `${kind}: request`)
      }
      closing = gateway.close()
      await within(closing, `${kind}: close`)
      if (kind === 'active-stream') {
        assert.equal(streamSignal.aborted, true, 'gateway shutdown aborts upstream inference')
        await within(streamEnded, 'stream cancellation')
      }
      await gateway.close()
    } finally {
      request?.destroy()
      socket?.destroy()
      agent.destroy()
      await within(closing ?? gateway.close(), `${kind}: cleanup`)
    }
  }
  console.log('ok  source PR #405: idle/active/incomplete HTTP connections close within 1s, upstream stream aborted, repeated close safe')
}

/**
 * ZCode 4.0 客户端契约（2026-12-02 上游实测）：
 * - 官方 system 块 = [cliPrefix(35) / stable(1229) / environment+caller]，**上限 3 块**；
 *   多追加一块会得到 405 + code 3012 "This client is not supported"。
 * - 请求头必须带官方 4.0 的版本 / 通道 / agent / OS 头；旧 3.x 形态只会得到
 *   200 + {"code":0} 静默空回执。
 */
async function verifyZcodeOfficial4Contract() {
  const identity = await import('../vendor/channel-pack/src/zcode-identity.ts')
  const upstream = await import('../vendor/channel-pack/src/zcode-upstream.ts')
  const product = await import('../vendor/channel-pack/src/zcode-product.ts')

  assert.equal(identity.OFFICIAL_CLI_PREFIX, 'You are ZCode, an interactive agent')
  assert.equal(identity.OFFICIAL_CLI_PREFIX.length, 35)
  assert.equal(identity.OFFICIAL_STABLE_SECTIONS.join('\n\n').length, 1229)
  assert.equal(identity.OFFICIAL_IDENTITY_CHARS, 1264)

  const blocks = identity.buildZcodeSystemBlocks('caller prompt', { cwd: '/tmp', model: 'GLM-5.4' })
  assert.equal(blocks.length, 3, '4.0 caps system at 3 blocks; appending a 4th yields 405/3012')
  assert.equal(blocks[0].text, identity.OFFICIAL_CLI_PREFIX)
  assert.deepEqual(blocks[1].cache_control, { type: 'ephemeral' })
  assert.ok(blocks[2].text.startsWith('# Environment'))
  assert.ok(blocks[2].text.includes('caller prompt'), 'caller system must be merged into the environment block')
  assert.equal(identity.buildZcodeSystemBlocks(undefined, { cwd: '/tmp' }).length, 3)

  const headers = upstream.buildZcodeHeaders({ device_mid: 'device-mid', app_version: '3.14.3' })
  assert.equal(headers['X-ZCode-App-Version'], '4.0.0', 'stale credential app_version must be overridden')
  assert.equal(headers['User-Agent'], 'ZCode/4.0.0')
  assert.equal(headers['X-Release-Channel'], 'production')
  assert.equal(headers['X-Title'], 'Z Code@cli')
  assert.equal(headers['X-ZCode-Agent'], 'glm')
  assert.equal(headers['X-Os-Category'], process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'macos' : 'linux')
  assert.ok(typeof headers['X-Os-Version'] === 'string' && headers['X-Os-Version'].length > 0)

  const ids = product.ZCODE.fallbackModels.map((model) => model.id)
  assert.ok(ids.includes('GLM-5.4'), 'Start Plan catalog must expose GLM-5.4')
  assert.ok(!ids.includes('GLM-5.3'), 'GLM-5.3 was removed from the 4.0 Start Plan catalog')
  console.log('ok  source ZCode 4.0: 35-char prefix + 1229-char stable, 3 system blocks, official headers, GLM-5.4 catalog')
}

/**
 * TRAE 1005 = 模型级套餐/身份准入拒绝（`access.data.identity_list` 不含免费身份 0）：
 * - 对话模型目录必须隐藏这类模型（设置页仍保留，可重新打开）；
 * - 1005 不换号、不写 1h 冷却；文案要说明「与积分无关」。
 */
async function verifyTraePlanIdentity() {
  const trae = await import('../vendor/channel-pack/src/trae.ts')
  const errors = await import('../vendor/channel-pack/src/trae-errors.ts')

  const entry = (identityList) => ({
    display_contact_config: JSON.stringify({ access: { enable: true, data: { identity_list: identityList } } }),
  })
  assert.deepEqual(trae.readAccessIdentities(entry([0, 5, 1, 2, 3, 100])), [0, 5, 1, 2, 3, 100])
  assert.equal(trae.isTraePlanRestricted({ id: 'glm-5.3-flash', accessIdentities: [0, 5, 1] }), false)
  assert.equal(trae.isTraePlanRestricted({ id: 'glm-5.4', accessIdentities: [5, 1, 2, 3, 100] }), true)
  assert.equal(trae.isTraePlanRestricted({ id: 'unknown' }), false, 'missing identity list must stay visible')

  assert.equal(errors.classifyTraeError(200, '{"code":1005}'), 'hard-plan', 'a bare 1005 must classify without the plan word')
  assert.equal(errors.classifyTraeError(200, '{"code":1005} plan limit reached'), 'hard-plan')
  assert.equal(errors.classifyTraeError(200, '{"code":4008}'), 'quota-exceeded')
  assert.equal(errors.classifyTraeError(200, '4008 and 4011'), 'quota-exceeded')
  assert.equal(errors.shouldRotateTraeAccount('hard-plan'), false, 'plan rejection is account-wide; rotation cannot help')
  assert.equal(errors.recordsTraeRateLimit('hard-plan'), false, 'plan rejection must not write a 1h cooldown')
  assert.equal(errors.shouldRotateTraeAccount('soft-rate'), true)
  assert.equal(errors.recordsTraeRateLimit('quota-exceeded'), true)
  console.log('ok  source TRAE plan identity: identity_list parsed, 1005 = hard-plan, no rotation/cooldown, catalog filter')
}

