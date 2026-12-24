/**
 * Regression suite for issue #1243: channel-pack credit/balance/catalog/auth
 * requests must cancel or consume every non-2xx and early-exit response body
 * so Node 24's bundled undici never crashes the host with `assert(!this.paused)`.
 *
 * Run: node scripts/channel-pack-response-body-test.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { registerHooks } from 'node:module'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const kernel = new URL('./lib/channel-pack-kernel.mjs', import.meta.url).href
const sourceRoot = new URL('../vendor/channel-pack/src/', import.meta.url).href
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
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

const qoderCredits = await import('../vendor/channel-pack/src/qoder-credits.ts')
const qoderCore = await import('../vendor/channel-pack/src/qoder.ts')
const qoderProductMod = await import('../vendor/channel-pack/src/qoder-product.ts')
const qoderOAuth = await import('../vendor/channel-pack/src/qoder-oauth.ts')
const geminiCredits = await import('../vendor/channel-pack/src/gemini-credits.ts')
const geminiOAuth = await import('../vendor/channel-pack/src/gemini-oauth.ts')
const geminiProject = await import('../vendor/channel-pack/src/gemini-project.ts')
const zcodeUpstream = await import('../vendor/channel-pack/src/zcode-upstream.ts')
const zcodeLogin = await import('../vendor/channel-pack/src/zcode-login.ts')
const zcodeTransport = await import('../vendor/channel-pack/src/zcode-transport.ts')
const clineProductMod = await import('../vendor/channel-pack/src/cline-product.ts')
const clineModels = await import('../vendor/channel-pack/src/cline-models.ts')
const clineModelsDev = await import('../vendor/channel-pack/src/cline-models-dev.ts')
const opencodeAdapter = await import('../vendor/channel-pack/src/opencode-adapter.ts')
const raccoonProductMod = await import('../vendor/channel-pack/src/raccoon-product.ts')
const raccoonOAuth = await import('../vendor/channel-pack/src/raccoon-oauth.ts')
const loomyWechat = await import('../vendor/channel-pack/src/loomy-wechat.ts')
const minimaxOAuth = await import('../vendor/channel-pack/src/minimax-oauth.ts')

const fixtureRoot = path.dirname(fileURLToPath(import.meta.url))
process.env.QODER_RUNTIME_INFO = path.join(fixtureRoot, 'missing-qoder-runtime-info.exe')
process.env.QODER_UMID_CACHE_PATH = path.join(fixtureRoot, 'missing-umid.json')
process.env.QODER_MACHINE_TOKEN_PATH = path.join(fixtureRoot, 'missing-machine-token.json')

let failures = 0
async function check(name, fn) {
  try {
    await fn()
    console.log(`ok   ${name}`)
  } catch (error) {
    failures += 1
    console.log(`FAIL ${name} — ${error?.message ?? error}`)
  }
}

function makeTracker() {
  const records = []
  function makeResponse(status, body = 'x'.repeat(8192), headers = {}) {
    const record = { status, consumed: false, cancelled: false }
    records.push(record)
    const encoded = typeof body === 'string' ? Buffer.from(body, 'utf8') : Buffer.from(body)
    const stream = new ReadableStream({
      pull(controller) {
        record.consumed = true
        if (encoded.length > 0) controller.enqueue(encoded)
        controller.close()
      },
      cancel() { record.cancelled = true },
    }, { highWaterMark: 0 })
    const response = new Response(stream, { status, headers })
    const originalText = response.text.bind(response)
    response.text = async () => { record.consumed = true; return originalText() }
    const originalJson = response.json.bind(response)
    response.json = async () => { record.consumed = true; return originalJson() }
    const originalArrayBuffer = response.arrayBuffer.bind(response)
    response.arrayBuffer = async () => { record.consumed = true; return originalArrayBuffer() }
    return response
  }
  function assertAllClosed(label) {
    assert.ok(records.length > 0, `${label}: expected at least one tracked response`)
    const leaked = records.filter(row => !row.consumed && !row.cancelled)
    assert.equal(leaked.length, 0, `${label}: ${leaked.length}/${records.length} response body(ies) left unconsumed and uncancelled (statuses: ${leaked.map(r => r.status).join(', ')})`)
  }
  return { records, makeResponse, assertAllClosed }
}

const dummyQoderCred = {
  access_token: 'tok',
  refresh_token: 'ref',
  security_oauth_token: 'sec',
  expires_at: Date.now() + 3600_000,
}
const qoderProduct = qoderProductMod.QODER

await check('qoder-credits: balance, raw usage, and checkin status cancel non-2xx bodies', async () => {
  const tracker = makeTracker()
  const fetcher = async () => tracker.makeResponse(403, 'forbidden')
  assert.equal(await qoderCredits.fetchQoderCreditBalance(dummyQoderCred, qoderProduct, fetcher), null)
  assert.equal(await qoderCredits.fetchQoderUsageRaw(dummyQoderCred, qoderProduct, fetcher), undefined)
  assert.equal(await qoderCredits.fetchQoderCheckinStatus(dummyQoderCred, qoderProduct, fetcher), null)
  assert.equal(tracker.records.length, 3)
  tracker.assertAllClosed('qoder-credits')
})

await check('qoder: user nickname and oauth poll cancel non-2xx / 404 bodies', async () => {
  const tracker = makeTracker()
  const fetcher = async () => tracker.makeResponse(401, 'unauthorized')
  assert.equal(await qoderCore.fetchQoderUserNickname(dummyQoderCred, qoderProduct, fetcher), undefined)
  let pollCalls = 0
  await assert.rejects(() => qoderOAuth.pollQoderDeviceToken(
    qoderCore.createQoderDeviceSession('machine-test'),
    {
      product: qoderProduct,
      pollIntervalMs: 1,
      timeoutMs: 2000,
      fetcher: async () => {
        pollCalls += 1
        return tracker.makeResponse(pollCalls === 1 ? 404 : 502, 'err')
      },
    },
  ))
  assert.equal(tracker.records.length, 3)
  tracker.assertAllClosed('qoder-userinfo-oauth')
})

await check('gemini: credits tier, userinfo, and project probe cancel non-2xx bodies', async () => {
  const tracker = makeTracker()
  const cred = { access_token: 'tok', refresh_token: 'ref', expires_at: Date.now() + 3600_000, cloudaicompanionProject: 'demo-proj' }
  await geminiCredits.fetchGeminiCreditBalance(cred, undefined, {
    force: true,
    fetcher: async () => tracker.makeResponse(403, 'denied'),
  })
  const info = await geminiOAuth.fetchGeminiUserInfo('tok', { fetcher: async () => tracker.makeResponse(401, 'bad token') })
  assert.deepEqual(info, {})
  await geminiProject.resolveGeminiProject({ credential: { access_token: 'tok', refresh_token: 'ref', expires_at: Date.now() + 3600_000 }, fetcher: async () => tracker.makeResponse(503, 'unavailable') })
  assert.ok(tracker.records.length >= 4)
  tracker.assertAllClosed('gemini')
})

await check('zcode: balance, claimable plans, activation report, captcha config, models, login poll, and api key cancel bodies', async () => {
  const tracker = makeTracker()
  const cred = { zcode_jwt: 'jwt', device_mid: 'mid', app_version: '1.0.0', zai_access_token: 'oauth-tok' }
  const fetcher = async () => tracker.makeResponse(403, 'forbidden')
  assert.equal(await zcodeUpstream.fetchZcodeBalance(cred, fetcher), undefined)
  assert.deepEqual(await zcodeUpstream.fetchZcodeClaimablePlans(cred, fetcher), [])
  await zcodeUpstream.reportZcodeActivation(cred, async () => tracker.makeResponse(200, '{"ok":true}'))
  assert.equal(await zcodeUpstream.fetchZcodeCaptchaConfig(cred, fetcher), undefined)
  assert.equal(await zcodeUpstream.fetchZcodeModels(cred, fetcher), undefined)
  const polled = await zcodeLogin.pollZcodeLogin({ flowId: 'f', flowSecret: 's' }, async () => tracker.makeResponse(502, 'bad gateway'))
  assert.equal(polled.kind, 'pending')
  const keyRes = await zcodeTransport.fetchCodingPlanApiKey(cred, fetcher)
  assert.equal(keyRes.key, undefined)
  assert.ok(tracker.records.length >= 8)
  tracker.assertAllClosed('zcode')
})

await check('cline: recommended/remote models and models.dev cancel non-2xx bodies', async () => {
  const tracker = makeTracker()
  const fetcher = async () => tracker.makeResponse(502, 'bad gateway')
  await clineModels.fetchClineRemoteModels(clineProductMod.CLINE, {
    fetcher,
    credential: { access_token: 'tok', refresh_token: 'ref', expires_at: Date.now() + 3600_000 },
  })
  const loadDev = clineModelsDev.makeClineModelsDevLoader({ fetcher })
  await assert.rejects(() => loadDev(), /models\.dev HTTP 502/)
  // Recommended, authenticated models, supplemental cloud catalog and models.dev.
  assert.equal(tracker.records.length, 4)
  tracker.assertAllClosed('cline-models')
})

await check('opencode / raccoon / loomy-wechat / minimax-oauth cancel non-2xx bodies', async () => {
  const tracker = makeTracker()
  const fetcher = async () => tracker.makeResponse(503, 'unavailable')
  await opencodeAdapter.loadOpencodeCatalog(async () => tracker.makeResponse(403, 'blocked'), { id: 'slot-body-test', mode: 'anonymous', apiKey: '' }, 0)
  assert.deepEqual(await raccoonOAuth.fetchRaccoonUserInfo(raccoonProductMod.RACCOON, { access_token: 'tok', refresh_token: 'ref', expires_at: Date.now() + 3600_000 }, fetcher), {})
  await assert.rejects(() => loomyWechat.fetchLoomyWechatUuid('state-1', fetcher), /HTTP 503/)
  await assert.rejects(() => loomyWechat.fetchLoomyWechatQrImage('uuid-1', fetcher), /HTTP 503/)
  await assert.rejects(() => minimaxOAuth.startMinimaxDeviceAuthorization(fetcher), /HTTP 503/)
  assert.equal(tracker.records.length, 5)
  tracker.assertAllClosed('misc-channels')
})

await check('real-undici: repeated large 403/502 channel probes release every response body', async () => {
  const bigBody = Buffer.from('E'.repeat(128 * 1024), 'utf8')
  let requests = 0
  const server = http.createServer((req, res) => {
    res.writeHead(++requests % 2 ? 403 : 502, {
      'content-type': 'text/plain',
      'content-length': String(bigBody.length),
      connection: 'close',
    })
    res.end(bigBody)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  const baseUrl = `http://127.0.0.1:${port}`
  const replies = []
  try {
    const localFetcher = async (url, init) => {
      const response = await globalThis.fetch(`${baseUrl}/probe`, { method: init?.method ?? 'GET', signal: init?.signal })
      replies.push(response)
      return response
    }
    const cred = { zcode_jwt: 'jwt', device_mid: 'mid', app_version: '1.0.0' }
    for (let i = 0; i < 6; i += 1) {
      assert.equal(await qoderCredits.fetchQoderCreditBalance(dummyQoderCred, qoderProduct, localFetcher), null)
      assert.equal(await zcodeUpstream.fetchZcodeBalance(cred, localFetcher), undefined)
      await zcodeUpstream.reportZcodeActivation(cred, localFetcher)
      await clineModels.fetchClineRemoteModels(clineProductMod.CLINE, { fetcher: localFetcher, credential: { access_token: 'tok', refresh_token: 'ref', expires_at: Date.now() + 3600_000 } })
    }
    assert.ok(requests >= 24)
    assert.equal(replies.length, requests)
    assert.equal(replies.filter(reply => !reply.bodyUsed).length, 0, 'unreleased native responses')
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
})

hooks.deregister()
if (failures === 0) console.log('channel-pack-response-body-test: OK')
else { console.error(`channel-pack-response-body-test: ${failures} failure(s)`); process.exit(1) }
