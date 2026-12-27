import assert from 'node:assert/strict'
import { once } from 'node:events'
import fs from 'node:fs/promises'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { deflateSync, crc32 } from 'node:zlib'
import { loadChromium, loadPlaywright } from './lib/playwright.mjs'

export const TTS = 'eac/magpie-tts-multilingual'
export const ASR = 'eac/parakeet-ctc-1.1b-asr'
export const VISION = 'eac_models/minimaxai/minimax-m3.1-flash'
export const LOCAL = 'ollama/demo-vision:4b'
export const SIWEI = 'Magpie-Multilingual.ZH-CN.Siwei'
export const ARIA = 'Magpie-Multilingual.EN-US.Aria'
export const FAKE_EAC_KEY = 'ofm-c10-synthetic-provider-key'
export const DEMO_REPLY = 'The image is red.'

export function toneWav(rate) {
  const wav = Buffer.alloc(44 + 2 * rate)
  wav.write('RIFF')
  wav.writeUInt32LE(wav.length - 8, 4)
  wav.write('WAVEfmt ', 8)
  wav.writeUInt32LE(16, 16)
  wav.writeUInt16LE(1, 20)
  wav.writeUInt16LE(1, 22)
  wav.writeUInt32LE(rate, 24)
  wav.writeUInt32LE(rate * 2, 28)
  wav.writeUInt16LE(2, 32)
  wav.writeUInt16LE(16, 34)
  wav.write('data', 36)
  wav.writeUInt32LE(wav.length - 44, 40)
  for (let i = 0; i < rate; i++) wav.writeInt16LE(Math.round(Math.sin(i * Math.PI * 880 / rate) * 2048), 44 + 2 * i)
  return wav
}

export function redPng() {
  const chunk = (type, data) => {
    const result = Buffer.alloc(12 + data.length)
    result.writeUInt32BE(data.length)
    result.write(type, 4)
    data.copy(result, 8)
    result.writeUInt32BE(crc32(result.subarray(4, -4)), result.length - 4)
    return result
  }
  const size = 128
  const header = Buffer.alloc(13)
  header.writeUInt32BE(size)
  header.writeUInt32BE(size, 4)
  header[8] = 8
  header[9] = 2
  const pixels = Buffer.alloc(size * (1 + size * 3))
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) pixels[y * (1 + size * 3) + 1 + x * 3] = 255
  }
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header),
    chunk('IDAT', deflateSync(pixels)), chunk('IEND', Buffer.alloc(0))])
}

export const chatTurn = (model = VISION, url = 'data:image/png;base64,' + redPng().toString('base64')) => ({
  model,
  messages: [{ role: 'user', content: [{ type: 'text', text: 'Name the solid color.' },
    { type: 'image_url', image_url: { url, detail: 'high' } }, { type: 'text', text: 'Use one word.' }] }],
})

export async function startFixture() {
  const state = { loaded: true, authStatus: 0, calls: [], holds: [], holdSpeech: false, localChatStatus: 0, visionReply: DEMO_REPLY }
  const output = toneWav(44_100)
  const model = LOCAL.slice('ollama/'.length)
  const modelRow = { name: model, model, size: 2048, size_vram: 512 }
  const server = http.createServer((req, res) => {
    void handle(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(400)
      res.end()
    })
  })
  async function handle(req, res) {
    const url = new URL(req.url, 'http://localhost')
    const route = url.pathname
    const json = value => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(value)) }
    if (route === '/api/tags') {
      state.calls.push({ route })
      return json({ models: [modelRow] })
    }
    if (route === '/api/ps') return json({ models: state.loaded ? [modelRow] : [] })
    if (route === '/api/show') { req.resume(); return json({ capabilities: ['completion', 'vision'] }) }
    if (route === '/api/generate') {
      const bytes = await readBytes(req)
      state.calls.push({ route, body: JSON.parse(bytes) })
      state.loaded = false
      return json({})
    }
    if (route === '/unavailable') { res.writeHead(404); res.end(); return }
    if (route === '/cloud/models' || route === '/list_voices') {
      if (route === '/cloud/models') return json({ data: [{ id: VISION.slice('eac_models/'.length) }] })
      return json({ 'en-US': { voices: [ARIA] }, 'zh-CN': { voices: [SIWEI] } })
    }
    if (req.method === 'HEAD' && route === '/transcribe') { res.end(); return }
    if (route === '/v1/models') return json({ data: [{ id: model }] })
    if (req.method !== 'POST') return json({ data: [] })
    const bytes = await readBytes(req)
    const authorization = req.headers.authorization
    if (route === '/speech' || route === '/transcribe') {
      const form = await new Response(bytes, { headers: { 'content-type': req.headers['content-type'] } }).formData()
      state.calls.push({ route, authorization, cookie: req.headers.cookie, form })
      if (authorization !== 'Bearer ' + FAKE_EAC_KEY || state.authStatus) {
        res.writeHead(state.authStatus || 401, state.authStatus === 429 ? { 'retry-after': '7' } : {})
        res.end('synthetic-private-upstream-body: ' + FAKE_EAC_KEY)
        return
      }
      if (route === '/transcribe') return json({ text: 'Hello, OFM.', usage: { type: 'duration', seconds: 1 } })
      if (state.holdSpeech) {
        await new Promise(resolve => {
          state.holds.push(resolve)
          res.once('close', resolve)
        })
      }
      if (!res.destroyed) {
        res.writeHead(200, { 'content-type': 'audio/wav', 'content-length': output.length })
        res.end(output)
      }
      return
    }
    if (route.endsWith('/chat/completions')) {
      const body = JSON.parse(bytes)
      const vision = body.messages.some(message => Array.isArray(message.content) && message.content.some(part => part.type === 'image_url'))
      state.calls.push({ route, authorization, body })
      if (route === '/cloud/chat/completions' && (authorization !== 'Bearer ' + FAKE_EAC_KEY || state.authStatus)) {
        res.writeHead(state.authStatus || 401)
        res.end('synthetic-private-upstream-body: ' + FAKE_EAC_KEY)
        return
      }
      if (route === '/v1/chat/completions') {
        if (state.localChatStatus) {
          res.writeHead(state.localChatStatus)
          res.end()
          return
        }
        state.loaded = true
      }
      const content = vision ? state.visionReply : 'Demo chat reply.'
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end('data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content }, finish_reason: null }] })
        + '\n\ndata: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')
      return
    }
    res.writeHead(404)
    res.end()
  }
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const url = 'http://127.0.0.1:' + server.address().port
  return {
    url, state, output,
    targets: {
      [TTS]: { endpoint: url + '/speech', probeEndpoint: url + '/list_voices' },
      [ASR]: { endpoint: url + '/transcribe' },
      [VISION]: { endpoint: url + '/cloud/chat/completions', probeEndpoint: url + '/cloud/models' },
    },
    close: () => new Promise(resolve => { server.closeAllConnections(); server.close(resolve) }),
  }
}

async function readBytes(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  return Buffer.concat(chunks)
}

// Apply only to the isolated demo/test process, before loading product modules.
export function guardFixtureNetwork(fixture) {
  const originalFetch = globalThis.fetch
  const connect = net.Socket.prototype.connect
  const port = new URL(fixture.url).port
  const ports = new Set([Number(port)])
  const loopback = new Set(['127.0.0.1', '::1', '[::1]'])
  const rejected = []
  const blocked = (kind, host) => {
    rejected.push({ kind, host })
    return Object.assign(new Error('C10 demo blocked a non-fixture network destination'), { code: 'C10_DEMO_BLOCKED' })
  }
  net.Socket.prototype.connect = function (...args) {
    const [value, host] = Array.isArray(args[0]) ? args[0] : args
    const options = typeof value === 'object' ? value : { port: value, host }
    if (!options.path && (!loopback.has(options.host ?? options.hostname) || !ports.has(Number(options.port)))) {
      throw blocked('socket', options.host ?? options.hostname)
    }
    return connect.apply(this, args)
  }
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input)
    if (url.protocol === 'https:' && ['/v1/chat/completions', '/v1/models'].includes(url.pathname)) {
      return originalFetch(fixture.url + '/cloud' + url.pathname.slice(3), { ...init, redirect: 'error' })
    }
    if (url.protocol === 'https:' && ['/v1/audio/synthesize', '/v1/audio/list_voices'].includes(url.pathname)) {
      const route = { '/v1/audio/synthesize': '/speech', '/v1/audio/list_voices': '/list_voices' }[url.pathname]
      if (route) return originalFetch(fixture.url + route, { ...init, redirect: 'error' })
    }
    if (url.protocol === 'https:' && url.pathname === '/v1/audio/transcriptions') {
      return originalFetch(fixture.url + '/transcribe', { ...init, redirect: 'error' })
    }
    if (url.protocol !== 'http:' || !loopback.has(url.hostname) || !ports.has(Number(url.port))) throw blocked('fetch', url.hostname)
    return originalFetch(input, { ...init, redirect: init?.redirect ?? 'error' })
  }
  return {
    rejected,
    allow(port) { ports.add(Number(port)) },
    close() {
      globalThis.fetch = originalFetch
      net.Socket.prototype.connect = connect
    },
  }
}

export async function startDemo({ host = '127.0.0.1', lanEnabled = false } = {}) {
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'ofm-c10-demo-'))
  const fixture = await startFixture()
  const network = guardFixtureNetwork(fixture)
  const environment = {
    OUR_FREE_MODEL_BASE: fixture.url, OUR_FREE_MODEL_KILO_BASE: fixture.url,
    OUR_FREE_MODEL_FREE_TRANSPORT: 'node', OFM_TEST_UPSTREAM: fixture.url,
    OFM_HOME: scratch, OFM_NATIVE_PRODUCTION: '0',
  }
  const previous = Object.fromEntries(Object.keys(environment).map(key => [key, process.env[key]]))
  Object.assign(process.env, environment)
  const eacModels = { enabled: true, apiKey: FAKE_EAC_KEY }
  const settings = { enabled: true, aggregate: { enabled: true, providers: { eac_models: eacModels } } }
  let service
  let auxiliaryPort
  let relay
  const close = async () => {
    await service?.close()
    await fixture.close()
    network.close()
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await fs.rm(scratch, { recursive: true, force: true })
  }
  try {
    const dataDir = path.join(scratch, 'standalone')
    await fs.mkdir(dataDir)
    await fs.writeFile(path.join(dataDir, 'settings.json'), JSON.stringify(settings), { mode: 0o600 })
    const { startStandalone } = await import('../packages/standalone/service.mjs')
    const { startLanRelay } = await import('../src/forward.js')
    const catalogStatus = () => ({ available: true, mode: 'worker', authorized: true, starred: true, checkedAt: Date.now() })
    service = await startStandalone({
      dataDir, host, port: 0, refresh: false, lanEnabled, logger: { warn() {} },
      eacAccess: catalogStatus,
      c10: {
        mode: 'demo', catalogStatus, eacTargets: fixture.targets, eacFetch: globalThis.fetch,
        defaultLocalBaseUrls: {
          ollama: fixture.url + '/v1', lmstudio: fixture.url + '/unavailable/v1', llamacpp: fixture.url + '/unavailable/v1',
        },
      },
      startRelay: async ({ config, ...rest }) => {
        auxiliaryPort = config().targetPort
        network.allow(auxiliaryPort)
        relay = await startLanRelay({ ...rest, config: () => ({ ...config(), host: '127.0.0.1' }) })
        network.allow(relay.port)
        return relay
      },
    })
    network.allow(service.port)
    await service.ready
    const stored = JSON.parse(await fs.readFile(service.keyFile, 'utf8'))
    return { service, fixture, network, auxiliaryPort, relay, scratch, settings, key: stored.forwardKey, lanKey: stored.standaloneLanKey, close }
  } catch (error) {
    await close()
    throw error
  }
}

const browserExecutable = () => process.env.OFM_BROWSER_PATH || process.env.OFM_BROWSER_EXECUTABLE
export const demoChromium = () => browserExecutable() ? loadPlaywright()?.chromium : loadChromium()

export async function checkDemoPage(demo) {
  const chromium = demoChromium()
  assert.ok(chromium, 'Install or point to the existing Playwright and Chromium test tools first')
  const browser = await chromium.launch({ headless: true, executablePath: browserExecutable() })
  try {
    const context = await browser.newContext({ locale: 'zh-CN', serviceWorkers: 'block', permissions: ['clipboard-read', 'clipboard-write'] })
    const blocked = []
    // An allow-list also covers requests made by the browser's own networking.
    await context.route('**/*', route => {
      if (new URL(route.request().url()).origin === demo.service.url) return route.continue()
      blocked.push(route.request().resourceType())
      return route.abort()
    })
    const page = await context.newPage()
    page.setDefaultTimeout(12_000)
    const click = (parent, name) => parent.getByRole('button', { name, exact: true }).click()
    const nav = name => click(page.getByRole('navigation'), name)
    const visible = locator => locator.waitFor({ state: 'visible' })
    const response = await page.goto(demo.service.managementUrl)
    assert.match(response.headers()['content-security-policy'], /media-src 'self' blob:/)
    const disclaimer = page.locator('dialog.ofm-disclaimer-dialog')
    await visible(disclaimer)
    await disclaimer.getByRole('button').click()
    await disclaimer.waitFor({ state: 'hidden' })
    const sponsor = page.getByRole('dialog').filter({ has: page.getByRole('button', { name: '收起公告到广告菜单' }) })
    await visible(sponsor)
    await click(sponsor, '收起公告到广告菜单')
    await nav('本地工坊')
    assert.equal(await page.locator('.lh-eac-preview').count(), 0)
    await page.locator('.lh-navigation').getByRole('button', { name: '表格预测', exact: true }).click()
    assert.equal(await page.locator('.lh-eac-gate').count(), 0)
    const prediction = page.locator('#lh-content').getByRole('button', { name: '尝试预测', exact: true })
    await visible(prediction)
    assert.ok(await prediction.isDisabled())
    assert.ok(!demo.fixture.state.calls.some(row => ['/cloud/models', '/cloud/chat/completions', '/speech', '/asr'].includes(row.route)))
    assert.deepEqual(blocked, [])
  } finally {
    await browser.close()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const flags = process.argv.slice(2)
  if (flags.length && (flags.length !== 1 || flags[0] !== '--self-test')) {
    console.error('Usage: node --import ./scripts/lib/offline-preload.mjs scripts/multimodal-demo.mjs [--self-test]')
    process.exitCode = 2
  } else {
    const demo = await startDemo()
    try {
      if (flags[0] === '--self-test') {
        await checkDemoPage(demo)
        console.log('PASS: standalone production UI, browser playback, vision, local unload and Agent template')
      } else {
        console.log('Offline demo (temporary one-time management link): ' + demo.service.managementUrl)
        console.log('Press Ctrl+C to stop.')
        await new Promise(resolve => {
          process.once('SIGINT', resolve)
          process.once('SIGTERM', resolve)
        })
      }
    } finally {
      await demo.close()
    }
  }
}
