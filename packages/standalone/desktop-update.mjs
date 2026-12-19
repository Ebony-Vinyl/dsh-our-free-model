/** 桌面更新只下载本仓库正式安装包；安装交接留给原生窗口。 */
import fs from 'node:fs'
import { hasReleaseBody, releaseNotePaths } from './release-notes.mjs'
import path from 'node:path'
import crypto from 'node:crypto'
import { mkdir, open, rename, unlink } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'

const REPO = 'Ebony-Vinyl/dsh-our-free-model'
const MAX_INSTALLER = 256 * 1024 * 1024
const MAX_TRANSFER_ATTEMPTS = 3
const DEFAULT_TIMEOUTS = { headers: 30_000, idle: 30_000, download: 15 * 60_000 }
const NOTES_TIMEOUT_MS = 5_000
const allowedHosts = new Set(['api.github.com', 'github.com', 'release-assets.githubusercontent.com', 'objects.githubusercontent.com'])
const networkErrorCodes = new Set([
  'ECONNABORTED', 'ECONNREFUSED', 'ECONNRESET', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOTFOUND', 'EPIPE', 'ETIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET', 'UND_ERR_RES_CONTENT_LENGTH_MISMATCH',
])
const lockedFileErrorCodes = new Set(['EBUSY', 'EEXIST', 'EPERM'])
const fail = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode })
const timeoutError = message => new DOMException(message, 'TimeoutError')
async function waitForRetry(error, attempt, signal) {
  signal.throwIfAborted()
  const code = error?.code ?? error?.cause?.code
  const transient = error?.name === 'TimeoutError' || error?.retryable === true ||
    networkErrorCodes.has(code) || (!code && ['fetch failed', 'terminated'].includes(error?.message))
  if (!transient || attempt >= MAX_TRANSFER_ATTEMPTS) throw error
  await delay(500 * attempt, undefined, { signal })
}

function installerResponseOffset(response, offset, total) {
  const range = response.headers.get('content-range')
  if (response.status === 206) {
    if (!offset || range !== `bytes ${offset}-${total - 1}/${total}`) throw fail('安装包续传区间与官方发布记录不一致')
  } else if (response.status === 200 && range === null) {
    offset = 0 // 服务器忽略 Range 时必须从头写入。
  } else {
    throw fail('安装包下载响应格式无效')
  }
  const length = response.headers.get('content-length')
  if (length !== null && length !== String(total - offset)) throw fail('安装包大小与官方发布记录不一致')
  return offset
}
function versionParts(value) {
  // The native installer accepts canonical stable versions only.
  if (typeof value !== 'string' || !/^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}$/.test(value)) return null
  const parts = value.split('.').map(Number)
  return parts.every(Number.isSafeInteger) ? parts : null
}
export function newerVersion(left, right) {
  const a = versionParts(left), b = versionParts(right)
  if (!a || !b) return false
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i]
  return false
}
function officialURL(value, asset = false) {
  const url = new URL(value)
  if (url.protocol !== 'https:' || url.port || url.username || url.password || !allowedHosts.has(url.hostname)) throw fail('更新地址不属于官方发布源')
  if (asset && (url.hostname !== 'github.com' || !url.pathname.startsWith(`/${REPO}/releases/download/`))) throw fail('安装包地址不属于本项目')
  return url.href
}
export function selectDesktopRelease(releases, arch = 'x64') {
  let selected = null
  for (const release of releases) {
    if (release?.draft || release?.prerelease || typeof release?.tag_name !== 'string' || !release.tag_name.startsWith('v')) continue
    const version = release.tag_name.slice(1)
    if (!versionParts(version) || !Array.isArray(release.assets)) continue
    const name = `Our.Free.Model_${version}_${arch}-setup.exe`
    const installer = release.assets.find(asset => asset?.name === name)
    const sums = release.assets.find(asset => asset?.name === 'SHA256SUMS')
    if (!installer || !sums || !Number.isInteger(installer.size) || installer.size <= 0 || installer.size > MAX_INSTALLER) continue
    officialURL(installer.browser_download_url, true); officialURL(sums.browser_download_url, true)
    const prefix = `https://github.com/${REPO}/releases/download/${release.tag_name}/`
    if (installer.browser_download_url !== prefix + name || sums.browser_download_url !== prefix + 'SHA256SUMS') continue
    if (!selected || newerVersion(version, selected.version)) selected = { version, name, size: installer.size,
      installerURL: installer.browser_download_url, sumsURL: sums.browser_download_url,
      releaseURL: `https://github.com/${REPO}/releases/tag/${release.tag_name}`,
      notes: String(release.body ?? '').slice(0, 32768), publishedAt: release.published_at ?? null }
  }
  return selected
}
export function installerChecksum(text, name) {
  const values = text.replace(/^\uFEFF/, '').split(/\r?\n/).map(line => /^([a-f\d]{64})[ \t]+\*?([^\r\n]+)$/i.exec(line))
    .filter(row => row && row[2] === name).map(row => row[1].toLowerCase())
  if (values.length !== 1) throw fail('官方校验文件中缺少唯一的安装包 SHA-256')
  return values[0]
}

function updateErrorMessage(error) {
  const code = error?.code ?? error?.cause?.code
  if (error?.name === 'AbortError') return '更新操作已停止'
  if (error?.name === 'TimeoutError') return error.message || '更新源响应超时，请稍后重试'
  if (error instanceof SyntaxError) return '官方更新信息格式无效，请稍后重试'
  if (networkErrorCodes.has(code) || ['fetch failed', 'terminated'].includes(error?.message)) {
    return code
      ? `无法连接官方更新源（${code}），请检查网络或代理后重试`
      : '无法连接官方更新源，请检查网络或代理后重试'
  }
  if (code === 'ENOSPC') return '更新缓存磁盘空间不足（ENOSPC），请清理磁盘空间后重试'
  if (lockedFileErrorCodes.has(code)) {
    return `更新缓存文件被占用或无法替换（${code}），请关闭正在使用安装包的程序后重试`
  }
  if (code === 'EACCES') return '无权访问更新缓存（EACCES），请检查目录权限后重试'
  if (code) return `更新操作失败（${code}），请重试并记录此错误代码`
  return String(error?.message ?? '更新失败')
}

function installFailureMessage(record) {
  switch (record.stage) {
    case 'application-stop-timeout':
      return '桌面客户端未能及时退出，安装器没有启动。请关闭占用进程后重新检查更新。'
    case 'installer-integrity':
      return '安装前完整性复核失败，安装器没有启动。请重新下载官方安装包。'
    case 'installer-exit':
      return Number.isInteger(record.installerExitCode)
        ? `官方安装器退出代码为 ${record.installerExitCode}，更新未确认完成。请重新检查并重试。`
        : '官方安装器未能完成更新。请重新检查并重试。'
    default:
      return '上次更新安装未完成，已尝试重新打开原应用，请重新检查更新。'
  }
}

export function createDesktopUpdater({ dataDir, version, platform = process.platform, arch = process.arch, fetchImpl = fetch, timeouts = {} }) {
  const limits = { ...DEFAULT_TIMEOUTS, ...timeouts }
  const supported = platform === 'win32' && arch === 'x64' && versionParts(version) !== null && typeof dataDir === 'string' && path.isAbsolute(dataDir)
  const directory = path.join(dataDir ?? '.', 'desktop-updates')
  const checkDirectory = () => {
    const stat = fs.lstatSync(directory, { throwIfNoEntry: false })
    if (stat && (!stat.isDirectory() || stat.isSymbolicLink())) throw fail('更新缓存必须是普通目录')
  }
  let snapshot = { currentVersion: version ?? '', supported, releasesURL: `https://github.com/${REPO}/releases`, phase: 'idle', latest: null, available: false,
    checkedAt: null, received: 0, total: 0, error: '' }
  try {
    checkDirectory()
    const file = path.join(directory, 'last-install.json')
    const stat = fs.lstatSync(file)
    if (stat.isFile() && stat.size < 16384) {
      const result = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
      const incomplete = result.pending === true || result.ok === false
      if (incomplete && (result.targetVersion === undefined || newerVersion(result.targetVersion, version))) {
        snapshot = { ...snapshot, phase: 'error', error: result.stage ? installFailureMessage(result) : '上次更新安装未完成，请重新检查更新。' }
      }
    }
  } catch { /* 没有安装记录或记录不完整时，仍允许检查更新。 */ }
  let candidate = null, active = null, controller = null, closed = false
  const status = () => structuredClone(snapshot)
  const request = async (value, onChunk, { offset, onHeaders, method = 'GET', signal: outerSignal, headersTimeout = limits.headers, idleTimeout = limits.idle } = {}) => {
    let url = officialURL(value)
    const timeout = new AbortController()
    const signals = [controller.signal, timeout.signal]
    if (outerSignal) signals.push(outerSignal)
    const signal = AbortSignal.any(signals)
    signal.throwIfAborted()
    let timer = setTimeout(() => timeout.abort(timeoutError('官方更新源响应超时，请稍后重试')), headersTimeout)
    let reader
    const cancel = () => reader?.cancel().catch(() => {})
    try {
      for (let redirects = 0; redirects <= 5; redirects++) {
        const headers = {
          accept: new URL(url).hostname === 'api.github.com' ? 'application/vnd.github+json' : 'application/octet-stream',
          'user-agent': 'Our-Free-Model-Desktop-Updater',
        }
        if (offset !== undefined) headers['accept-encoding'] = 'identity'
        if (offset) headers.range = `bytes=${offset}-`
        const response = await fetchImpl(url, { method, redirect: 'manual', signal, headers })
        if ([301, 302, 303, 307, 308].includes(response.status)) {
          const next = response.headers.get('location'); await response.body?.cancel()
          if (!next) throw fail('更新源返回了无效跳转')
          url = officialURL(new URL(next, url).href); continue
        }
        clearTimeout(timer)
        if (!response.ok) {
          await response.body?.cancel()
          const limited = response.status === 429 || (response.status === 403 && response.headers.get('x-ratelimit-remaining') === '0')
          const error = fail(limited ? '官方更新源暂时限流，请稍后检查' : `更新源请求失败（HTTP ${response.status}）`)
          error.retryable = limited || response.status === 408 || response.status >= 500
          throw error
        }
        if (method === 'HEAD' || !onChunk) return response
        if (!response.body) throw fail('官方更新源返回了空响应')
        reader = response.body.getReader()
        signal.addEventListener('abort', cancel, { once: true })
        timer = setTimeout(() => timeout.abort(timeoutError('官方更新源长时间未返回数据，响应超时，请稍后重试')), idleTimeout)
        signal.throwIfAborted()
        onHeaders?.(response)
        while (true) {
          const { done, value: chunk } = await reader.read()
          signal.throwIfAborted()
          if (done) return
          if (chunk.byteLength === 0) continue
          timer.refresh()
          await onChunk(chunk)
        }
      }
      throw fail('更新源跳转次数过多')
    } catch (error) {
      cancel()
      signal.throwIfAborted()
      throw error
    } finally {
      clearTimeout(timer)
      signal.removeEventListener('abort', cancel)
      try { reader?.releaseLock() } catch {}
    }
  }
  const text = async (url, limit) => {
    // 每次从原始官方地址重新获取跳转地址，丢弃上次中断的元数据片段。
    for (let attempt = 1; ; attempt++) {
      let bytes = 0
      const chunks = []
      try {
        await request(url, chunk => {
          bytes += chunk.length
          if (bytes > limit) throw fail('更新信息超过大小限制')
          chunks.push(chunk)
        })
        return Buffer.concat(chunks).toString('utf8')
      } catch (error) {
        await waitForRetry(error, attempt, controller.signal)
      }
    }
  }
  const readText = async (response, limit) => {
    let bytes = 0; const chunks = []
    try {
      for await (const chunk of response.body) { bytes += chunk.length; if (bytes > limit) throw fail('更新信息超过大小限制'); chunks.push(chunk) }
      return Buffer.concat(chunks).toString('utf8')
    } catch (error) { await response.body?.cancel().catch(() => {}); throw error }
  }
  // Notes are optional display text. A fixed tag on the official raw host
  // never becomes an installer source. Both filename variants share a budget.
  const notesFor = async release => {
    const tag = 'v' + release.version
    if (hasReleaseBody(release.notes, tag)) return release.notes
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(NOTES_TIMEOUT_MS)])
    for (const file of releaseNotePaths(tag)) {
      try {
        const url = `https://raw.githubusercontent.com/${REPO}/refs/tags/${tag}/${file}`
        const response = await fetchImpl(url, { redirect: 'error', signal })
        if (!response.ok) { await response.body?.cancel(); continue }
        const notes = await readText(response, 128 * 1024)
        if (hasReleaseBody(notes, tag) && !/^\s*</.test(notes)) return notes.slice(0, 32768)
      } catch {
        controller.signal.throwIfAborted()
        break
      }
    }
    return ''
  }
  // GitHub's web release endpoint can remain reachable when its API is not.
  // Only take a stable tag from this repository's own latest-release redirect.
  // Construct both asset paths locally and check the digest again on download.
  const latestFromWeb = async () => {
    const root = `https://github.com/${REPO}/releases/`
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(limits.headers)])
    const response = await fetchImpl(root + 'latest', { method: 'HEAD', redirect: 'manual', signal })
    await response.body?.cancel()
    const location = response.headers.get('location') ?? ''
    if (![301, 302, 303, 307, 308].includes(response.status) || !location.startsWith(root + 'tag/v')) throw fail('无法确认官方正式版地址')
    const version = location.slice((root + 'tag/v').length)
    if (!versionParts(version)) throw fail('官方正式版版本号无效')
    const prefix = root + 'download/v' + version + '/'
    const name = `Our.Free.Model_${version}_${arch}-setup.exe`
    const sumsURL = prefix + 'SHA256SUMS'
    const checksum = installerChecksum(await text(sumsURL, 128 * 1024), name)
    const installerURL = prefix + name
    const head = await request(installerURL, undefined, { method: 'HEAD', signal })
    const size = Number(head.headers.get('content-length'))
    await head.body?.cancel()
    if (!Number.isSafeInteger(size) || size <= 0 || size > MAX_INSTALLER) throw fail('无法确认官方安装包大小')
    return { version, name, size, installerURL, sumsURL, checksum, releaseURL: location, notes: '', publishedAt: null }
  }
  const discover = async () => {
    try {
      const body = await text(`https://api.github.com/repos/${REPO}/releases?per_page=100&page=1`, 10 * 1024 * 1024)
      const rows = JSON.parse(body)
      if (!Array.isArray(rows)) throw fail('官方发布列表格式无效')
      return selectDesktopRelease(rows, arch)
    } catch (error) {
      controller.signal.throwIfAborted()
      const code = error?.code ?? error?.cause?.code
      const fallback = error?.retryable === true || error?.name === 'TimeoutError' ||
        networkErrorCodes.has(code) || (!code && ['fetch failed', 'terminated'].includes(error?.message))
      if (!fallback) throw error
      return latestFromWeb()
    }
  }
  const begin = (phase, run) => {
    if (closed) throw fail('更新管理已关闭', 503)
    if (!supported) throw fail('当前仅支持 Windows x64 桌面客户端更新')
    if (active) throw fail('已有更新操作正在进行', 409)
    controller = new AbortController()
    if (phase === 'checking') {
      // A failed recheck must not leave the previous installer downloadable.
      candidate = null
      snapshot = { ...snapshot, latest: null, available: false, checkedAt: null, received: 0, total: 0 }
    }
    const downloading = phase === 'downloading'
    const timer = setTimeout(() => controller.abort(timeoutError(downloading
      ? '安装包下载超时（超过总时限），请检查网络后重试' : '检查更新超时，请稍后重试')), downloading ? limits.download : 120_000)
    snapshot = { ...snapshot, phase, error: '' }
    active = Promise.resolve().then(run).catch(error => {
      snapshot = { ...snapshot, phase: 'error', error: updateErrorMessage(controller.signal.reason ?? error) }
    }).finally(() => { clearTimeout(timer); active = null })
    return status()
  }
  const verifyFile = async (file, size, digest) => {
    try {
      const stat = fs.lstatSync(file); if (!stat.isFile() || stat.size !== size) return false
      const hash = crypto.createHash('sha256'); for await (const chunk of fs.createReadStream(file)) hash.update(chunk)
      return hash.digest('hex') === digest
    } catch (error) { if (error.code === 'ENOENT') return false; throw error }
  }
  const downloadInstaller = async (file, selected, checksum) => {
    const signal = controller.signal
    let received = 0
    let digest = crypto.createHash('sha256')
    const onHeaders = response => {
      const start = installerResponseOffset(response, received, selected.size)
      if (received && start === 0) {
        received = 0
        digest = crypto.createHash('sha256')
        snapshot = { ...snapshot, received }
      }
    }
    const writeChunk = async chunk => {
      if (received + chunk.length > selected.size) throw fail('安装包超过预期大小')
      // 按已确认的偏移写入。服务器改回 200 时从文件开头覆盖已有字节。
      let written = 0
      while (written < chunk.length) {
        signal.throwIfAborted()
        const { bytesWritten } = await file.write(chunk, written, chunk.length - written, received + written)
        if (!bytesWritten) throw fail('无法写入更新缓存')
        written += bytesWritten
      }
      digest.update(chunk)
      received += written
      snapshot = { ...snapshot, received }
    }
    for (let attempt = 1; ; attempt++) {
      try {
        await request(selected.installerURL, writeChunk, { offset: received, onHeaders })
        if (received !== selected.size) throw Object.assign(fail('安装包下载中断，请稍后重试'), { retryable: true })
        break
      } catch (error) {
        if (received === selected.size) throw error
        await waitForRetry(error, attempt, signal)
      }
    }
    if (digest.digest('hex') !== checksum) throw fail('安装包 SHA-256 校验失败，当前应用未被修改')
  }
  return {
    status,
    check() { return begin('checking', async () => {
      checkDirectory()
      await unlink(path.join(directory, 'ready.json')).catch(error => { if (error.code !== 'ENOENT') throw error })
      const latest = await discover()
      if (latest) latest.notes = await notesFor(latest)
      controller.signal.throwIfAborted()
      await unlink(path.join(directory, 'last-install.json')).catch(error => { if (error.code !== 'ENOENT') throw error })
      candidate = latest
      snapshot = { ...snapshot, phase: 'idle', latest: candidate ? { version: candidate.version, notes: candidate.notes, publishedAt: candidate.publishedAt, releaseURL: candidate.releaseURL, size: candidate.size } : null,
        checkedAt: Date.now(), available: !!candidate && newerVersion(candidate.version, version), received: 0, total: 0 }
    }) },
    download() {
      if (!candidate || !newerVersion(candidate.version, version)) throw fail('请先检查并找到可更新的桌面版本')
      const selected = candidate
      return begin('downloading', async () => {
        await mkdir(directory, { recursive: true, mode: 0o700 })
        checkDirectory()
        const checksum = installerChecksum(await text(selected.sumsURL, 128 * 1024), selected.name)
        if (selected.checksum && selected.checksum !== checksum) throw fail('更新校验信息已变化，请重新检查更新')
        await unlink(path.join(directory, 'ready.json')).catch(error => { if (error.code !== 'ENOENT') throw error })
        const target = path.join(directory, `installer-${checksum}.exe`)
        snapshot = { ...snapshot, received: 0, total: selected.size }
        if (!await verifyFile(target, selected.size, checksum)) {
          const partial = `${target}.${crypto.randomUUID()}.part`
          let handle
          try {
            handle = await open(partial, 'wx', 0o600)
            await downloadInstaller(handle, selected, checksum)
            await handle.sync(); await handle.close(); handle = null
            controller.signal.throwIfAborted()
            await rename(partial, target)
          } finally { await handle?.close(); await unlink(partial).catch(error => { if (error.code !== 'ENOENT') throw error }) }
        }
        controller.signal.throwIfAborted()
        const ready = { schemaVersion: 1, version: selected.version, size: selected.size, sha256: checksum }
        const receipt = path.join(directory, `ready-${crypto.randomUUID()}.tmp`)
        try {
          const file = await open(receipt, 'wx', 0o600)
          try { await file.writeFile(JSON.stringify(ready)); await file.sync() } finally { await file.close() }
          controller.signal.throwIfAborted()
          await rename(receipt, path.join(directory, 'ready.json'))
        } finally { await unlink(receipt).catch(error => { if (error.code !== 'ENOENT') throw error }) }
        snapshot = { ...snapshot, phase: 'ready', received: selected.size, total: selected.size }
      })
    },
    async settled() { await active; return status() },
    close() { closed = true; controller?.abort() },
  }
}
