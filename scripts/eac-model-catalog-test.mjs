import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { registerHooks } from 'node:module'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { buildCatalog, buildEacCatalog } from '../src/catalog.js'
import * as nativeTrae from '../src/accounts/providers/trae/product.js'
import { FALLBACK_MODELS as nativeZcode } from '../src/accounts/providers/zcode/product.js'
import { FALLBACK_MODELS as nativeGemini } from '../src/accounts/providers/gemini/product.js'
import { createTraeAdapter } from '../src/accounts/providers/trae/adapter.js'
import { createZcodeAdapter } from '../src/accounts/providers/zcode/adapter.js'

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-eac-catalog-'))
const sourceRoot = new URL('../vendor/channel-pack/src/', import.meta.url).href
const kernel = new URL('./lib/channel-pack-kernel.mjs', import.meta.url).href
const llmKernel = `data:text/javascript,${encodeURIComponent(`
export * from ${JSON.stringify(kernel)}
export class LlmError extends Error {
  constructor(message, code, options) {
    super(message, options)
    this.code = code
    this.status = options?.status
  }
}`)}`
const savedFetch = globalThis.fetch
const savedHome = process.env.DSH_HOME
const savedState = process.env.DSH_CHANNEL_PACK_STATE_DIR
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === '@deepseek-ai/dsh-llm') return { url: llmKernel, shortCircuit: true }
    if (specifier.startsWith('@deepseek-ai/')) return { url: kernel, shortCircuit: true }
    if (context.parentURL?.startsWith(sourceRoot) && specifier.endsWith('.js')) {
      const url = new URL(specifier.replace(/\.js$/, '.ts'), context.parentURL).href
      if (fs.existsSync(fileURLToPath(url))) return { url, shortCircuit: true }
    }
    return next(specifier, context)
  },
  load(url, context, next) {
    if (url.startsWith(sourceRoot) && url.endsWith('.ts')) {
      return { format: 'module', shortCircuit: true, source: ts.transpileModule(fs.readFileSync(fileURLToPath(url), 'utf8'), {
        fileName: fileURLToPath(url), compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
      }).outputText }
    }
    return next(url, context)
  },
})
process.env.DSH_HOME = scratch
process.env.DSH_CHANNEL_PACK_STATE_DIR = scratch
globalThis.fetch = async () => { throw new Error('model catalog tests forbid external requests') }
let checks = 0
async function check(name, body) {
  await body()
  checks++
  console.log(`ok ${name}`)
}
const credentials = { resolve: async () => undefined }
const jsonResponse = body => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } })

try {
  const { ZCODE } = await import('../vendor/channel-pack/src/zcode-product.ts')
  const { TRAE } = await import('../vendor/channel-pack/src/trae-product.ts')
  const { fetchZcodeModels } = await import('../vendor/channel-pack/src/zcode-upstream.ts')
  const { ZcodeAdapter } = await import('../vendor/channel-pack/src/zcode-adapter.ts')
  const { TraeAdapter } = await import('../vendor/channel-pack/src/trae-adapter.ts')
  const trae = await import('../vendor/channel-pack/src/trae.ts')
  const errors = await import('../vendor/channel-pack/src/trae-errors.ts')
  const transport = await import('../vendor/channel-pack/src/zcode-transport.ts')
  const registry = JSON.parse(fs.readFileSync(new URL('../src/providers/registry.json', import.meta.url), 'utf8'))

  await check('official public API IDs and capabilities are unique within their providers', () => {
    for (const [providerId, modelId, contextWindow, reasoning] of [
      ['zai', 'glm-5.4', 1_000_000, true], ['zai_api', 'glm-5.4', 1_000_000, true],
      ['alibaba_cloud', 'qwen4-max', 1_000_000, true],
      ...['carbon', 'argon', 'hydrogen'].map(name => ['gemini', `gemini-4-${name}`, 1_048_576, null]),
    ]) {
      const rows = registry.find(provider => provider.id === providerId).models.filter(model => model.id === modelId)
      assert.equal(rows.length, 1)
      assert.deepEqual(rows[0], { id: modelId, name: rows[0].name, contextWindow, vision: true, reasoning })
    }
    assert.equal(registry.find(provider => provider.id === 'qwencloud').models.some(model => model.id === 'qwen4-max'), false)
  })

  await check('ZCode GLM-5.4 keeps official 1M/128K with vision and no invented effort menu', async () => {
    const source = ZCODE.fallbackModels.find(model => model.id === 'GLM-5.4')
    assert.deepEqual(source, nativeZcode.find(model => model.id === source.id))
    assert.equal(source.contextWindow, 1_000_000)
    assert.equal(source.maxTokens, 131_072)
    assert.equal(source.supportsImage, true)
    assert.equal(source.reasoningLevels, undefined)
    const adapter = new ZcodeAdapter({ credentialRef: 'UNUSED', isReady: async () => true, resolveCredential: async () => undefined, refresh: async () => {} })
    assert.ok((await adapter.listModels('zcode')).some(model => model.id === source.id))
    const resolved = await adapter.resolveModel('zcode', source.id)
    assert.equal(resolved.context.contextWindow, 1_000_000)
    assert.equal(resolved.defaultMaxTokens, 131_072)
    assert.deepEqual(resolved.inputModalities, ['text', 'image'])
    assert.equal(resolved.reasoning, undefined)
    const channels = transport.describeChannels({ zcode_jwt: 'fixture' })
    assert.ok(channels.find(channel => channel.channel === 'start-plan').models.includes('glm-5.4'))
  })

  await check('ZCode remote builtinModels arrays/objects retain IDs and omit unknown or invalid limits', async () => {
    const entries = [{ modelId: 'GLM-5.4', contextWindow: 1_000_000, maxCompletionTokens: 131_072, capabilities: { vision: true } },
      { modelId: 'unknown-new-model' },
      ...[0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, '1000000', null].map((value, index) => ({ modelId: `invalid-${index}`, contextWindow: value, maxCompletionTokens: value }))]
    for (const builtinModels of [entries, Object.fromEntries(entries.map((entry, index) => [index, entry]))]) {
      const models = await fetchZcodeModels({ zcode_jwt: 'fixture' }, async () => jsonResponse({ data: { builtinModels } }))
      assert.equal(models.length, entries.length)
      assert.equal(models[0].contextWindow, 1_000_000)
      assert.equal(models[0].maxTokens, 131_072)
      for (const model of models.slice(1)) {
        assert.equal(Object.hasOwn(model, 'contextWindow'), false)
        assert.equal(Object.hasOwn(model, 'maxTokens'), false)
        assert.equal(model.reasoningLevels, undefined)
      }
      const adapter = new ZcodeAdapter({ credentialRef: 'UNUSED', fetchRemoteModels: async () => models, isReady: async () => true, resolveCredential: async () => undefined, refresh: async () => {} })
      await adapter.listModels('zcode')
      const resolved = await adapter.resolveModel('zcode', 'unknown-new-model')
      assert.equal(resolved.context, undefined)
      assert.equal(resolved.defaultMaxTokens, undefined)
      assert.equal(resolved.reasoning, undefined)
      assert.equal(adapter.listAllModels().length, entries.length)
    }
  })

  await check('native ZCode remote unknown models do not acquire 200K/32K or effort metadata', async () => {
    const adapter = createZcodeAdapter({ credentialRef: value => value, credentials: { resolve: async () => ({ value: JSON.stringify({ zcode_jwt: 'fixture' }) }) },
      fetch: async () => jsonResponse({ models: [{ id: 'GLM-5.4' }, { id: 'unknown-new-model' }] }) })
    const models = await adapter.listModels()
    assert.equal(models[0].maxTokens, 131_072)
    assert.equal(models[0].reasoningLevels, undefined)
    assert.equal(Object.hasOwn(models[1], 'contextWindow'), false)
    assert.equal(Object.hasOwn(models[1], 'maxTokens'), false)
  })

  await check('TRAE official system names exist in both catalogs without guessed SOLO limits', async () => {
    for (const id of ['qwen4-max', 'glm-5.4', 'glm-5.3-flashx', 'kimi-k3.1-pro', 'mimo-v2.6-pro', 'minimax-m3.1-flash']) {
      const source = TRAE.fallbackModels.find(model => model.id === id)
      const native = nativeTrae.FALLBACK_MODELS.find(model => model.id === id)
      assert.ok(source)
      assert.deepEqual(source, native)
      assert.equal(Object.hasOwn(source, 'contextWindow'), false)
      assert.equal(Object.hasOwn(source, 'maxOutputTokens'), false)
    }
    const adapter = new TraeAdapter({ credentialRef: 'UNUSED', resolveCredential: async () => undefined, refresh: async () => {} })
    const listed = await adapter.listModels('trae')
    assert.equal(listed.some(model => model.id === 'qwen4-max'), false)
    assert.ok(adapter.listAllModels().some(model => model.id === 'qwen4-max' && model.name.includes('Pro+')))
    const resolved = await adapter.resolveModel('trae', 'glm-5.4')
    assert.equal(resolved.context, undefined)
    assert.equal(resolved.defaultMaxTokens, undefined)
    const nativeAdapter = createTraeAdapter({ credentials })
    assert.equal((await nativeAdapter.listModels()).some(model => model.id === 'qwen4-max'), false)
    assert.equal(nativeAdapter.listAllModels().find(model => model.id === 'qwen4-max').requiredPlan, 'pro-plus')
  })

  await check('TRAE parses access identities and keeps restricted models in settings only', async () => {
    const sourceEntries = [
      { config_name: 'qwen4-max', display_config: { display_name: 'Qwen4-Max' } },
      { config_name: 'fixture-opaque-glm', display_config: { display_name: 'GLM-5.4' } },
      { config_name: 'fixture-free', display_config: { display_name: 'Free model' } },
    ].map((row, index) => ({ ...row, usage: 'chat_completion', config_switch: true,
      display_contact_config: JSON.stringify({ access: { enable: true, data: { identity_list: index === 2 ? [0, 1] : [1, 5] } } }) }))
    const models = trae.parseTraeBatchModelList({ function_configs: [{ function: TRAE.function, config_info_list: sourceEntries }] }, TRAE.channels)
    assert.equal(models.length, 3)
    assert.deepEqual(models[0].accessIdentities, [1, 5])
    const adapter = new TraeAdapter({ credentialRef: 'UNUSED', resolveCredential: async () => undefined, refresh: async () => {}, fetchRemoteModels: async () => models })
    assert.deepEqual((await adapter.listModels('trae')).map(model => model.id), ['fixture-free'])
    assert.equal(adapter.listAllModels().length, 3)
    assert.ok(adapter.listAllModels().some(model => model.id === 'fixture-opaque-glm' && model.name.includes('GLM-5.4')))
    const admitted = new TraeAdapter({ credentialRef: 'UNUSED', resolveCredential: async () => undefined, refresh: async () => {},
      fetchRemoteModels: async () => [{ id: 'qwen4-max', name: 'Qwen4-Max', accessIdentities: [0, 1] }] })
    assert.equal((await admitted.listModels('trae')).length, 1, 'remote account identities take precedence over fallback plan')
    const nativeRows = sourceEntries.map(row => ({ ...row, id: row.config_name, display_name: row.display_config.display_name }))
    const nativeAdapter = createTraeAdapter({ credentialRef: value => value, credentials: { resolve: async () => ({ value: JSON.stringify({ access_token: 'fixture' }) }) },
      fetch: async () => jsonResponse({ data: [{ function: TRAE.function, models: nativeRows }] }) })
    assert.deepEqual((await nativeAdapter.listModels()).map(model => model.id), ['fixture-free'])
    assert.equal(nativeAdapter.listAllModels().length, 3)
    for (const parser of [trae.readAccessIdentities, nativeTrae.readAccessIdentities]) {
      assert.equal(parser({ display_contact_config: '{' }), undefined)
      assert.equal(parser({ display_contact_config: JSON.stringify({ access: { enable: false, data: { identity_list: [1] } } }) }), undefined)
    }
  })

  await check('TRAE 1005 is a plan rejection without account rotation or cooldown', async () => {
    assert.equal(errors.classifyTraeError(200, '{"code":1005}'), 'hard-plan')
    assert.equal(errors.shouldRotateTraeAccount('hard-plan'), false)
    assert.equal(errors.recordsTraeRateLimit('hard-plan'), false)
    assert.equal(nativeTrae.classifyHttp(400, '{"code":1005}'), 'hard-plan')
    assert.equal(nativeTrae.shouldRotate('hard-plan'), false)
    assert.equal(nativeTrae.recordsCooldown('hard-plan'), false)
    assert.deepEqual(nativeTrae.classifyInBandFrame({ code: 1005, message: 'plan required' }), { kind: 'hard-plan', rotatable: false })
    assert.deepEqual(nativeTrae.classifyInBandFrame({ code: 1005, message: '' }), { kind: 'hard-plan', rotatable: false })
    let requests = 0, cooldowns = 0
    const pool = { getAvailableAccount: async () => ({ entry: { id: 'fixture' }, credential: { access_token: 'fixture' } }),
      updateModelRateLimit: async () => { cooldowns++ } }
    const adapter = createTraeAdapter({ credentials, accountPool: pool,
      fetch: async () => { requests++; return new Response('{"code":1005}', { status: 400 }) } })
    await assert.rejects(async () => { for await (const chunk of adapter.stream({ model: 'glm-5.4', messages: [] })) void chunk }, error => error.code === 'PERMISSION_DENIED')
    assert.equal(requests, 1)
    assert.equal(cooldowns, 0)
    requests = 0
    const streamAdapter = createTraeAdapter({ credentials, accountPool: pool,
      fetch: async () => { requests++; return new Response('event: error\ndata: {"code":1005,"message":""}\n\n', { headers: { 'content-type': 'text/event-stream' } }) } })
    await assert.rejects(async () => { for await (const chunk of streamAdapter.stream({ model: 'glm-5.4', messages: [] })) void chunk }, error => error.code === 'PERMISSION_DENIED')
    assert.equal(requests, 1)
    assert.equal(cooldowns, 0)
    let sourceRequests = 0, sourceRotations = 0, sourceCooldowns = 0
    for (const response of [
      () => new Response('{"code":1005}', { status: 400 }),
      () => new Response('event: error\ndata: {"code":1005,"message":""}\n\n', { headers: { 'content-type': 'text/event-stream' } }),
    ]) {
      const sourceAdapter = new TraeAdapter({ credentialRef: 'UNUSED', resolveCredential: async () => ({ access_token: 'fixture', uid: 'fixture', machine_id: '', device_id: '' }),
        refresh: async () => { throw new Error('plan rejection must not refresh') },
        accountPool: { findAccountIdByCredential: async () => 'fixture',
          getAvailableAccount: async () => { sourceRotations++; return undefined },
          updateModelRateLimit: async () => { sourceCooldowns++ } },
        fetchImpl: async () => { sourceRequests++; return response() } })
      await assert.rejects(async () => { for await (const chunk of sourceAdapter.stream({ model: 'glm-5.4', messages: [] })) void chunk }, error => error.code === 'PERMISSION_DENIED')
    }
    assert.equal(sourceRequests, 2)
    assert.equal(sourceRotations, 0)
    assert.equal(sourceCooldowns, 0)
  })

  await check('managed EAC vision flags outrank name guesses but never explicit input modalities', () => {
    const id = 'eac-managed/sample'
    const vision = fields => buildEacCatalog([{ id, ...fields }])[0].vision
    assert.equal(vision({ vision: true }), true)
    assert.equal(vision({ id: 'eac-managed/mimo-chat', vision: false }), false)
    assert.equal(vision({ vision: true, modalities: { input: ['text'], output: ['image'] } }), false)
    assert.equal(vision({ vision: false, metadata: { input_modalities: ['image/png'] } }), true)
    assert.equal(vision({ vision: true, input_modalities: ['text'] }), false)
    assert.equal(vision({ vision: false, input_modalities: ['text', 'image'] }), true)
    assert.equal(vision({ modalities: { output: ['image'] } }), false)
    assert.equal(vision({ vision: 'true' }), false)
    assert.equal(vision({ id: 'other/sample', vision: true }), false)
    assert.equal(buildCatalog([{ id: 'sample-free', vision: true }])[0].vision, false)
  })

  await check('EAC dynamic serving metadata stays authoritative; public Gemini does not enter OAuth', () => {
    for (const name of ['carbon', 'argon', 'hydrogen']) {
      const id = `gemini-4-${name}`
      assert.equal(nativeGemini.some(model => model.id === id), false)
      const [entry] = buildEacCatalog([{ id, context_length: 123456, max_output: 12345, modalities: { input: ['image'] }, reasoning: false }])
      assert.equal(entry.id, id)
      assert.equal(entry.contextWindow, 123456)
      assert.equal(entry.maxOutput, 12345)
      assert.equal(entry.vision, true)
      assert.equal(entry.reasoning, false)
    }
  })

  console.log(`eac-model-catalog-test: ${checks}/${checks} passed`)
} finally {
  hooks.deregister()
  globalThis.fetch = savedFetch
  if (savedHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = savedHome
  if (savedState === undefined) delete process.env.DSH_CHANNEL_PACK_STATE_DIR
  else process.env.DSH_CHANNEL_PACK_STATE_DIR = savedState
  if (path.dirname(scratch) !== path.resolve(os.tmpdir())) throw new Error('unexpected scratch directory')
  fs.rmSync(scratch, { recursive: true, force: true })
}
