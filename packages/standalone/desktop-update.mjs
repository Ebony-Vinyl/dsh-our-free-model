/** 桌面更新只下载本仓库正式安装包；安装交接留给原生窗口。 */
import fs from 'node:fs'
import { fetchReleaseNotes, hasReleaseBody, releaseNotesPubliclyAllowed } from './release-notes.mjs'
import { updateFetch } from '../../src/update-fetch.js'
import { STABLE_MANIFEST_SOURCES, PINNED_MANIFEST_PUBLIC_KEY } from '../../src/update-channel-sources.mjs'
import { verifyStablePointer } from '../../src/update-channel.js'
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
// Mirrors that proxy GitHub release downloads as `<mirror>/https://github.com/...`.
// Only this repository's `/releases/download/` paths are accepted through them.
const MIRROR_HOSTS = ['gh-proxy.com', 'v4.gh-proxy.org']
const MIRROR_PREFIXES = MIRROR_HOSTS.map(host => `https://${host}`)
// Mirrored signed stable-channel pointer sources (raw GitHub excluded: the
// mirror mode exists for networks where raw GitHub is not reachable).
const MIRROR_POINTER_SOURCES = STABLE_MANIFEST_SOURCES.filter(source => new URL(source).hostname !== 'raw.githubusercontent.com')
export const DESKTOP_UPDATE_SOURCES = Object.freeze(['auto', 'official', 'mirror'])
export function normalizeDesktopUpdateSource(value) {
  return typeof value === 'string' && DESKTOP_UPDATE_SOURCES.includes(value) ? value : 'auto'
}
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

/** `<mirror>/https://github.com/<repo>/releases/download/...` only. */
function mirrorURL(value) {
  let url
  try { url = new URL(value) } catch { return null }
  if (url.protocol !== 'https:' || url.port || url.username || url.password || !MIRROR_HOSTS.includes(url.hostname)) return null
  if (!url.pathname.startsWith(`/https://github.com/${REPO}/releases/download/`)) return null
  if (url.pathname.split('/').some(part => part === '..' || part === '.')) return null
  return url.href
}

/** Signed stable-channel pointer URLs (raw, jsDelivr edges and the mirrors). */
function pointerURL(value) {
  let url
  try { url = new URL(value) } catch { return null }
  if (url.protocol !== 'https:' || url.port || url.username || url.password) return null
  if (url.hostname === 'raw.githubusercontent.com' && url.pathname === `/${REPO}/channels/stable.json`) return url.href
  if (['cdn.jsdelivr.net', 'gcore.jsdelivr.net'].includes(url.hostname) && url.pathname === `/gh/${REPO}@channels/stable.json`) return url.href
  if (MIRROR_HOSTS.includes(url.hostname) && url.pathname === `/https://raw.githubusercontent.com/${REPO}/channels/stable.json`) return url.href
  return null
}

/** Transport URLs the updater may dial: official GitHub hosts, release mirrors or pointer sources. */
function transportURL(value) {
  return mirrorURL(value) ?? pointerURL(value) ?? officialURL(value)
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

export function createDesktopUpdater({ dataDir, version, platform = process.platform, arch = process.arch, fetchImpl = updateFetch, timeouts = {}, source = 'auto', stablePublicKey = PINNED_MANIFEST_PUBLIC_KEY }) {
  const limits = { ...DEFAULT_TIMEOUTS, ...timeouts }
  const currentSource = () => normalizeDesktopUpdateSource(typeof source === 'function' ? source() : source)
  const supported = platform === 'win32' && arch === 'x64' && versionParts(version) !== null && typeof dataDir === 'string' && path.isAbsolute(dataDir)
  const directory = path.join(dataDir ?? '.', 'desktop-updates')
  const checkDirectory = () => {
    const stat = fs.lstatSync(directory, { throwIfNoEntry: false })
    if (stat && (!stat.isDirectory() || stat.isSymbolicLink())) throw fail('更新缓存必须是普通目录')
  }
  let snapshot = { currentVersion: version ?? '', supported, releasesURL: `https://github.com/${REPO}/releases`, phase: 'idle', latest: null, available: false,
    checkedAt: null, received: 0, total: 0, error: '', source: currentSource() }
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
  const request = async (value, onChunk, { offset, onHeaders, method = 'GET', signal: outerSignal, headersTimeout = limits.headers, idleTimeout = limits.idle, rangeProbe = false } = {}) => {
    let url = transportURL(value)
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
        if (offset !== undefined || rangeProbe) headers['accept-encoding'] = 'identity'
        if (rangeProbe) headers.range = 'bytes=0-0'
        else if (offset) headers.range = `bytes=${offset}-`
        const response = await fetchImpl(url, { method, redirect: 'manual', signal, headers })
        if ([301, 302, 303, 307, 308].includes(response.status)) {
          const next = response.headers.get('location'); await response.body?.cancel()
          if (!next) throw fail('更新源返回了无效跳转')
          url = transportURL(new URL(next, url).href); continue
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
        await onHeaders?.(response)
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
  // Notes are optional display text fetched from the published release artifact;
  // they never become an installer source and must not name model channels.
  const notesFor = async release => {
    const tag = 'v' + release.version
    if (hasReleaseBody(release.notes, tag) && releaseNotesPubliclyAllowed(release.notes)) {
      return release.notes.slice(0, 32768)
    }
    const resolved = await fetchReleaseNotes(tag, {
      fetchImpl, repo: REPO, timeoutMs: NOTES_TIMEOUT_MS, signal: controller.signal,
    })
    controller.signal.throwIfAborted()
    return resolved?.notes?.slice(0, 32768) ?? ''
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
  const fetchTextOnce = async (url, limit, timeoutMs) => {
    const chunks = []
    let total = 0
    await request(url, chunk => {
      total += chunk.length
      if (total > limit) throw fail('更新信息超过大小限制')
      chunks.push(chunk)
    }, { headersTimeout: timeoutMs, idleTimeout: timeoutMs })
    return Buffer.concat(chunks).toString('utf8')
  }
  /** Newest stable version from the signed stable channel, read via mirrors. */
  const mirrorPointer = async () => {
    const failures = []
    for (const source of MIRROR_POINTER_SOURCES) {
      try {
        const value = JSON.parse(await fetchTextOnce(source, 128 * 1024, Math.min(8000, limits.headers)))
        const pointer = verifyStablePointer(value, stablePublicKey)
        if (!versionParts(pointer.version)) throw new Error('stable pointer version is invalid')
        return pointer
      } catch (error) {
        controller.signal.throwIfAborted()
        failures.push(`${new URL(source).hostname}: ${error?.message ?? error}`)
      }
    }
    throw fail(`镜像源无法读取稳定版本签名（${failures.join('; ')}）`)
  }
  const probeInstallerSize = async url => {
    let lastError
    try {
      const head = await request(url, undefined, { method: 'HEAD' })
      const length = Number(head.headers.get('content-length'))
      await head.body?.cancel()
      if (Number.isSafeInteger(length) && length > 0 && length <= MAX_INSTALLER) return length
      lastError = fail('无法确认安装包大小')
    } catch (error) {
      controller.signal.throwIfAborted()
      lastError = error
    }
    try {
      const response = await request(url, undefined, { rangeProbe: true })
      const total = /^bytes 0-0\/(\d+)$/.exec(response.headers.get('content-range') ?? '')?.[1]
      const length = total === undefined ? Number(response.headers.get('content-length')) : Number(total)
      await response.body?.cancel()
      if (Number.isSafeInteger(length) && length > 0 && length <= MAX_INSTALLER) return length
    } catch (error) {
      controller.signal.throwIfAborted()
      lastError = error
    }
    throw lastError ?? fail('无法确认安装包大小')
  }
  /**
   * Mirror-only discovery: version comes from the Ed25519-signed stable
   * pointer read through a mirror; the installer and SHA256SUMS are fetched
   * through the same mirror family (only this repository's release assets).
   */
  const discoverFromMirror = async () => {
    const pointer = await mirrorPointer()
    const version = pointer.version
    const name = `Our.Free.Model_${version}_${arch}-setup.exe`
    const officialPrefix = `https://github.com/${REPO}/releases/download/${pointer.tag}/`
    const sources = MIRROR_PREFIXES.map(mirror => ({
      installerURL: `${mirror}/${officialPrefix}${name}`,
      sumsURL: `${mirror}/${officialPrefix}SHA256SUMS`,
    }))
    const failures = []
    let checksum
    const sumsURLs = []
    for (const source of sources) {
      try {
        checksum = installerChecksum(await fetchTextOnce(source.sumsURL, 128 * 1024, Math.min(15000, limits.headers * 2)), name)
        sumsURLs.push(source.sumsURL)
        break
      } catch (error) {
        controller.signal.throwIfAborted()
        failures.push(`SHA256SUMS: ${error?.message ?? error}`)
      }
    }
    if (!checksum) throw fail(`镜像源无法读取安装包校验（${failures.join('; ')}）`)
    for (const source of sources) if (!sumsURLs.includes(source.sumsURL)) sumsURLs.push(source.sumsURL)
    let size
    const installerURLs = []
    for (const source of sources) {
      try {
        size = await probeInstallerSize(source.installerURL)
        installerURLs.push(source.installerURL)
        break
      } catch (error) {
        controller.signal.throwIfAborted()
        failures.push(`安装包探测: ${error?.message ?? error}`)
      }
    }
    if (!size) throw fail(`镜像源无法读取安装包大小（${failures.join('; ')}）`)
    for (const source of sources) if (!installerURLs.includes(source.installerURL)) installerURLs.push(source.installerURL)
    return {
      version, name, size,
      installerURL: installerURLs[0], installerURLs,
      sumsURL: sumsURLs[0], sumsURLs,
      checksum, releaseURL: `https://github.com/${REPO}/releases/tag/${pointer.tag}`, notes: '', publishedAt: null,
    }
  }
  const isNetworkFailure = error => {
    const code = error?.code ?? error?.cause?.code
    return error?.retryable === true || error?.name === 'TimeoutError' ||
      networkErrorCodes.has(code) || (!code && ['fetch failed', 'terminated'].includes(error?.message))
  }
  const discover = async () => {
    const source = currentSource()
    if (source === 'mirror') return discoverFromMirror()
    try {
      const body = await text(`https://api.github.com/repos/${REPO}/releases?per_page=100&page=1`, 10 * 1024 * 1024)
      const rows = JSON.parse(body)
      if (!Array.isArray(rows)) throw fail('官方发布列表格式无效')
      return selectDesktopRelease(rows, arch)
    } catch (error) {
      controller.signal.throwIfAborted()
      if (!isNetworkFailure(error)) throw error
      try {
        return await latestFromWeb()
      } catch (webError) {
        controller.signal.throwIfAborted()
        if (source !== 'auto' || !isNetworkFailure(webError)) throw webError
        try {
          return await discoverFromMirror()
        } catch (mirrorError) {
          controller.signal.throwIfAborted()
          throw webError
        }
      }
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
      snapshot = { ...snapshot, latest: null, available: false, checkedAt: null, received: 0, total: 0, source: currentSource() }
    }
    const downloading = phase === 'downloading'
    const timer = setTimeout(() => controller.abort(timeoutError(downloading
      ? '安装包下载超时（超过总时限），请检查网络后重试' : '检查更新超时，请稍后重试')), downloading ? limits.download : 120_000)
    snapshot = { ...snapshot, phase, error: '', source: currentSource() }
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
  const PARTIAL_PATTERN = /^installer-[a-f0-9]{64}\.part$/
  const removeOtherPartials = async keep => {
    let names
    try { names = await fs.promises.readdir(directory) } catch { return }
    for (const name of names) {
      if (name === keep || !PARTIAL_PATTERN.test(name)) continue
      await unlink(path.join(directory, name)).catch(() => {})
    }
  }
  /** Transient transport failures keep the verified-prefix partial for resume. */
  const keepPartial = error => {
    if (controller.signal.aborted) return false
    if (error?.name === 'TimeoutError' || error?.retryable === true) return true
    const code = error?.code ?? error?.cause?.code
    return networkErrorCodes.has(code)
      || /fetch failed|terminated|socket|ECONN|ETIMEDOUT|EAI_AGAIN|响应超时|长时间未返回/i.test(String(error?.message ?? ''))
  }
  /**
   * Download into `partial`. Verified-prefix resume: an existing partial is
   * hashed first and continued with Range; the finished file must match the
   * SHA-256 checksum. Mirrors are tried in order, each with its own retry
   * budget, carrying the received offset across sources.
   */
  const downloadInstaller = async (partial, selected, checksum) => {
    const signal = controller.signal
    const urls = selected.installerURLs ?? [selected.installerURL]
    let existing = 0
    try {
      const stat = fs.lstatSync(partial)
      if (!stat.isFile()) throw fail('更新缓存文件无效')
      existing = stat.size
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        if (String(error?.message ?? '').includes('更新缓存文件无效')) throw error
        existing = 0
      }
    }
    if (existing > selected.size) { await unlink(partial).catch(() => {}); existing = 0 }
    if (existing === selected.size) {
      // A previous attempt wrote every byte but stopped before verifying and
      // renaming. Resuming from EOF would send `Range: bytes=<size>-` and the
      // server answers 416, throwing away a complete download. Verify the
      // finished partial here; only a corrupt one is discarded and refetched.
      const complete = crypto.createHash('sha256')
      for await (const chunk of fs.createReadStream(partial)) complete.update(chunk)
      if (complete.digest('hex') === checksum) return
      await unlink(partial).catch(() => {})
      existing = 0
    }
    let received = existing
    let digest = crypto.createHash('sha256')
    if (existing > 0) {
      for await (const chunk of fs.createReadStream(partial, { start: 0, end: existing - 1 })) digest.update(chunk)
    }
    snapshot = { ...snapshot, received, total: selected.size }
    let handle = null
    const ensureHandle = async () => {
      if (handle) return handle
      try { handle = await open(partial, 'r+', 0o600) }
      catch (error) { if (error.code !== 'ENOENT') throw error; handle = await open(partial, 'wx', 0o600) }
      return handle
    }
    const onHeaders = async response => {
      const start = installerResponseOffset(response, received, selected.size)
      if (received && start === 0) {
        received = 0
        digest = crypto.createHash('sha256')
        snapshot = { ...snapshot, received }
        await handle?.truncate(0)
      }
    }
    const writeChunk = async chunk => {
      if (received + chunk.length > selected.size) throw fail('安装包超过预期大小')
      // 按已确认的偏移写入。服务器改回 200 时从文件开头覆盖已有字节。
      const file = await ensureHandle()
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
    try {
      let lastError
      for (let index = 0; index < urls.length; index++) {
        for (let attempt = 1; ; attempt++) {
          try {
            await request(urls[index], writeChunk, { offset: received, onHeaders })
            if (received !== selected.size) throw Object.assign(fail('安装包下载中断，请稍后重试'), { retryable: true })
            lastError = undefined
            break
          } catch (error) {
            if (received === selected.size) throw error
            lastError = error
            try { await waitForRetry(error, attempt, signal) }
            catch (finalError) {
              if (signal.aborted || index === urls.length - 1) throw finalError
              break // this source is done; the next mirror resumes from `received`
            }
          }
        }
        if (lastError === undefined) break
      }
      if (lastError) throw lastError
      if (digest.digest('hex') !== checksum) throw fail('安装包 SHA-256 校验失败，当前应用未被修改')
    } finally {
      try { await handle?.sync() } catch { /* best effort before close */ }
      await handle?.close().catch(() => {})
    }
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
        const sumsURLs = selected.sumsURLs ?? [selected.sumsURL]
        let checksum
        let sumsError
        for (const url of sumsURLs) {
          try {
            checksum = installerChecksum(await text(url, 128 * 1024), selected.name)
            sumsError = undefined
            break
          } catch (error) {
            controller.signal.throwIfAborted()
            sumsError = error
          }
        }
        if (!checksum) throw sumsError ?? fail('无法读取安装包校验信息')
        if (selected.checksum && selected.checksum !== checksum) throw fail('更新校验信息已变化，请重新检查更新')
        await unlink(path.join(directory, 'ready.json')).catch(error => { if (error.code !== 'ENOENT') throw error })
        const target = path.join(directory, `installer-${checksum}.exe`)
        snapshot = { ...snapshot, received: 0, total: selected.size }
        if (!await verifyFile(target, selected.size, checksum)) {
          // Keep one verified-prefix partial per checksum so a retry (or a
          // source switch followed by another download) continues where the
          // previous attempt stopped instead of starting from zero.
          const partial = path.join(directory, `installer-${checksum}.part`)
          await removeOtherPartials(path.basename(partial))
          try {
            await downloadInstaller(partial, selected, checksum)
            controller.signal.throwIfAborted()
            await rename(partial, target)
          } catch (error) {
            if (!keepPartial(error)) await unlink(partial).catch(() => {})
            throw error
          }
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
