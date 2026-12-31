/**
 * Targeted regression: the TRAE account probe must load the credential's own
 * catalog before sending, so the model routes to `/api/ide/v2/llm_raw_chat`.
 *
 * Without a catalog, TraeAdapter falls back to `fallbackModels`, loses
 * `rawModelName`, and sends to the SOLO endpoint with `config_name` — upstream
 * answers that with 4011 ("requests have exceeded the rate limit") for healthy
 * accounts, which made `account.test` report both working TRAE accounts as
 * rate-limited and kept `account.retest` from ever clearing the marks.
 *
 * Also checks the failure path: an unreadable catalog must surface as a catalog
 * error instead of silently dropping back to the 4011 SOLO route.
 *
 * Run alone (no full suite): node scripts/trae-probe-catalog-test.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { registerHooks } from 'node:module'
import { fileURLToPath } from 'node:url'
// This suite exercises the legacy llm_utils_chat route; the agent-v3 task
// transport defaults to off and is covered by trae-agent-v3-test.mjs.
process.env.DSH_TRAE_AGENT_V3 = '0'
process.env.DSH_TRAE_AGENT_V5 = '0'

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-trae-probe-'))
process.env.DSH_CHANNEL_PACK_STATE_DIR = scratch
process.env.DSH_HOME = scratch

const kernel = new URL('./lib/channel-pack-kernel.mjs', import.meta.url).href
const sourceRoot = new URL('../vendor/channel-pack/src/', import.meta.url).href
const ts = (await import('typescript')).default
const llmKernel = `data:text/javascript,${encodeURIComponent(`
export * from ${JSON.stringify(kernel)}
export class LlmError extends Error {
  constructor(message, code, options) {
    super(message, options)
    this.code = code
    this.status = options?.status
    this.failure = Object.freeze({
      message, code,
      ...(options?.status === undefined ? {} : { status: options.status }),
      ...(options?.providerRetryAfterMs === undefined ? {} : { providerRetryAfterMs: options.providerRetryAfterMs }),
    })
  }
}
let nextMessage = 0
export function createUserMessage(value) { return { id: 'fixture-message-' + ++nextMessage, ...value } }
`)}`

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@deepseek-ai/dsh-llm') return { url: llmKernel, shortCircuit: true }
    if (specifier.startsWith('@deepseek-ai/')) return { url: kernel, shortCircuit: true }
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

const modelId = 'deepseek-v4.1-flash-1214'
const credential = {
  access_token: 'fixture-token', refresh_token: '', uid: 'fixture-uid',
  machine_id: 'a'.repeat(64), device_id: 'b'.repeat(32),
}
const entry = {
  id: 'trae-probe-fixture', provider: 'trae', nickname: 'Probe fixture',
  credentialRef: 'TRAE_PROBE_FIXTURE', enabled: true, refreshable: false, createdAt: 1,
}
const pool = {
  findAccount: (id) => (id === entry.id ? entry : undefined),
  listAccountsByProvider: (provider) => (provider === 'trae' ? [entry] : []),
  resolveCredentialForAccount: async (id) => (id === entry.id ? credential : undefined),
  clearModelRateLimits: async () => 0,
  updateModelRateLimit: async () => {},
}

const paths = []
let rawBody
let catalogMode = 'ok'
globalThis.fetch = async (input, init) => {
  const url = new URL(String(input instanceof Request ? input.url : input))
  paths.push(url.pathname)
  if (url.pathname.endsWith('/batch_get_detail_param')) {
    if (catalogMode === 'fail') return new Response('{"code":1001,"message":"token expired"}', { status: 401 })
    return Response.json({ function_configs: [{ function: 'solo_agent', config_info_list: [{
      config_name: modelId, config_switch: true, usage: 'chat_completion',
      context_window_tokens: { dev: 200_000 },
      display_config: { display_name: modelId, is_custom_model: false, max_mode: false },
      model_detail_list: [{ model_name: `${modelId}__dev`, max_tokens: 64_000 }],
    }] }] })
  }
  if (url.pathname === '/api/ide/v2/llm_raw_chat') {
    rawBody = JSON.parse(init.body)
    return new Response(
      `event: output\ndata: ${JSON.stringify({ response: '收到' })}\n\nevent: done\ndata: ${JSON.stringify({ finish_reason: 'stop' })}\n\n`,
    )
  }
  throw new Error(`unexpected probe request: ${url.pathname}`)
}

const probe = await import('../vendor/channel-pack/src/account-probe.ts')

const ok = await probe.testAccount(pool, entry.id, modelId, { timeoutMs: 5000 })
assert.equal(ok.ok, true, `TRAE probe must succeed with its catalog loaded: ${ok.message ?? ''}`)
assert.deepEqual(paths, ['/api/ide/v1/batch_get_detail_param', '/api/ide/v2/llm_raw_chat'],
  'TRAE probe loads the catalog first and then takes the raw chat route')
assert.equal(rawBody?.model_name, `${modelId}__dev`, 'raw chat must carry the catalog raw model name')
assert.equal(rawBody?.config_source, 1, 'raw chat must carry the raw-chat config_source marker')

paths.length = 0
rawBody = undefined
catalogMode = 'fail'
const failed = await probe.testAccount(pool, entry.id, modelId, { timeoutMs: 5000 })
assert.equal(failed.ok, false, 'an unreadable catalog cannot be reported as a working account')
assert.match(failed.message ?? '', /目录拉取失败/, 'the catalog failure is reported as itself')
assert.deepEqual(paths, ['/api/ide/v1/batch_get_detail_param'],
  'no chat request is sent when the catalog cannot be read')

console.log('ok  trae probe: uses its own catalog → /api/ide/v2/llm_raw_chat, and reports catalog failures as themselves')

const { traeConversationId } = await import('../vendor/channel-pack/src/trae-adapter.ts')
const anonymous = { ...credential, uid: '' }
const sid = 'session-fixture'
const failures = []
async function regression(name, run) {
  try { await run() } catch (error) { failures.push(name); console.error(name, error.message) }
}
await regression('missing uid', async () => {
  const id = traeConversationId(anonymous, sid)
  assert.equal(id, traeConversationId({ ...anonymous }, sid))
  assert.notEqual(id, traeConversationId({ ...anonymous, machine_id: 'another' }, sid))
})
await regression('candidate catalog', async () => {
  paths.length = 0
  catalogMode = 'ok'
  const result = await probe.testAccountCandidates(pool, entry.id, ['absent', modelId])
  assert.ok(result.ok)
  assert.match(result.tried[0].message, /目录中没有模型/)
  assert.equal(paths.length, 2)
})
await regression('TRAE 4011 stops the test and respects the retry deadline', async () => {
  const originalNow = Date.now
  const start = originalNow()
  let now = start
  Date.now = () => now
  try {
    for (const [seconds, refusal] of [
      [135, () => Response.json({ code: 4011 }, { status: 401, headers: { 'Retry-After': '135' } })],
      [60, () => new Response('event: error\ndata: {"code":4011,"message":"rate limit"}\n\n')],
      [0, () => Response.json({ code: 4011 }, { status: 403, headers: { 'Retry-After': '0' } })],
    ]) {
      const isolated = { ...pool, updateModelRateLimit: assert.fail, clearModelRateLimits: assert.fail }
      let chats = 0
      const deps = { fetchImpl: async (url, init) => {
        if (String(url).endsWith('/batch_get_detail_param')) return globalThis.fetch(url, init)
        chats++
        return refusal()
      } }
      const failed = await probe.testAccountCandidates(isolated, entry.id, ['absent', modelId, 'unused'], deps)
      assert.equal(failed.ok, false)
      assert.equal(failed.modelId, modelId)
      assert.match(failed.message, /4011/)
      assert.equal(failed.resetTimeMs, seconds ? now + seconds * 1000 : undefined)
      assert.deepEqual(failed.tried.map(result => result.modelId), ['absent', modelId])
      assert.equal(chats, 1)
      if (seconds) {
        now = failed.resetTimeMs - 1001
        const again = await probe.testAccountCandidates(isolated, entry.id, [modelId], { fetchImpl: assert.fail })
        assert.equal(again.resetTimeMs, failed.resetTimeMs)
        assert.match(again.message, /2 秒后可重试/)
        assert.deepEqual(again.tried, [])
        now = failed.resetTimeMs
      }
      assert.equal((await probe.testAccountCandidates(isolated, entry.id, [modelId])).ok, true)
    }
  } finally { Date.now = originalNow }
})
await regression('TRAE retest only updates the refused model; explicit denial is never a cooldown', async () => {
  for (const rejected of [false, true]) {
    const writes = []
    const marked = { ...pool,
      findAccount: () => ({ ...entry, modelRateLimits: { [modelId]: 1, untouched: 2 } }),
      clearModelRateLimits: assert.fail, updateModelRateLimit: async (...args) => writes.push(args),
    }
    const start = Date.now()
    const deps = { fetchImpl: (url, init) => String(url).endsWith('/batch_get_detail_param')
      ? globalThis.fetch(url, init)
      : Response.json({ code: 4011, message: rejected ? 'access_rejected [U002]' : 'rate limit' },
        { status: 403, headers: { 'Retry-After': '120' } }) }
    const outcome = await probe.retestAccount(marked, entry.id, deps)
    assert.equal(outcome.tested, 1)
    assert.deepEqual(outcome.cleared, [])
    assert.equal(writes.length, rejected ? 0 : 1)
    if (!rejected) {
      assert.deepEqual(writes[0].slice(0, 2), [entry.id, modelId])
      assert.ok(writes[0][2] >= start + 120_000 && writes[0][2] <= Date.now() + 120_000)
    } else assert.match(outcome.stillLimited[0].message, /U002/)
  }
})
await regression('retest marks', async () => {
  paths.length = 0
  catalogMode = 'fail'
  const result = await probe.retestAccount({ ...pool,
    findAccount: () => ({ ...entry, modelRateLimits: { first: 1, second: 2 } }),
    clearModelRateLimits: assert.fail, updateModelRateLimit: assert.fail,
  }, entry.id)
  assert.equal(result.stillLimited.length, 2)
  assert.equal(paths.length, 1)
})
await regression('agent-v3 channel', async () => {
  paths.length = 0
  catalogMode = 'ok'
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input instanceof Request ? input.url : input))
    paths.push(url.pathname)
    if (url.pathname.endsWith('/batch_get_detail_param')) {
      return Response.json({ function_configs: [{ function: 'solo_agent', config_info_list: [{
        config_name: modelId, config_switch: true, usage: 'chat_completion',
        context_window_tokens: { dev: 200_000 },
        display_config: { display_name: modelId, is_custom_model: false, max_mode: false },
        model_detail_list: [{ model_name: `${modelId}__dev`, max_tokens: 64_000 }],
      }] }] })
    }
    if (url.pathname === '/api/agent/v5/generate') {
      assert.equal(init.redirect, 'manual')
      return new Response('event: output_text_delta\ndata: {"delta":"ok"}\n\nevent: request_completion\ndata: {"status":"completed"}\n\n')
    }
    if (url.pathname === '/api/agent/v3/create_agent_task') {
      return new Response('event: thought\ndata: {"thought":"ok"}\n\nevent: turn_completion\ndata: {"finish_reason":"stop"}\n\n', {
        status: 200, headers: { 'content-type': 'text/event-stream' },
      })
    }
    throw new Error(`unexpected probe request: ${url.pathname}`)
  }
  try {
    const result = await probe.testAccount(pool, entry.id, modelId, { timeoutMs: 5000, traeAgentV3: true })
    assert.equal(result.ok, true, `agent-v3 probe must succeed: ${result.message ?? ''}`)
    assert.deepEqual(paths, ['/api/ide/v1/batch_get_detail_param', '/api/agent/v3/create_agent_task'],
      'TRAE probe follows the enabled agent-v3 channel instead of the legacy route')
    for (const v3 of [false, true]) {
      const deps = { timeoutMs: 5000, traeAgentV3: v3, traeAgentV5: true }
      paths.length = 0
      const tested = await probe.testAccountCandidates(pool, entry.id, [modelId], deps)
      assert.equal(tested.ok, true, tested.message)
      assert.deepEqual(paths, ['/api/ide/v1/batch_get_detail_param', '/api/agent/v5/generate'])
      paths.length = 0
      const retested = await probe.retestAccount({ ...pool,
        findAccount: () => ({ ...entry, modelRateLimits: { [modelId]: 1 } }),
        clearModelRateLimits: async () => {}, updateModelRateLimit: async () => {},
      }, entry.id, deps)
      assert.deepEqual(retested.cleared, [modelId])
      assert.deepEqual(paths, ['/api/ide/v1/batch_get_detail_param', '/api/agent/v5/generate'])
    }
  } finally {
    globalThis.fetch = originalFetch
  }
})
await regression('deadline', async () => {
  const result = await probe.testAccount(pool, entry.id, modelId, { timeoutMs: 30,
    fetchImpl: async (_, { signal }) => new Promise((_, reject) => {
      const timer = setTimeout(() => reject(new Error('missed deadline')), 500)
      signal.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason) }, { once: true })
    }),
  })
  assert.match(result.message, /超时/)
})
fs.rmSync(scratch, { recursive: true, force: true })
assert.deepEqual(failures, [])
