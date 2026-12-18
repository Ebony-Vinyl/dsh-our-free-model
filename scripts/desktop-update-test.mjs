import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { createDesktopUpdater, selectDesktopRelease, newerVersion, installerChecksum } from '../packages/standalone/desktop-update.mjs'

// `realpath` because macOS hands out a temp dir under `/var`, which is a symlink
// to `/private/var` — the managed-storage checks reject any symlinked ancestor,
// so an unresolved path fails on macOS before a single assertion runs.
const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-desktop-update-')))
const bytes = Buffer.from('官方安装包下载夹具，不执行安装')
const sha = crypto.createHash('sha256').update(bytes).digest('hex')
const release = version => ({ tag_name: `v${version}`, draft: false, prerelease: false, body: '更新说明', assets: [
  { name: `Our.Free.Model_${version}_x64-setup.exe`, size: bytes.length, browser_download_url: `https://github.com/Ebony-Vinyl/dsh-our-free-model/releases/download/v${version}/Our.Free.Model_${version}_x64-setup.exe` },
  { name: 'SHA256SUMS', browser_download_url: `https://github.com/Ebony-Vinyl/dsh-our-free-model/releases/download/v${version}/SHA256SUMS` },
] })
let mode = 'ok', requests = 0
const fixtureFetch = async (url) => {
  requests++
  if (mode === 'redirect') return new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/private' } })
  if (mode === 'network') throw new TypeError('fetch failed')
  if (mode === 'network-dns') throw new TypeError('fetch failed', { cause: Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' }) })
  if (url.startsWith('https://api.github.com/')) return new Response(JSON.stringify([
    { tag_name: 'v2.7.9', assets: [{ name: 'dsh-our-free-model-2.7.9.tgz' }] },
    { ...release('9.0.0'), prerelease: true }, release('2.7.3'), release('2.7.1'),
  ]))
  if (url.endsWith('/SHA256SUMS')) return new Response(`${mode === 'bad-hash' ? '0'.repeat(64) : sha}  Our.Free.Model_2.7.3_x64-setup.exe\n`)
  return new Response(mode === 'oversize' ? Buffer.concat([bytes, Buffer.from('多余')]) : bytes,
    { headers: mode === 'wrong-size-header' ? { 'content-length': '99999' } : {} })
}
let checks = 0
const check = async (name, run) => { await run(); console.log(`ok ${++checks} - ${name}`) }
const manager = (name, extra = {}) => createDesktopUpdater({ dataDir: path.join(scratch, name), version: '2.7.1', platform: 'win32', arch: 'x64', fetchImpl: fixtureFetch, ...extra })
const runCheck = async updater => { updater.check(); const state = await updater.settled(); assert.equal(state.phase, 'idle'); return state }
const installerManager = (name, installerFetch, timeouts) => manager(name, {
  timeouts,
  fetchImpl: (url, options) => url.endsWith('.exe') ? installerFetch(url, options) : fixtureFetch(url, options),
})
const cache = name => path.join(scratch, name, 'desktop-updates')
const runDownload = async updater => {
  await runCheck(updater)
  updater.download()
  return updater.settled()
}
const split = 9
const resumedResponse = (body = bytes.subarray(split), range = `bytes ${split}-${bytes.length - 1}/${bytes.length}`) => new Response(body, {
  status: 206,
  headers: { 'content-range': range, 'content-length': String(body.length) },
})
try {
  await check('跳过仅插件、预发布与旧版本，按真实桌面包选择最高版本', async () => {
    const updater = manager('versions'); const state = await runCheck(updater)
    assert.equal(state.latest.version, '2.7.3'); assert.equal(state.available, true)
    assert.equal(newerVersion('2.10.0', '2.9.9'), true)
    assert.equal(newerVersion('2.7.1', '2.7.1'), false)
    assert.equal(selectDesktopRelease([{ tag_name: 'v3.0.0', assets: [{ name: 'plugin.tgz' }] }]), null)
    assert.equal(selectDesktopRelease([release('2.7.3')], 'arm64'), null)
  })
  await check('单次请求保留 100 条扫描范围，跳过置顶插件与预发布版本', async () => {
    const urls = []
    const updater = manager('single-page', { fetchImpl: async url => {
      urls.push(url)
      const rows = Array.from({ length: 100 }, () => ({ tag_name: 'v9.9.9', assets: [] }))
      rows[1] = release('2.7.2')
      rows[2] = { ...release('3.0.0'), prerelease: true }
      rows[99] = release('2.7.3')
      return Response.json(rows)
    } })
    assert.equal((await runCheck(updater)).latest.version, '2.7.3')
    assert.equal(urls.length, 1)
    assert.equal(new URL(urls[0]).searchParams.get('per_page'), '100')
  })
  await check('发布列表断流后清空已读数据，短暂 503 后重新检查成功', async () => {
    let attempts = 0
    const updater = manager('list-retry', { fetchImpl: url => {
      attempts++
      if (attempts === 1) return new Response(new ReadableStream({
        start(controller) { controller.enqueue(Buffer.from('[{"tag_name":')) },
        pull(controller) { controller.error(new TypeError('terminated', { cause: { code: 'UND_ERR_SOCKET' } })) },
      }))
      if (attempts === 2) return new Response(null, { status: 503 })
      return fixtureFetch(url)
    } })
    assert.equal((await runCheck(updater)).latest.version, '2.7.3')
    assert.equal(attempts, 3)
  })
  await check('摘要跳转后连接超时，从原始官方地址重新获取跳转并完成校验', async () => {
    const sumsURL = release('2.7.3').assets[1].browser_download_url
    const requests = []
    let redirects = 0
    const updater = manager('sums-retry', { fetchImpl: url => {
      if (url === sumsURL) {
        requests.push(url)
        return Response.redirect(`https://release-assets.githubusercontent.com/fixture-${++redirects}`)
      }
      if (new URL(url).hostname === 'release-assets.githubusercontent.com') {
        requests.push(url)
        if (redirects === 1) throw new TypeError('fetch failed', { cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } })
        return fixtureFetch(sumsURL)
      }
      return fixtureFetch(url)
    } })
    const state = await runDownload(updater)
    assert.equal(state.phase, 'ready', state.error)
    assert.deepEqual(requests, [sumsURL, 'https://release-assets.githubusercontent.com/fixture-1',
      sumsURL, 'https://release-assets.githubusercontent.com/fixture-2'])
    assert.deepEqual(fs.readFileSync(path.join(cache('sums-retry'), `installer-${sha}.exe`)), bytes)
  })
  await check('摘要持续超时最多尝试三次，关闭可中断重试等待', async () => {
    for (const name of ['sums-timeout', 'sums-cancel']) {
      let attempts = 0
      const updater = manager(name, { fetchImpl: url => {
        if (!url.endsWith('/SHA256SUMS')) return fixtureFetch(url)
        attempts++
        if (name === 'sums-cancel') setImmediate(() => updater.close())
        throw new TypeError('fetch failed', { cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } })
      } })
      const state = await runDownload(updater)
      assert.equal(state.phase, 'error')
      assert.match(state.error, name === 'sums-cancel' ? /已停止/ : /UND_ERR_CONNECT_TIMEOUT/)
      assert.equal(attempts, name === 'sums-cancel' ? 1 : 3)
      assert.deepEqual(fs.readdirSync(cache(name)), [])
    }
  })
  await check('发布列表格式、摘要与证书校验失败立即终止', async () => {
    for (const [name, reason] of [['invalid-json', /格式无效/], ['invalid-sums', /唯一/], ['invalid-cert', /CERT_HAS_EXPIRED/]]) {
      let attempts = 0
      const updater = manager(name, { fetchImpl: url => {
        if (name === 'invalid-sums' && url.startsWith('https://api.github.com/')) return fixtureFetch(url)
        attempts++
        if (name === 'invalid-cert') throw new TypeError('fetch failed', { cause: { code: 'CERT_HAS_EXPIRED' } })
        return new Response('invalid')
      } })
      if (name === 'invalid-sums') {
        await runCheck(updater)
        updater.download()
      } else {
        updater.check()
      }
      const state = await updater.settled()
      assert.equal(state.phase, 'error')
      assert.match(state.error, reason)
      assert.equal(attempts, 1)
    }
  })
  await check('响应头到达后持续收到分块，慢速下载可跨越响应头与空闲时限', async () => {
    let offset = 0
    const updater = installerManager('slow', (_url, { signal }) => new Response(new ReadableStream({
      async pull(controller) {
        await delay(160)
        signal.throwIfAborted()
        controller.enqueue(bytes.subarray(offset, offset + split))
        offset += split
        if (offset >= bytes.length) controller.close()
      },
    })), { headers: 80, idle: 500 })
    const state = await runDownload(updater)
    assert.equal(state.phase, 'ready', state.error)
    assert.deepEqual(fs.readFileSync(path.join(cache('slow'), `installer-${sha}.exe`)), bytes)
  })
  await check('正文停顿会取消旧连接，保留偏移并跨官方重定向续传', async () => {
    let cancelled = false
    const requested = []
    const updater = installerManager('resume', (url, { headers }) => {
      requested.push(headers.range)
      assert.equal(headers['accept-encoding'], 'identity')
      if (requested.length === 1) return new Response(new ReadableStream({
        start(controller) { controller.enqueue(bytes.subarray(0, split)) },
        cancel() { cancelled = true },
      }))
      if (new URL(url).hostname === 'github.com') return Response.redirect('https://release-assets.githubusercontent.com/fixture.exe')
      return resumedResponse()
    }, { idle: 150 })
    const state = await runDownload(updater)
    assert.equal(state.phase, 'ready', state.error)
    assert.equal(cancelled, true)
    assert.deepEqual(requested, [undefined, `bytes=${split}-`, `bytes=${split}-`])
    assert.deepEqual(fs.readFileSync(path.join(cache('resume'), `installer-${sha}.exe`)), bytes)
  })
  await check('断流续传遇到 200 从零覆盖并重算摘要', async () => {
    let attempts = 0
    const updater = installerManager('restart', (_url, { headers }) => {
      attempts++
      if (attempts === 1) return new Response(Buffer.alloc(split))
      assert.equal(headers.range, `bytes=${split}-`)
      return new Response(bytes)
    })
    const state = await runDownload(updater)
    assert.equal(state.phase, 'ready', state.error)
    assert.equal(attempts, 2)
    assert.deepEqual(fs.readFileSync(path.join(cache('restart'), `installer-${sha}.exe`)), bytes)
  })
  await check('Node fetch 正文连接被重置后按已保存字节续传', async () => {
    let attempts = 0
    const updater = installerManager('socket-reset', (_url, { headers }) => {
      attempts++
      if (attempts === 1) return new Response(new ReadableStream({
        start(controller) { controller.enqueue(bytes.subarray(0, split)) },
        pull(controller) { controller.error(new TypeError('terminated', { cause: { code: 'UND_ERR_SOCKET' } })) },
      }))
      assert.equal(headers.range, `bytes=${split}-`)
      return resumedResponse()
    })
    const state = await runDownload(updater)
    assert.equal(state.phase, 'ready', state.error)
    assert.equal(attempts, 2)
    assert.deepEqual(fs.readFileSync(path.join(cache('socket-reset'), `installer-${sha}.exe`)), bytes)
  })
  await check('续传拒绝错误区间和篡改内容，失败后清理凭据和临时文件', async () => {
    for (const [name, response, reason] of [
      ['invalid-range', resumedResponse(bytes.subarray(split), `bytes 0-${bytes.length - 1}/${bytes.length}`), /续传区间/],
      ['invalid-length', resumedResponse(bytes.subarray(split + 1)), /大小/],
      ['invalid-digest', resumedResponse(Buffer.alloc(bytes.length - split)), /SHA-256/],
    ]) {
      let attempts = 0
      const updater = installerManager(name, () => ++attempts === 1 ? new Response(bytes.subarray(0, split)) : response)
      const state = await runDownload(updater)
      assert.equal(state.phase, 'error')
      assert.match(state.error, reason)
      assert.equal(attempts, 2)
      assert.deepEqual(fs.readdirSync(cache(name)), [])
    }
  })
  await check('响应头超时仅尝试三次，清理未完成安装包', async () => {
    let attempts = 0
    const updater = installerManager('headers-timeout', (_url, { signal }) => new Promise((_, reject) => {
      attempts++
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    }), { headers: 100 })
    const state = await runDownload(updater)
    assert.match(state.error, /响应超时/)
    assert.equal(attempts, 3)
    assert.deepEqual(fs.readdirSync(cache('headers-timeout')), [])
  })
  await check('关闭与总时限均能停止下载并清理临时文件', async () => {
    for (const name of ['closed', 'deadline']) {
      let attempts = 0
      let cancelled = false
      const updater = installerManager(name, () => new Response(new ReadableStream({
        start(controller) {
          attempts++
          controller.enqueue(bytes.subarray(0, split))
          if (name === 'closed') setImmediate(() => updater.close())
        },
        cancel() { cancelled = true },
      })), { download: 750 })
      const state = await runDownload(updater)
      assert.match(state.error, name === 'closed' ? /已停止/ : /总时限/)
      assert.equal(attempts, 1)
      assert.equal(cancelled, true)
      assert.deepEqual(fs.readdirSync(cache(name)), [])
    }
  })
  await check('SHA 校验成功后才生成原生安装凭据，并保留配置', async () => {
    const updater = manager('download'); await runCheck(updater)
    fs.mkdirSync(path.join(scratch, 'download'), { recursive: true }); fs.writeFileSync(path.join(scratch, 'download/settings.json'), '原有配置')
    assert.equal(updater.download().phase, 'downloading'); assert.equal((await updater.settled()).phase, 'ready')
    const directory = path.join(scratch, 'download/desktop-updates')
    assert.deepEqual(fs.readFileSync(path.join(directory, `installer-${sha}.exe`)), bytes)
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(directory, 'ready.json'))), { schemaVersion: 1, version: '2.7.3', size: bytes.length, sha256: sha })
    assert.equal(fs.readFileSync(path.join(scratch, 'download/settings.json'), 'utf8'), '原有配置')
    const previous = requests; updater.download(); await updater.settled(); assert.equal(requests - previous, 1, '有效缓存只重读官方校验文件')
  })
  await check('坏摘要、超限下载及错误长度不会写入安装凭据，临时文件被清理', async () => {
    for (const failure of ['bad-hash', 'oversize', 'wrong-size-header']) {
      mode = 'ok'; const updater = manager(failure); await runCheck(updater)
      mode = failure; updater.download(); const state = await updater.settled()
      assert.equal(state.phase, 'error'); assert(state.error)
      const dir = path.join(scratch, failure, 'desktop-updates')
      assert.equal(fs.existsSync(path.join(dir, 'ready.json')), false)
      assert.equal(fs.readdirSync(dir).some(name => /\.(part|tmp)$/.test(name)), false)
    }
    mode = 'ok'
  })
  await check('下载缓存篡改后重新下载，检查新版本时旧安装凭据失效', async () => {
    const updater = manager('corrupt'); await runCheck(updater); updater.download(); await updater.settled()
    const dir = path.join(scratch, 'corrupt/desktop-updates'); fs.writeFileSync(path.join(dir, `installer-${sha}.exe`), '坏缓存')
    updater.download(); assert.equal((await updater.settled()).phase, 'ready'); assert.deepEqual(fs.readFileSync(path.join(dir, `installer-${sha}.exe`)), bytes)
    await runCheck(updater); assert.equal(fs.existsSync(path.join(dir, 'ready.json')), false)
  })
  await check('拒绝重复操作、未检查的下载及已关闭管理器', async () => {
    const updater = manager('concurrent'); assert.throws(() => updater.download(), /先检查/)
    updater.check(); assert.throws(() => updater.check(), error => error.statusCode === 409)
    await updater.settled(); updater.close(); assert.throws(() => updater.check(), /关闭/)
  })
  await check('拒绝外部安装包地址、非 HTTPS 重定向和不唯一的摘要', async () => {
    const foreign = release('2.7.3'); foreign.assets[0].browser_download_url = 'https://evil.invalid/setup.exe'
    assert.throws(() => selectDesktopRelease([foreign]), /官方发布源/)
    assert.throws(() => installerChecksum(`${sha}  setup.exe\n${sha}  setup.exe`, 'setup.exe'), /唯一/)
    mode = 'redirect'; const updater = manager('redirect'); updater.check(); assert.equal((await updater.settled()).phase, 'error'); mode = 'ok'
  })
  await check('不支持的平台与浏览器服务不发更新请求，当前版本无需降级', async () => {
    const unsupported = manager('unsupported', { platform: 'darwin' }); const previous = requests
    assert.throws(() => unsupported.check(), /Windows/); assert.equal(requests, previous)
    const browser = manager('browser', { version: undefined }); assert.equal(browser.status().supported, false)
    const latest = manager('latest', { version: '2.8.0' }); assert.equal((await runCheck(latest)).available, false); assert.throws(() => latest.download(), /先检查/)
  })
  await check('网络失败显示错误且允许重新检查恢复', async () => {
    const updater = manager('recovery'); mode = 'network-dns'; updater.check(); const failed = await updater.settled()
    assert.equal(failed.phase, 'error'); assert.match(failed.error, /ENOTFOUND/); assert.match(failed.error, /网络或代理/)
    assert.equal(failed.releasesURL, release('2.7.3').assets[0].browser_download_url.split('/download/')[0])
    mode = 'ok'; assert.equal((await runCheck(updater)).available, true)
  })
  await check('安装器失败原因保留到成功检查，区分锁占用与安装器退出', async () => {
    const directory = path.join(scratch, 'install-diagnostic/desktop-updates')
    fs.mkdirSync(directory, { recursive: true })
    fs.writeFileSync(path.join(directory, 'last-install.json'), JSON.stringify({ ok: false, stage: 'installer-exit', installerExitCode: 5 }))
    const updater = manager('install-diagnostic')
    assert.equal(updater.status().phase, 'error')
    assert.match(updater.status().error, /退出代码为 5/)
    mode = 'network'; updater.check(); const failed = await updater.settled()
    assert.equal(failed.phase, 'error'); assert.match(failed.error, /官方更新源/)
    assert.equal(JSON.parse(fs.readFileSync(path.join(directory, 'last-install.json'), 'utf8')).installerExitCode, 5)
    mode = 'ok'; assert.equal((await runCheck(updater)).phase, 'idle')
    assert.equal(fs.existsSync(path.join(directory, 'last-install.json')), false)
  })
  await check('安装前锁文件超时和摘要不匹配有明确恢复提示', async () => {
    const dir = path.join(scratch, 'failed-install/desktop-updates')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'last-install.json'), JSON.stringify({ ok: false, stage: 'application-stop-timeout' }))
    assert.match(manager('failed-install').status().error, /未能及时退出/)
    fs.writeFileSync(path.join(dir, 'last-install.json'), JSON.stringify({ ok: false, stage: 'installer-integrity' }))
    assert.match(manager('failed-install').status().error, /完整性复核失败/)
  })
  if (process.platform === 'win32') await check('Windows 占用的更新凭据保留并报告系统错误码', async () => {
    const directory = path.join(scratch, 'locked-cache/desktop-updates')
    fs.mkdirSync(directory, { recursive: true })
    const ready = path.join(directory, 'ready.json')
    const marker = path.join(directory, 'lock-ready.txt')
    fs.writeFileSync(ready, '{"schemaVersion":1}')
    const quote = value => `'${value.replaceAll("'", "''")}'`
    const script = `$stream=[System.IO.File]::Open(${quote(ready)},[System.IO.FileMode]::Open,[System.IO.FileAccess]::Read,[System.IO.FileShare]::Read);[System.IO.File]::WriteAllText(${quote(marker)},'ready');[Console]::ReadLine()|Out-Null;$stream.Dispose()`
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, stdio: ['pipe', 'ignore', 'pipe'] })
    const closed = new Promise(resolve => child.once('close', resolve))
    try {
      const deadline = Date.now() + 30000
      while (!fs.existsSync(marker) && child.exitCode === null && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 50))
      }
      assert.equal(fs.readFileSync(marker, 'utf8'), 'ready')
      const updater = manager('locked-cache'); updater.check(); const state = await updater.settled()
      assert.equal(state.phase, 'error')
      assert.match(state.error, /文件被占用|无法替换/)
      assert.match(state.error, /EPERM|EBUSY|EACCES/)
      assert.equal(fs.existsSync(ready), true)
      assert.throws(() => updater.download(), /先检查/)
    } finally {
      child.stdin.end('\n')
      await Promise.race([closed, new Promise(resolve => setTimeout(resolve, 3000))])
      if (child.exitCode === null) child.kill()
    }
    assert.equal((await runCheck(manager('locked-cache'))).phase, 'idle')
    assert.equal(fs.existsSync(ready), false)
  })
  await check('实际管理接口要求私有会话与同源，且不提供 HTTP 安装入口', async () => {
    const savedFetch = globalThis.fetch
    const previousVersion = process.env.OFM_DESKTOP_VERSION
    process.env.OFM_DESKTOP_VERSION = '2.7.1'
    globalThis.fetch = (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input))
      return ['127.0.0.1', 'localhost'].includes(url.hostname) ? savedFetch(input, init) : fixtureFetch(url.href, init)
    }
    let service
    try {
      const { startStandalone } = await import('../packages/standalone/service.mjs')
      // The endpoint refuses to check anywhere but Windows x64, and CI is not
      // that host. Declare the host instead of skipping the flow: the point of
      // this case is the HTTP wiring, which must be exercised where CI runs.
      service = await startStandalone({ dataDir: path.join(scratch, 'http'), port: 0, refresh: false, logger: { warn() {} }, desktopPlatform: 'win32', desktopArch: 'x64' })
      const api = '/api/management/desktop-update'
      const request = (route, options = {}) => savedFetch(service.url + route, { ...options, headers: { origin: service.url, 'content-type': 'application/json', ...options.headers } })
      assert.equal((await request(api)).status, 401)
      const key = JSON.parse(fs.readFileSync(service.keyFile)).forwardKey
      assert.equal((await request(api, { headers: { authorization: `Bearer ${key}` } })).status, 403)
      const token = new URLSearchParams(new URL(service.managementUrl).hash.slice(1)).get('login')
      const login = await request('/api/management/session', { method: 'POST', body: JSON.stringify({ bootstrapToken: token }) })
      assert.equal(login.status, 200)
      const cookie = login.headers.get('set-cookie').split(';')[0]
      assert.equal((await request(api, { headers: { cookie } })).status, 200)
      assert.equal((await request(api + '/check', { method: 'POST', body: '{}', headers: { cookie, origin: 'https://foreign.invalid' } })).status, 403)
      assert.equal((await request(api + '/install', { method: 'POST', body: '{}', headers: { cookie } })).status, 404)
      assert.equal((await request(api + '/check', { method: 'POST', body: '{}', headers: { cookie } })).status, 200)
      let status
      for (let i = 0; i < 100; i++) {
        status = await (await request(api, { headers: { cookie } })).json()
        if (status.phase !== 'checking') break
        await new Promise(resolve => setTimeout(resolve, 10))
      }
      assert.equal(status.latest.version, '2.7.3')
    } finally {
      await service?.close()
      globalThis.fetch = savedFetch
      if (previousVersion === undefined) delete process.env.OFM_DESKTOP_VERSION
      else process.env.OFM_DESKTOP_VERSION = previousVersion
    }
  })
  console.log(`${checks}/${checks} 桌面更新检查通过；所有下载均为本地替身，未执行安装器`)
} finally {
  assert.equal(path.dirname(scratch), fs.realpathSync(os.tmpdir()))
  fs.rmSync(scratch, { recursive: true, force: true })
}
