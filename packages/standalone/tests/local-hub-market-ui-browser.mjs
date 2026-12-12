// Explicit Edge acceptance. Live mode reads only hf-mirror metadata; no weight
// transfer is possible under the child policy. Fixtures exercise mutations only
// through CDP response interception and never reach real download/token routes.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, writeFile, readFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { fileURLToPath, pathToFileURL } from 'node:url'
import path from 'node:path'

if (!process.argv.includes('--live')) throw new Error('Use --live explicitly for metadata-only real-service acceptance')
const repo = fileURLToPath(new URL('../../../', import.meta.url))
const outputArg = process.argv.indexOf('--evidence'), output = outputArg >= 0 ? path.resolve(process.argv[outputArg + 1]) : null
if (!output) throw new Error('--evidence <absolute task-owned directory> required')
const work = path.join(output, 'runtime'), home = path.join(work, 'home'), dataDir = path.join(work, 'service'), profile = path.join(work, 'edge')
const records = { startedAt: new Date().toISOString(), liveMetadata: true, weightsDownloaded: false, checks: [], screenshots: [], browserRequests: [], blocked: [], exceptions: [], serviceCodes: [] }
const secrets = [], secret = value => { if (value) secrets.push(value); return value }
const scrub = text => { let value = String(text); for (const entry of secrets) value = value.split(entry).join('[REDACTED]'); return value.replace(/#login=[^\s"<>]+/g, '#login=[REDACTED]') }
const save = (name, value) => writeFile(path.join(output, name), scrub(typeof value === 'string' ? value : JSON.stringify(value, null, 2)) + '\n')
const check = (name, value) => { records.checks.push({ name, pass: Boolean(value) }); assert.ok(value, name); console.log('PASS', name) }
const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
async function until(probe, name, timeout = 45000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) { const value = await probe(); if (value) return value; await delay(120) }
  throw new Error('Timeout: ' + name)
}
let service, browser, socket, send, sessionId, base, mode = 'live', scenario = 'normal', fixtureCancelled = false, fixtureToken = false, fixtureRemoved = false
const eventHandlers = new Set(), pending = new Map(), fixtureSearches = [], fixtureDownloads = []
const cleanEnv = { SystemRoot: 'C:\\Windows', WINDIR: 'C:\\Windows', COMSPEC: 'C:\\Windows\\System32\\cmd.exe', PATH: 'D:\\nodejs;C:\\Windows\\System32;C:\\Windows\\System32\\WindowsPowerShell\\v1.0', TEMP: work, TMP: work, HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData/Roaming'), LOCALAPPDATA: path.join(home, 'AppData/Local'), OFM_HOME: dataDir, OFM_NATIVE_PRODUCTION: '0', NO_COLOR: '1', npm_config_cache: path.join(work, 'npm'), HF_HOME: path.join(work, 'hf'), XDG_CACHE_HOME: path.join(work, 'xdg') }
const fixed = '2026-12-12T00:00:00.000Z', revision = 'a'.repeat(40), fixtureId = 'fixture/gated-GGUF'
const fixtureModel = { id: fixtureId, author: 'fixture', name: 'gated-GGUF', downloads: null, likes: 0, trendingScore: null, pipelineTag: 'text-generation', library: 'llama.cpp', tags: ['gguf', 'license:unknown'], license: 'unknown', commercialOk: null, gated: 'manual', lastModified: null, createdAt: null, usedStorage: null }
const fixtureFiles = [{ path: 'model-Q4_K_M-00001-of-00002.gguf', size: 20, sha256: 'b'.repeat(64), type: 'file', isLfs: true, quant: 'Q4_K_M', kind: 'weights' }, { path: 'model-Q4_K_M-00002-of-00002.gguf', size: 20, sha256: 'c'.repeat(64), type: 'file', isLfs: true, quant: 'Q4_K_M', kind: 'weights' }, ...['a', 'b'].map(label => ({ path: `mmproj-${label}.gguf`, size: 5, sha256: 'd'.repeat(64), type: 'file', isLfs: true, quant: null, kind: 'mmproj' }))]
const fixtureJob = () => ({ id: 'market-ui-fixture-job', kind: 'market.download', state: fixtureCancelled ? 'cancelled' : 'running', phase: 'download', progress: { done: 20, total: 45, unit: 'bytes' }, createdAt: fixed, updatedAt: new Date().toISOString() })
function fixtureResponse(url, request) {
  const suffix = url.pathname.replace('/api/management/local-hub', ''), body = request.postData ? JSON.parse(request.postData) : {}
  if (suffix === '/market/search') {
    fixtureSearches.push(Object.fromEntries(url.searchParams))
    if (scenario === 'error') return { status: 503, value: { error: { code: 'LH_NOT_READY', message: 'Fixture metadata unavailable' } } }
    return { value: { models: scenario === 'empty' ? [] : [{ ...fixtureModel, id: url.searchParams.has('cursor') ? 'fixture/next-page' : fixtureId }], stale: scenario === 'stale', fetchedAt: fixed, nextCursor: 'fixture-next', facets: { tasks: [], libraries: [], licenses: [], tags: [] } } }
  }
  if (suffix === '/market/token') { fixtureToken = request.method !== 'DELETE'; return { value: { configured: fixtureToken } } }
  if (suffix === '/market/imports') return { value: { imports: fixtureRemoved ? [] : [{ id: 'market-' + 'a'.repeat(64), repo: fixtureId, revision, displayName: 'Fixture imported GGUF', file: fixtureFiles[0].path, files: fixtureFiles.slice(0, 2).map(file => ({ name: file.path, size: file.size, sha256: file.sha256, upstreamSha256: file.sha256, kind: file.kind, quant: file.quant })), license: { code: 'unknown', weights: 'unknown', commercialOk: null }, gated: 'manual', userApproved: true, trusted: false, source: 'market', createdAt: fixed, warnings: ['MARKET_UNTRUSTED'], quant: 'Q4_K_M', runnable: true }] } }
  if (suffix.startsWith('/market/imports/') && request.method === 'DELETE') { fixtureRemoved = true; return { value: { removed: suffix.split('/').at(-1) } } }
  if (suffix === '/market/download-plan') {
    const files = scenario === 'non-gguf' ? [{ ...fixtureFiles[0], path: 'model.safetensors', quant: null }] : fixtureFiles.filter(file => file.kind === 'weights' || body.fileNames?.includes(file.path))
    const missingProjector = scenario !== 'non-gguf' && !files.some(file => file.kind === 'mmproj')
    return { value: { id: fixtureId, revision, files: files.map(file => ({ name: file.path, size: file.size, sha256: file.sha256, quant: file.quant, kind: file.kind, isLfs: file.isLfs, urls: [], redirectHosts: [] })), totalBytes: files.reduce((sum, file) => sum + file.size, 0), warnings: ['MARKET_UNTRUSTED', 'LICENSE_NOT_VERIFIED', ...(missingProjector ? ['PROJECTOR_SELECTION_REQUIRED'] : [])], license: 'unknown', commercialOk: null, gated: scenario === 'non-gguf' ? false : 'manual', stale: false } }
  }
  if (suffix === '/market/download') { fixtureDownloads.push({ id: body.id, fileNames: body.fileNames, acknowledgeLicense: body.acknowledgeLicense }); fixtureCancelled = false; return { value: { jobId: 'market-ui-fixture-job' } } }
  if (suffix === '/jobs/market-ui-fixture-job/cancel') { fixtureCancelled = true; return { value: { job: fixtureJob() } } }
  if (suffix === '/jobs/market-ui-fixture-job') return { value: { job: fixtureJob() } }
  if (suffix.startsWith('/market/models/')) {
    if (suffix.endsWith('/files')) return { value: { id: fixtureId, revision, files: scenario === 'non-gguf' ? [{ ...fixtureFiles[0], path: 'model.safetensors', quant: null }] : fixtureFiles, stale: false, fetchedAt: fixed } }
    if (suffix.endsWith('/readme')) return { text: '# Fixture\n<script>untrusted</script>', type: 'text/markdown' }
    return { value: { model: { ...fixtureModel, revision, disabled: false, cardData: { license: [], language: [], datasets: [], base_model: [] }, readme: '# Fixture\n\n<script>untrusted</script>\n![image](https://invalid.invalid/image.png)', readmeTruncated: false }, stale: false, fetchedAt: fixed } }
  }
  return null
}
try {
  for (const directory of [output, work, home, dataDir, profile, cleanEnv.APPDATA, cleanEnv.LOCALAPPDATA]) await mkdir(directory, { recursive: true })
  const policy = path.join(work, 'metadata-policy.mjs')
  await writeFile(policy, `import { appendFileSync } from 'node:fs';\nimport http from 'node:http';\nimport https from 'node:https';\nimport { syncBuiltinESMExports } from 'node:module';\nconst log = row => appendFileSync(${JSON.stringify(path.join(output, 'network.ndjson'))}, JSON.stringify({ at: new Date().toISOString(), purpose: 'market UI metadata only', ...row }) + '\\n');\nconst local = host => ['localhost', '127.0.0.1', '[::1]', '::1'].includes(host);\nfor (const module of [http, https]) for (const key of ['request', 'get']) { const original = module[key]; module[key] = function(...args) { const first = args[0]; const host = typeof first === 'string' || first instanceof URL ? new URL(first).hostname : first?.hostname ?? first?.host ?? 'localhost'; if (!local(host)) throw new Error('MARKET_UI_EGRESS_DENIED'); return original.apply(this, args) } }\nconst original = globalThis.fetch;\nglobalThis.fetch = async (input, init = {}) => { const url = new URL(input instanceof Request ? input.url : String(input)); if (local(url.hostname)) return original(input, init); const allowed = url.origin === 'https://hf-mirror.com' && (init.method ?? 'GET') === 'GET' && !init.body && !new Headers(init.headers).has('authorization') && (/^\\/api\\/models(?:\\/|$)/.test(url.pathname) || /\\/raw\\/[a-f0-9]{40}\\/README\\.md$/i.test(url.pathname)); log({ host: url.hostname, path: url.pathname, method: init.method ?? 'GET', allowed }); if (!allowed) throw new Error('MARKET_UI_METADATA_ONLY'); const response = await original(input, { ...init, redirect: 'manual' }); log({ host: url.hostname, path: url.pathname, status: response.status }); return response };\nsyncBuiltinESMExports();\n`)
  const handshakes = [], argv = ['--import', pathToFileURL(policy).href, 'packages/desktop/service-host.mjs', '--no-refresh', '--data-dir', dataDir, '--port', '0']
  service = spawn(process.execPath, argv, { cwd: repo, env: cleanEnv, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
  let serviceBuffer = '', serviceError = ''
  service.stdout.on('data', chunk => {
    serviceBuffer += chunk.toString()
    const lines = serviceBuffer.split(/\r?\n/); serviceBuffer = lines.pop()
    for (const line of lines) { try { const value = JSON.parse(line); if (value.managementUrl) secret(new URL(value.managementUrl).hash.slice(7)); handshakes.push(value) } catch { if (/^LH_[A-Z_]+$/.test(line)) records.serviceCodes.push(line) } }
  })
  service.stderr.on('data', chunk => { serviceError += chunk.toString() })
  const ready = await until(() => { if (service.exitCode !== null) throw new Error('Service start failed'); return handshakes.find(row => row.protocol === 'ofm-desktop-ready/v1') }, 'real service start', 90000)
  base = new URL(ready.managementUrl).origin
  records.service = { entry: 'packages/desktop/service-host.mjs', base, isolatedData: dataDir, pid: service.pid }
  const edge = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
  const edgeArgs = ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--disable-background-networking', '--disable-component-update', '--disable-sync', '--metrics-recording-only', '--disable-features=msEdgeSidebarV2,msImplicitSignin', '--remote-debugging-port=0', '--remote-allow-origins=http://127.0.0.1', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost', `--user-data-dir=${profile}`, 'about:blank']
  records.browser = { executable: edge, args: edgeArgs }
  browser = spawn(edge, edgeArgs, { env: cleanEnv, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] })
  let browserError = '', endpoint, seq = 0
  browser.stderr.on('data', chunk => { browserError += chunk.toString(); endpoint ??= /DevTools listening on (ws:\/\/[^\s]+)/.exec(browserError)?.[1] })
  await until(() => endpoint, 'Edge debugging endpoint', 25000)
  socket = new WebSocket(endpoint); await once(socket, 'open')
  socket.addEventListener('message', event => { const value = JSON.parse(event.data); if (value.id) { const call = pending.get(value.id); if (call) { clearTimeout(call.timer); pending.delete(value.id); value.error ? call.reject(new Error(value.error.message)) : call.resolve(value.result) } } else for (const handle of eventHandlers) handle(value) })
  send = (method, params = {}, global = false) => new Promise((resolve, reject) => { const id = ++seq, timer = setTimeout(() => { pending.delete(id); reject(new Error('CDP timeout: ' + method)) }, 30000); pending.set(id, { resolve, reject, timer }); socket.send(JSON.stringify({ id, method, params, ...(!global && sessionId ? { sessionId } : {}) })) })
  const target = await send('Target.createTarget', { url: 'about:blank' }, true)
  sessionId = (await send('Target.attachToTarget', { targetId: target.targetId, flatten: true }, true)).sessionId
  await send('Runtime.enable'); await send('Page.enable'); await send('Network.enable')
  eventHandlers.add(event => {
    if (event.method === 'Runtime.exceptionThrown') records.exceptions.push(scrub(event.params.exceptionDetails.exception?.description ?? event.params.exceptionDetails.text))
    if (event.method === 'Network.requestWillBeSent') { const request = event.params.request; const url = new URL(request.url); if (url.origin === base) records.browserRequests.push({ at: new Date().toISOString(), mode, method: request.method, path: url.pathname, ...(url.pathname.endsWith('/market/search') ? { query: Object.fromEntries(url.searchParams) } : {}) }) }
    if (event.method === 'Fetch.requestPaused') void (async () => {
      const { requestId, request } = event.params, url = new URL(request.url)
      try {
        if (url.origin !== base && !['data:', 'blob:'].includes(url.protocol)) { records.blocked.push({ host: url.hostname, type: event.params.resourceType }); await send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }); return }
        if (url.pathname.endsWith('/market/download') && mode === 'live') { await send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }); throw new Error('Live weight download attempted') }
        const fixture = mode === 'fixture' ? fixtureResponse(url, request) : null
        if (fixture) await send('Fetch.fulfillRequest', { requestId, responseCode: fixture.status ?? 200, responseHeaders: [{ name: 'content-type', value: fixture.type ?? 'application/json' }], body: Buffer.from(fixture.text ?? JSON.stringify(fixture.value)).toString('base64') })
        else await send('Fetch.continueRequest', { requestId })
      } catch (error) { if (!String(error.message).includes('Invalid InterceptionId')) records.exceptions.push(scrub(error.message)) }
    })()
  })
  await send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] })
  const evaluate = async expression => { const value = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }); if (value.exceptionDetails) throw new Error(value.exceptionDetails.exception?.description ?? value.exceptionDetails.text); return value.result?.value }
  const click = (selector, text) => evaluate(`(() => { const node = [...document.querySelectorAll(${JSON.stringify(selector)})].find(node => node.textContent.trim() === ${JSON.stringify(text)}); if (!node) throw new Error('Missing control'); node.click(); return true })()`)
  const input = (selector, value) => evaluate(`(() => { const node = document.querySelector(${JSON.stringify(selector)}); if (!node) throw new Error('Missing input'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(node, ${JSON.stringify(value)}); node.dispatchEvent(new Event('input', { bubbles: true })); return true })()`)
  const select = (selector, value) => evaluate(`(() => { const node = document.querySelector(${JSON.stringify(selector)}); if (!node) throw new Error('Missing select'); node.value = ${JSON.stringify(value)}; node.dispatchEvent(new Event('change', { bubbles: true })); return true })()`)
  const text = selector => evaluate(`document.querySelector(${JSON.stringify(selector)})?.textContent ?? ''`)
  const shot = async (name, width = 1440, height = 900) => {
    await evaluate(`document.querySelector('dialog.ofm-sponsor-dialog[open] .ofm-sponsor-close')?.click()`)
    await until(() => evaluate(`!document.querySelector('dialog.ofm-sponsor-dialog[open], dialog.ofm-disclaimer-dialog[open]')`), 'no host modal in evidence')
    await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false })
    await evaluate(`new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))`)
    await delay(450)
    const image = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false }), bytes = Buffer.from(image.data, 'base64')
    const filename = `${name}.png`; await writeFile(path.join(output, filename), bytes)
    records.screenshots.push({ name: filename, width, height, sha256: createHash('sha256').update(bytes).digest('hex'), at: new Date().toISOString(), mode })
  }
  const theme = async value => { await evaluate(`document.documentElement.dataset.theme = ${JSON.stringify(value)}`); await delay(450) }
  const search = value => input('[data-testid="model-market"] input[aria-label="搜索模型、作者或用途"]', value)
  const settle = () => until(() => evaluate(`!!document.querySelector('[data-testid="model-market"] .lh-market-results') && document.querySelector('.lh-market-results').getAttribute('aria-busy') === 'false'`), 'search settled', 65000)
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false })
  await send('Page.navigate', { url: ready.managementUrl })
  await until(() => evaluate(`!!document.querySelector('.app-shell')`), 'authenticated product shell', 90000)
  await send('Page.bringToFront')
  await delay(1100)
  await until(async () => {
    const state = await evaluate(`(() => { const disclaimer = document.querySelector('dialog.ofm-disclaimer-dialog[open]'); const sponsor = document.querySelector('dialog.ofm-sponsor-dialog[open]'); disclaimer?.querySelector('button.primary')?.click(); sponsor?.querySelector('button')?.click(); return !document.querySelector('dialog[open]') })()`)
    if (!state) return false
    // The first-open dialogs are asynchronously mounted from /disclaimer.
    await delay(350)
    return evaluate(`!document.querySelector('dialog[open]')`)
  }, 'host dialogs')
  await click('.sidebar button', '本地工坊')
  await until(() => evaluate(`!!document.querySelector('[data-testid="local-studio"]')`), 'Local Studio')
  await click('.lh-navigation button', '模型库')
  await until(() => evaluate(`!![...document.querySelectorAll('.lh-tabs button')].find(node => node.textContent === '模型市场')`), 'market navigation')
  await click('.lh-tabs button', '模型市场')
  await until(() => evaluate(`!!document.querySelector('[data-testid="model-market"]')`), 'lazy market chunk')
  await search('qwen'); await settle()
  await until(() => evaluate(`document.querySelector('.lh-market-model-title')?.textContent.toLowerCase().includes('qwen')`), 'real qwen results', 65000)
  check('real mirror search renders bounded qwen results', await evaluate(`document.querySelectorAll('.lh-market-card').length > 0 && document.querySelectorAll('.lh-market-card').length <= 30`))
  await theme('light'); await shot('market-search-light'); await theme('dark'); await shot('market-search-dark')
  await evaluate(`document.querySelector('.lh-market-results').scrollIntoView({ block: 'start' })`)
  for (const value of ['light', 'dark']) { await theme(value); await shot(`market-results-${value}`) }
  await evaluate(`scrollTo(0, 0)`)
  await search('Qwen2.5-0.5B-Instruct-GGUF'); await settle()
  await until(() => evaluate(`!!document.querySelector('[aria-label="查看模型 Qwen/Qwen2.5-0.5B-Instruct-GGUF"]')`), 'official GGUF result', 65000)
  await evaluate(`(() => { const control = document.querySelector('[aria-label="查看模型 Qwen/Qwen2.5-0.5B-Instruct-GGUF"]'); control.focus(); control.click() })()`)
  await until(() => evaluate(`document.querySelector('.lh-market-markdown')?.textContent.length > 100`), 'real model README', 65000)
  check('real model detail has pinned revision and safe README', await evaluate(`document.querySelector('.lh-market-detail-summary code')?.textContent.length === 40 && !document.querySelector('.lh-market-markdown img, .lh-market-markdown script, .lh-market-markdown iframe')`))
  for (const value of ['light', 'dark']) { await theme(value); await shot(`market-readme-${value}`) }
  await click('.lh-market-dialog .lh-tabs button', '文件')
  await until(() => evaluate(`document.querySelectorAll('.lh-market-files tbody tr').length > 0`), 'real model files', 65000)
  check('real files expose size quant SHA256 and LFS', /SHA-256/.test(await text('.lh-market-files')))
  for (const value of ['light', 'dark']) { await theme(value); await shot(`market-files-${value}`) }
  await select('.lh-market-selection select', 'Q2_K')
  await click('.lh-market-dialog .lh-dialog-footer button', '预览下载方案')
  await until(() => evaluate(`!!document.querySelector('[data-testid="market-plan"]')`), 'real download plan', 65000)
  check('real plan contains Q2_K and remains consent-gated', await evaluate(`document.querySelector('[data-testid="market-plan"]').textContent.includes('q2_k.gguf') && [...document.querySelectorAll('[data-testid="market-plan"] button')].find(node => node.textContent.includes('下载并导入')).disabled`))
  records.realPlanText = await text('[data-testid="market-plan"]')
  for (const value of ['light', 'dark']) { await theme(value); await shot(`market-plan-${value}`) }
  await shot('market-plan-dark-narrow', 390, 844)
  check('narrow dialog remains within viewport', await evaluate(`document.querySelector('.lh-market-dialog').getBoundingClientRect().right <= innerWidth && document.querySelector('.lh-market-dialog').getBoundingClientRect().left >= 0`))
  await theme('light'); await shot('market-plan-light-narrow', 390, 844); await theme('dark')
  await send('Page.bringToFront')
  await evaluate(`document.querySelector('.lh-market-dialog > header button').focus()`)
  records.keyboardBeforeTab = await evaluate(`({ active: document.activeElement?.outerHTML.slice(0, 400), dialogs: [...document.querySelectorAll('dialog[open]')].map(node => node.className) })`)
  await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, nativeVirtualKeyCode: 9, modifiers: 8 })
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, nativeVirtualKeyCode: 9, modifiers: 8 })
  records.keyboardAfterTab = await evaluate(`({ active: document.activeElement?.outerHTML.slice(0, 400), dialogs: [...document.querySelectorAll('dialog[open]')].map(node => node.className) })`)
  check('native modal keeps keyboard focus inside detail', await evaluate(`document.querySelector('.lh-market-dialog').contains(document.activeElement)`))
  await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 })
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 })
  await until(() => evaluate(`!document.querySelector('.lh-market-dialog')`), 'Escape closes detail')
  check('Escape closes detail and restores focus', await evaluate(`document.activeElement?.getAttribute('aria-label') === '查看模型 Qwen/Qwen2.5-0.5B-Instruct-GGUF'`))
  await shot('market-search-dark-narrow', 390, 844)
  await evaluate(`document.querySelector('.lh-market-results').scrollIntoView({ block: 'start' })`)
  await shot('market-results-dark-narrow', 390, 844)
  await evaluate(`scrollTo(0, 0)`)
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false })
  check('live run made no download or token mutation', records.browserRequests.filter(row => row.mode === 'live' && row.method !== 'GET' && /\/market\/(?:download|token)$/.test(row.path)).length === 0)

  mode = 'fixture'
  await search('fixture'); await settle()
  await until(() => evaluate(`document.querySelector('.lh-market-card')?.textContent.includes('fixture/gated-GGUF')`), 'fixture search')
  const before = fixtureSearches.length
  await search('fixture-a'); await search('fixture-b'); await search('fixture-final')
  await until(() => fixtureSearches.length > before, 'debounced query'); await settle()
  check('rapid input produces one debounced fixture search', fixtureSearches.length === before + 1 && fixtureSearches.at(-1).q === 'fixture-final')
  await click('.lh-market-sort button', '下载'); await settle()
  await select('.lh-market-filters select', 'text-generation'); await settle()
  await click('.lh-market-pagination button', '下一页'); await settle()
  check('sort task filter and cursor reach the management API', fixtureSearches.at(-1).sort === 'downloads' && fixtureSearches.at(-1).task === 'text-generation' && fixtureSearches.at(-1).cursor === 'fixture-next')
  await click('.lh-market-pagination button', '上一页'); await settle()
  await click('.lh-market-card button', '查看模型')
  await until(() => evaluate(`document.querySelector('.lh-market-markdown')?.textContent.includes('<script>')`), 'escaped fixture README')
  check('hostile README stays text without remote images', await evaluate(`!document.querySelector('.lh-market-markdown script, .lh-market-markdown img')`))
  await click('.lh-market-dialog .lh-tabs button', '文件'); await until(() => evaluate(`document.querySelectorAll('.lh-market-files tbody tr').length === 4`), 'fixture files')
  await select('.lh-market-selection select', 'Q4_K_M'); await click('.lh-market-dialog .lh-dialog-footer button', '预览下载方案')
  await until(() => evaluate(`document.querySelector('[data-testid="market-plan"]')?.textContent.includes('PROJECTOR_SELECTION_REQUIRED')`), 'projector warning')
  check('ambiguous projector blocks download', await evaluate(`[...document.querySelectorAll('[data-testid="market-plan"] button')].find(node => node.textContent.includes('下载并导入')).disabled`))
  await click('.lh-market-dialog .lh-tabs button', '文件'); await select('.lh-market-selection .lh-field:nth-child(2) select', 'mmproj-a.gguf')
  await click('.lh-market-dialog .lh-dialog-footer button', '预览下载方案'); await until(() => evaluate(`document.querySelectorAll('.lh-market-plan-files > div').length === 3`), 'shards plus projector')
  check('plan displays every shard and selected projector', await evaluate(`document.querySelector('.lh-market-plan-files').textContent.includes('00002-of-00002') && document.querySelector('.lh-market-plan-files').textContent.includes('mmproj-a')`))
  await evaluate(`document.querySelector('.lh-market-plan input[type=checkbox]').click()`)
  check('gated model remains blocked before token status', await evaluate(`[...document.querySelectorAll('[data-testid="market-plan"] button')].find(node => node.textContent.includes('下载并导入')).disabled`))
  await click('.lh-market-plan .lh-notice button', 'HF Token: 保存状态未知')
  await until(() => evaluate(`!!document.querySelector('input[name="hf-market-token"]')`), 'token dialog')
  await input('input[name="hf-market-token"]', 'hf_fixture_for_browser_only')
  await click('dialog[open]:not(.lh-market-dialog) button', '保存')
  await until(() => evaluate(`document.querySelector('dialog[open]:not(.lh-market-dialog)')?.textContent.includes('已保存')`), 'masked token status')
  check('token input clears without echo', await evaluate(`document.querySelector('input[name="hf-market-token"]').value === '' && !document.body.textContent.includes('hf_fixture_for_browser_only')`))
  await shot('fixture-gated-token-status')
  await click('dialog[open]:not(.lh-market-dialog) .lh-dialog-footer button', '关闭')
  await click('.lh-market-plan button', '下载并导入引擎')
  await until(() => fixtureDownloads.length === 1, 'explicit fixture download')
  await until(() => evaluate(`document.querySelector('#lh-market-jobs')?.textContent.includes('进行中')`), 'fixture job progress')
  check('download submits explicit consent through market route', fixtureDownloads[0].acknowledgeLicense === true && fixtureDownloads[0].fileNames.includes('mmproj-a.gguf'))
  await click('#lh-market-jobs button', '取消任务')
  await until(() => evaluate(`!!document.querySelector('dialog[open]:not(.lh-market-dialog)')`), 'cancel confirmation')
  await click('dialog[open] .lh-dialog-footer button', '确认')
  await until(() => evaluate(`document.querySelector('#lh-market-jobs')?.textContent.includes('已取消')`), 'cancelled state')
  check('cancel uses the existing job authority', fixtureCancelled)
  await click('#lh-market-jobs button', '重新预览并续传')
  await until(() => evaluate(`document.querySelectorAll('.lh-market-files input[type=checkbox]:checked').length === 1`), 'resume selection')
  check('resume restores selection and requires a fresh preview', await evaluate(`!document.querySelector('[data-testid="market-plan"]')`))
  await click('.lh-market-dialog .lh-dialog-footer button', '关闭')
  scenario = 'non-gguf'; await search('fixture-non-gguf'); await settle(); await click('.lh-market-card button', '查看模型')
  await click('.lh-market-dialog .lh-tabs button', '文件')
  await until(() => evaluate(`document.querySelector('.lh-market-files')?.textContent.includes('model.safetensors')`), 'non-GGUF files')
  await evaluate(`document.querySelector('.lh-market-files input[type=checkbox]').click()`)
  await click('.lh-market-dialog .lh-dialog-footer button', '预览下载方案')
  await until(() => evaluate(`document.querySelector('[data-testid="market-plan"]')?.textContent.includes('需手动放入对应引擎')`), 'download-only explanation')
  check('non-GGUF plan has a download-only action and manual engine explanation', await evaluate(`!![...document.querySelectorAll('.lh-market-plan button')].find(node => node.textContent === '仅下载')`))
  await shot('fixture-non-gguf-plan'); await click('.lh-market-dialog .lh-dialog-footer button', '关闭')
  for (const value of ['stale', 'empty', 'error']) {
    scenario = value; await search(`fixture-${value}`); await settle()
    await until(() => evaluate(`document.querySelector('[data-testid="model-market"]')?.textContent.includes(${JSON.stringify(value === 'stale' ? '离线缓存' : value === 'empty' ? '当前页没有匹配' : 'LH_NOT_READY')})`), 'fixture state ' + value)
    check('honest ' + value + ' state', true); await shot(`fixture-${value}`)
  }
  await until(() => evaluate(`document.querySelector('.lh-market-import')?.textContent.includes('Fixture imported GGUF')`), 'import library projection')
  check('imports show source trust and approval while unverified engine start stays hidden', await evaluate(`document.querySelector('.lh-market-import').textContent.includes('trusted=false') && ![...document.querySelectorAll('.lh-market-import button')].some(node => node.textContent === '启动')`))
  await click('.lh-market-import button', '移除导入')
  await until(() => evaluate(`!!document.querySelector('dialog[open]')`), 'remove confirmation')
  await click('dialog[open] .lh-dialog-footer button', '确认')
  await until(() => evaluate(`!document.querySelector('.lh-market-import')`), 'import removed')
  check('confirmed import removal uses DELETE without deleting shared files in UI', fixtureRemoved)
  await click('.lh-market > .lh-section-title button', 'HF Token')
  await until(() => evaluate(`!!document.querySelector('input[name="hf-market-token"]')`), 'token status reopen')
  await click('dialog[open] button', '清除已保存 Token')
  await until(() => evaluate(`document.querySelector('dialog[open]')?.textContent.includes('未保存')`), 'cleared token status')
  check('token clear returns status only', !fixtureToken)
  await click('dialog[open] .lh-dialog-footer button', '关闭')
  scenario = 'normal'
  await evaluate(`document.querySelector('button.lang-toggle').click()`)
  await until(() => evaluate(`document.documentElement.lang === 'en' && !!document.querySelector('.app-shell')`), 'English shell')
  await click('.sidebar button', 'Local Studio')
  await until(() => evaluate(`!!document.querySelector('[data-testid="local-studio"]')`), 'English Local Studio')
  await click('.lh-navigation button', 'Models')
  await until(() => evaluate(`!![...document.querySelectorAll('.lh-tabs button')].find(node => node.textContent === 'Model Market')`), 'English market tab')
  await click('.lh-tabs button', 'Model Market'); await settle()
  check('English market copy has no untranslated market keys', !(await text('[data-testid="model-market"]')).includes('lh.market.'))
  await theme('light'); await shot('fixture-market-english')
  check('no browser runtime exceptions', records.exceptions.length === 0)
  records.fixtureSearches = fixtureSearches; records.fixtureDownloads = fixtureDownloads
  await save('service-stderr.log', serviceError)
  records.state = 'PASS'
} catch (error) { records.state = 'FAIL'; records.failure = scrub(error.stack); console.error('FAIL', scrub(error.message)); process.exitCode = 1 }
finally {
  if (socket?.readyState === WebSocket.OPEN) { if (send && sessionId) await send('Page.close').catch(() => {}); socket.close() }
  if (browser && browser.exitCode === null) { browser.kill(); await Promise.race([once(browser, 'close'), delay(4000)]) }
  if (service && service.exitCode === null) { service.stdin.write('shutdown\n'); await Promise.race([once(service, 'close'), delay(10000)]); if (service.exitCode === null) service.kill() }
  records.finishedAt = new Date().toISOString()
  const assets = JSON.parse(await readFile(path.join(repo, 'packages/standalone/web/assets.json'), 'utf8'))
  records.assets = await Promise.all(assets.map(async name => ({ name, sha256: createHash('sha256').update(await readFile(path.join(repo, 'packages/standalone/web', name))).digest('hex') })))
  await save('edge-qa.json', records)
  console.log(JSON.stringify({ state: records.state, checks: records.checks.length, screenshots: records.screenshots.length, exceptions: records.exceptions.length, weightsDownloaded: false }))
}
