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

fs.rmSync(scratch, { recursive: true, force: true })
console.log('ok  trae probe: uses its own catalog → /api/ide/v2/llm_raw_chat, and reports catalog failures as themselves')
