/** 桌面更新只下载本仓库正式安装包；安装交接留给原生窗口。 */
import fs from 'node:fs'
import { hasReleaseBody, releaseNotePaths } from './release-notes.mjs'
import path from 'node:path'
import crypto from 'node:crypto'
import { mkdir, open, rename, unlink } from 'node:fs/promises'

const REPO = 'Ebony-Vinyl/dsh-our-free-model'
const MAX_INSTALLER = 256 * 1024 * 1024
const REQUEST_TIMEOUT_MS = 30_000
const DOWNLOAD_DEADLINE_MS = 15 * 60_000
const allowedHosts = new Set(['api.github.com', 'github.com', 'release-assets.githubusercontent.com', 'objects.githubusercontent.com'])
const fail = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode })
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

export function createDesktopUpdater({ dataDir, version, platform = process.platform, arch = process.arch, fetchImpl = fetch }) {
  const supported = platform === 'win32' && arch === 'x64' && versionParts(version) !== null && typeof dataDir === 'string' && path.isAbsolute(dataDir)
  const directory = path.join(dataDir ?? '.', 'desktop-updates')
  const checkDirectory = () => {
    const stat = fs.lstatSync(directory, { throwIfNoEntry: false })
    if (stat && (!stat.isDirectory() || stat.isSymbolicLink())) throw fail('更新缓存必须是普通目录')
  }
  let snapshot = { currentVersion: version ?? '', supported, phase: 'idle', latest: null, available: false,
    checkedAt: null, received: 0, total: 0, error: '' }
  try {
    checkDirectory()
    const file = path.join(directory, 'last-install.json')
    const stat = fs.lstatSync(file)
    if (stat.isFile() && stat.size < 16384) {
      const result = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
      const incomplete = result.pending === true || result.ok === false
      if (incomplete && (result.targetVersion === undefined || newerVersion(result.targetVersion, version))) {
        snapshot = { ...snapshot, phase: 'error', error: '上次更新安装未完成，请重新检查更新。' }
      }
    }
  } catch { /* 没有安装记录或记录不完整时，仍允许检查更新。 */ }
  let candidate = null, active = null, controller = null, closed = false
  const status = () => structuredClone(snapshot)
  const request = async (value, timeout, method = 'GET') => {
    let url = officialURL(value)
    for (let redirects = 0; redirects <= 5; redirects++) {
      const signal = AbortSignal.any([controller.signal, timeout ?? AbortSignal.timeout(REQUEST_TIMEOUT_MS)])
      const response = await fetchImpl(url, { method, redirect: 'manual', signal,
        headers: { accept: url.includes('api.github.com') ? 'application/vnd.github+json' : 'application/octet-stream', 'user-agent': 'Our-Free-Model-Desktop-Updater' } })
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const next = response.headers.get('location'); await response.body?.cancel()
        if (!next) throw fail('更新源返回了无效跳转')
        url = officialURL(new URL(next, url).href); continue
      }
      if (!response.ok) {
        await response.body?.cancel()
        const limited = response.status === 429 || (response.status === 403 && response.headers.get('x-ratelimit-remaining') === '0')
        const error = fail(limited ? '官方更新源暂时限流，请稍后检查' : `更新源请求失败（HTTP ${response.status}）`)
        error.retryable = limited || response.status >= 500
        throw error
      }
      return response
    }
    throw fail('更新源跳转次数过多')
  }
  const transfer = async (selected, handle) => {
    // fetch's signal covers the body as well as connect/headers. Bound each
    // gap between bytes, not a healthy download's entire lifetime, to 30 s.
    const idle = new AbortController()
    const limit = AbortSignal.any([idle.signal, AbortSignal.timeout(DOWNLOAD_DEADLINE_MS)])
    let timer
    const progress = () => {
      clearTimeout(timer)
      timer = setTimeout(() => idle.abort(new DOMException('Download stalled', 'TimeoutError')), REQUEST_TIMEOUT_MS)
    }
    progress()
    try {
      const response = await request(selected.installerURL, limit)
      const declared = response.headers.get('content-length')
      if (declared !== null && Number(declared) !== selected.size) { await response.body?.cancel(); throw fail('安装包大小与官方发布记录不一致') }
      progress()
      let size = 0
      const digest = crypto.createHash('sha256')
      for await (const chunk of response.body) {
        limit.throwIfAborted()
        controller.signal.throwIfAborted()
        if (!chunk.length) continue
        progress()
        size += chunk.length
        if (size > selected.size || size > MAX_INSTALLER) throw fail('安装包超过预期大小')
        await handle.writeFile(chunk); digest.update(chunk)
        snapshot = { ...snapshot, received: size }
      }
      limit.throwIfAborted()
      if (size !== selected.size || digest.digest('hex') !== selected.checksum) throw fail('安装包 SHA-256 校验失败，当前应用未被修改')
    } catch (error) {
      // Some fetch implementations surface a body timeout as AbortError.
      limit.throwIfAborted()
      throw error
    } finally { clearTimeout(timer) }
  }
  const readText = async (response, limit) => {
    let bytes = 0; const chunks = []
    try {
      for await (const chunk of response.body) { bytes += chunk.length; if (bytes > limit) throw fail('更新信息超过大小限制'); chunks.push(chunk) }
      return Buffer.concat(chunks).toString('utf8')
    } catch (error) { await response.body?.cancel().catch(() => {}); throw error }
  }
  const text = async (url, limit) => readText(await request(url), limit)
  // Notes are optional display text. A fixed tag on the official raw host
  // never becomes an installer source. Both filename variants share a budget.
  const notesFor = async release => {
    const tag = 'v' + release.version
    if (hasReleaseBody(release.notes, tag)) return release.notes
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(5000)])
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
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)])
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
    const head = await request(installerURL, signal, 'HEAD')
    const size = Number(head.headers.get('content-length'))
    await head.body?.cancel()
    if (!Number.isSafeInteger(size) || size <= 0 || size > MAX_INSTALLER) throw fail('无法确认官方安装包大小')
    return { version, name, size, installerURL, sumsURL, checksum, releaseURL: location, notes: '', publishedAt: null }
  }
  const discover = async () => {
    const releases = []
    for (let page = 1; page <= 5; page++) {
      let body
      try {
        body = await text(`https://api.github.com/repos/${REPO}/releases?per_page=20&page=${page}`, 2 * 1024 * 1024)
      } catch (error) {
        controller.signal.throwIfAborted()
        if (!error?.retryable && error?.name !== 'TimeoutError' && !['fetch failed', 'terminated'].includes(error?.message)) throw error
        return latestFromWeb()
      }
      const rows = JSON.parse(body)
      if (!Array.isArray(rows)) throw fail('官方发布列表格式无效')
      releases.push(...rows)
      if (rows.length < 20) break
    }
    return selectDesktopRelease(releases, arch)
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
    snapshot = { ...snapshot, phase, error: '' }
    active = Promise.resolve().then(run).catch(error => {
      snapshot = { ...snapshot, phase: 'error', error: error?.name === 'AbortError' ? '更新操作已停止'
        : error?.name === 'TimeoutError' ? '更新源响应超时，请稍后重试'
          : error instanceof SyntaxError ? '官方更新信息格式无效，请稍后重试'
            : error?.code ? '无法写入更新缓存，请检查磁盘空间与目录权限'
              : ['fetch failed', 'terminated'].includes(error?.message) ? '与官方更新源的连接中断，请检查网络后重试' : String(error?.message ?? '更新失败') }
    }).finally(() => { active = null })
    return status()
  }
  const verifyFile = async (file, size, digest) => {
    try {
      const stat = fs.lstatSync(file); if (!stat.isFile() || stat.size !== size) return false
      const hash = crypto.createHash('sha256'); for await (const chunk of fs.createReadStream(file)) hash.update(chunk)
      return hash.digest('hex') === digest
    } catch (error) { if (error.code === 'ENOENT') return false; throw error }
  }
  return {
    status,
    check() { return begin('checking', async () => {
      checkDirectory()
      await unlink(path.join(directory, 'ready.json')).catch(error => { if (error.code !== 'ENOENT') throw error })
      await unlink(path.join(directory, 'last-install.json')).catch(error => { if (error.code !== 'ENOENT') throw error })
      const latest = await discover()
      if (latest) latest.notes = await notesFor(latest)
      controller.signal.throwIfAborted()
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
        await unlink(path.join(directory, 'ready.json')).catch(error => { if (error.code !== 'ENOENT') throw error })
        const checksum = installerChecksum(await text(selected.sumsURL, 128 * 1024), selected.name)
        if (selected.checksum && selected.checksum !== checksum) throw fail('更新校验信息已变化，请重新检查更新')
        const target = path.join(directory, `installer-${checksum}.exe`)
        snapshot = { ...snapshot, received: 0, total: selected.size }
        if (!await verifyFile(target, selected.size, checksum)) {
          const partial = `${target}.${crypto.randomUUID()}.part`
          let handle
          try {
            handle = await open(partial, 'wx', 0o600)
            await transfer({ ...selected, checksum }, handle)
            controller.signal.throwIfAborted()
            await handle.sync(); await handle.close(); handle = null
            await rename(partial, target)
          } finally { await handle?.close(); await unlink(partial).catch(error => { if (error.code !== 'ENOENT') throw error }) }
        }
        controller.signal.throwIfAborted()
        const ready = { schemaVersion: 1, version: selected.version, size: selected.size, sha256: checksum }
        const receipt = path.join(directory, `ready-${crypto.randomUUID()}.tmp`)
        const file = await open(receipt, 'wx', 0o600)
        try { await file.writeFile(JSON.stringify(ready)); await file.sync() } finally { await file.close() }
        try { controller.signal.throwIfAborted(); await rename(receipt, path.join(directory, 'ready.json')) }
        finally { await unlink(receipt).catch(error => { if (error.code !== 'ENOENT') throw error }) }
        snapshot = { ...snapshot, phase: 'ready', received: selected.size, total: selected.size }
      })
    },
    async settled() { await active; return status() },
    close() { closed = true; controller?.abort() },
  }
}
