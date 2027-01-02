import './lib/isolated-channel-home.mjs'
/** ZCode 4.0 client contract: identity block shape, 3-system-block cap, cache breakpoint, unified version source, and outgoing requests. */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import ts from 'typescript'
import { registerHooks } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'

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
}
`)}`

function resolveSourceTs(specifier, parentURL) {
  if (!parentURL?.startsWith(sourceRoot) || !specifier.endsWith('.js')) return undefined
  const url = new URL(specifier.replace(/\.js$/, '.ts'), parentURL).href
  const filePath = fileURLToPath(url)
  return fs.existsSync(filePath) ? url : undefined
}

const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === '@deepseek-ai/dsh-llm') return { url: llmKernel, shortCircuit: true }
    if (specifier.startsWith('@deepseek-ai/')) return { url: kernel, shortCircuit: true }
    const tsUrl = resolveSourceTs(specifier, context.parentURL)
    if (tsUrl !== undefined) return { url: tsUrl, shortCircuit: true }
    return next(specifier, context)
  },
  load(url, context, next) {
    if (url.startsWith(sourceRoot) && url.endsWith('.ts')) {
      const filePath = fileURLToPath(url)
      return {
        format: 'module',
        shortCircuit: true,
        source: ts.transpileModule(fs.readFileSync(filePath, 'utf8'), {
          fileName: filePath,
          compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
        }).outputText,
      }
    }
    return next(url, context)
  },
})

try {
  // Path resolution must decode spaces cleanly via fileURLToPath (URL.pathname fails on spaces).
  const spaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm zcode space '))
  try {
    const spaceFile = path.join(spaceDir, 'probe.ts')
    fs.writeFileSync(spaceFile, 'export const ok = true\n', 'utf8')
    const spaceUrl = new URL('./probe.ts', pathToFileURL(path.join(spaceDir, 'entry.js'))).href
    assert.ok(spaceUrl.includes('%20'))
    assert.equal(fs.existsSync(fileURLToPath(spaceUrl)), true)
    assert.equal(fs.readFileSync(fileURLToPath(spaceUrl), 'utf8').trim(), 'export const ok = true')
  } finally {
    fs.rmSync(spaceDir, { recursive: true, force: true })
  }

  const identity = await import('../vendor/channel-pack/src/zcode-identity.ts')
  const upstream = await import('../vendor/channel-pack/src/zcode-upstream.ts')
  const zcode = await import('../vendor/channel-pack/src/zcode.ts')
  const login = await import('../vendor/channel-pack/src/zcode-login.ts')
  const transport = await import('../vendor/channel-pack/src/zcode-transport.ts')
  const authMod = await import('../vendor/channel-pack/src/zcode-auth.ts')
  const adapterMod = await import('../vendor/channel-pack/src/zcode-adapter.ts')

  // 1. Official 4.0 identity block: 35-char CLI prefix + single 1229-char stable section.
  assert.equal(identity.OFFICIAL_CLI_PREFIX, 'You are ZCode, an interactive agent')
  assert.equal(identity.OFFICIAL_CLI_PREFIX.length, 35)
  assert.equal(identity.OFFICIAL_STABLE_SECTIONS.join('\n\n').length, 1229)
  assert.equal(identity.OFFICIAL_IDENTITY_CHARS, 1264)

  // 2. 3-block cap and cache_control restored on the final block (covering callerSystem).
  const blocks = identity.buildZcodeSystemBlocks('caller prompt', { cwd: '/tmp', model: 'GLM-5.4' })
  assert.equal(blocks.length, 3, '4.0 caps system at 3 blocks; a 4th yields 405/3012')
  assert.equal(blocks[0].text, identity.OFFICIAL_CLI_PREFIX)
  assert.equal(blocks[0].cache_control, undefined)
  assert.equal(blocks[1].cache_control, undefined)
  assert.ok(blocks[2].text.startsWith('# Environment'))
  assert.ok(blocks[2].text.includes('caller prompt'), 'caller system must be merged into the environment block')
  assert.deepEqual(blocks[2].cache_control, { type: 'ephemeral' })

  const emptyCallerBlocks = identity.buildZcodeSystemBlocks(undefined, { cwd: '/tmp' })
  assert.equal(emptyCallerBlocks.length, 3)
  assert.deepEqual(emptyCallerBlocks[2].cache_control, { type: 'ephemeral' })

  // 3. Single version source: stale < 4.0 versions converge to 4.0.0 consistently.
  assert.equal(zcode.ZCODE_APP_VERSION_FALLBACK, '4.0.0')
  assert.equal(zcode.resolveZcodeAppVersion(undefined), '4.0.0')
  assert.equal(zcode.resolveZcodeAppVersion('3.14.3'), '4.0.0')
  assert.equal(zcode.resolveZcodeAppVersion('3.14.4'), '4.0.0')
  assert.equal(zcode.resolveZcodeAppVersion('4.0.0'), '4.0.0')
  assert.equal(zcode.resolveZcodeAppVersion('4.2.0'), '4.2.0')

  const expectedOsCategory = process.platform === 'win32'
    ? 'windows'
    : process.platform === 'darwin'
      ? 'macos'
      : 'linux'

  // 4. Outgoing inference request sent by ZcodeAdapter.stream() with a stale 3.x credential.
  const staleCred = {
    zcode_jwt: 'jwt-test',
    device_mid: 'device-mid',
    app_version: '3.14.3',
    zai_access_token: 'oauth-token',
  }
  const streamCalls = []
  const sseBody = [
    'event: message_start',
    'data: {"type":"message_start","message":{"usage":{"input_tokens":10}}}',
    '',
    'event: content_block_start',
    'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
    '',
    'event: content_block_delta',
    'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}',
    '',
    'event: content_block_stop',
    'data: {"type":"content_block_stop","index":0}',
    '',
    'event: message_delta',
    'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2}}',
    '',
    'event: message_stop',
    'data: {"type":"message_stop"}',
    '',
  ].join('\n')

  const adapter = new adapterMod.ZcodeAdapter({
    credentialRef: 'ZCODE_CREDENTIAL',
    resolveCredential: async () => staleCred,
    refresh: async () => {},
    sleep: async () => {},
    fetchImpl: async (url, init) => {
      streamCalls.push({ url: String(url), init })
      return new Response(sseBody, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      })
    },
  })

  const chunks = []
  for await (const chunk of adapter.stream({
    model: 'GLM-5.4',
    system: 'DSH caller instructions',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
  })) {
    chunks.push(chunk)
  }
  assert.ok(chunks.some(chunk => chunk.type === 'text-delta' && chunk.text === 'ok'))
  assert.equal(streamCalls.length, 1)

  const sent = streamCalls[0]
  assert.equal(sent.url, upstream.ZCODE_PLAN_MESSAGES_URL)
  assert.equal(sent.init.method, 'POST')
  assert.equal(sent.init.headers['Authorization'], 'Bearer jwt-test')
  assert.equal(sent.init.headers['X-ZCode-App-Version'], '4.0.0')
  assert.equal(sent.init.headers['User-Agent'], 'ZCode/4.0.0')
  assert.equal(sent.init.headers['X-Release-Channel'], 'production')
  assert.equal(sent.init.headers['X-Title'], 'Z Code@cli')
  assert.equal(sent.init.headers['X-ZCode-Agent'], 'glm')
  assert.equal(sent.init.headers['X-Os-Category'], expectedOsCategory)
  assert.equal(sent.init.headers['X-Os-Version'], os.release())

  const sentBody = JSON.parse(sent.init.body)
  assert.equal(sentBody.model, 'GLM-5.4')
  assert.equal(sentBody.system.length, 3)
  assert.equal(sentBody.system[0].text, identity.OFFICIAL_CLI_PREFIX)
  assert.equal(sentBody.system[0].cache_control, undefined)
  assert.equal(sentBody.system[1].text.length, 1229)
  assert.equal(sentBody.system[1].cache_control, undefined)
  assert.ok(sentBody.system[2].text.startsWith('# Environment'))
  assert.ok(sentBody.system[2].text.includes('DSH caller instructions'))
  assert.deepEqual(sentBody.system[2].cache_control, { type: 'ephemeral' })

  // 5. Outgoing upstream, login, and coding-plan requests all agree across headers, URL query, and JSON body.
  const apiCalls = []
  const captureApiFetch = async (url, init = {}) => {
    const urlStr = String(url)
    apiCalls.push({ url: urlStr, headers: init.headers ?? {}, body: init.body })
    if (urlStr.startsWith(upstream.ZCODE_CLIENT_CONFIGS_URL)) {
      return Response.json({
        data: {
          configs: { captcha: { region: 'cn', prefix: 'p', sceneId: 's' } },
          builtinModels: { '0': { modelId: 'GLM-5.4', name: 'GLM-5.4' } },
        },
      })
    }
    if (urlStr.startsWith(upstream.ZCODE_BILLING_BALANCE_URL)) {
      return Response.json({ data: { balances: [] } })
    }
    if (urlStr.startsWith(upstream.ZCODE_BILLING_PREVIEW_URL)) {
      return Response.json({ data: { plans: [] } })
    }
    if (urlStr === upstream.ZCODE_EVENT_REPORT_URL) {
      return Response.json({ code: 0 })
    }
    if (urlStr === login.ZCODE_OAUTH_CLI_INIT_URL) {
      return Response.json({
        data: { flow_id: 'flow-1', authorize_url: 'https://bigmodel.cn/login', expires_at: 0, poll_interval_sec: 1 },
      })
    }
    if (urlStr.startsWith(`${login.ZCODE_ORIGIN}/api/v1/oauth/cli/poll/`)) {
      return Response.json({
        code: 0,
        data: {
          status: 'ready',
          token: 'new-jwt',
          user: { user_id: '13800138000123456', name: 'tester' },
          bigmodel: { access_token: 'bm-tok' },
        },
      })
    }
    if (urlStr.includes('/api/biz/')) {
      return Response.json({ data: { organizations: [] } })
    }
    throw new Error(`Unexpected URL in captureApiFetch: ${urlStr}`)
  }

  await upstream.fetchZcodeModels(staleCred, captureApiFetch)
  await upstream.fetchZcodeCaptchaConfig(staleCred, captureApiFetch)
  await upstream.fetchZcodeClaimablePlans(staleCred, captureApiFetch)
  await upstream.reportZcodeActivation(staleCred, captureApiFetch)
  await upstream.fetchZcodeBalance(staleCred, captureApiFetch)
  await transport.fetchCodingPlanApiKey(staleCred, captureApiFetch)

  for (const call of apiCalls) {
    assert.equal(call.headers['User-Agent'], 'ZCode/4.0.0', `User-Agent mismatch on ${call.url}`)
    const parsedUrl = new URL(call.url)
    if (!call.url.includes('/api/biz/')) {
      assert.equal(call.headers['X-ZCode-App-Version'], '4.0.0', `Header mismatch on ${call.url}`)
    }
    if (parsedUrl.searchParams.has('app_version')) {
      assert.equal(parsedUrl.searchParams.get('app_version'), '4.0.0', `URL app_version mismatch on ${call.url}`)
    }
    if (typeof call.body === 'string') {
      const payload = JSON.parse(call.body)
      if ('app_version' in payload) {
        assert.equal(payload.app_version, '4.0.0', `Body app_version mismatch on ${call.url}`)
      }
    }
  }

  // 6. Login requests and stored credential app_version derive from the same 4.0.0 version source.
  const loginCalls = []
  const savedCredentials = []
  const mockCtx = {
    provide() {},
    credentials: {
      async set(ref, value) {
        savedCredentials.push({ ref, value: JSON.parse(value) })
      },
    },
  }
  const auth = new authMod.ZcodeAuth(mockCtx, {
    fetchImpl: async (url, init = {}) => {
      const res = await captureApiFetch(url, init)
      loginCalls.push({ url: String(url), headers: init.headers ?? {} })
      return res
    },
  })
  const started = await auth.startLogin()
  const completed = await started.result
  assert.equal(loginCalls.length >= 2, true)
  for (const call of loginCalls.filter(entry => entry.url.includes('/api/v1/oauth/cli/'))) {
    assert.equal(call.headers['User-Agent'], 'ZCode/4.0.0', `Login User-Agent mismatch on ${call.url}`)
    assert.equal(call.headers['X-ZCode-App-Version'], '4.0.0', `Login X-ZCode-App-Version mismatch on ${call.url}`)
  }
  assert.equal(completed.credential.app_version, '4.0.0')
  assert.equal(savedCredentials.length, 1)
  assert.equal(savedCredentials[0].value.app_version, '4.0.0')

  // Direct zcode-login helpers without options also default to 4.0.0.
  const directLoginCalls = []
  const directCapture = async (url, init = {}) => {
    directLoginCalls.push({ url: String(url), headers: init.headers ?? {} })
    return await captureApiFetch(url, init)
  }
  const flow = await login.startZcodeLogin(directCapture)
  await login.pollZcodeLogin(flow, directCapture)
  assert.equal(directLoginCalls.length, 2)
  for (const call of directLoginCalls) {
    assert.equal(call.headers['User-Agent'], 'ZCode/4.0.0')
    assert.equal(call.headers['X-ZCode-App-Version'], '4.0.0')
  }

  console.log('ok ZCode 4.0 contract: outgoing requests, unified 4.0.0 version, restored breakpoint, space-safe loader')
} finally {
  hooks.deregister()
}
