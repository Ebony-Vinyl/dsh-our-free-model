import assert from 'node:assert/strict'
import { once } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { loadChromium, loadPlaywright } from './lib/playwright.mjs'

const requireStandalone = createRequire(new URL('../packages/standalone/package.json', import.meta.url))
const configFile = fileURLToPath(new URL('../packages/standalone/vite.config.mjs', import.meta.url))
const browserPath = process.env.OFM_BROWSER_PATH
const artifacts = process.env.OFM_C10_UI_ARTIFACTS

const chatId = 'ollama/demo-vision:4b'
const cloudId = 'nvidia_nim/minimaxai/minimax-m3.1-flash'
const tts = 'nvidia/magpie-tts-multilingual'
const asr = 'nvidia/parakeet-ctc-1.1b-asr'
const aria = 'Magpie-Multilingual.EN-US.Aria'
const siwei = 'Magpie-Multilingual.ZH-CN.Siwei'
const checkedAt = '2026-12-11T07:30:00.000Z'
const fakeKey = 'fixture-forward-secret-not-for-templates'
const clip = (name, buffer, mimeType) => ({ name, buffer, mimeType })
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==', 'base64')

function wav(rate, seconds = 1) {
  const samples = Math.round(rate * seconds)
  const result = Buffer.alloc(44 + samples * 2)
  result.write('RIFF', 0)
  result.writeUInt32LE(result.length - 8, 4)
  result.write('WAVEfmt ', 8)
  result.writeUInt32LE(16, 16)
  result.writeUInt16LE(1, 20)
  result.writeUInt16LE(1, 22)
  result.writeUInt32LE(rate, 24)
  result.writeUInt32LE(rate * 2, 28)
  result.writeUInt16LE(2, 32)
  result.writeUInt16LE(16, 34)
  result.write('data', 36)
  result.writeUInt32LE(samples * 2, 40)
  for (let frame = 0; frame < samples; frame++) result.writeInt16LE(Math.round(Math.sin(frame / rate * 2 * Math.PI * 440) * 1200), 44 + frame * 2)
  return result
}

function fixture() {
  const provider = (id, port, protocol, status, extra = {}) => ({
    id, enabled: true, managed: true, baseUrl: 'http://127.0.0.1:' + port + '/v1', protocol, status,
    checkedAt, catalogAt: checkedAt, latencyMs: status === 'online' ? 4 : null, stale: false, defaultModelId: null,
    operations: { refresh: true, configure: true }, models: [], ...extra,
  })
  const model = (provider, modelId, displayName, instances, extra = {}) => ({
    id: provider + '/' + modelId, modelId, displayName, kind: 'chat', scope: 'installed-local',
    capabilities: { chat: true, vision: true },
    metadata: { sizeBytes: 2 ** 31, quantization: 'Q4_K_M', parameterLabel: '4B', parameterCount: 4_000_000_000 },
    runtime: { state: 'loaded', instanceIds: instances, residentBytes: 2 ** 31, vramBytes: null, checkedAt },
    operations: { select: true, test: true, unload: true },
    ...extra,
  })
  return {
    calls: [], speechFault: undefined, releaseSpeech: undefined, speechGate: undefined, uploads: [], forbidden: [],
    state: {
      defaultModelId: null,
      providers: [
        provider('ollama', 11434, 'ollama-native', 'online', { models: [model('ollama', 'demo-vision:4b', 'Ollama Vision 4B', [])] }),
        provider('lmstudio', 1234, 'lmstudio-v1', 'online', { models: [model('lmstudio', 'demo/eyes', 'LM Studio Eyes', ['eyes-1', 'eyes-2'])] }),
        provider('llamacpp', 8080, 'llamacpp-single', 'loading'),
      ],
    },
    view: {
      mode: 'demo', forwardEnabled: true, hasKey: true, nvidiaEnabled: true, config: { enabled: true, defaultVoice: aria },
      speechModels: [{ id: tts, label: 'Magpie', status: 'mock', voices: [{ id: aria, language: 'en-US' }, { id: siwei, language: 'zh-CN' }], formats: ['wav'], speeds: [1] }],
      asrModels: [{ id: asr, label: 'Parakeet English', status: 'mock', languages: ['en-US'], inputFormats: ['wav'], formats: ['json', 'verbose_json'] }],
      chatModels: [
        { id: 'demo/chat', label: 'Text Only', vision: false, local: false },
        { id: chatId, label: 'Ollama Vision 4B', vision: true, local: true },
        { id: cloudId, label: 'MiniMax VLM', vision: true, local: false },
        { id: 'unknown/vision', label: 'Unverified', vision: null, local: false },
      ],
    },
  }
}

const CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; media-src 'self' blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"
const json = (res, value, status = 200, headers = {}) => {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers })
  res.end(JSON.stringify(value))
}
async function management(req, res, fixture, origin) {
  const route = req.url.slice('/api/management'.length)
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const binary = Buffer.concat(chunks)
  const isForm = req.headers['content-type']?.startsWith('multipart/form-data; boundary=')
  const body = binary.length && !isForm ? JSON.parse(binary) : undefined
  fixture.calls.push({ route, body })
  const view = fixture.view
  const state = fixture.state
  const provider = state.providers.find(row => row.id === body?.providerId)
  if (route === '/summary') return json(res, {
    version: '3.0.3-c10-fixture', networkMode: 'auto', baseUrl: origin, settings: { enabled: true, combos: [] },
    catalog: [], channels: { state: 'ready' }, plugins: { pages: [
      { id: 'multimodal-studio', title: 'Conflicting plugin', icon: 'puzzle' },
      { id: 'local-models', title: 'Conflicting plugin', icon: 'puzzle' },
    ] },
  })
  if (route === '/stats') return json(res, { requests: 0, requestFailures: 0, turns: 0, failedTurns: 0, recoveredTurns: 0, days: [], models: [], samples: [], grand: { input: 0, output: 0, reasoning: 0 } })
  if (route === '/disclaimer') return json(res, { acknowledged: true })
  if (route === '/key') return json(res, { key: fakeKey })
  if (route === '/local-models' || route === '/local-models/refresh') return json(res, state)
  if (route === '/local-models/config') {
    provider.baseUrl = body.baseUrl
    provider.enabled = body.enabled
    return json(res, state)
  }
  if (route === '/local-models/select') {
    state.defaultModelId = provider.models.find(model => model.modelId === body.modelId).id
    return json(res, state)
  }
  if (route === '/local-models/unload') {
    const target = provider.models.find(model => model.modelId === body.modelId)
    const instanceId = body.instanceId ?? target.runtime.instanceIds[0]
    target.runtime.instanceIds = target.runtime.instanceIds.filter(id => id !== instanceId)
    if (!target.runtime.instanceIds.length) { target.runtime.state = 'unloaded'; target.operations.unload = false }
    return json(res, { outcome: 'unloaded', provider })
  }
  if (route === '/local-models/test') return json(res, {
    providerId: body.providerId, modelId: body.modelId ?? null, status: provider.status, checkedAt, code: null,
    latencyMs: 4, ttftMs: body.modelId ? 32 : null, totalMs: body.modelId ? 87 : null,
  })
  if (route === '/multimodal/config') view.config = body
  if (route === '/multimodal' || route === '/multimodal/config') return json(res, { ...view, gatewayBaseUrl: origin + '/v1' })
  if (route === '/multimodal/test') return json(res, view.hasKey
    ? { status: 'reachable', latencyMs: 8, code: null }
    : { status: 'no_key', latencyMs: null, code: 'upstream_credentials_missing' })
  if (route === '/multimodal/chat') return json(res, { model: body.model, text: fixture.chatReply ?? 'Fixture chat reply.' })
  if (route === '/multimodal/vision') return json(res, { model: body.model, text: 'Fixture image reply.' })
  if (route === '/multimodal/speech') {
    const fault = fixture.speechFault
    if (fixture.speechGate) await fixture.speechGate
    if (fault && fault !== 'invalid-audio' && fault !== 'corrupt-wav') return json(res, {
      error: 'Fixture request failed', code: fault, param: null,
    }, { upstream_invalid_api_key: 401, management_unauthenticated: 401, upstream_rate_limited: 429 }[fault],
    fault === 'upstream_rate_limited' ? { 'Retry-After': '7' } : {})
    const content = fault === 'invalid-audio' ? Buffer.from('not audio') : fault === 'corrupt-wav' ? Buffer.alloc(250) : wav(44_100, 2.5)
    res.writeHead(200, { 'content-type': fault === 'invalid-audio' ? 'text/plain' : 'audio/wav', 'content-length': content.length })
    return res.end(content)
  }
  if (route === '/multimodal/transcriptions') {
    assert.equal(isForm, true, 'browser must send the actual multipart boundary')
    const request = new Request(origin + req.url, { method: 'POST', headers: { 'content-type': req.headers['content-type'] }, body: binary })
    const form = await request.formData()
    fixture.uploads.push({ model: form.get('model'), language: form.get('language'), format: form.get('response_format'),
      filename: form.get('file').name, bytes: Buffer.from(await form.get('file').arrayBuffer()) })
    return json(res, { text: fixture.transcriptionText ?? 'Hello, OFM.', duration: 1, language: 'en-US', task: 'transcribe' })
  }
  return json(res, { error: 'Unrecognized fixture route ' + route }, 404)
}

async function compile(temp, vite) {
  const { build } = await import(pathToFileURL(vite).href)
  const result = await build({ configFile, configLoader: 'native', base: '/', cacheDir: path.join(temp, 'vite-cache'),
    logLevel: 'error', build: { write: false, outDir: path.join(temp, 'output') } })
  return new Map(result.output.map(file => ['/' + file.fileName, file.type === 'asset' ? file.source : file.code]))
}

async function harness(t, bundle, browser, state = fixture(), settings = {}) {
  let origin
  const failures = []
  const server = http.createServer((req, res) => {
    if (req.url.startsWith('/api/management/')) {
      void management(req, res, state, origin).catch(error => {
        failures.push(error.message)
        if (!res.headersSent) json(res, { error: 'Fixture assertion failed' }, 500)
        else res.end()
      })
      return
    }
    const resource = req.url === '/' ? '/index.html' : req.url
    const content = bundle.get(resource)
    if (content === undefined) { res.writeHead(404); res.end(); return }
    const type = resource.endsWith('.js') ? 'text/javascript' : resource.endsWith('.css') ? 'text/css' : 'text/html'
    res.writeHead(200, { 'content-type': type + '; charset=utf-8', 'content-security-policy': CSP })
    res.end(content)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  origin = 'http://127.0.0.1:' + server.address().port
  const context = await browser.newContext({ serviceWorkers: 'block', deviceScaleFactor: 1,
    viewport: { width: 1440, height: 900 }, colorScheme: 'dark', ...settings })
  t.after(async () => {
    state.releaseSpeech?.()
    await context.close()
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
    assert.deepEqual(state.forbidden, [], 'browser requests outside fixture origin')
    assert.deepEqual(failures, [])
  })
  await context.route('**/*', route => {
    if (new URL(route.request().url()).origin === origin) return route.continue()
    state.forbidden.push(route.request().url())
    return route.abort()
  })
  await context.addInitScript(() => {
    window.c10Clipboard = ''
    Object.defineProperty(navigator, 'clipboard', { value: {
      writeText: async value => {
        if (window.c10ClipboardDenied) throw new Error('clipboard denied')
        window.c10Clipboard = value
      },
    } })
    window.c10Tracks = []
    const original = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices)
    navigator.mediaDevices.getUserMedia = async options => {
      if (window.c10MicGate) await window.c10MicGate
      if (window.c10MicDenied) throw new DOMException('test permission denied', 'NotAllowedError')
      const stream = await original(options)
      window.c10Tracks.push(...stream.getTracks())
      return stream
    }
  })
  const page = await context.newPage()
  page.setDefaultTimeout(7000)
  page.on('pageerror', error => failures.push(error.message))
  await page.goto(origin)
  const sponsor = page.locator('dialog.ofm-sponsor-dialog')
  await sponsor.waitFor({ state: 'visible' })
  await sponsor.getByRole('button', { name: '收起公告到广告菜单' }).click()
  await sponsor.waitFor({ state: 'hidden' })
  return { page, state, origin }
}

const button = (page, name) => page.getByRole('button', { name, exact: true })
const nav = (page, name) => button(page.getByRole('navigation'), name)
const voice = page => page.getByRole('tabpanel', { name: '语音' })
const vision = page => page.getByRole('tabpanel', { name: '视觉' })
const visible = locator => locator.waitFor({ state: 'visible' })
const speechPosts = state => state.calls.filter(call => call.route === '/multimodal/speech')
const localPosts = (state, operation) => state.calls.filter(call => call.route === '/local-models/' + operation)
const screenshot = async (page, name) => {
  if (!artifacts) return
  fs.mkdirSync(artifacts, { recursive: true })
  await page.evaluate(async () => {
    await document.fonts.ready
    window.scrollTo({ top: 0, behavior: 'instant' })
  })
  await page.screenshot({ path: path.join(artifacts, name + '.png'), animations: 'disabled' })
}

async function openStudio(page) {
  await nav(page, '多模态工作室').click()
  await visible(page.getByRole('tab', { name: '语音' }))
}

async function checkOverflow(page) {
  const dimensions = await page.evaluate(() => ({
    width: document.documentElement.clientWidth,
    content: document.documentElement.scrollWidth,
  }))
  assert.ok(dimensions.content <= dimensions.width + 1, JSON.stringify(dimensions))
}


test('C10-C standalone source UI against a same-origin loopback fixture', { timeout: 180_000 }, async t => {
  // The offline CI job installs only root dependencies. Every case here needs the Vite bundle.
  let vite
  try {
    vite = requireStandalone.resolve('vite')
  } catch (error) {
    if (error.code !== 'MODULE_NOT_FOUND') throw error
    t.skip('packages/standalone dependencies are not installed (missing vite)')
    return
  }
  const chromium = browserPath ? loadPlaywright()?.chromium : loadChromium()
  if (!chromium) {
    t.skip('Playwright/Chromium unavailable')
    return
  }
  const temp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'ofm-c10-ui-'))
  t.after(() => {
    assert.match(path.basename(temp), /^ofm-c10-ui-/)
    fs.rmSync(temp, { recursive: true, force: true })
  })
  const bundle = await compile(temp, vite)
  assert.ok([...bundle.keys()].some(file => file.startsWith('/multimodal-studio-')))
  assert.ok([...bundle.keys()].some(file => file.startsWith('/local-models-')))
  const browser = await chromium.launch({ headless: true, executablePath: browserPath,
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] })
  t.after(() => browser.close())
  t.diagnostic('Chromium ' + browser.version() + ', DPR 1')

  await t.test('local runtime cards, cached states, default persistence, benchmark and confirmed unload', async t => {
    const { page, state } = await harness(t, bundle, browser)
    await nav(page, '本地模型中心').click()
    await visible(page.getByText('Ollama Vision 4B'))
    assert.equal(await page.getByText('Conflicting plugin').count(), 0)
    assert.deepEqual(localPosts(state, 'refresh')[0].body, {})
    assert.ok(await page.getByText('加载中', { exact: true }).count())
    await visible(page.getByText('显存 未知'))
    await visible(page.getByText(/磁盘 2 GiB/))
    await screenshot(page, 'local-1440-dark')
    await button(page, '测速').click()
    await visible(page.getByText('32 毫秒'))
    assert.deepEqual(localPosts(state, 'test').at(-1).body, { providerId: 'ollama', modelId: 'demo-vision:4b' })
    await button(page, '设为默认').click()
    await visible(page.getByText('已保存 OFM 默认模型。'))
    assert.equal(state.state.defaultModelId, chatId)
    await page.reload()
    await nav(page, '本地模型中心').click()
    await visible(page.getByText(chatId, { exact: true }))
    await page.getByRole('button', { name: /LM Studio/ }).click()
    const unloadTrigger = button(page, '卸载')
    await unloadTrigger.press('Enter')
    const dialog = page.getByRole('dialog')
    await visible(dialog)
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'hidden' })
    assert.equal(await unloadTrigger.evaluate(element => document.activeElement === element), true)
    await unloadTrigger.press('Enter')
    await visible(dialog)
    assert.equal(await button(dialog, '卸载').isEnabled(), false)
    await dialog.getByLabel('运行实例').selectOption('eyes-2')
    await button(dialog, '卸载').click()
    await visible(page.getByText('已确认卸载。'))
    assert.deepEqual(localPosts(state, 'unload').at(-1).body, { providerId: 'lmstudio', modelId: 'demo/eyes', instanceId: 'eyes-2' })
    await unloadTrigger.press('Enter')
    await button(dialog, '卸载').click()
    await dialog.waitFor({ state: 'hidden' })
    assert.equal(await unloadTrigger.isEnabled(), false)
    const row = page.locator('.c10-model-row').filter({ hasText: 'LM Studio Eyes' })
    assert.equal(await row.evaluate(element => element.contains(document.activeElement)), true)
    const configTrigger = button(page, '连接设置')
    await configTrigger.press('Enter')
    await visible(dialog)
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'hidden' })
    assert.equal(await configTrigger.evaluate(element => document.activeElement === element), true)
    await configTrigger.press('Enter')
    await dialog.getByLabel('运行器地址').fill('http://127.0.0.1:1240/v1')
    await dialog.getByLabel('启用此运行器的模型').uncheck()
    await button(dialog, '保存设置').click()
    await visible(page.getByText('http://127.0.0.1:1240/v1'))
    assert.deepEqual(localPosts(state, 'config').at(-1).body, { providerId: 'lmstudio', baseUrl: 'http://127.0.0.1:1240/v1', enabled: false })
    state.state.providers[1].stale = true
    state.state.providers[1].status = 'offline'
    await button(page, '刷新').click()
    await visible(page.getByText('目录已过期'))
    await visible(page.getByText('离线', { exact: true }))
    await page.getByRole('button', { name: /llama\.cpp/ }).click()
    await visible(page.getByRole('heading', { name: '暂无可显示的模型' }))
    state.state.providers[2].status = 'online'
    await button(page, '刷新').click()
    await visible(page.getByRole('heading', { name: '运行器在线，目录为空' }))
    await openStudio(page)
    assert.equal(await voice(page).getByLabel('文本模型').inputValue(), chatId)
  })

  await t.test('WAV fallback, actual playback, read reply and Chinese voice', async t => {
    const { page, state } = await harness(t, bundle, browser)
    await page.evaluate(() => { window.c10MicDenied = true })
    await openStudio(page)
    await visible(page.getByText('离线演示', { exact: true }))
    await screenshot(page, 'studio-voice-1440-dark')
    const panel = voice(page)
    const preferencesBefore = await page.evaluate(() => Object.keys(localStorage).sort())
    await button(panel, '开始录音').press('Space')
    await visible(page.getByRole('alert').filter({ hasText: '麦克风权限' }))
    await panel.locator('input[type=file]').setInputFiles(clip('wrong.wav', wav(44_100), 'audio/wav'))
    await visible(page.getByRole('alert').filter({ hasText: '16 kHz' }))
    assert.equal(state.uploads.length, 0)
    const input = wav(16_000)
    await panel.locator('input[type=file]').setInputFiles(clip('personal-name.wav', input, 'audio/wav'))
    await button(panel, '转写音频').click()
    await visible(page.getByText('Hello, OFM.', { exact: true }))
    assert.deepEqual(state.uploads[0], { model: asr, language: 'en-US', format: 'verbose_json', filename: 'audio.wav', bytes: input })
    await button(panel, '发送转写文本').click()
    await visible(page.getByText('Fixture chat reply.'))
    const [request] = state.calls.filter(call => call.route === '/multimodal/chat')
    assert.deepEqual(request.body.messages, [{ role: 'user', content: 'Hello, OFM.' }])
    await button(panel, '朗读回复').click()
    await visible(panel.getByLabel('生成的语音'))
    await panel.getByLabel('生成的语音').evaluate(player => {
      player.addEventListener('playing', () => { player.dataset.playingObserved = 'true' })
    })
    await button(panel, '播放').click()
    await page.waitForFunction(() => [...document.querySelectorAll('audio')].some(player => player.dataset.playingObserved === 'true' && player.currentTime > 0.08))
    await button(panel, '暂停').click()
    assert.equal(await panel.getByLabel('生成的语音').evaluate(player => player.paused), true)
    await button(panel, '重播').click()
    await visible(panel.getByText('播放中', { exact: true }))
    await panel.getByLabel('预听待转写音频').evaluate(player => player.play())
    await visible(panel.getByText('已暂停', { exact: true }))
    assert.equal(await panel.getByLabel('生成的语音').evaluate(player => player.paused), true)
    await button(panel, '生成中文试听').click()
    await visible(button(panel, '播放'))
    assert.equal(speechPosts(state).at(-1).body.voice, siwei)
    assert.equal(speechPosts(state).at(-1).body.response_format, 'wav')
    await screenshot(page, 'studio-voice-result-1440-dark')
    await button(panel, '移除音频').click()
    assert.equal(await button(panel, '转写音频').isEnabled(), false)
    await visible(panel.getByLabel('生成的语音'))
    const preferences = await page.evaluate(() => Object.keys(localStorage).sort())
    assert.deepEqual(preferences, preferencesBefore)
  })

  await t.test('replacing a WAV or sending a new turn discards the old reply audio', async t => {
    const { page, state } = await harness(t, bundle, browser)
    await openStudio(page)
    await page.evaluate(() => {
      window.c10RevokedUrls = new Set()
      const revoke = URL.revokeObjectURL.bind(URL)
      URL.revokeObjectURL = url => { window.c10RevokedUrls.add(url); revoke(url) }
    })
    const panel = voice(page)
    const fileInput = panel.locator('input[type=file]')
    const generated = panel.getByLabel('生成的语音')
    const source = panel.getByLabel('预听待转写音频')
    const firstWav = wav(16_000)
    await fileInput.setInputFiles(clip('first.wav', firstWav, 'audio/wav'))
    await button(panel, '转写音频').click()
    await visible(panel.getByText('Hello, OFM.', { exact: true }))
    await button(panel, '发送转写文本').click()
    await visible(panel.getByText('Fixture chat reply.', { exact: true }))
    await button(panel, '朗读回复').click()
    await button(panel, '播放').click()
    await visible(panel.getByText('播放中', { exact: true }))
    const firstPlayer = await generated.elementHandle()
    const firstUrl = await generated.getAttribute('src')
    const firstSourceUrl = await source.getAttribute('src')
    assert.match(firstUrl, /^blob:/)
    assert.match(firstSourceUrl, /^blob:/)

    const secondWav = wav(16_000, 0.5)
    await fileInput.setInputFiles(clip('second.wav', secondWav, 'audio/wav'))
    await visible(panel.getByText('second.wav', { exact: true }))
    assert.equal(await generated.count(), 0)
    assert.equal(await panel.getByText('Hello, OFM.', { exact: true }).count(), 0)
    assert.equal(await panel.getByText('Fixture chat reply.', { exact: true }).count(), 0)
    assert.equal(await firstPlayer.evaluate(player => player.paused), true)
    await page.waitForFunction(urls => urls.every(url => window.c10RevokedUrls.has(url)), [firstUrl, firstSourceUrl])

    state.transcriptionText = 'A different recording.'
    state.chatReply = 'A different model reply.'
    await button(panel, '转写音频').click()
    await visible(panel.getByText(state.transcriptionText, { exact: true }))
    await button(panel, '发送转写文本').click()
    await visible(panel.getByText(state.chatReply, { exact: true }))
    assert.equal(await generated.count(), 0)
    await button(panel, '朗读回复').click()
    await visible(generated)
    const secondUrl = await generated.getAttribute('src')
    assert.match(secondUrl, /^blob:/)
    assert.notEqual(secondUrl, firstUrl)
    await button(panel, '播放').click()
    await visible(panel.getByText('播放中', { exact: true }))
    assert.deepEqual(state.uploads.map(upload => upload.bytes), [firstWav, secondWav])
    assert.deepEqual(speechPosts(state).map(call => call.body.input), ['Fixture chat reply.', state.chatReply])

    state.chatReply = 'A fresh reply for the same recording.'
    await button(panel, '发送转写文本').click()
    await visible(panel.getByText(state.chatReply, { exact: true }))
    assert.equal(await generated.count(), 0)
    await page.waitForFunction(url => window.c10RevokedUrls.has(url), secondUrl)
  })

  await t.test('real browser capture, pointer release, Escape, late permission and page teardown', async t => {
    const { page, state } = await harness(t, bundle, browser)
    await openStudio(page)
    const panel = voice(page)
    const hold = button(panel, '按住说话')
    await hold.hover()
    await page.mouse.down()
    await visible(panel.getByText('正在录音'))
    await visible(panel.getByLabel('录音时长').filter({ hasText: '00:01' }))
    const pixels = await panel.locator('canvas').evaluate(canvas => canvas.getContext('2d')
      .getImageData(0, 0, canvas.width, canvas.height).data.some((byte, index) => index % 4 === 3 && byte > 0))
    assert.equal(pixels, true)
    await screenshot(page, 'studio-recording-1440-dark')
    // Release outside the button. Pointer capture must still finalize the WAV.
    await page.mouse.move(0, 0)
    await page.mouse.up()
    await visible(panel.getByText('recording.wav'))
    await button(panel, '转写音频').click()
    await visible(panel.getByText('Hello, OFM.'))
    const raw = state.uploads.at(-1).bytes
    assert.equal(raw.toString('ascii', 0, 4), 'RIFF')
    assert.equal(raw.readUInt32LE(24), 16_000)
    assert.equal(raw.readUInt16LE(22), 1)
    assert.equal(raw.readUInt16LE(34), 16)
    assert.ok(raw.length > 16_000)
    await page.waitForFunction(() => window.c10Tracks.length === 1 && window.c10Tracks.every(track => track.readyState === 'ended'))
    await button(panel, '开始录音').click()
    await visible(panel.getByText('正在录音'))
    await page.keyboard.press('Escape')
    await page.waitForFunction(() => window.c10Tracks.length === 2 && window.c10Tracks.every(track => track.readyState === 'ended'))
    await page.evaluate(() => { window.c10MicGate = new Promise(resolve => { window.c10MicRelease = resolve }) })
    await hold.hover()
    await page.mouse.down()
    await visible(panel.getByText('等待麦克风权限'))
    await page.mouse.up()
    await page.evaluate(() => window.c10MicRelease())
    await page.waitForFunction(() => window.c10Tracks.length === 3 && window.c10Tracks.every(track => track.readyState === 'ended'))
    await button(panel, '开始录音').click()
    await visible(panel.getByText('正在录音'))
    await nav(page, '本地模型中心').click()
    await visible(page.getByTestId('local-models'))
    await page.waitForFunction(() => window.c10Tracks.length === 4 && window.c10Tracks.every(track => track.readyState === 'ended'))
  })

  await t.test('single image selection, replacement, drop, paste and explicit cloud routing', async t => {
    const { page, state } = await harness(t, bundle, browser)
    await openStudio(page)
    await page.getByRole('tab', { name: '语音' }).press('ArrowRight')
    const panel = vision(page)
    await visible(panel.getByRole('heading', { name: '图片与提问' }))
    const select = panel.getByLabel('视觉模型')
    assert.deepEqual(await select.locator('option').evaluateAll(options => options.map(option => option.value)), ['', chatId, cloudId])
    const file = panel.locator('input[type=file]')
    await file.setInputFiles(clip('bad.png', Buffer.from('not an image'), 'image/png'))
    await visible(page.getByRole('alert').filter({ hasText: '有效的 PNG' }))
    await file.setInputFiles(clip('huge.png', Buffer.alloc(131_073), 'image/png'))
    await visible(page.getByRole('alert').filter({ hasText: '超过 128 KiB' }))
    await file.setInputFiles(clip('first.png', png, 'image/png'))
    await visible(panel.getByText('first.png'))
    await file.setInputFiles(clip('replacement.png', png, 'image/png'))
    await visible(panel.getByText('replacement.png'))
    await button(panel, '移除图片').click()
    await visible(panel.getByText('拖入或粘贴一张图'))
    const transfer = async name => page.evaluateHandle(({ name, data }) => {
      const value = new DataTransfer()
      value.items.add(new File([Uint8Array.from(atob(data), char => char.charCodeAt(0))], name, { type: 'image/png' }))
      return value
    }, { name, data: png.toString('base64') })
    const drop = await transfer('dropped.png')
    await panel.getByTestId('image-drop').dispatchEvent('dragenter', { dataTransfer: drop })
    await panel.locator('[data-testid="image-drop"][data-dragging="true"]').waitFor()
    await panel.getByTestId('image-drop').dispatchEvent('drop', { dataTransfer: drop })
    await visible(panel.getByText('dropped.png'))
    await drop.dispose()
    const paste = await transfer('pasted.png')
    await panel.getByLabel('你想问什么？').evaluate((element, clipboardData) => {
      element.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }))
    }, paste)
    await visible(panel.getByText('pasted.png'))
    await paste.dispose()
    await panel.getByLabel('你想问什么？').fill('Describe this image.')
    assert.equal(await button(panel, '分析图片').isEnabled(), false)
    await select.selectOption(cloudId)
    await visible(panel.getByText('提交后，图片会发送到所选的云端模型。'))
    await button(panel, '分析图片').click()
    await visible(panel.getByText('Fixture image reply.'))
    const { body } = state.calls.find(call => call.route === '/multimodal/vision')
    assert.deepEqual(body, { model: cloudId, messages: [{ role: 'user', content: [
      { type: 'text', text: 'Describe this image.' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,' + png.toString('base64'), detail: 'auto' } },
    ] }] })
    await button(panel, '使用示例图片').click()
    await select.selectOption(chatId)
    await button(panel, '分析图片').click()
    await visible(panel.getByText('Fixture image reply.'))
    await screenshot(page, 'studio-vision-1440-dark')
  })


  await t.test('typed upstream failure preserves the management session, cancel suppresses late replies, and session 401 signs out', async t => {
    const { page, state } = await harness(t, bundle, browser)
    await openStudio(page)
    const panel = voice(page)
    const text = panel.getByLabel('要朗读的文字')
    await text.fill('Keep this draft.')
    state.speechFault = 'upstream_invalid_api_key'
    await button(panel, '生成语音').click()
    await visible(page.getByRole('alert').filter({ hasText: 'NVIDIA 拒绝' }))
    assert.equal(await page.getByTestId('login-screen').count(), 0)
    state.speechFault = 'upstream_rate_limited'
    await button(panel, '生成语音').click()
    await visible(page.getByRole('alert').filter({ hasText: '7 秒' }))
    assert.equal(await text.inputValue(), 'Keep this draft.')
    state.speechFault = 'invalid-audio'
    await button(panel, '生成语音').click()
    await visible(page.getByRole('alert').filter({ hasText: '不是有效的 WAV' }))
    state.speechFault = 'corrupt-wav'
    await button(panel, '生成语音').click()
    await visible(page.getByRole('alert').filter({ hasText: '无法播放此 WAV' }))
    state.speechFault = undefined
    state.speechGate = new Promise(resolve => { state.releaseSpeech = resolve })
    const requested = page.waitForRequest(request => request.url().endsWith('/multimodal/speech'))
    await button(panel, '生成语音').click()
    await requested
    assert.equal(await panel.locator('[aria-busy="true"]').count(), 1)
    await button(panel, '取消请求').click()
    assert.equal(await button(panel, '生成语音').isEnabled(), true)
    state.releaseSpeech()
    state.speechGate = undefined
    assert.equal(await panel.getByLabel('生成的语音').count(), 0)
    state.speechFault = 'management_unauthenticated'
    await button(panel, '生成语音').click()
    await visible(page.getByTestId('login-screen'))
  })

  await t.test('missing key and disabled gateway stay explicit and issue no media calls', async t => {
    const state = fixture()
    state.view.mode = 'live'
    state.view.hasKey = false
    state.view.forwardEnabled = false
    state.view.speechModels[0].status = 'no_key'
    state.view.asrModels[0].status = 'no_key'
    const { page } = await harness(t, bundle, browser, state)
    await openStudio(page)
    const panel = voice(page)
    assert.equal(await page.getByText('离线演示', { exact: true }).count(), 0)
    await visible(page.getByText(/语音需要 NVIDIA API Key/))
    await visible(page.getByText(/推理已暂停。可以查看设置/))
    await panel.getByLabel('要朗读的文字').fill('No upstream request.')
    assert.equal(await button(panel, '生成语音').isEnabled(), false)
    await panel.getByText('连接检测与语音设置').click()
    await button(panel, '检测朗读').click()
    await visible(panel.getByText('缺少 API Key', { exact: true }))
    assert.deepEqual(state.calls.filter(call => call.route === '/multimodal/test').map(call => call.body), [{ capability: 'tts', model: tts }])
    assert.equal(state.calls.some(call => /^\/multimodal\/(speech|transcriptions|chat|vision)$/.test(call.route)), false)
  })

  await t.test('both Agent drawer entry points, four renderers, copy failure and keyboard focus return', async t => {
    const { page, state, origin } = await harness(t, bundle, browser)
    await openStudio(page)
    const trigger = button(page, '接入 Agent')
    await trigger.press('Enter')
    const dialog = page.getByRole('dialog', { name: 'Agent 一键接入' })
    await visible(dialog)
    const code = dialog.getByRole('textbox', { name: '接入模板' })
    assert.match(await code.inputValue(), /\/v1\/chat\/completions/)
    await dialog.getByRole('button', { name: /生成语音 POST/ }).click()
    assert.match(await code.inputValue(), /"response_format":"wav"/)
    assert.match(await code.inputValue(), /-o speech\.wav/)
    await button(dialog, 'curl · PowerShell').click()
    assert.match(await code.inputValue(), /\$env:OFM_API_KEY/)
    assert.match(await code.inputValue(), /curl\.exe .*\/v1\/audio\/speech/)
    await dialog.getByRole('button', { name: /语音转写 POST/ }).click()
    assert.match(await code.inputValue(), /file=@sample\.wav/)
    await button(dialog, 'Python SDK').click()
    assert.match(await code.inputValue(), /client\.audio\.transcriptions\.create/)
    await dialog.getByRole('button', { name: /生成语音 POST/ }).click()
    await button(dialog, '复制模板').click()
    await visible(dialog.getByText('已复制模板'))
    const pythonTts = await page.evaluate(() => window.c10Clipboard)
    assert.equal(pythonTts, await code.inputValue())
    assert.match(pythonTts, /client\.audio\.speech\.with_streaming_response\.create\(\s*model="nvidia\/magpie-tts-multilingual", input=".+", voice="alloy", response_format="wav"/)
    assert.match(pythonTts, /response\.stream_to_file\("speech\.wav"\)/)
    await button(dialog, '环境变量').click()
    assert.match(await code.inputValue(), /^export OFM_API_KEY=/)
    await dialog.getByLabel('终端类型').selectOption('powershell')
    assert.match(await code.inputValue(), /^\$env:OFM_API_KEY =/)
    assert.ok((await code.inputValue()).includes(origin + '/v1'))
    await button(dialog, '复制模板').click()
    await visible(dialog.getByText('已复制模板'))
    const clipboard = await page.evaluate(() => window.c10Clipboard)
    assert.match(clipboard, /OFM_API_KEY/)
    assert.ok(!clipboard.includes(fakeKey))
    await screenshot(page, 'agent-drawer-1440-dark')
    await page.evaluate(() => { window.c10ClipboardDenied = true })
    await button(dialog, '复制模板').click()
    await visible(dialog.getByText(/剪贴板不可用/))
    assert.equal(await code.evaluate(value => document.activeElement === value && value.selectionEnd === value.value.length), true)
    for (let i = 0; i < 12; i++) {
      await page.keyboard.press('Tab')
      assert.equal(await dialog.evaluate(element => element.contains(document.activeElement) || document.activeElement === document.body), true)
    }
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'hidden' })
    assert.equal(await trigger.evaluate(element => document.activeElement === element), true)
    await nav(page, 'API 接入').click()
    await button(page, '接入 Agent').click()
    await visible(dialog)
    await visible(code)
    assert.match(await code.inputValue(), /\/v1\/chat\/completions/)
    assert.equal(state.calls.some(call => call.route === '/key'), false)
  })

  await t.test('light theme, English, narrow layouts, reduced motion and active control focus', async t => {
    const { page } = await harness(t, bundle, browser, fixture(), { colorScheme: 'light', reducedMotion: 'reduce' })
    await openStudio(page)
    for (const width of [1100, 840, 600]) {
      await page.setViewportSize({ width, height: 900 })
      await checkOverflow(page)
      const style = await voice(page).locator('.c10-studio-grid').evaluate(element => getComputedStyle(element).gridTemplateColumns)
      assert.equal(style.trim().split(/\s+/).length, width === 1100 ? 2 : 1, style)
      await screenshot(page, 'studio-voice-' + width + '-light')
    }
    const tab = page.getByRole('tab', { name: '语音' })
    await tab.press('End')
    assert.equal(await page.getByRole('tab', { name: '视觉' }).evaluate(element => element === document.activeElement && getComputedStyle(element).outlineStyle === 'solid'), true)
    await checkOverflow(page)
    await nav(page, '本地模型中心').click()
    await visible(page.getByText('Ollama Vision 4B'))
    await checkOverflow(page)
    await screenshot(page, 'local-600-light')
    await page.evaluate(() => localStorage.setItem('ofm-lang', 'en'))
    await page.reload()
    await nav(page, 'Multimodal Studio').click()
    await visible(page.getByRole('tab', { name: 'Audio' }))
    assert.equal(await page.locator('html').getAttribute('lang'), 'en')
    assert.equal(await page.evaluate(() => matchMedia('(prefers-reduced-motion: reduce)').matches), true)
    await checkOverflow(page)
  })
})
