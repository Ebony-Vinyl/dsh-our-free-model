import { modelAvailability } from '../../src/model-test.js'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { restrictPermissions } from '../../src/open-external.js'
import { buildStats } from '../../src/core/stats.js'
import { routableModelIds } from '../../src/core/completion.js'
import { generateKey } from '../../src/forward.js'
import { structuralRejection } from '../../src/trust.js'
import { workbenchHttpFailure, serveCandidateRpc, isCandidatePageResource } from '../../src/plugin-platform/dist/host.mjs'
import { openLoginTerminal } from './login-terminal.mjs'
import {
  publicModelVisibility, validateModelVisibility, isModelHiddenByGroup, isModelHiddenByLane,
  isModelHiddenByAllowlist, hiddenIdsFor, visibleIdsFor, visibilityLaneOf,
} from '../../src/store.js'
import { freeLaneExitSnapshot, clearLaneExits, laneProxyEcho } from '../../src/egress.js'
import { createWorkbench } from './workbench.mjs'
import { createProviderManagement } from './providers.mjs'
import { createWorkbenchLibrary } from './library.mjs'
import { createRoutingManagement } from './routing.mjs'
import { createDesktopUpdater } from './desktop-update.mjs'
import { createFeedback } from './feedback.mjs'
import { DISCLAIMER, DISCLAIMER_VERSION, disclaimerAcknowledged } from '../../src/disclaimer.js'
import { pageBridgeSource } from '../../src/plugins.js'

const PREFIX = '/api/management'
const BOOTSTRAP_MS = 10 * 60_000
const SESSION_MS = 8 * 60 * 60_000
/** A permanent session never expires; `Infinity` is its deadline. */
const PERMANENT_SESSION = Number.POSITIVE_INFINITY
const MAX_BODY_BYTES = 16 * 1024
const ASSETS = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
])
const SECURITY_HEADERS = {
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'content-security-policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
}

function fail(statusCode, message) {
  return Object.assign(new Error(message), { statusCode })
}

function matches(actual, expected) {
  if (typeof actual !== 'string' || typeof expected !== 'string' || expected === '') return false
  const left = Buffer.from(actual)
  const right = Buffer.from(expected)
  return left.length === right.length && crypto.timingSafeEqual(left, right)
}

function langOf(req) { return req?.headers?.['x-ofm-lang'] === 'en' ? 'en' : 'zh' }
function msg(req, zh, en) { return langOf(req) === 'en' ? en : zh }

async function readBody(req, limit = MAX_BODY_BYTES) {
  if (!String(req.headers['content-type'] ?? '').toLowerCase().startsWith('application/json')) {
    throw fail(415, msg(req, '请求必须使用 application/json', 'Request must use application/json'))
  }
  let bytes = 0
  const chunks = []
  for await (const chunk of req) {
    bytes += chunk.length
    if (bytes > limit) throw fail(413, msg(req, '请求内容过大', 'Request body too large'))
    chunks.push(chunk)
  }
  let value
  try { value = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { throw fail(400, msg(req, '请求不是有效 JSON', 'Request is not valid JSON')) }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw fail(400, msg(req, '请求必须是 JSON 对象', 'Request must be a JSON object'))
  return value
}

function validateSettings(patch, lang = 'zh') {
  const m = (zh, en) => lang === 'en' ? en : zh
  const visibility = validateModelVisibility(patch)
  const booleans = new Set(['enabled', 'exposeRegionModels', 'streamRecovery', 'standaloneProbe', 'standaloneLanEnabled', 'developerPlugins', 'autoUpdateExtensions', 'permanentSessions'])
  const numbers = { probeIntervalMinutes: [1, 1440], defaultMaxTokens: [512, 131072], standaloneLanPort: [0, 65535] }
  const result = {}
  for (const [key, value] of Object.entries(patch)) {
    if (Object.hasOwn(visibility, key)) { result[key] = visibility[key]; continue }
    if (key === 'freeLane') { result[key] = validateFreeLane(value); continue }
    if (booleans.has(key)) {
      if (typeof value !== 'boolean') throw fail(400, `${key} ${m('必须是布尔值', 'must be a boolean')}`)
    } else if (Object.hasOwn(numbers, key)) {
      const [min, max] = numbers[key]
      if (!Number.isInteger(value) || value < min || value > max) throw fail(400, `${key} ${m(`必须是 ${min} 到 ${max} 的整数`, `must be an integer from ${min} to ${max}`)}`)
    } else throw fail(400, m(`不支持的设置字段：${key}`, `Unsupported settings field: ${key}`))
    result[key] = value
  }
  return result
}

/**
 * The free lane's exit pool.
 *
 * `proxies` is a list of addresses, each optionally marked `#pool` (a rotating
 * endpoint, never cooled). `maxTries` bounds how many exits one request may
 * walk. Every address is validated here so a typo fails the write rather than
 * every turn — the same contract the desktop settings route holds.
 */
function validateFreeLane(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw fail(400, 'freeLane 必须是对象')
  const out = {}
  if (value.proxies !== undefined) {
    if (!Array.isArray(value.proxies)) throw fail(400, 'freeLane.proxies 必须是数组')
    const proxies = []
    for (const raw of value.proxies) {
      if (typeof raw !== 'string') throw fail(400, 'freeLane.proxies 的每一项必须是字符串')
      const text = raw.trim()
      if (text === '') continue
      let candidate = text
      if (/^pool\+/i.test(candidate)) candidate = candidate.slice(5).trim()
      if (/#pool$/i.test(candidate)) candidate = candidate.replace(/#pool$/i, '').trim()
      let parsed
      try { parsed = new URL(candidate) } catch { throw fail(400, `出口地址无法解析：${text}`) }
      if (!['http:', 'https:', 'socks5:', 'socks5h:'].includes(parsed.protocol)) {
        throw fail(400, `出口地址的协议不受支持：${parsed.protocol}（可用 http / https / socks5 / socks5h）`)
      }
      proxies.push(text)
    }
    out.proxies = proxies
  }
  if (value.maxTries !== undefined) {
    if (!Number.isInteger(value.maxTries) || value.maxTries < 1 || value.maxTries > 8) {
      throw fail(400, 'freeLane.maxTries 必须是 1 到 8 的整数')
    }
    out.maxTries = value.maxTries
  }
  return out
}

export function managementSettings(value) {
  return {
    ...publicModelVisibility(value),
    enabled: value.enabled !== false,
    exposeRegionModels: value.exposeRegionModels !== false,
    streamRecovery: value.streamRecovery !== false,
    standaloneProbe: value.standaloneProbe === true,
    standaloneLanEnabled: value.standaloneLanEnabled === true,
    standaloneLanPort: value.standaloneLanPort ?? 0,
    /** Whether a management-key login earns a session that survives a restart. */
    permanentSessions: value.permanentSessions === true,
    probeIntervalMinutes: value.probeIntervalMinutes ?? 15,
    defaultMaxTokens: value.defaultMaxTokens ?? 32768,
    developerPlugins: value.developerPlugins === true,
    autoUpdateExtensions: value.autoUpdateExtensions === true,
    // The free lane's own exit pool. Addresses are credentials, so only the
    // masked list and the pool size go out here — never the URLs themselves.
    freeLane: {
      proxies: Array.isArray(value.freeLane?.proxies) ? value.freeLane.proxies.map(entry => outletMask(entry)) : [],
      maxTries: value.freeLane?.maxTries ?? 3,
    },
  }
}

/**
 * Protocol + host + port only; userinfo, path and query are dropped.
 *
 * The `#pool` marker is not a credential and is part of the address's meaning —
 * a rotating endpoint is never cooled, so dropping the marker would show a pool
 * entry as an ordinary static one and invite the reader to expect cooldown
 * behaviour that does not apply to it.
 */
function outletMask(raw) {
  const text = String(raw)
  try {
    const url = new URL(text.replace(/^pool\+/i, '').replace(/#pool$/i, '').trim())
    const pool = /^pool\+/i.test(text.trim()) || /#pool$/i.test(text.trim())
    return `${url.protocol}//${url.host}${pool ? '#pool' : ''}`
  } catch {
    return '…'
  }
}

/** 管理读写要求鉴权；登录恢复仅允许同源页面触发固定本机动作。 */
export function createManagement({ stores, runtime, channels, eac, subscriptions, workbenchOptions, magpieEngine, magpieModels, optionalWorkbench, extensions, marketStatsClient, nativeCandidate, onEngineStarted, onSubscriptionsChanged, info, onSettingsChanged, loginTerminal = openLoginTerminal, desktopPlatform = process.platform, desktopArch = process.arch }) {
  // `desktopPlatform`/`desktopArch` are threaded from the caller instead of read
  // from `process` so the Windows-only update flow stays exercisable on a test
  // runner that is neither (`desktop-update.mjs` already takes them this way).
  const desktopUpdate = createDesktopUpdater({ dataDir: info().dataDir, version: process.env.OFM_DESKTOP_VERSION, platform: desktopPlatform, arch: desktopArch })
  let bootstrap = { token: crypto.randomBytes(32).toString('base64url'), until: Date.now() + BOOTSTRAP_MS }
  const sessions = new Map()
  const privilegedSessions = new Set()
  /**
   * Permanent sessions outlive the process.
   *
   * The default session lives in memory for 8 hours, so a restart signs the
   * console out and the user has to paste the management key again. That is
   * fine for a desktop app whose key sits in a system tray, but the standalone
   * service is often reached over a phone tunnel, where the login page is the
   * first thing the user sees on every visit. When the owner turns
   * `permanentSessions` on, a session earned with the management key is
   * written to disk and restored on the next boot, so the console opens
   * straight into the overview.
   *
   * The file is a credential: 0600, and it holds nothing but opaque ids.
   */
  const permanentFile = path.join(info().dataDir, 'management-sessions.json')
  const permanentSessions = new Set()
  const loadPermanentSessions = () => {
    try {
      const parsed = JSON.parse(fs.readFileSync(permanentFile, 'utf8'))
      const ids = Array.isArray(parsed?.sessions) ? parsed.sessions : []
      for (const id of ids) {
        if (typeof id !== 'string' || id === '' || id.length > 128) continue
        permanentSessions.add(id)
        sessions.set(id, PERMANENT_SESSION)
        privilegedSessions.add(id)
      }
    } catch { /* no file yet: the owner has not earned a permanent session */ }
  }
  const savePermanentSessions = () => {
    const temp = `${permanentFile}.${process.pid}.${crypto.randomBytes(8).toString('hex')}.tmp`
    try {
      fs.writeFileSync(temp, JSON.stringify({ sessions: [...permanentSessions] }, null, 2), { mode: 0o600, flag: 'wx' })
      restrictPermissions(temp)
      fs.renameSync(temp, permanentFile)
    } catch (error) {
      if (fs.existsSync(temp)) { try { fs.unlinkSync(temp) } catch { /* the temporary file is already gone */ } }
      throw error
    }
  }
  const forgetPermanentSession = id => {
    if (!permanentSessions.delete(id)) return
    try { savePermanentSessions() } catch { /* the in-memory removal still holds for this run */ }
  }
  /**
   * Revoke the permanent sessions — used when the owner turns the setting
   * off. The point of the switch is "do not keep long-lived credentials
   * around"; leaving them on disk after it is off would contradict that.
   *
   * The session making the request is kept, downgraded to the ordinary 8
   * hours: turning a setting off should not throw the owner out of the page
   * they are editing. It just stops being permanent.
   */
  const revokePermanentSessions = (keepId = '') => {
    if (permanentSessions.size === 0) return
    for (const id of [...permanentSessions]) {
      if (id === keepId) continue
      sessions.delete(id)
      privilegedSessions.delete(id)
    }
    permanentSessions.clear()
    try { savePermanentSessions() } catch { /* the in-memory removal still holds for this run */ }
  }
  loadPermanentSessions()
  let cookieName
  let closed = false
  let terminalOpening = false
  let terminalOpenedAt = null
  const loginPlatform = process.platform === 'darwin' ? 'macos' : process.platform === 'win32' ? 'windows' : 'unsupported'
  const assets = new Map([...ASSETS].map(([url, [file, type]]) => [
    url, { type, body: file === 'index.html'
      ? Buffer.from(fs.readFileSync(new URL(`./web/${file}`, import.meta.url), 'utf8')
        .replace('data-login-platform="unsupported"', `data-login-platform="${loginPlatform}"`))
      : fs.readFileSync(new URL(`./web/${file}`, import.meta.url)) },
  ]))
  // 只公开构建清单中经过路径校验的 JS/CSS，绝不按请求路径读取磁盘。
  const manifest = JSON.parse(fs.readFileSync(new URL('./web/assets.json', import.meta.url), 'utf8'))
  if (!Array.isArray(manifest) || manifest.some(name => typeof name !== 'string' || !/^[\w-]+\.(js|css)$/.test(name))) {
    throw new Error('独立端资源清单无效')
  }
  for (const name of manifest) assets.set(`/assets/${name}`, {
    type: name.endsWith('.css') ? 'text/css; charset=utf-8' : 'text/javascript; charset=utf-8',
    body: fs.readFileSync(new URL(`./web/${name}`, import.meta.url)),
  })
  const json = (res, status, payload, headers = {}) => {
    res.writeHead(status, { ...SECURITY_HEADERS, 'content-type': 'application/json; charset=utf-8', ...headers })
    res.end(JSON.stringify(payload))
  }
  const cookie = req => {
    const parts = String(req.headers.cookie ?? '').split(';')
    return parts.map(value => value.trim()).find(value => value.startsWith(`${cookieName}=`))?.slice(cookieName.length + 1)
  }
  const clearCookie = () => `${cookieName}=; Path=${PREFIX}; HttpOnly; SameSite=Strict; Max-Age=0`
  const pruneSessions = () => {
    for (const [id, until] of sessions) if (until <= Date.now()) {
      sessions.delete(id)
      privilegedSessions.delete(id)
      forgetPermanentSession(id)
    }
  }
  /**
   * Sliding renewal: an active console session never expires mid-use.
   *
   * A fixed 8h deadline killed the page while the user was looking at it
   * (issue #557) — the cookie outlived the server-side record, so the next
   * request 401'd with no way to recover but a manual re-login. Touching the
   * record on each authenticated request keeps an idle console expiring on
   * schedule while a busy one stays alive. The cookie's `Max-Age` is not
   * rewritten here, so a closed tab still drops the session within 8h.
   */
  const touchSession = id => {
    if (typeof id !== 'string' || id === '') return
    const until = sessions.get(id)
    if (until === undefined) return
    // A permanent session keeps its unbounded deadline; renewing it would
    // quietly turn it back into an 8-hour one.
    if (until === PERMANENT_SESSION) return
    const renewed = Date.now() + SESSION_MS
    // Only write when the extension is meaningful, so a busy console does not
    // rewrite the map on every request.
    if (renewed - until > 60_000) sessions.set(id, renewed)
  }
  const authenticated = req => {
    const bearer = /^Bearer (.+)$/i.exec(String(req.headers.authorization ?? ''))?.[1]
    if (matches(bearer, stores.settings.get().forwardKey)) return true
    pruneSessions()
    const id = cookie(req)
    touchSession(id)
    return sessions.has(id)
  }
  const sessionAuthenticated = req => {
    pruneSessions()
    const id = cookie(req)
    touchSession(id)
    return sessions.has(id) && privilegedSessions.has(id)
  }
  const persist = patch => {
    const previous = stores.settings.get()
    stores.settings.update(patch)
    stores.settings.flush()
    if (stores.settings.writeFailed) {
      // 不向页面谎报保存成功；保留原运行配置并由后续写入重试落盘。
      stores.settings.value = previous
      throw Object.assign(fail(500, '无法保存设置，请检查数据目录权限和磁盘空间'), { en: 'Unable to save settings; check the data directory permissions and disk space' })
    }
  }
  const workbench = runtime && typeof info().dataDir === 'string' ? createWorkbench({
    dataDir: info().dataDir,
    info: () => ({ ...info(), enabled: stores.settings.get().enabled !== false }),
    key: () => stores.settings.get().forwardKey,
    modelRows: () => runtime.publicModelRows(),
    ...workbenchOptions,
  }) : undefined
  const providerManagement = runtime ? createProviderManagement({ stores, runtime, persist }) : undefined
  const routingManagement = runtime ? createRoutingManagement({ stores, runtime, persist }) : undefined
  const library = workbench ? createWorkbenchLibrary({ dataDir: info().dataDir, workbench }) : undefined
  const feedback = createFeedback({ settings: () => stores.settings.get(), persist })
  workbench?.setLibrary(library)
  const summary = () => {
    const state = runtime.state()
    const available = stores.availability.get()
    // The full service reports routability per concrete row. A core runtime
    // only reports routable ids, so keep this management module usable by both.
    const routableRows = state.routableRows
    const routableIds = routableRows === undefined ? routableModelIds(state) : null
    return {
      ...info(),
      channels: channels?.state(),
      eacAuth: eac?.cached(),
      settings: managementSettings(stores.settings.get()),
      catalogSyncedAt: stores.settings.get().catalogSyncedAt ?? 0,
      probedAt: available.at ?? 0,
      lane: available.lane ?? null,
      // The free lane's exits with their live cooldown, so the page can show
      // which route is spent and for how long.
      laneExits: freeLaneExitSnapshot(),
      extensions: extensions !== undefined ? { installed: extensions.listInstalled() } : null,
      plugins: extensions !== undefined ? {
        installedCount: extensions.listInstalled().filter(record => record.builtin !== true).length,
        builtinCount: extensions.listInstalled().filter(record => record.builtin === true).length,
        pages: extensions.pages(),
        developerPlugins: stores.settings.get().developerPlugins === true,
      } : null,
      catalog: state.catalog.map(entry => {
        const measured = modelAvailability(entry.id, available, Boolean(entry.channel))
        return ({
        id: entry.id, name: entry.name, channel: entry.channel ?? 'anonymous',
        vision: entry.vision === true, reasoning: entry.reasoning === true || (entry.reasoning !== null && typeof entry.reasoning === 'object'),
        contextWindow: entry.contextWindow ?? entry.context_window, maxOutput: entry.maxOutput ?? entry.max_tokens,
        routable: routableRows === undefined ? routableIds.has(entry.id) : routableRows.has(entry),
        hiddenByUser: hiddenIdsFor(entry, state.visibility).length > 0,
        hiddenIds: hiddenIdsFor(entry, state.visibility),
        visibleIds: visibleIdsFor(entry, state.visibility),
        hiddenByGroup: isModelHiddenByGroup(entry, state.settings),
        hiddenByLane: isModelHiddenByLane(entry, state.visibility),
        hiddenByAllowlist: isModelHiddenByAllowlist(entry, state.visibility),
        visibilityLane: visibilityLaneOf(entry),
        ...measured, availability: measured.availabilitySource === 'listing' ? 'listed' : measured.availability,
      }) }),
    }
  }

  const PLUGIN_ASSET_RE = /^\/api\/management\/plugins\/assets\/([a-f0-9]{32})\/(.+)$/
  const pluginAssetPath = pathname => PLUGIN_ASSET_RE.test(pathname)

  /** The one host script a page plugin may load. It is static, has no secrets,
   *  and only opens the postMessage channel back to this console. */
  function injectPluginBridge(html, source) {
    const tag = `<script src="${source}"></script>`
    const text = String(html)
    if (/<\/head\s*>/i.test(text)) return text.replace(/<\/head\s*>/i, `${tag}</head>`)
    return `${tag}${text}`
  }

  /**
   * Serve one page asset. The URL token is the capability: the iframe has an
   * opaque origin and no session, so authorization is "this file was declared
   * by the plugin this boot minted the token for". Everything else is 404.
   */
  function servePluginAsset(req, res, pathname) {
    const match = PLUGIN_ASSET_RE.exec(pathname)
    if (match === null) { res.writeHead(404); res.end(); return }
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); res.end(); return }
    const token = match[1]
    let relative
    try { relative = decodeURIComponent(match[2]) } catch { res.writeHead(400); res.end(); return }
    if (relative === '' || relative.includes('..') || relative.includes('\\') || relative.includes('\0')) {
      res.writeHead(404); res.end(); return
    }
    const origin = (() => {
      try { return new URL(info().baseUrl).origin } catch { return `http://${req.headers.host}` }
    })()
    const headers = {
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'cross-origin-resource-policy': 'cross-origin',
      'access-control-allow-origin': '*',
      'content-security-policy': `default-src 'none'; script-src ${origin}; style-src 'unsafe-inline' ${origin}; img-src data: blob: ${origin}; font-src ${origin}; connect-src 'none'; frame-ancestors ${origin}; base-uri 'none'; form-action 'none'`,
    }
    if (relative === '__bridge.js') {
      const body = Buffer.from(pageBridgeSource())
      res.writeHead(200, { ...headers, 'content-type': 'text/javascript; charset=utf-8', 'content-length': body.length })
      res.end(req.method === 'HEAD' ? undefined : body)
      return
    }
    const asset = extensions?.pageAsset(token, relative)
    if (asset === undefined || asset === null) { res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }); res.end('not found'); return }
    let body = asset.bytes
    if (asset.type.startsWith('text/html')) {
      body = Buffer.from(injectPluginBridge(body.toString('utf8'), `/api/management/plugins/assets/${token}/__bridge.js`))
    }
    res.writeHead(200, { ...headers, 'content-type': asset.type, 'content-length': body.length })
    res.end(req.method === 'HEAD' ? undefined : body)
  }

  async function route(req, res, pathname) {

    const method = req.method ?? 'GET'
    const reply = (statusCode, payload, headers) => json(res, statusCode, payload, headers)
    if (method === 'POST' && pathname === `${PREFIX}/login/terminal`) {
      // 此入口发生在登录前，必须有浏览器的同源 Origin，拒绝跨站和无来源调用。
      if (req.headers.origin !== new URL(`http://${req.headers.host}`).origin ||
          req.headers['sec-fetch-site'] !== 'same-origin') {
        throw fail(403, msg(req, '请从本机登录页面点击获取令牌', 'Open the login page on this machine to get a token'))
      }
      const body = await readBody(req)
      if (Object.keys(body).length !== 0) throw fail(400, msg(req, '获取令牌不接受路径或命令参数', 'Getting a token does not accept path or command arguments'))
      if (terminalOpening || (terminalOpenedAt !== null && Date.now() - terminalOpenedAt < 30_000)) {
        throw fail(429, msg(req, '已请求打开终端，请检查弹出的窗口，30 秒后可重试', 'Terminal already requested; check the opened window and retry in 30 seconds'))
      }
      terminalOpening = true
      try {
        await loginTerminal(info().dataDir)
        terminalOpenedAt = Date.now()
        json(res, 200, { ok: true })
      } finally { terminalOpening = false }
      return
    }
    if (method === 'POST' && pathname === `${PREFIX}/session`) {
      const body = await readBody(req)
      const validBootstrap = bootstrap !== null && bootstrap.until > Date.now() && matches(body.bootstrapToken, bootstrap.token)
      const validManagementKey = matches(body.key, stores.settings.get().managementKey)
      if (!validBootstrap && !validManagementKey && !matches(body.key, stores.settings.get().forwardKey)) throw fail(401, msg(req, '登录链接已失效或登录令牌不正确', 'Login link expired or login token incorrect'))
      pruneSessions()
      // A desktop reopen replaces this browser's session. Do not accumulate
      // one live record per tray click until the 64-session fence is reached.
      if (validBootstrap) {
        const previous = cookie(req)
        sessions.delete(previous)
        privilegedSessions.delete(previous)
        forgetPermanentSession(previous)
      }
      if (sessions.size >= 64) throw fail(429, msg(req, '管理会话过多，请稍后重试', 'Too many management sessions; retry later'))
      // The bootstrap link is deliberately single-use (a test pins that: a
      // replayable one-time link is a replayable credential). What #557 asked
      // for is the *session* surviving normal use, which `touchSession` now
      // handles — a live console is renewed on every authenticated request
      // instead of dying at a fixed 8h mark.
      if (validBootstrap) bootstrap = null
      const id = crypto.randomBytes(32).toString('base64url')
      // The forward key is an inference credential, not an owner credential:
      // it may be handed to a client on another machine, so a session earned
      // with it stays on the ordinary 8h schedule. Only the management key —
      // the thing the owner pastes into their own console — earns the
      // permanent session the standalone product offers.
      const permanent = stores.settings.get().permanentSessions === true && validManagementKey
      sessions.set(id, permanent ? PERMANENT_SESSION : Date.now() + SESSION_MS)
      if (validBootstrap || validManagementKey) privilegedSessions.add(id)
      if (permanent) {
        permanentSessions.add(id)
        try {
          savePermanentSessions()
        } catch {
          // The session still works for this run; only the reboot is lost.
        }
      }
      json(res, 200, { ok: true, permanent }, {
        'set-cookie': `${cookieName}=${id}; Path=${PREFIX}; HttpOnly; SameSite=Strict${permanent ? '' : `; Max-Age=${SESSION_MS / 1000}`}`,
      })
      return
    }
    const privilegedManagementRoute =
      pathname === `${PREFIX}/desktop-update` || pathname.startsWith(`${PREFIX}/desktop-update/`)
      ||
      pathname === `${PREFIX}/workbench` || pathname.startsWith(`${PREFIX}/workbench/`)
      || pathname === `${PREFIX}/library` || pathname.startsWith(`${PREFIX}/library/`)
      || pathname === `${PREFIX}/providers` || pathname.startsWith(`${PREFIX}/providers/`)
      || pathname === `${PREFIX}/subscriptions` || pathname.startsWith(`${PREFIX}/subscriptions/`)
      || pathname === `${PREFIX}/routing` || pathname.startsWith(`${PREFIX}/routing/`)
      || pathname === `${PREFIX}/engine` || pathname.startsWith(`${PREFIX}/engine/`)
      || pathname === `${PREFIX}/extensions` || pathname.startsWith(`${PREFIX}/extensions/`)
      || pathname === `${PREFIX}/plugins` || pathname.startsWith(`${PREFIX}/plugins/`)
      || pathname === `${PREFIX}/native` || pathname.startsWith(`${PREFIX}/native/`)
      || pathname === `${PREFIX}/feedback` || pathname.startsWith(`${PREFIX}/feedback/`)
    // A sandboxed plugin page inside the workspace carries a per-run HMAC
    // capability in its own path; it has an opaque origin and cannot send this
    // console's session. The engine validates the capability and serves only
    // that plugin's files, exactly as it does for the plugin build. This has to
    // be decided before the session check for the same reason.
    const enginePluginAsset = ['GET', 'HEAD'].includes(req.method)
      && /^\/api\/management\/engine\/ui\/_magpie\/plugin\/[a-f0-9]{32}\/[^?]+$/.test(pathname)
    const pluginPageAsset = ['GET', 'HEAD'].includes(req.method) && pluginAssetPath(pathname)
    const nativePageAsset = ['GET', 'HEAD'].includes(req.method) && pathname.startsWith(`${PREFIX}/native/`) && isCandidatePageResource(pathname.slice(`${PREFIX}/native/`.length))
    if (!authenticated(req) && !enginePluginAsset && !pluginPageAsset && !nativePageAsset) throw fail(401, msg(req, '请先登录管理页面', 'Sign in to the management page first'))
    if (privilegedManagementRoute && !sessionAuthenticated(req) && !enginePluginAsset && !pluginPageAsset && !nativePageAsset) {
      throw fail(403, msg(req, '此管理操作需要已登录的本地管理会话', 'This management operation requires a signed-in local management session'))
    }
    if (pathname.startsWith(`${PREFIX}/native/`)) {
      return serveCandidateRpc(nativeCandidate, req, res, pathname.slice(`${PREFIX}/native/`.length))
    }
    // ── the plugin center (behind the same session fence) ────────────────────
    // `/plugins` is the current surface; `/extensions` stays as an alias so an
    // older console and the DSH-side marketplace keep working unchanged.
    const pluginBase = pathname === `${PREFIX}/plugins` || pathname.startsWith(`${PREFIX}/plugins/`)
      ? `${PREFIX}/plugins`
      : pathname === `${PREFIX}/extensions` || pathname.startsWith(`${PREFIX}/extensions/`)
        ? `${PREFIX}/extensions`
        : null
    if (pluginBase !== null) {
      // A composition that mounted no plugin runtime answers "unavailable",
      // never a TypeError.
      if (extensions === undefined) return reply(503, { error: 'the plugin platform is unavailable' })
      const suffix = pathname.slice(pluginBase.length)
      const readJsonBody = () => readBody(req)
      if (method === 'GET' && suffix === '') {
        // A first paint waits briefly for the boot warm-up and hears why a read
        // failed, rather than being told the index is unreadable when it is
        // simply still downloading.
        const status = await extensions.registryStatusSoon()
        const marketItemIds = [...new Set([
          ...(status.registry?.plugins ?? []).map(entry => entry.id),
          ...extensions.listInstalled().map(entry => entry.id),
        ])]
        const marketStatsChunks = marketStatsClient === undefined ? [] : await Promise.all(
          Array.from({ length: Math.ceil(marketItemIds.length / 100) }, (_, index) =>
            marketStatsClient.stats(marketItemIds.slice(index * 100, index * 100 + 100))),
        )
        const marketStatsItems = marketStatsChunks.flatMap((chunk, index) => chunk.items ?? marketItemIds.slice(index * 100, index * 100 + 100).map(itemId => ({
          itemId, known: false, reason: chunk.reason ?? 'unavailable', sampledAt: chunk.sampledAt ?? null,
          likeCount: null, downloads: null, weekDownloads: null, weekUses: null, liked: null,
          recommendedAt: null, updatedAt: null, externalMagpieUsers: null,
        })))
        return reply(200, {
          installed: extensions.listInstalled(),
          registry: status.registry,
          registryError: status.error,
          marketStats: {
            items: marketStatsItems,
            freshness: marketStatsChunks.length > 0 && marketStatsChunks.every(chunk => chunk.freshness === 'fresh') ? 'fresh'
              : marketStatsChunks.some(chunk => chunk.freshness === 'stale') ? 'stale' : 'unknown',
            sampledAt: marketStatsChunks.map(chunk => chunk.sampledAt).filter(Boolean).sort().at(-1) ?? null,
          },
          pages: extensions.pages(),
          audit: extensions.auditTail(100),
          updates: extensions.updatesAvailable(),
          registryMeta: extensions.registryMeta(),
          settings: {
            developerPlugins: stores.settings.get().developerPlugins === true,
            autoUpdateExtensions: stores.settings.get().autoUpdateExtensions === true,
          },
        })
      }
      if (method === 'GET' && suffix === '/pages') return reply(200, { pages: extensions.pages() })
      if (method === 'GET' && suffix === '/audit') return reply(200, { entries: extensions.auditTail(100) })
      if (method === 'GET' && suffix === '/history') {
        try {
          const id = new URL(req.url ?? '/', 'http://localhost').searchParams.get('id') ?? ''
          return reply(200, { id, versions: extensions.installedHistory(id) })
        } catch (error) { return reply(400, { error: String(error?.message ?? error) }) }
      }
      if (method === 'POST' && (suffix === '/market-stats/like' || suffix === '/market-stats/unlike')) {
        try {
          const body = await readJsonBody()
          const itemId = String(body?.id ?? '')
          const idempotencyKey = String(body?.idempotencyKey ?? '')
          const result = suffix.endsWith('/like')
            ? await marketStatsClient?.like(itemId, idempotencyKey)
            : await marketStatsClient?.unlike(itemId, idempotencyKey)
          return reply(200, result ?? { known: false, reason: 'endpoint-unavailable', itemId, likeCount: null, liked: null })
        } catch (error) {
          return reply(error.statusCode ?? 400, { error: String(error?.message ?? error) })
        }
      }
      if (method === 'POST' && suffix === '/market-stats/download') {
        try {
          const body = await readJsonBody()
          const itemId = String(body?.id ?? '')
          const idempotencyKey = String(body?.idempotencyKey ?? '')
          const result = await marketStatsClient?.signal(itemId, 'download', idempotencyKey)
          return reply(200, result ?? { known: false, reason: 'endpoint-unavailable', itemId, downloads: null })
        } catch (error) {
          return reply(error.statusCode ?? 400, { error: String(error?.message ?? error) })
        }
      }
      if (method === 'GET' && suffix === '/cover') {
        const id = new URL(req.url ?? '/', 'http://localhost').searchParams.get('id') ?? ''
        const image = await extensions.coverImage(id)
        if (image === null) return reply(404, { error: 'cover not found' })
        res.writeHead(200, { ...SECURITY_HEADERS, 'content-type': image.contentType, 'content-length': image.bytes.length })
        res.end(image.bytes)
        return
      }
      if (method === 'POST' && suffix === '/registry/refresh') {
        try {
          await extensions.refreshRegistry({ force: true })
          return reply(200, { ok: true, installed: extensions.listInstalled(), registry: extensions.registryView() })
        } catch (error) {
          return reply(502, { error: String(error?.message ?? error), installed: extensions.listInstalled() })
        }
      }
      if (method === 'POST' && suffix === '/install') {
        try {
          const body = await readJsonBody()
          const id = String(body?.id ?? '')
          const record = await extensions.install(id, { version: typeof body?.version === 'string' ? body.version : undefined })
          if (typeof marketStatsClient?.signal === 'function') {
            void marketStatsClient.signal(id, 'download', `install-${crypto.randomUUID()}`)
              .catch(error => { /* metrics stay outside the package install transaction */ })
          }
          return reply(200, { ok: true, record, installed: extensions.listInstalled(), pages: extensions.pages() })
        } catch (error) {
          return reply(400, { error: String(error?.message ?? error) })
        }
      }
      if (method === 'POST' && suffix === '/pin') {
        try {
          const body = await readJsonBody()
          const record = extensions.setPinnedVersion(String(body?.id ?? ''), body?.version === null ? null : String(body?.version ?? ''))
          return reply(200, { ok: true, record, installed: extensions.listInstalled(), registry: extensions.registryView() })
        } catch (error) { return reply(400, { error: String(error?.message ?? error) }) }
      }
      if (method === 'POST' && suffix === '/rollback') {
        try {
          const body = await readJsonBody()
          const record = await extensions.rollback(String(body?.id ?? ''), String(body?.version ?? ''))
          return reply(200, { ok: true, record, installed: extensions.listInstalled(), pages: extensions.pages() })
        } catch (error) { return reply(400, { error: String(error?.message ?? error) }) }
      }
      if (method === 'POST' && suffix === '/install-local') {
        try {
          if (stores.settings.get().developerPlugins !== true) throw fail(403, '请先在插件中心开启开发者模式')
          const body = await readJsonBody()
          const record = await extensions.installLocal({
            path: String(body?.path ?? ''),
            acknowledgeUnsigned: body?.acknowledgeUnsigned === true,
          })
          return reply(200, { ok: true, record, installed: extensions.listInstalled(), pages: extensions.pages() })
        } catch (error) {
          return reply(error.statusCode ?? 400, { error: String(error?.message ?? error) })
        }
      }
      if (method === 'POST' && suffix === '/uninstall') {
        try {
          const body = await readJsonBody()
          await extensions.uninstall(String(body?.id ?? ''))
          return reply(200, { ok: true, installed: extensions.listInstalled(), pages: extensions.pages() })
        } catch (error) {
          return reply(400, { error: String(error?.message ?? error) })
        }
      }
      if (method === 'POST' && suffix === '/toggle') {
        try {
          const body = await readJsonBody()
          const record = await extensions.setEnabled(String(body?.id ?? ''), body?.enabled === true)
          return reply(200, { ok: true, record, installed: extensions.listInstalled(), pages: extensions.pages() })
        } catch (error) {
          return reply(400, { error: String(error?.message ?? error) })
        }
      }
      if (method === 'POST' && suffix === '/config') {
        try {
          const body = await readJsonBody()
          const record = await extensions.saveConfig(String(body?.id ?? ''), body?.values ?? {})
          // `installed` rides along so a saved config field is reflected by the
          // card that rendered it.
          return reply(200, { ok: true, record, installed: extensions.listInstalled() })
        } catch (error) {
          return reply(400, { error: String(error?.message ?? error) })
        }
      }
      if (method === 'POST' && suffix === '/secret') {
        try {
          const body = await readJsonBody()
          const record = await extensions.saveSecret(String(body?.id ?? ''), String(body?.key ?? ''), body?.value)
          return reply(200, { ok: true, record, installed: extensions.listInstalled() })
        } catch (error) {
          return reply(400, { error: String(error?.message ?? error) })
        }
      }
      if (method === 'POST' && suffix === '/self-test') {
        try {
          const body = await readJsonBody()
          return reply(200, await extensions.runSelfTest(String(body?.id ?? '')))
        } catch (error) {
          return reply(400, { error: String(error?.message ?? error) })
        }
      }
      if (method === 'POST' && suffix === '/page-rpc') {
        try {
          const body = await readBody(req, 96 * 1024)
          const result = await extensions.pageRpc(
            String(body?.pluginId ?? ''), String(body?.pageId ?? ''), String(body?.method ?? ''), body?.params ?? {},
          )
          return reply(200, { ok: true, result })
        } catch (error) {
          return reply(400, { error: String(error?.message ?? error) })
        }
      }
      return reply(404, { error: '插件接口不存在' })
    }

    if (method === 'POST' && pathname === `${PREFIX}/logout`) {
      await readBody(req)
      sessions.delete(cookie(req))
      privilegedSessions.delete(cookie(req))
      // Signing out has to reach the file too, otherwise a permanent session
      // would come back after the next restart.
      forgetPermanentSession(cookie(req))
      json(res, 200, { ok: true }, { 'set-cookie': clearCookie() })
    } else if (pathname === `${PREFIX}/desktop-update` && method === 'GET') {
      json(res, 200, desktopUpdate.status())
    } else if (pathname === `${PREFIX}/desktop-update/check` && method === 'POST') {
      await readBody(req)
      json(res, 200, desktopUpdate.check())
    } else if (pathname === `${PREFIX}/desktop-update/download` && method === 'POST') {
      await readBody(req)
      json(res, 200, desktopUpdate.download())
    } else if (method === 'GET' && pathname === `${PREFIX}/summary`) {
      json(res, 200, summary())
    } else if (method === 'GET' && pathname === `${PREFIX}/stats`) {
      json(res, 200, buildStats(stores.stats.get(), runtime.catalog))
    } else if (pathname === `${PREFIX}/engine/optional` && method === 'GET') {
      if (!optionalWorkbench) throw fail(503, 'MAGPIE_OPTIONAL_NOT_AVAILABLE')
      json(res, 200, await optionalWorkbench.snapshot())
    } else if (pathname.startsWith(`${PREFIX}/engine/optional/`) && method === 'POST') {
      if (!optionalWorkbench) throw fail(503, 'MAGPIE_OPTIONAL_NOT_AVAILABLE')
      const body = await readBody(req)
      const controller = new AbortController(), abort = () => controller.abort()
      req.once('aborted', abort); res.once('close', abort)
      try { json(res, 200, await optionalWorkbench.dispatch(pathname.slice(`${PREFIX}/engine/optional/`.length), body, { signal: controller.signal })) }
      finally { req.removeListener('aborted', abort); res.removeListener('close', abort) }
    } else if (method === 'GET' && pathname === `${PREFIX}/engine/status`) {
      json(res, 200, magpieEngine?.status() ?? { state: 'unavailable', available: false })
    } else if (method === 'POST' && pathname === `${PREFIX}/engine/start`) {
      await readBody(req)
      if (optionalWorkbench) { json(res, 200, (await optionalWorkbench.dispatch('enable')).status); return }
      if (!magpieEngine) throw fail(503, msg(req, '模型工作台不可用', 'The model workspace is unavailable'))
      await magpieEngine.start()
      await magpieModels?.refresh()
      onEngineStarted?.()
      json(res, 200, magpieEngine.status())
    } else if (method === 'POST' && pathname === `${PREFIX}/engine/refresh`) {
      await readBody(req)
      if (optionalWorkbench) { json(res, 200, await optionalWorkbench.snapshot()); return }
      if (!magpieEngine) throw fail(503, msg(req, '模型工作台不可用', 'The model workspace is unavailable'))
      await magpieModels?.refresh()
      json(res, 200, { ok: true })
    } else if (pathname === `${PREFIX}/engine/ui` || pathname.startsWith(`${PREFIX}/engine/ui/`)) {
      if (!magpieEngine) throw fail(503, msg(req, '模型工作台不可用', 'The model workspace is unavailable'))
      if (!optionalWorkbench && magpieEngine.status().state !== 'ready') throw fail(503, msg(req, '模型工作台尚未启动', 'The model workspace has not started yet'))
      if (pathname === `${PREFIX}/engine/ui` && !req.url.endsWith('/')) {
        res.writeHead(302, { location: `${PREFIX}/engine/ui/` })
        return res.end()
      }
      // The embedded page is same-origin HTML that the engine rewrites for this
      // mount; a POST from it is how the workspace reports a change, and the
      // published catalog has to follow.
      res.once('finish', () => {
        if (!optionalWorkbench && req.method === 'POST') void magpieModels?.refresh().catch(() => {})
      })
      const upstream = req.url.slice(PREFIX.length + '/engine/ui'.length) || '/'
      // The engine derives its visible mount from the plugin build's own path
      // (`/api/our-free-model/engine/ui/`). This console mounts the same UI at a
      // different prefix, so both the mount it should treat as its own and the
      // prefix it should emit are passed explicitly instead of guessed.
      const mount = `${PREFIX}/engine/ui/`
      if (optionalWorkbench) await optionalWorkbench.withConnection(connection => magpieEngine.proxy(req, res, upstream, { prefix: mount, mount, connection }))
      else await magpieEngine.proxy(req, res, upstream, { prefix: mount, mount })
      return
    } else if (pathname === `${PREFIX}/workbench` && method === 'GET' && workbench) {
      json(res, 200, { clients: workbench.clients(), accounts: subscriptions?.list() ?? [] })
    } else if (pathname.startsWith(`${PREFIX}/workbench/clients/`) && method === 'POST' && workbench) {
      const body = await readBody(req)
      const action = pathname.slice(`${PREFIX}/workbench/clients/`.length)
      if (action === 'save') json(res, 200, workbench.save(body))
      else if (action === 'launch') json(res, 200, await workbench.launch(body))
      else if (action === 'stop') json(res, 200, await workbench.stop(body))
      else throw fail(404, msg(req, '客户端操作不存在', 'Client operation not found'))
    } else if (pathname === `${PREFIX}/library` && method === 'GET' && library) {
      json(res, 200, library.list())
    } else if (pathname === `${PREFIX}/routing` && method === 'GET' && routingManagement) {
      json(res, 200, routingManagement.list())
    } else if (pathname.startsWith(`${PREFIX}/routing/`) && method === 'POST' && routingManagement) {
      const action = pathname.slice(`${PREFIX}/routing/`.length)
      if (!['save', 'remove', 'preview'].includes(action)) throw fail(404, msg(req, '路由组操作不存在', 'Routing group operation not found'))
      json(res, 200, routingManagement[action](await readBody(req, 128 * 1024)))
    } else if (pathname.startsWith(`${PREFIX}/library/`) && method === 'POST' && library) {
      const action = pathname.slice(`${PREFIX}/library/`.length)
      const actions = {
        'profiles/save': 'saveProfile', 'profiles/apply': 'applyProfile', 'profiles/remove': 'removeProfile',
        'resources/save': 'saveResource', 'resources/remove': 'removeResource',
      }
      const body = await readBody(req, 1024 * 1024 + 8192)
      if (!Object.hasOwn(actions, action)) throw fail(404, msg(req, '资源操作不存在', 'Library operation not found'))
      json(res, 200, library[actions[action]](body))
    } else if (pathname === `${PREFIX}/providers` && method === 'GET' && providerManagement) {
      json(res, 200, providerManagement.list())
    } else if (pathname.startsWith(`${PREFIX}/providers/`) && method === 'POST' && providerManagement) {
      const action = pathname.slice(`${PREFIX}/providers/`.length)
      const body = await readBody(req, 128 * 1024)
      if (!['save', 'remove', 'test', 'discover'].includes(action)) throw fail(404, msg(req, '供应商操作不存在', 'Provider operation not found'))
      const controller = new AbortController()
      const abort = () => controller.abort()
      res.once('close', abort)
      try { json(res, 200, await providerManagement[action](body, controller.signal)) }
      finally { res.removeListener('close', abort) }
    } else if (pathname === `${PREFIX}/subscriptions` && method === 'GET' && subscriptions) {
      json(res, 200, { accounts: subscriptions.list() })
    } else if (pathname === `${PREFIX}/subscriptions/discover` && method === 'GET' && subscriptions) {
      const discovered = await subscriptions.discover()
      json(res, 200, { candidates: [
        { provider: 'codex', label: 'Codex / ChatGPT' },
        { provider: 'claude', label: 'Claude Code' },
        { provider: 'gemini', label: 'Gemini CLI' },
      ].map(row => ({ ...row, available: discovered.some(candidate => candidate.provider === row.provider) })) })
    } else if (pathname.startsWith(`${PREFIX}/subscriptions/`) && method === 'POST' && subscriptions) {
      const action = pathname.slice(`${PREFIX}/subscriptions/`.length)
      const body = await readBody(req, 1024 * 1024)
      if (action === 'import') await subscriptions.import(body)
      else if (action === 'import-local') await subscriptions.importLocal(body)
      else if (action === 'enabled') await subscriptions.setEnabled(body)
      else if (action === 'remove') await subscriptions.remove(body)
      else if (action === 'quota') {
        const controller = new AbortController()
        const abort = () => controller.abort()
        res.once('close', abort)
        try { await subscriptions.refreshQuota({ ...body, signal: controller.signal }) }
        finally { res.removeListener('close', abort) }
      } else throw fail(404, msg(req, '订阅操作不存在', 'Subscription operation not found'))
      runtime.syncAggregateCatalog()
      json(res, 200, { accounts: subscriptions.list() })
    } else if (method === 'GET' && pathname === `${PREFIX}/feedback`) {
      json(res, 200, feedback.status())
    } else if (method === 'POST' && pathname.startsWith(`${PREFIX}/feedback/`)) {
      const action = pathname.slice(`${PREFIX}/feedback/`.length)
      const body = await readBody(req, 32 * 1024)
      if (action === 'start') json(res, 200, await feedback.start())
      else if (action === 'poll') json(res, 200, await feedback.poll(body))
      else if (action === 'signout') json(res, 200, feedback.signOut())
      else if (action === 'submit') json(res, 200, await feedback.submit(body))
      else throw fail(404, '反馈操作不存在')
    } else if (method === 'POST' && pathname === `${PREFIX}/channels/rpc` && channels) {
      // 渠道备份导入包含多账号凭据，仍限制总大小，但不能套设置表单的 16KB。
      const body = await readBody(req, 8 * 1024 * 1024)
      if (body.method === 'gateway.getEnabled' || body.method === 'gateway.setEnabled') {
        if (body.method === 'gateway.setEnabled') {
          if (typeof body.payload?.enabled !== 'boolean') throw fail(400, msg(req, 'enabled 必须是布尔值', 'enabled must be a boolean'))
          persist({ enabled: body.payload.enabled })
          await onSettingsChanged()
        }
        const base = new URL(info().baseUrl)
        json(res, 200, { ok: true, value: {
          enabled: stores.settings.get().enabled !== false, running: stores.settings.get().enabled !== false,
          blockedByEnv: false, address: { host: base.hostname, port: Number(base.port) },
          apiKey: { value: stores.settings.get().forwardKey, path: `${info().dataDir}/settings.json`, fromEnv: false },
          models: runtime.publicModelRows(), modelsSource: 'catalog',
        } })
      } else {
        const controller = new AbortController()
        const abort = () => controller.abort()
        res.once('close', abort)
        try { json(res, 200, await channels.rpc(body, controller.signal)) }
        finally { res.removeListener('close', abort) }
      }
    } else if (eac && pathname.startsWith(`${PREFIX}/eac/`)) {
      const params = new URL(req.url, 'http://localhost').searchParams
      const route = pathname.slice(PREFIX.length)
      let result
      if (method === 'GET' && route === '/eac/status') result = await eac.status()
      else if (method === 'GET' && route === '/eac/login/poll') result = await eac.poll(params.get('link') ?? '')
      else if (method === 'GET' && route === '/eac/pool') result = await eac.pool()
      else if (method === 'POST') {
        await readBody(req)
        if (route === '/eac/login/start') result = await eac.start()
        else if (route === '/eac/login/cancel') result = eac.cancel(params.get('link') ?? '')
        else if (route === '/eac/logout') result = await eac.logout()
      }
      if (result === undefined) throw fail(404, msg(req, 'EAC 接口不存在', 'EAC endpoint not found'))
      if (result.error) throw fail(502, result.error)
      if (result.ok === false) throw fail(500, msg(req, '无法移除本地授权', 'Unable to remove local authorization'))
      json(res, 200, result)
    } else if (method === 'GET' && pathname === `${PREFIX}/disclaimer`) {
      json(res, 200, { ...DISCLAIMER, acknowledged: disclaimerAcknowledged(stores.settings.get()) })
    } else if (method === 'POST' && pathname === `${PREFIX}/disclaimer/ack`) {
      persist({ disclaimerAck: DISCLAIMER_VERSION })
      json(res, 200, { ok: true, acknowledged: true })
    } else if (method === 'POST' && pathname === `${PREFIX}/settings`) {
      const patch = validateSettings(await readBody(req), langOf(req))
      const wasPermanent = stores.settings.get().permanentSessions === true
      persist(patch)
      // Turning the switch off must actually revoke the credentials it created.
      if (wasPermanent && patch.permanentSessions === false) {
        const id = cookie(req)
        revokePermanentSessions(id)
        // The current session survives, but as an ordinary 8-hour one.
        if (sessions.get(id) === PERMANENT_SESSION) sessions.set(id, Date.now() + SESSION_MS)
      }
      await onSettingsChanged()
      json(res, 200, { settings: managementSettings(stores.settings.get()), lan: info().lan })
    } else if (method === 'POST' && pathname === `${PREFIX}/lane/echo`) {
      // Test one exit: dial a third-party echo service, never the free gateway,
      // so a test never spends quota. `proxy` names the exit to test; omitting it
      // tests whichever exit the lane would pick right now.
      const body = await readBody(req)
      try {
        json(res, 200, { ok: true, ...await laneProxyEcho({ proxy: typeof body?.proxy === 'string' ? body.proxy : undefined }) })
      } catch (error) {
        throw fail(502, String(error?.message ?? error).slice(0, 200))
      }
    } else if (method === 'POST' && pathname === `${PREFIX}/lane/clear`) {
      // Lift the cooldown on every exit. The lane-level quota breaker lives in the
      // plugin's availability store, not here; this route is about exits.
      json(res, 200, { ok: true, exits: clearLaneExits(), laneExits: freeLaneExitSnapshot() })
    } else if (method === 'GET' && pathname === `${PREFIX}/lan/key`) {
      json(res, 200, { key: stores.settings.get().standaloneLanKey ?? '' })
    } else if (method === 'POST' && pathname === `${PREFIX}/lan/key/rotate`) {
      const body = await readBody(req)
      if (body.confirm !== true || Object.keys(body).length !== 1) throw fail(400, 'LAN key rotation requires only confirm: true')
      persist({ standaloneLanKey: generateKey() })
      json(res, 200, { key: stores.settings.get().standaloneLanKey })
    } else if (method === 'GET' && pathname === `${PREFIX}/key`) {
      json(res, 200, { key: stores.settings.get().forwardKey })
    } else if (method === 'POST' && pathname === `${PREFIX}/key/rotate`) {
      const body = await readBody(req)
      if (body.confirm !== true) throw fail(400, msg(req, '请确认轮换 API Key', 'Confirm API key rotation'))
      const id = cookie(req)
      persist({ forwardKey: generateKey() })
      // 仅当前管理会话保留；旧密钥与其他会话立即失效。
      const until = sessions.get(id)
      const privileged = privilegedSessions.has(id)
      const keepPermanent = permanentSessions.has(id)
      sessions.clear()
      privilegedSessions.clear()
      // A permanent session that is dropped here must not come back from disk;
      // the one that survives is written back after the clear.
      permanentSessions.clear()
      if (keepPermanent) permanentSessions.add(id)
      try { savePermanentSessions() } catch { /* the in-memory set still holds */ }
      if (until) sessions.set(id, until)
      if (until && privileged) privilegedSessions.add(id)
      bootstrap = null
      json(res, 200, { key: stores.settings.get().forwardKey })
    } else if (method === 'POST' && pathname === `${PREFIX}/models/refresh`) {
      const body = await readBody(req)
      if (body.probe !== undefined && typeof body.probe !== 'boolean') throw fail(400, msg(req, 'probe 必须是布尔值', 'probe must be a boolean'))
      const { sources } = await runtime.refreshCatalog({ probe: body.probe === true, force: body.probe === true, report: true })
      json(res, 200, { ...summary(), sources })
    } else if (method === 'POST' && pathname === `${PREFIX}/models/test`) {
      const body = await readBody(req)
      if (stores.settings.get().enabled === false) throw fail(503, msg(req, '推理服务已暂停，请先在服务设置中启用', 'Inference service paused; enable it in settings first'))
      if (typeof body.model !== 'string' || body.model.length > 300) throw fail(400, msg(req, '请选择有效模型', 'Select a valid model'))
      const controller = new AbortController()
      const abort = () => controller.abort()
      res.once('close', abort)
      try {
        const result = await runtime.testModel(body.model, undefined, { signal: controller.signal })
        if (!controller.signal.aborted) json(res, 200, result)
      } catch (error) {
        if (!controller.signal.aborted) throw fail(error.status === 404 ? 404 : error.code === 'TIMEOUT' ? 504 : 502, String(error.message ?? msg(req, '模型测试失败', 'Model test failed')))
      } finally {
        res.removeListener('close', abort)
      }
    } else throw fail(404, msg(req, '管理接口不存在', 'Management endpoint not found'))
  }

  return {
    setPort(port) { cookieName = `ofm_management_${port}` },
    get bootstrapFragment() { return bootstrap === null ? '' : `#login=${bootstrap.token}` },
    // In-process capability for the desktop parent's private stdin channel.
    // Never route this operation over HTTP: it replaces only the one-time
    // login link, without extending or persisting any management session.
    mintBootstrap() {
      if (closed) throw new Error('Management service is closed')
      bootstrap = { token: crypto.randomBytes(32).toString('base64url'), until: Date.now() + BOOTSTRAP_MS }
      return `#login=${bootstrap.token}`
    },
    async handleRequest(req, res) {
      const pathname = new URL(req.url ?? '/', 'http://localhost').pathname
      const asset = assets.get(pathname)
      const isApi = pathname === PREFIX || pathname.startsWith(`${PREFIX}/`)
      const pageAsset = ['GET', 'HEAD'].includes(req.method) && pluginAssetPath(pathname)
      const enginePluginAsset = ['GET', 'HEAD'].includes(req.method) && /^\/api\/management\/engine\/ui\/_magpie\/plugin\/[a-f0-9]{32}\/[^?]+$/.test(pathname)
      const nativePageAsset = ['GET', 'HEAD'].includes(req.method) && pathname.startsWith(`${PREFIX}/native/`) && isCandidatePageResource(pathname.slice(`${PREFIX}/native/`.length))
      if (!asset && !isApi) return false
      // 不接受插件专用 dsh-app Referer；独立管理只允许本页面的 HTTP 来源。
      const referer = req.headers.referer
      const origin = req.headers.origin
      const malformedSource = [referer, origin].some(value => value !== undefined && (
        typeof value !== 'string' || !value.startsWith('http://')
      ))
      if (closed || !cookieName) json(res, 503, { error: msg(req, '服务正在停止或启动', 'Service is stopping or starting') })
      // A page asset is a capability URL: the sandboxed iframe has an opaque
      // origin and sends no session. It must be decided before both the
      // same-site source fence and the session check.
      else if (pageAsset) servePluginAsset(req, res, pathname)
      else if (nativePageAsset) await serveCandidateRpc(nativeCandidate, req, res, pathname.slice(`${PREFIX}/native/`.length))
      else if (enginePluginAsset) {
        try { await route(req, res, pathname) } catch (error) {
          if (!res.destroyed && !res.headersSent) { const failure = workbenchHttpFailure(error); json(res, failure.status, { error: failure.error }) }
        }
      }
      else if (malformedSource || structuralRejection(req) !== undefined) json(res, 403, { error: msg(req, '管理接口仅允许本机同源访问', 'Management API allows only same-origin local access') })
      else if (asset) {
        if (req.method !== 'GET' && req.method !== 'HEAD') json(res, 405, { error: msg(req, '资源仅支持 GET 或 HEAD', 'Resource supports only GET or HEAD') })
        else {
          res.writeHead(200, { ...SECURITY_HEADERS, 'content-type': asset.type })
          res.end(req.method === 'HEAD' ? undefined : asset.body)
        }
      } else {
        try { await route(req, res, pathname) } catch (error) {
          if (pathname === `${PREFIX}/engine/optional` || pathname.startsWith(`${PREFIX}/engine/optional/`) || optionalWorkbench && pathname.startsWith(`${PREFIX}/engine/ui`)) {
            if (!res.destroyed && !res.headersSent) { const failure = workbenchHttpFailure(error); json(res, failure.status, { error: failure.error }) }
            return true
          }
          if (!res.destroyed && !res.headersSent) json(res, error.statusCode ?? 500, {
            error: error.statusCode ? (langOf(req) === 'en' ? error.en ?? error.message : error.message) : msg(req, '管理操作失败，请查看服务日志', 'Management operation failed; check service logs'),
          })
        }
      }
      return true
    },
    dispose() { desktopUpdate.close(); closed = true; bootstrap = null; sessions.clear(); privilegedSessions.clear(); return workbench?.dispose() },
  }
}
