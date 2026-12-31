import { createAccountHealth, healthId } from '../src/account-health.js'
/** Offline regressions run inside channel-pack-test.mjs --source. */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const collect = async stream => { const chunks = []; for await (const chunk of stream) chunks.push(chunk); return chunks }
const text = (role, value) => ({ role, content: [{ type: 'text', text: value }] })
const identity = 'You are an AI agent powered by DeepSeek Harness.'
const oldIdentity = 'You are an AI agent, powered by DeepSeek Harness.'
const neutral = 'You are an AI assistant.'
const answer = () => new Response('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')
const delay = ms => new Promise(resolve => setTimeout(resolve, ms))

export async function verifyChannelCompatibility({ adapters, outletState, ctx }) {
  const { QoderAdapter } = await import('../vendor/channel-pack/src/qoder-adapter.ts')
  const { QoderEncryptedInfer, buildQoderInferPayload } = await import('../vendor/channel-pack/src/qoder-wasm.ts')
  const { QODER_CN } = await import('../vendor/channel-pack/src/qoder-product.ts')
  const { GeminiAdapter } = await import('../vendor/channel-pack/src/gemini-adapter.ts')
  const { compatibleHarnessPromptMessage } = await import('../vendor/channel-pack/src/harness-identity.ts')
  const { TraeAdapter } = await import('../vendor/channel-pack/src/trae-adapter.ts')
  const { TRAE } = await import('../vendor/channel-pack/src/trae-product.ts')
  const { traeMaxModeFields, parseTraeBatchModelList } = await import('../vendor/channel-pack/src/trae.ts')
  const create = QoderEncryptedInfer.create
  const headersTimeout = process.env.DSH_QODER_HEADERS_TIMEOUT_MS
  const previousOutlet = { active: outletState.active, respond: outletState.respond }
  const options = { provider: 'qoder', model: 'qfmodel', messages: [text('user', 'hello')] }
  const credential = { access_token: 'fixture', machine_id: 'fixture', uid: 'fixture' }
  try {
    // Inspect the actual options captured by the mounted registrations. Merely
    // testing createChannelFetch cannot detect an adapter that never received it.
    outletState.active = true
    const seen = []
    outletState.respond = async (input, init) => {
      seen.push([String(input), init.body])
      return new Response('proxied')
    }
    for (const provider of ['qoder', 'qodercn', 'trae']) {
      assert.equal(await (await adapters.get(provider).fetchImpl('https://fixture.invalid/infer', {
        method: 'POST', body: provider,
      })).text(), 'proxied')
    }
    assert.deepEqual(seen.map(row => row[1]), ['qoder', 'qodercn', 'trae'])
    outletState.active = previousOutlet.active
    outletState.respond = previousOutlet.respond
    console.log('ok  #910: mounted Qoder/QoderCN/TRAE use the configured outlet')

    // Mock only encryption, retaining the actual adapter -> payload builder ->
    // fetch boundary. No real user, machine token, credentials or network.
    QoderEncryptedInfer.create = async () => ({
      prepareInfer(ask) {
        return { url: 'https://fixture.invalid/infer', headers: {}, body: JSON.stringify(buildQoderInferPayload(ask, 'fixture')) }
      },
      dispose() {},
    })
    for (const product of [undefined, QODER_CN]) {
      let sent
      const samples = []
      const adapter = new QoderAdapter({ credentialRef: 'FIXTURE', product,
        accountPool: { health: createAccountHealth({ emit: row => samples.push(row) }) },
        currentAccountId: () => 'agent',
        resolveCredential: async () => credential, refresh: async () => { throw new Error('unexpected refresh') },
        fetchImpl: async (_url, init) => { sent = JSON.parse(init.body); return answer() },
      })
      const messages = [text('system', `before ${oldIdentity} after`), text('developer', identity),
        text('user', identity), text('assistant', oldIdentity)]
      const before = structuredClone(messages)
      await collect(adapter.stream({ ...options, messages, system: `prefix\n${identity}\nsuffix` }))
      assert.deepEqual(samples.map(row => [row.account, row.kind]), [[healthId('channel', product?.id ?? 'qoder', 'agent'), 'ok']])
      assert.equal(sent.system[0].text, `prefix\n${neutral}\nsuffix`)
      assert.equal(sent.messages.find(row => row.role === 'system').content, `before ${neutral} after`)
      assert.equal(sent.messages.find(row => row.role === 'user').content, identity)
      assert.equal(sent.messages.find(row => row.role === 'assistant').content, oldIdentity)
      assert.equal(sent.messages.some(row => row.role === 'developer'), false, 'existing metadata omission is retained')
      assert.deepEqual(messages, before)
    }
    let geminiSent
    const gemini = new GeminiAdapter({ credentialRef: 'FIXTURE', project: 'fixture-project',
      resolveCredential: async () => ({ access_token: 'fixture', refresh_token: 'fixture', project_id: 'fixture-project' }),
      refresh: async () => {},
      fetchImpl: async (_url, init) => {
        geminiSent = JSON.parse(init.body)
        return new Response('data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"text":"ok"}]},"finishReason":"STOP"}]}}\n\n')
      },
    })
    const geminiMessages = [text('system', `before ${oldIdentity} after`), text('developer', identity), text('user', identity)]
    const geminiBefore = structuredClone(geminiMessages)
    await collect(gemini.stream({ provider: 'gemini', model: gemini.listAllModels()[0].id,
      messages: geminiMessages, system: `prefix\n${identity}\nsuffix` }))
    assert.equal(geminiSent.request.systemInstruction.parts[0].text, `prefix\n${neutral}\nsuffix\n\nbefore ${neutral} after`)
    assert.equal(geminiSent.request.contents[0].parts[0].text, identity)
    assert.deepEqual(geminiMessages, geminiBefore)
    for (const role of ['system', 'developer']) {
      assert.equal(compatibleHarnessPromptMessage(text(role, identity)).content[0].text, neutral)
    }
    for (const role of ['user', 'assistant', 'tool']) {
      const row = text(role, identity)
      assert.equal(compatibleHarnessPromptMessage(row), row)
    }
    const unrelated = text('system', 'You are an AI agent powered by DeepSeek Harness')
    assert.equal(compatibleHarnessPromptMessage(unrelated), unrelated, 'only the two complete default sentences change')
    console.log('ok  #931/#902: real Qoder/QoderCN/Gemini outbound payloads normalize only default system identities')

    // #951's direct WASM probe used a different tools shape from the adapter.
    // Exercise the real boundary, including its SSE envelope, before deciding
    // that a provider response is a local transport failure or retry loop.
    const tool = { name: 'fixture_read', description: 'Read a fixture', parameters: {
      type: 'object', properties: { path: { type: 'string' } }, required: ['path'],
    } }
    const envelope = body => `data: ${JSON.stringify({ body: JSON.stringify(body) })}\n\n`
    let toolPayload, toolRequests = 0
    const withTools = new QoderAdapter({ credentialRef: 'FIXTURE', resolveCredential: async () => credential,
      refresh: async () => { throw new Error('tools must not refresh credentials') },
      fetchImpl: async (_url, init) => {
        toolRequests++
        toolPayload = JSON.parse(init.body)
        return new Response(envelope({ choices: [{ delta: { tool_calls: [{ index: 0,
          id: 'fixture-call', type: 'function', function: { name: tool.name, arguments: '{"path":"a"}' },
        }] }, finish_reason: 'tool_calls' }] }) + 'data: [DONE]\n\n')
      },
    })
    const toolChunks = await collect(withTools.stream({ ...options, tools: [tool] }))
    assert.deepEqual(toolPayload.tools, [{ type: 'function', function: tool }])
    assert.equal(toolChunks.at(-1).reason.kind, 'tool-calls')
    assert.equal(toolRequests, 1)
    for (const business of [
      { code: 'provider_error', message: 'fixture provider rejected tools', type: 'model_error' },
      { error: { code: 'provider_error', message: 'fixture nested provider error' } },
    ]) {
      let requests = 0, refreshes = 0
      const failing = new QoderAdapter({ credentialRef: 'FIXTURE', resolveCredential: async () => credential,
        refresh: async () => { refreshes++ },
        fetchImpl: async () => { requests++; return new Response(envelope(business)) },
      })
      await assert.rejects(collect(failing.stream({ ...options, tools: [tool] })), error =>
        error.code === 'SERVER' && /provider/.test(error.message) && !/transport error/.test(error.message))
      assert.equal(requests, 1, 'a business error does not enter the adapter queue or refresh loop')
      assert.equal(refreshes, 0)
    }
    const disconnected = new QoderAdapter({ credentialRef: 'FIXTURE', resolveCredential: async () => credential,
      refresh: async () => {}, fetchImpl: async () => { throw new TypeError('fetch failed') },
    })
    await assert.rejects(collect(disconnected.stream(options)), error => error.code === 'TRANSPORT')
    console.log('ok  #951: actual tool envelope works; provider errors stay distinct from transport and do not loop internally')

    const catalogEvents = []
    const emit = ctx.emit
    ctx.emit = event => catalogEvents.push(event)
    const pool = ctx.accountPool
    await pool.addAccount({ id: 'auth-state-event-fixture', provider: 'trae', enabled: true, refreshable: true, nickname: 'fixture', credentialRef: 'UNUSED', createdAt: 1 })
    try {
      await pool.updateAccount('auth-state-event-fixture', { refreshable: false })
      assert.deepEqual(catalogEvents, ['llm/adapters-updated'])
      await pool.updateAccount('auth-state-event-fixture', { refreshable: false, expiresAt: 2 })
      assert.equal(catalogEvents.length, 1)
    } finally { await pool.removeAccount('auth-state-event-fixture'); ctx.emit = emit }
    console.log('ok  #716: background refreshability changes announce catalog updates once')

    for (const message of ['Error code: 413', 'EntryTooBig', 'Request Entity Too Large', 'Error code: 422 invalid body', 'Error code: 503 unavailable']) {
      let requests = 0, refreshes = 0, rotations = 0
      const trae = new TraeAdapter({ credentialRef: 'FIXTURE',
        resolveCredential: async () => ({ access_token: 'fixture', machine_id: 'fixture', device_id: 'fixture', uid: 'fixture', refresh_token: '' }), refresh: async () => { refreshes++ },
        accountPool: { findAccountIdByCredential: async () => 'fixture', getAvailableAccount: async () => { rotations++; return undefined } },
        fetchImpl: async () => {
          requests++
          return new Response(`event: error\ndata: ${JSON.stringify({ code: 3003, message })}\n\n`)
        },
      })
      await assert.rejects(collect(trae.stream({ provider: 'trae', model: 'glm-5', messages: [text('user', 'hello')] })), error =>
        message.includes('503') ? error.code === 'SERVER'
          : message.includes('422') ? error.code === 'INVALID_REQUEST'
            : error.code === 'CONTEXT_LENGTH' && error.status === 413)
      assert.equal(requests, 1)
      assert.equal(refreshes, 0)
      assert.equal(rotations, 0)
    }
    for (const { maxMode, supportsMax, dev, max, expected, strategy } of [
      { maxMode: false, supportsMax: true, dev: 1_000_000, max: 1_000_000, expected: 200_000 },
      { maxMode: false, supportsMax: true, dev: 128_000, max: 1_000_000, expected: 128_000 },
      { maxMode: true, dev: 1_000_000, max: 1_000_000, expected: 200_000 },
      { maxMode: true, supportsMax: true, dev: 200_000, max: 1_000_000, expected: 1_000_000, strategy: 'max' },
      { maxMode: true, supportsMax: true, dev: 200_000, max: 400_000, expected: 400_000, strategy: 'max' },
      { maxMode: true, supportsMax: true, dev: 200_000, max: 2_000_000, expected: 1_000_000, strategy: 'max' },
    ]) {
      let wire
      const model = { id: 'fixture', name: 'fixture', function: 'solo_agent', contextWindow: dev, maxContextWindow: max, maxMode: supportsMax, maxModeOutputTokens: 384000, maxOutputTokens: 64000, rawModelName: 'fixture__dev', maxModeRawModelName: 'fixture__max' }
      const trae = new TraeAdapter({ credentialRef: 'FIXTURE', product: { ...TRAE, maxMode },
        resolveCredential: async () => ({ access_token: 'fixture', machine_id: 'fixture', device_id: 'fixture', uid: 'fixture', refresh_token: '' }), refresh: async () => {}, fetchRemoteModels: async () => [model],
        fetchImpl: async (_url, init) => { wire = init.body; return new Response('event: done\ndata: {"finish_reason":"stop"}\n\n') },
      })
      const resolved = await trae.resolveModel('trae', 'fixture')
      assert.deepEqual(resolved.context, { contextWindow: expected })
      assert.equal(resolved.defaultMaxTokens, 32000)
      await collect(trae.stream({ provider: 'trae', model: 'fixture', messages: [text('user', 'hello')], maxTokens: 500 }))
      const sent = JSON.parse(wire)
      assert.equal(sent.context_window_size, expected)
      assert.equal(sent.max_tokens, 500)
      assert.equal(sent.prompt_max_tokens + sent.max_tokens, sent.context_window_size)
      assert.equal(sent.model_selection_strategy, strategy)
      assert.equal(sent.model_auto_selection?.strategy, strategy)
      assert.equal(sent.mode_type, strategy === 'max' ? 1 : undefined)
      assert.equal(sent.model_name, strategy === 'max' ? 'fixture__max' : 'fixture__dev', 'raw_chat v2 按档位选择明细模型名')
      assert.equal(sent.config_source, 1)
      if (strategy === undefined) {
        // 固定 1548269 上普通请求的完整 SOLO JSON（含 raw_chat v2 明细模型名，包括 Dev 声明超过 200K 的情况）。
        assert.equal(wire, '{"model":"fixture","messages":[{"role":"user","content":[{"type":"text","text":"hello"}]}],'
          + `"stream":true,"max_tokens":500,"context_window_size":${expected},"prompt_max_tokens":${expected - 500},"function":"solo_agent","config_name":"fixture","model_name":"fixture__dev","config_source":1}`)
      }
    }
    const maxFields = traeMaxModeFields(1_000_000, 384000)
    assert.equal(maxFields.context_window_size, 1_000_000)
    assert.equal(maxFields.prompt_max_tokens, 968000)
    assert.equal(maxFields.max_tokens, 32000)
    const narrowFields = traeMaxModeFields(16000, 384000)
    assert.equal(narrowFields.prompt_max_tokens + narrowFields.max_tokens, 16000)
    assert.equal(narrowFields.max_tokens, 16000)
    console.log('ok  TRAE: default Dev declarations and complete wire unchanged, eligible Max only up to 1M, embedded 413 still terminal')

    // Max 能力是**逐条目**的：同一模型在多个通道各有一条配置，只有一部分标了
    // `display_config.max_mode` 并给出 `context_window_tokens.max`。合并重复 id
    // 只保留一条（规则 1/2/3 的决定因素是推理档位与通道优先级），Max 字段若跟着
    // 被选中的那条走就会丢：实测 `mimo-v2.6-pro` 的 Max 在 `solo_agent`、档位在
    // `solo_work_lite`，合并后落在后者 → 开了「更大上下文（Max）」仍是 200K。
    const batchEntry = ({ id, maxMode, dev, max, thinking = false, maxDetail }) => ({
      config_name: id,
      config_switch: true,
      usage: 'chat_completion',
      context_window_tokens: max === undefined ? { dev } : { dev, max },
      display_config: { display_name: id, is_custom_model: false, max_mode: maxMode },
      reasoning_effort_config: thinking
        ? { support_thinking: true, options: ['low', 'high'] }
        : { support_thinking: false },
      model_detail_list: [
        { model_name: `${id}__dev`, max_tokens: maxDetail ?? 32000 },
        ...max === undefined ? [] : [{ model_name: `${id}__max`, max_tokens: 64000 }],
      ],
    })
    const maxGroup = (channel, id, max, patch = {}) => ({
      function: channel,
      config_info_list: [{ ...batchEntry({ id, maxMode: true, dev: 200_000, max }), ...patch }],
    })
    const devGroup = id => ({
      function: 'solo_work_lite',
      config_info_list: [batchEntry({ id, maxMode: false, dev: 200_000 })],
    })
    const dev116Group = id => ({
      function: 'solo_work_lite',
      config_info_list: [batchEntry({ id, maxMode: false, dev: 116_000 })],
    })
    const batch = parseTraeBatchModelList({
      function_configs: [
        // `solo_agent` 在前（真实响应顺序）：Max 只在这里声明，且该条目不声明
        // 思考档位 → 规则 3「后覆盖前」让 `solo_work_lite` 拿走展示与通道。
        {
          function: 'solo_agent',
          config_info_list: [batchEntry({ id: 'max-elsewhere', maxMode: true, dev: 200_000, max: 981_504, maxDetail: 64_000 })],
        },
        {
          function: 'solo_work_lite',
          config_info_list: [batchEntry({ id: 'max-elsewhere', maxMode: false, dev: 200_000 })],
        },
        // 反例：Max 条目的窗口并不比 dev 大（`solo_coder` 对多数模型就是这样），
        // 并集不得把模型从 200K 换到更小的 184K。
        {
          function: 'solo_coder',
          config_info_list: [batchEntry({ id: 'max-not-bigger', maxMode: true, dev: 184_000, max: 184_000 })],
        },
        {
          function: 'solo_agent',
          config_info_list: [batchEntry({ id: 'max-not-bigger', maxMode: false, dev: 256_000, thinking: true })],
        },
        // 反例：被选中的条目 `max_mode: true` 却没有 `context_window_tokens.max`。
        {
          function: 'solo_work_lite',
          config_info_list: [batchEntry({ id: 'max-without-window', maxMode: true, dev: 232_768 })],
        },
        maxGroup('solo_agent', 'restricted', 1_000_000, {
          display_contact_config: JSON.stringify({ access: { enable: true, data: { identity_list: [1, 5] } } }),
        }),
        devGroup('restricted'),
        maxGroup('solo_agent', 'custom', 1_000_000, { display_config: { is_custom_model: true, max_mode: true } }),
        devGroup('custom'),
        maxGroup('solo_agent', 'hidden', 1_000_000, { is_invisible_to_user: true }),
        devGroup('hidden'),
        maxGroup('solo_agent', 'disabled', 1_000_000, { config_switch: false }),
        devGroup('disabled'),
        maxGroup('solo_agent', 'not-chat', 1_000_000, { usage: 'summary' }),
        devGroup('not-chat'),
        maxGroup('solo_agent', 'unmarked', 1_000_000, { display_config: {} }),
        devGroup('unmarked'),
        maxGroup('unlisted', 'off-list', 1_000_000),
        devGroup('off-list'),
        maxGroup('solo_agent', 'largest', 981_504),
        maxGroup('chat_v3', 'largest', 250_000),
        maxGroup('solo_agent', 'tie', 981_504),
        maxGroup('chat_v3', 'tie', 981_504),
        maxGroup('solo_agent', 'shrinking', 184_000),
        {
          function: 'solo_agent',
          config_info_list: [batchEntry({ id: 'max-200-from-116', maxMode: true, dev: 116_000, max: 200_000 })],
        },
        dev116Group('max-200-from-116'),
        maxGroup('solo_agent', 'capabilities', 981_504, {
          model_detail_list: [{ model_name: 'capabilities__max', max_tokens: 16_000 }],
        }),
        { function: 'solo_work_lite', config_info_list: [{
          ...batchEntry({ id: 'capabilities', maxMode: false, dev: 200_000, thinking: true }),
          display_config: { multimodal: true, max_mode: false },
        }] },
      ],
    })
    const byId = new Map(batch.map((entry) => [entry.id, entry]))
    assert.equal(byId.get('max-elsewhere').function, 'solo_work_lite', 'last entry still wins when neither channel declares efforts')
    assert.equal(byId.get('max-elsewhere').maxMode, false, 'Dev metadata stays on the chosen entry')
    const maxRoute = byId.get('max-elsewhere').maxModeRoute
    assert.equal(maxRoute.maxMode, true, 'Max capability survives the cross-channel merge')
    assert.equal(maxRoute.maxContextWindow, 981_504)
    assert.equal(maxRoute.function, 'solo_agent', 'Max requests route to the channel that declared it')
    assert.equal(byId.get('max-not-bigger').maxMode, false, 'a Max window no larger than dev earns nothing')
    assert.equal(byId.get('max-not-bigger').maxModeRoute, undefined)
    assert.equal(byId.get('max-200-from-116').contextWindow, 116_000)
    assert.equal(byId.get('max-200-from-116').maxModeRoute.maxContextWindow, 200_000)
    assert.equal(byId.get('max-without-window').maxMode, true)
    assert.equal(byId.get('max-without-window').maxContextWindow, undefined)

    const wireFor = async (maxMode, model, maxModeModels) => {
      let wire
      const trae = new TraeAdapter({
        credentialRef: 'FIXTURE',
        product: { ...TRAE, maxMode, maxModeModels },
        resolveCredential: async () => ({ access_token: 'fixture', machine_id: 'fixture', device_id: 'fixture', uid: 'fixture', refresh_token: '' }),
        refresh: async () => {},
        fetchRemoteModels: async () => batch,
        fetchImpl: async (_url, init) => { wire = init.body; return new Response('event: done\ndata: {"finish_reason":"stop"}\n\n') },
      })
      const resolved = await trae.resolveModel('trae', model)
      const listed = (await trae.listModels('trae')).find(row => row.id === model)
      assert.deepEqual(listed.inputModalities, resolved.inputModalities)
      await collect(trae.stream({ provider: 'trae', model, messages: [text('user', 'hello')],
        ...(model === 'capabilities' ? { reasoningEffort: 'high' } : {}),
      }))
      return { resolved, sent: JSON.parse(wire), wire }
    }
    // 不能把受限、自定义、不可见或未标 Max 的另一条配置借给普通模型。
    for (const id of ['restricted', 'custom', 'hidden', 'disabled', 'not-chat', 'unmarked', 'off-list', 'shrinking']) {
      const dev = await wireFor(false, id)
      assert.deepEqual(await wireFor(true, id), dev, id)
    }
    for (const id of ['largest', 'tie']) {
      const best = await wireFor(true, id)
      assert.equal(best.sent.function, 'solo_agent', id)
      assert.equal(best.sent.context_window_size, 981_504)
      assert.equal((await wireFor(false, id)).sent.function, 'chat_v3')
    }
    const normal = await wireFor(false, 'capabilities')
    assert.deepEqual(normal.resolved.inputModalities, ['text', 'image'])
    assert.deepEqual(normal.resolved.reasoning.efforts.map(r => r.id), ['low', 'high'])
    assert.equal(normal.sent.reasoning_effort, 'high')
    assert.equal(normal.sent.function, 'solo_work_lite')
    assert.deepEqual(await wireFor(true, 'capabilities', ['other']), normal, 'model excluded by Max allowlist')
    const routed = await wireFor(true, 'capabilities')
    assert.equal(routed.sent.function, 'solo_agent')
    assert.deepEqual(routed.resolved.inputModalities, ['text'])
    assert.equal(routed.resolved.reasoning, undefined)
    assert.equal(routed.sent.reasoning_effort, undefined)
    assert.equal(routed.resolved.defaultMaxTokens, 16_000)
    assert.equal(routed.sent.max_tokens, 16_000)
    const maxElsewhere = await wireFor(true, 'max-elsewhere')
    assert.deepEqual(maxElsewhere.resolved.context, { contextWindow: 981_504 })
    assert.equal(maxElsewhere.sent.function, 'solo_agent')
    assert.equal(maxElsewhere.sent.model_name, 'max-elsewhere__max')
    assert.equal(maxElsewhere.sent.max_tokens, 64_000)
    assert.equal(maxElsewhere.sent.context_window_size, 981_504)
    assert.equal(maxElsewhere.sent.model_selection_strategy, 'max')
    const maxOff = await wireFor(false, 'max-elsewhere')
    assert.deepEqual(maxOff.resolved.context, { contextWindow: 200_000 })
    assert.equal(maxOff.sent.function, 'solo_work_lite')
    assert.equal(maxOff.sent.model_name, 'max-elsewhere__dev')
    assert.equal(maxOff.sent.max_tokens, 32_000)
    assert.equal(maxOff.sent.model_selection_strategy, undefined)
    const notBigger = await wireFor(true, 'max-not-bigger')
    assert.deepEqual(notBigger.resolved.context, { contextWindow: 200_000 }, 'dev stays the declared window, not the smaller Max entry')
    assert.equal(notBigger.sent.function, 'solo_agent')
    const maxFrom116Off = await wireFor(false, 'max-200-from-116')
    assert.deepEqual(maxFrom116Off.resolved.context, { contextWindow: 116_000 })
    const maxFrom116On = await wireFor(true, 'max-200-from-116')
    assert.deepEqual(maxFrom116On.resolved.context, { contextWindow: 200_000 })
    assert.equal(maxFrom116On.sent.model_selection_strategy, 'max')
    const withoutWindow = await wireFor(true, 'max-without-window')
    // 没有 max 数值，不能绕开 Dev 的 200K 上限或改变计费策略。
    assert.deepEqual(withoutWindow, await wireFor(false, 'max-without-window'))
    assert.deepEqual(withoutWindow.resolved.context, { contextWindow: 200_000 })
    assert.equal(withoutWindow.sent.context_window_size, 200_000)
    assert.equal(withoutWindow.sent.model_selection_strategy, undefined)
    console.log('ok  TRAE: Max capability is merged across channel entries, routed to the declaring channel, and never narrows dev')

    // #1055: TRAE projects request images like the other body-limited lanes,
    // through the mounted bridge down to the fetched body.
    const mountedTrae = adapters.get('trae')
    assert.equal(typeof mountedTrae.options.readImageRequest, 'function', 'mounted TRAE bridges ctx.attachments.readImageRequest')
    assert.equal(await mountedTrae.options.readImageRequest({ attachmentId: 'x', width: 1, height: 1 },
      { width: 1, height: 1, maxBytes: 1 }), undefined, 'the bridge degrades to undefined without the attachment service')
    // The codec belongs to the host; return real, pre-projected files from
    // its mock to validate the actual bridge and adapter wire format offline.
    const fixture = name => readFileSync(new URL(`./fixtures/trae-images/${name}`, import.meta.url))
    const raw = fixture('opaque.png')
    const variants = [
      { id: 'opaque', data: fixture('opaque-543x1177.jpg'), mediaType: 'image/jpeg', original: raw },
      { id: 'alpha', data: fixture('alpha-543x1177.webp'), mediaType: 'image/webp', original: fixture('alpha.png') },
    ]
    const imageMessage = attachment => ({ role: 'user', content: [{ type: 'text', text: 'look' }, { type: 'image', attachment }] })
    const shot = imageMessage({ attachmentId: 'shot', mediaType: 'image/png', width: 1080, height: 2340 })
    const sendImage = async (readImageRequest, message = shot, originalBytes = raw) => {
      let body
      const calls = { raw: 0, targets: [] }
      const trae = new TraeAdapter({ credentialRef: 'FIXTURE',
        resolveCredential: async () => ({ access_token: 'fixture', machine_id: 'fixture', device_id: 'fixture', uid: 'fixture', refresh_token: '' }), refresh: async () => {},
        fetchRemoteModels: async () => [{ id: 'fixture-vision', name: 'fixture', multimodal: true }],
        readImage: async () => { calls.raw++; return { data: originalBytes, mediaType: 'image/png' } },
        ...(readImageRequest === undefined ? {} : {
          readImageRequest: async (attachment, target) => { calls.targets.push(target); return readImageRequest(attachment, target) },
        }),
        fetchImpl: async (_url, init) => { body = init.body; return new Response('event: done\ndata: {"finish_reason":"stop"}\n\n') },
      })
      assert.deepEqual((await trae.resolveModel('trae', 'fixture-vision')).inputModalities, ['text', 'image'])
      await collect(trae.stream({ provider: 'trae', model: 'fixture-vision', messages: [message] }))
      return { body, ...calls }
    }
    const previousAttachments = ctx.get('attachments')
    const target = { width: 543, height: 1177, maxBytes: 1024 * 1024 }
    assert.ok(target.width * target.height <= 640_000)
    try {
      for (const { id, data, mediaType, original } of variants) {
        const forwarded = []
        ctx.provide('attachments', { readImageRequest: async (ref, target) => {
          forwarded.push([ref.attachmentId, target])
          return { data, attachment: { mediaType } }
        } })
        const message = imageMessage({ attachmentId: id, mediaType: 'image/png', width: 1080, height: 2340 })
        const projected = await sendImage(mountedTrae.options.readImageRequest, message, original)
        assert.deepEqual(projected.targets, [target], 'TRAE asks for a 640k px / 1 MiB version')
        assert.deepEqual(forwarded, [[id, target]], 'mounted TRAE forwards to ctx.attachments.readImageRequest')
        assert.equal(projected.raw, 0, 'the original bytes are never read when a projection exists')
        assert.ok(projected.body.includes(`data:${mediaType};base64,${data.toString('base64')}`))
        assert.equal(projected.body.includes(original.toString('base64')), false)
      }
    } finally { ctx.provide('attachments', previousAttachments) }
    for (const fallback of [undefined, async () => undefined, async () => { throw new Error('projection failed') }]) {
      const original = await sendImage(fallback)
      assert.equal(original.raw, 1, 'old hosts and unavailable projections still send the original image')
      assert.ok(original.body.includes(`data:image/png;base64,${Buffer.from(raw).toString('base64')}`))
    }
    // Without dimensions there is no budget: the original is sent.
    const undimensioned = await sendImage(async () => { assert.fail('the host must not be asked for an undimensioned image') },
      imageMessage({ attachmentId: 'legacy', mediaType: 'image/png' }))
    assert.deepEqual(undimensioned.targets, [], 'no target is computed without width/height')
    assert.equal(undimensioned.raw, 1)
    assert.ok(undimensioned.body.includes(`data:image/png;base64,${Buffer.from(raw).toString('base64')}`))
    console.log('ok  #1055: TRAE projects images to 640k px / 1 MiB through the mounted bridge; falls back to the original')

    // Exercise the adapter's actual SOLO wire body with oversized originals,
    // as on standalone hosts without an attachment projection API.
    {
      const maxBytes = 28_000_000
      const pngPrefix = 'data:image/png;base64,'
      const images = {
        small: raw, old: Buffer.alloc(4_000_000, 1),
        middle: Buffer.alloc(9_000_000, 2), newest: Buffer.alloc(9_000_000, 3),
      }
      let sent
      let sendCount = 0
      const trimLogs = []
      const trae = new TraeAdapter({
        credentialRef: 'FIXTURE', resolveCredential: async () => ({ ...credential, device_id: 'fixture' }),
        logger: { warn: (...args) => trimLogs.push(args) },
        refresh: async () => {},
        fetchRemoteModels: async () => [{ id: 'fixture-vision', name: 'fixture', multimodal: true }],
        readImage: async ({ attachmentId }) => ({ data: images[attachmentId], mediaType: 'image/png' }),
        fetchImpl: async (_url, init) => {
          sendCount++
          sent = init.body
          return new Response('event: done\ndata: {"finish_reason":"stop"}\n\n')
        },
      })
      const input = { provider: 'trae', model: 'fixture-vision' }
      const picture = attachmentId => ({ type: 'image', attachment: { attachmentId, mediaType: 'image/png' } })
      const notice = { type: 'text', text: '[image omitted: TRAE request size limit]' }
      const parts = body => body.messages.flatMap(message => message.content ?? [])
      await collect(trae.stream({ ...input, messages: [imageMessage(picture('small').attachment)] }))
      assert.deepEqual(parts(JSON.parse(sent)), [
        { type: 'text', text: 'look' },
        { type: 'image_url', image_url: { url: pngPrefix + raw.toString('base64') } },
      ], 'a request below the budget preserves the original wire content')
      assert.equal(trimLogs.length, 0, 'a request below the budget has no trim log')

      const verifyTrimLog = (count, image, expectedPurpose) => {
        assert.equal(trimLogs.length, count, 'each request that omits images emits one log')
        const record = trimLogs[count - 1]
        assert.equal(record.length, 1, 'the log has no extra payload arguments')
        const counters = /^\[channel-pack\] TRAE 出站字节预算替换图片 purpose=(generation|compaction|session-title) removed_images=1 bytes_before=(\d+) bytes_after=(\d+)$/.exec(record[0])
        assert.ok(counters, 'the log contains only the image count and byte totals, with no image data or user text')
        const [, purpose, before, after] = counters
        assert.equal(purpose, expectedPurpose, 'log purpose comes from the request contract')
        const removed = { type: 'image_url', image_url: { url: pngPrefix + image.toString('base64') } }
        const saved = Buffer.byteLength(JSON.stringify(removed), 'utf8') - Buffer.byteLength(JSON.stringify(notice), 'utf8')
        assert.equal(Number(before) - Number(after), saved, 'log counts the exact bytes saved')
        return Number(after)
      }

      const messages = [
        { role: 'user', content: [{ type: 'text', text: 'older prompt' }, picture('old')] },
        { role: 'assistant', content: [{ type: 'tool-call', id: 'capture-1', name: 'capture', arguments: '{}' }] },
        { role: 'user', content: [{ type: 'tool-result', toolCallId: 'capture-1', content: [
          { type: 'text', text: 'tool output' }, picture('middle'),
        ] }] },
        { role: 'user', content: [{ type: 'text', text: 'newest prompt' }, picture('newest')] },
      ]
      const verifySent = () => {
        assert.ok(Buffer.byteLength(sent, 'utf8') <= maxBytes, '#1055: SOLO request must fit the total wire byte limit')
        const body = JSON.parse(sent)
        assert.equal(body.messages.findIndex(message => message.role === 'tool'),
          1 + body.messages.findIndex(message => message.role === 'assistant'), 'tool pairing is preserved')
        assert.equal(body.messages.find(message => message.role === 'tool').tool_call_id, 'capture-1')
        const content = parts(body)
        assert.equal(content.some(part => part.text === 'older prompt'), true)
        assert.equal(content.some(part => part.text === 'newest prompt'), true)
        assert.equal(content.filter(part => part.text === notice.text).length, 1)
        assert.deepEqual(content.filter(part => part.type === 'image_url').map(part => part.image_url.url.slice(pngPrefix.length, pngPrefix.length + 4)),
          ['AgIC', 'AwMD'], 'only the oldest image is omitted, including original images that never had projections')
        return body
      }

      await collect(trae.stream({ ...input, messages, tools: [{ name: 'capture', parameters: {} }] }))
      assert.ok(verifySent().tools.length > 0)
      assert.equal(verifyTrimLog(1, images.old, 'generation'), Buffer.byteLength(sent, 'utf8'))

      // A summary uses the same registered adapter and request entry as normal
      // generation, with a summary system prompt and no tool declarations.
      const prepared = await trae.prepareCall(input.provider, input.model)
      const summary = 'Summarize the earlier messages for context compaction.'
      await collect(prepared.stream({ ...input, messages, system: summary, purpose: 'compaction' }))
      const summaryBody = verifySent()
      assert.deepEqual(summaryBody.messages[0].content, [{ type: 'text', text: summary }])
      assert.equal(summaryBody.tools?.length ?? 0, 0)
      assert.equal(verifyTrimLog(2, images.old, 'compaction'), Buffer.byteLength(sent, 'utf8'))

      const previousSendCount = sendCount
      const oversizedText = text('user', '界'.repeat(9_333_334))
      const assertOversize = (messages, purpose) => assert.rejects(collect(trae.stream({ ...input, messages, purpose })),
        error => error.code === 'CLIENT' && error.status === 413 && /28,000,000 bytes.*Shorten/s.test(error.message),
        'over-budget text uses UTF-8 bytes and reports how to recover')
      await assertOversize([oversizedText])
      assert.equal(trimLogs.length, 2, 'an oversized body with no images has no trim log')
      await assertOversize([{ ...oversizedText, content: [...oversizedText.content, picture('small')] }], 'fixture private purpose')
      assert.ok(verifyTrimLog(3, raw, 'generation') > maxBytes, 'the log also reports bytes after an unsuccessful trim')
      assert.equal(sendCount, previousSendCount, 'oversized text is rejected before upstream')
      assert.equal(mountedTrae.options.logger, ctx.logger, 'the registered TRAE emits through the host logger')
      console.log('ok  #1055: TRAE logs each image trim with counts and byte totals only, including compaction and local 413')
    }

    process.env.DSH_QODER_HEADERS_TIMEOUT_MS = '20'
    const make = fetchImpl => new QoderAdapter({ credentialRef: 'FIXTURE', resolveCredential: async () => credential,
      refresh: async () => {}, fetchImpl })
    const request = { url: 'https://fixture.invalid/infer', headers: {}, body: '{}' }
    let late, cancelled = false, timedSignal
    const stalled = make(async (_url, init) => {
      timedSignal = init.signal
      return new Promise(resolve => { late = resolve }) // deliberately ignores abort
    })
    await assert.rejects(stalled.sendEncrypted(request, options), error => error.code === 'TIMEOUT' && /响应头/.test(error.message))
    assert.equal(timedSignal.aborted, true)
    late(new Response(new ReadableStream({ cancel() { cancelled = true } })))
    await delay(0)
    assert.equal(cancelled, true, 'late bodies are cancelled even when a custom fetch ignores abort')

    const parent = new AbortController(), reason = new Error('fixture caller cancelled')
    const cancelledRequest = make(async () => { parent.abort(reason); return new Promise(() => {}) })
    await assert.rejects(cancelledRequest.sendEncrypted(request, { ...options, signal: parent.signal }), error => error === reason)
    let called = false
    await assert.rejects(make(async () => { called = true }).sendEncrypted(request,
      { ...options, signal: parent.signal }), error => error === reason)
    assert.equal(called, false, 'pre-aborted calls never send')

    const bodyParent = new AbortController()
    let responseSignal
    const successful = make(async (_url, init) => { responseSignal = init.signal; return answer() })
    const response = await successful.sendEncrypted(request, { ...options, signal: bodyParent.signal })
    await delay(40)
    assert.equal(responseSignal.aborted, false, 'headers clear the timer, preserving a long response body')
    bodyParent.abort(reason)
    assert.equal(responseSignal.aborted, true, 'parent cancellation still reaches the response body after headers')
    await response.body.cancel()
    console.log('ok  #931: bounded headers, caller abort, pre-abort, timer cleanup and late-body cancellation')
  } finally {
    QoderEncryptedInfer.create = create
    outletState.active = previousOutlet.active
    outletState.respond = previousOutlet.respond
    if (headersTimeout === undefined) delete process.env.DSH_QODER_HEADERS_TIMEOUT_MS
    else process.env.DSH_QODER_HEADERS_TIMEOUT_MS = headersTimeout
  }
}
