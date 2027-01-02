import { modelFeatures } from '../../src/model-metadata.js'
import { modelAvailability } from '../../src/model-test.js'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { usageWithHealth, observeQuota, accountsWithHealth, visibleAccounts } from './account-health.mjs'
import { routableModelIds } from '../../src/core/completion.js'
import { generateKey } from '../../src/forward.js'
import { resolveTls } from '../../src/tls.js'
import { c10Failure, c10Fault, c10UpstreamFault, serveC10Audio, withRequestSignal } from '../../src/forward.js'
import { C10_CLOUD_VISION, c10VisionFor } from '../../src/adapter.js'
import { createLocalModels } from '../../src/local-models.js'
import { EAC_PAUSED, pausedProvider, pausedSelection, eacUnavailable } from '../../src/eac-compat.js'
import { listedComboMembers } from '../../src/combos.js'
import { postAggregateStreamed, freshEacAuthorization, visibleModelRows } from '../../src/aggregate.js'
import { eacModelPreview } from '../../src/providers/index.js'
import { structuralRejection } from '../../src/trust.js'
import { workbenchHttpFailure, serveCandidateRpc, isCandidatePageResource } from '../../src/plugin-platform/dist/host.mjs'
import { openLoginTerminal } from './login-terminal.mjs'
import {
  publicModelVisibility, validateModelVisibility, isModelHiddenByGroup, isModelHiddenByLane,
  isModelHiddenByAllowlist, hiddenIdsFor, visibleIdsFor, visibilityLaneOf,
  updatePromptView, updatePromptPatch,
} from '../../src/store.js'
import { freeLaneExitSnapshot, clearLaneExits, laneProxyEcho, egressOutlet, outletLabel, normalizeSubscriptionInterval } from '../../src/egress.js'
import { createWorkbench } from './workbench.mjs'
import { createAgentSessionGraph } from './agent-sessions.mjs'
import { createProviderLifetimes, createProviderManagement } from './providers.mjs'
import { createWorkbenchLibrary, resolveWorkbenchDataDir } from './library.mjs'
import { createRoutingManagement } from './routing.mjs'
import { createDesktopUpdater, normalizeDesktopUpdateSource, DESKTOP_UPDATE_SOURCES } from './desktop-update.mjs'
import { createQuotaCenter } from '../../src/quota-center.mjs'
import { createUsageReadModel } from '../../src/plugin-platform/usage-read-model.mjs'
import { createGatewayKey, listGatewayKeys, revokeGatewayKey } from '../../src/gateway-keys.js'
import { normalizeChannelPreferences } from '../../src/channel-preferences.js'
import { createFeedback } from './feedback.mjs'
import { DISCLAIMER, DISCLAIMER_VERSION, disclaimerAcknowledged } from '../../src/disclaimer.js'
import { pageBridgeSource } from '../../src/plugins.js'
import { nativeMarketStatus, nativeMarketRow, isNativeMarketInstallation, installNativeMarketRow, uninstallNativeMarketRow, setNativeMarketEnabled } from '../../src/native-market.js'
import { eacLoginFailure } from '../../src/eac-login.js'
import { eacNetworkDiagnostics, validateEacEgress } from '../../src/eac.js'
import { saverConfig, emptySavings, savingsPercent, describeSavingsTotal } from '../../src/token-saver/index.js'
import { CAVEMAN_LEVELS, PONYTAIL_LEVELS } from '../../src/token-saver/prompts.js'
import { OPTIMIZATIONS } from '../../src/local-optimize.js'
import { probeHeadroom } from '../../src/token-saver/headroom.js'
import { createLeaderboardApi } from '../../src/leaderboard/api.mjs'

const PREFIX = '/api/management'
const BOOTSTRAP_MS = 10 * 60_000
const SESSION_MS = 8 * 60 * 60_000
const MAX_BODY_BYTES = 16 * 1024
const STUDIO_BODY_BYTES = 8 * 1024 * 1024
const MEDIA_ROUTE = /^\/api\/management\/(local-models|multimodal)(?:\/|$)/
const OPTIMIZATION_KINDS = OPTIMIZATIONS

function publicTokenSaver(section) {
  const config = saverConfig({ tokenSaver: section })
  return {
    enabled: config.enabled,
    rtk: config.rtk,
    prompts: { caveman: config.caveman, ponytail: config.ponytail },
    cavemanLevels: CAVEMAN_LEVELS,
    ponytailLevels: PONYTAIL_LEVELS,
    headroom: config.headroom,
  }
}

function publicLocalOptimize(section) {
  const config = section ?? {}
  const out = { enabled: config.enabled !== false }
  for (const kind of OPTIMIZATION_KINDS) out[kind] = config[kind] !== false
  return out
}

function normalHeadroomUrl(value, { maxLength = null } = {}) {
  const raw = String(value ?? '').trim()
  if (raw === '') return ''
  // Validate the address the user actually typed. Slicing first could accept a
  // longer URL and persist a different (truncated) endpoint than the one the
  // connection test dialled.
  if (maxLength !== null && raw.length > maxLength) throw fail(400, `the Headroom URL must be at most ${maxLength} characters`)
  let parsed
  try { parsed = new URL(raw) } catch { throw fail(400, 'the Headroom URL must be an http(s) address') }
  if (!['http:', 'https:'].includes(parsed.protocol) || !parsed.hostname || parsed.username || parsed['pass' + 'word']) {
    throw fail(400, 'the Headroom URL must be an http(s) address without embedded credentials')
  }
  return raw
}

function validateTokenSaverPatch(patch, current) {
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) {
    throw fail(400, 'the request body must be a JSON object')
  }
  const prompts = { ...(current?.prompts ?? {}) }
  if (patch.prompts !== null && typeof patch.prompts === 'object') {
    if (patch.prompts.caveman !== undefined) {
      const level = String(patch.prompts.caveman)
      if (!CAVEMAN_LEVELS.includes(level)) throw fail(400, `caveman level must be one of ${CAVEMAN_LEVELS.join(', ')}`)
      prompts.caveman = level
    }
    if (patch.prompts.ponytail !== undefined) {
      const level = String(patch.prompts.ponytail)
      if (!PONYTAIL_LEVELS.includes(level)) throw fail(400, `ponytail level must be one of ${PONYTAIL_LEVELS.join(', ')}`)
      prompts.ponytail = level
    }
  }
  let headroom
  if (patch.headroom !== null && typeof patch.headroom === 'object') {
    const previous = saverConfig({ tokenSaver: current }).headroom
    headroom = { ...previous }
    if (patch.headroom.enabled !== undefined) headroom.enabled = patch.headroom.enabled === true
    if (patch.headroom.compressUserMessages !== undefined) headroom.compressUserMessages = patch.headroom.compressUserMessages === true
    if (patch.headroom.url !== undefined) {
      headroom.url = normalHeadroomUrl(patch.headroom.url, { maxLength: 512 })
    }
    if (patch.headroom.timeoutMs !== undefined) {
      const timeout = Number(patch.headroom.timeoutMs)
      if (!Number.isFinite(timeout) || timeout <= 0 || timeout > 60000) {
        throw fail(400, 'the Headroom timeout must be between 1 and 60000 ms')
      }
      headroom.timeoutMs = Math.trunc(timeout)
    }
  }
  return {
    ...current,
    prompts,
    ...headroom === undefined ? {} : { headroom },
    ...patch.enabled === undefined ? {} : { enabled: patch.enabled === true },
    ...patch.rtk === undefined ? {} : { rtk: patch.rtk === true },
  }
}

function validateLocalOptimizePatch(patch, current) {
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) {
    throw fail(400, 'the request body must be a JSON object')
  }
  const next = { ...(current ?? {}) }
  if (patch.enabled !== undefined) next.enabled = patch.enabled === true
  for (const kind of OPTIMIZATION_KINDS) if (patch[kind] !== undefined) next[kind] = patch[kind] === true
  return next
}

async function readMediaBody(req, limit) {
  if (String(req.headers['content-type'] ?? '').split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
    throw c10Fault('unsupported_media_type')
  }
  let size = 0
  const chunks = []
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length
    if (size > limit) {
      req.resume()
      throw c10Fault('request_too_large')
    }
    chunks.push(chunk)
  }
  let body
  try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { throw c10Fault('invalid_request') }
  return requireMediaFields(body)
}

function requireMediaFields(value, fields) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || fields && Object.keys(value).some(key => !fields.includes(key))) throw c10Fault('invalid_request')
  return value
}

function studioTurn(value, vision) {
  const { model, messages } = requireMediaFields(value, ['model', 'messages'])
  if (typeof model !== 'string' || !model.trim()) throw c10Fault('invalid_request', 'model')
  if (!Array.isArray(messages) || messages.length === 0) throw c10Fault('invalid_request', 'messages')
  let images = 0
  for (const message of messages) {
    const { role, content } = requireMediaFields(message, ['role', 'content'])
    if (!['system', 'assistant', 'user'].includes(role)) throw c10Fault('invalid_request', 'messages')
    if (typeof content === 'string') continue
    if (role !== 'user' || !Array.isArray(content) || content.length === 0) throw c10Fault('invalid_request', 'messages')
    for (const part of content) {
      if (part?.type === 'text') {
        requireMediaFields(part, ['type', 'text'])
        if (typeof part.text !== 'string') throw c10Fault('invalid_request', 'messages')
      } else if (part?.type === 'image_url' && vision) {
        requireMediaFields(part, ['type', 'image_url'])
        const { url, detail } = requireMediaFields(part.image_url, ['url', 'detail'])
        if (typeof url !== 'string' || detail !== undefined && !['auto', 'low', 'high'].includes(detail)) throw c10Fault('invalid_request', 'image_url')
        images += 1
      } else throw c10Fault('invalid_request', 'messages')
    }
  }
  if (vision && images !== 1) throw c10Fault('unsupported_vision', 'messages')
  return value
}

async function benchmarkLocalModel(readAggregate, id, signal) {
  const [providerId, ...name] = id.split('/')
  const modelId = name.join('/')
  const started = performance.now()
  let firstText
  let finished = false
  const result = await postAggregateStreamed({
    config: readAggregate(), providerId, modelId, signal, timeoutMs: 30_000,
    body: { messages: [{ role: 'user', content: 'Reply with OK.' }], max_tokens: 16 },
    onData(raw) {
      if (raw === '[DONE]') return
      let frame
      try { frame = JSON.parse(raw) } catch { return }
      const choice = frame?.choices?.[0]
      if (typeof choice?.delta?.content === 'string' && choice.delta.content.trim() && firstText === undefined) firstText = performance.now()
      if (['stop', 'length'].includes(choice?.finish_reason)) finished = true
    },
  })
  if (!finished || firstText === undefined) throw c10Fault('upstream_invalid_response')
  return { ttftMs: result.streamed ? firstText - started : null, totalMs: performance.now() - started }
}
const ASSETS = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
])
const SECURITY_HEADERS = {
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'content-security-policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; media-src 'self' blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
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

const PRIVILEGED_SETTINGS_KEYS = new Set([
  'enabled', 'egress', 'freeLane', 'standaloneLanEnabled', 'standaloneLanPort',
  'developerPlugins', 'autoUpdateExtensions', 'autoProbeModels', 'tlsCertPath', 'tlsKeyPath',
  'desktopUpdateSource',
])

// The inference key keeps the documented read-only channel surface; account,
// credential and configuration mutations require a privileged management
// session. Unknown methods fall through to the privileged gate by default.
const COMPATIBILITY_CHANNEL_METHODS = new Set([
  'account.list', 'backup.status', 'captcha.carrierUrl', 'captcha.demand', 'checkin.status',
  'cline.quota', 'cline.requestLog', 'credits.balances', 'credits.status', 'gateway.getEnabled',
  'model.getAgentV3', 'model.getAgentV5', 'model.getAgentIncremental',
  'model.getMaxContext', 'model.list', 'onboarding.status', 'provider.getOrder', 'provider.status',
  'usage.badge', 'usage.tokenLedger', 'usage.tokenLedgerHistory',
])

function validateSettings(patch, lang = 'zh', currentEgress = {}, current = {}) {
  const m = (zh, en) => lang === 'en' ? en : zh
  const visibility = validateModelVisibility(patch)
  const booleans = new Set(['enabled', 'exposeRegionModels', 'streamRecovery', 'standaloneProbe', 'autoProbeModels', 'standaloneLanEnabled', 'developerPlugins', 'autoUpdateExtensions'])
  const numbers = { probeIntervalMinutes: [1, 1440], defaultMaxTokens: [512, 131072], standaloneLanPort: [0, 65535] }
  const result = {}
  for (const [key, value] of Object.entries(patch)) {
    if (Object.hasOwn(visibility, key)) { result[key] = visibility[key]; continue }
    if (key === 'tlsCertPath' || key === 'tlsKeyPath') {
      if (typeof value !== 'string' || value.length > 2048 || /[\u0000-\u001f]/.test(value)) {
        throw fail(400, m(`${key} 必须是字符串`, `${key} must be a string`))
      }
      const file = value.trim()
      if (file !== '' && !path.isAbsolute(file)) {
        throw fail(400, m(`${key} 必须是绝对路径`, `${key} must be an absolute path`))
      }
      result[key] = file
      continue
    }
    if (key === 'freeLane') {
      // Like the plugin settings route, a patch that only changes maxTries must
      // keep the stored exit pool; the console leaves the masked list empty
      // unless the owner typed a replacement. `proxies` omitted = unchanged,
      // `proxies: []` = clear.
      result[key] = { ...(current.freeLane && typeof current.freeLane === 'object' ? current.freeLane : {}), ...validateFreeLane(value) }
      continue
    }
    if (key === 'desktopUpdateSource') {
      if (typeof value !== 'string' || !DESKTOP_UPDATE_SOURCES.includes(value)) {
        throw fail(400, m('桌面更新源无效', 'Invalid desktop update source'))
      }
      result[key] = value
      continue
    }
    if (key === 'egress') {
      if (value === null || typeof value !== 'object' || Array.isArray(value)
        || Object.keys(value).some(field => !['enabled', 'mode', 'url', 'mihomoPath', 'subscriptionIntervalSeconds', 'clearUrl'].includes(field))) {
        throw fail(400, m('EAC 出口设置无效', 'Invalid EAC outlet settings'))
      }
      const { clearUrl, mihomoPath, subscriptionIntervalSeconds, ...fields } = value
      if (clearUrl !== undefined && clearUrl !== true) throw fail(400, m('clearUrl 必须是布尔值', 'clearUrl must be a boolean'))
      if (mihomoPath !== undefined && (typeof mihomoPath !== 'string' || mihomoPath.length > 2048)) {
        throw fail(400, m('Mihomo 路径无效', 'Invalid Mihomo path'))
      }
      let interval
      if (subscriptionIntervalSeconds !== undefined) {
        try { interval = normalizeSubscriptionInterval(subscriptionIntervalSeconds) }
        catch { throw fail(400, m('订阅刷新间隔无效', 'Invalid subscription refresh interval')) }
      }
      try {
        result.egress = {
          ...validateEacEgress(clearUrl === true ? { ...fields, url: '' } : fields, currentEgress),
          ...(mihomoPath === undefined ? {} : { mihomoPath: mihomoPath.trim() }),
          ...(interval === undefined ? {} : { subscriptionIntervalSeconds: interval }),
        }
      } catch (error) {
        throw fail(error.statusCode ?? 400, m('EAC 出口地址无效', 'Invalid EAC outlet address'))
      }
      continue
    }
    if (booleans.has(key)) {
      if (typeof value !== 'boolean') throw fail(400, `${key} ${m('必须是布尔值', 'must be a boolean')}`)
    } else if (Object.hasOwn(numbers, key)) {
      const [min, max] = numbers[key]
      if (!Number.isInteger(value) || value < min || value > max) throw fail(400, `${key} ${m(`必须是 ${min} 到 ${max} 的整数`, `must be an integer from ${min} to ${max}`)}`)
    } else throw fail(400, m(`不支持的设置字段：${key}`, `Unsupported settings field: ${key}`))
    result[key] = value
  }
  const tlsCertPath = result.tlsCertPath ?? current.tlsCertPath ?? ''
  const tlsKeyPath = result.tlsKeyPath ?? current.tlsKeyPath ?? ''
  if ((tlsCertPath === '') !== (tlsKeyPath === '')) {
    throw fail(400, m('TLS 需要同时填写证书和私钥路径', 'TLS needs both a certificate and a key path'))
  }
  if (tlsCertPath !== '' && tlsKeyPath !== '') {
    try {
      resolveTls({ tlsCertPath, tlsKeyPath }, { env: {} })
    } catch (error) {
      throw fail(400, m(`TLS 证书或私钥不可用（${String(error?.code ?? 'TLS_PEM')}）`,
        `TLS certificate or key is unusable (${String(error?.code ?? 'TLS_PEM')})`))
    }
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
      try { parsed = new URL(candidate) } catch { throw fail(400, '出口地址无法解析（请检查协议、主机和端口）') }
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

export function managementSettings(value, canManageEgress = false) {
  return {
    ...publicModelVisibility(value),
    enabled: value.enabled !== false,
    exposeRegionModels: value.exposeRegionModels !== false,
    streamRecovery: value.streamRecovery !== false,
    standaloneProbe: value.standaloneProbe === true,
    autoProbeModels: value.autoProbeModels === true,
    standaloneLanEnabled: value.standaloneLanEnabled === true,
    standaloneLanPort: value.standaloneLanPort ?? 0,
    probeIntervalMinutes: value.probeIntervalMinutes ?? 15,
    defaultMaxTokens: value.defaultMaxTokens ?? 32768,
    tlsCertPath: canManageEgress && typeof value.tlsCertPath === 'string' ? value.tlsCertPath : '',
    tlsKeyPath: canManageEgress && typeof value.tlsKeyPath === 'string' ? value.tlsKeyPath : '',
    developerPlugins: value.developerPlugins === true,
    autoUpdateExtensions: value.autoUpdateExtensions === true,
    desktopUpdateSource: normalizeDesktopUpdateSource(value.desktopUpdateSource),
    // The free lane's own exit pool. Addresses are credentials, so only the
    // masked list and the pool size go out here — never the URLs themselves.
    freeLane: {
      proxies: Array.isArray(value.freeLane?.proxies) ? value.freeLane.proxies.map(entry => outletMask(entry)) : [],
      maxTries: value.freeLane?.maxTries ?? 3,
    },
    ...(canManageEgress && { egress: {
      enabled: value.egress?.enabled === true,
      mode: value.egress?.mode === 'client' ? 'client' : 'subscription',
      hasMihomoPath: Boolean(value.egress?.mihomoPath?.trim()),
      subscriptionIntervalSeconds: value.egress?.subscriptionIntervalSeconds ?? 86400,
      ...(value.egress?.url ? { urlLabel: outletLabel(value.egress.url) } : {}),
      hasUrl: String(value.egress?.url ?? '') !== '',
      active: egressOutlet() !== null || value.egress?.enabled === true && value.egress?.mode === 'client' && String(value.egress?.url ?? '') !== '',
    } }),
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
export function createManagement({ stores, runtime, channels, eac, leaderboard, readAccess = () => eac?.cached?.(), subscriptions, workbenchOptions, magpieEngine, magpieModels, optionalWorkbench, extensions, marketStatsClient, nativeCandidate, nativeChannels = () => [], onEngineStarted, onSubscriptionsChanged, info, onSettingsChanged, loginTerminal = openLoginTerminal, media, localHub, desktopPlatform = process.platform, desktopArch = process.arch, logger = console }) {
  // `desktopPlatform`/`desktopArch` are threaded from the caller instead of read
  // from `process` so the Windows-only update flow stays exercisable on a test
  // runner that is neither (`desktop-update.mjs` already takes them this way).
  const desktopUpdate = createDesktopUpdater({
    dataDir: info().dataDir, version: process.env.OFM_DESKTOP_VERSION, platform: desktopPlatform, arch: desktopArch,
    source: () => stores.settings.get().desktopUpdateSource,
  })
  const leaderboardApi = createLeaderboardApi(leaderboard)
  let bootstrap = { token: crypto.randomBytes(32).toString('base64url'), until: Date.now() + BOOTSTRAP_MS }
  const sessions = new Map()
  const privilegedSessions = new Set()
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
  const desktopPromptFor = status => updatePromptView(
    stores.settings.get(), status?.latest?.version ?? '', status?.available === true,
    Date.now(), 'desktopUpdatePrompt',
  )
  const desktopStatus = () => {
    const status = desktopUpdate.status()
    return { ...status, prompt: desktopPromptFor(status) }
  }
  const suppliedDir = info().dataDir
  const dataDir = typeof suppliedDir === 'string' && runtime && suppliedDir ? resolveWorkbenchDataDir(suppliedDir) : suppliedDir
  const workbench = runtime && dataDir ? createWorkbench({
    dataDir,
    info: () => ({ ...info(), enabled: stores.settings.get().enabled !== false }),
    key: () => stores.settings.get().forwardKey,
    clientKey: ({ clientId, models }) => {
      if (!Array.isArray(models)) return stores.settings.get().forwardKey
      const list = [...new Set(models.filter(id => typeof id === 'string' && id.trim() !== '').map(id => id.trim()))]
      if (list.length === 0 || list.length !== models.length) throw fail(409, '没有可用的客户端模型')
      const settings = stores.settings.get()
      const stored = settings.workbenchKeys && typeof settings.workbenchKeys === 'object' ? settings.workbenchKeys[clientId] : undefined
      const same = stored && Array.isArray(stored.models) && stored.models.length === list.length && stored.models.every(id => list.includes(id))
      if (same && typeof stored.key === 'string' && stored.key !== '' && typeof stored.id === 'string'
        && (settings.gatewayKeys ?? []).some(record => record && record.id === stored.id)) return stored.key
      let gatewayKeys = Array.isArray(settings.gatewayKeys) ? settings.gatewayKeys : []
      if (stored && typeof stored.id === 'string') gatewayKeys = gatewayKeys.filter(record => record?.id !== stored.id)
      let created
      try {
        created = createGatewayKey(gatewayKeys, {
          label: `workbench:${clientId}`,
          scopes: ['models:read', 'chat:write', 'responses:write', 'messages:write'],
          models: list,
        })
      } catch { throw fail(409, '无法创建受限模型密钥') }
      gatewayKeys = created.records
      const workbenchKeys = { ...(settings.workbenchKeys ?? {}), [clientId]: { id: created.metadata.id, key: created.key, models: list, at: Date.now() } }
      try { persist({ gatewayKeys, workbenchKeys }) } catch { throw fail(500, '无法保存受限模型密钥') }
      return created.key
    },
    modelRows: () => visibleModelRows(runtime.publicModelRows(), readAccess(), runtime.state().catalog),
    ...workbenchOptions,
  }) : undefined
  const agentSessions = dataDir ? createAgentSessionGraph({
    dataDir,
    ...(workbenchOptions?.home ? { home: workbenchOptions.home } : {}),
    ...(workbenchOptions?.env ? { env: workbenchOptions.env } : {}),
    ...(Array.isArray(workbenchOptions?.clients) ? { clients: workbenchOptions.clients } : {}),
    ...(Array.isArray(workbenchOptions?.descriptors) ? { descriptors: workbenchOptions.descriptors } : {}),
    ...(Array.isArray(workbenchOptions?.extraRoots) ? { extraRoots: workbenchOptions.extraRoots } : {}),
    ...(workbench ? { workbench } : {}),
  }) : undefined
  const emptyAggregate = Object.freeze({})
  const readAggregate = () => stores.settings.get().aggregate ?? emptyAggregate
  const lifetimes = createProviderLifetimes()
  const commitAggregate = (expected, next) => {
    if (readAggregate() !== expected) return false
    try { persist({ aggregate: next }) } catch { throw c10Fault('settings_write_failed') }
    lifetimes.committed(expected, readAggregate())
    runtime.syncAggregateCatalog()
    return true
  }
  const localModels = runtime ? createLocalModels({
    readAggregate, commitAggregate, onlyTestChanged: lifetimes.onlyTestChanged, defaultBaseUrls: media?.defaultLocalBaseUrls,
    benchmark: (id, { signal }) => benchmarkLocalModel(readAggregate, id, signal),
  }) : undefined
  const providerManagement = runtime ? createProviderManagement({ stores, runtime, persist, localModels, lifetimes }) : undefined

  function multimodalView() {
    const { speechModels, asrModels, ...capabilities } = media.eacModels.describe()
    const mode = media.mode
    const access = readAccess()
    const rows = models => !freshEacAuthorization(access) ? [] : mode === 'demo' ? models.map(model => ({
      ...model, status: model.status === 'configured' ? 'mock' : model.status,
    })) : models
    const snapshot = runtime.state()
    const chatModels = []
    const entries = new Map()
    for (const entry of visibleModelRows(snapshot.catalog, access)) {
      if (!entries.has(entry.id) && (!snapshot.routableRows || snapshot.routableRows.has(entry))) entries.set(entry.id, entry)
    }
    for (const id of new Set(runtime.publicModelRows().map(row => row.id))) {
      const entry = entries.get(id)
      if (!entry) continue
      chatModels.push({
        id, label: entry.name ?? id, local: entry.c10Local === true,
        vision: id === C10_CLOUD_VISION || entry.c10Local === true ? c10VisionFor(entry, snapshot.settings.aggregate) : null,
      })
    }
    return {
      ...capabilities, mode, gatewayBaseUrl: new URL('/v1', info().baseUrl).href,
      forwardEnabled: stores.settings.get().enabled !== false,
      speechModels: rows(speechModels), asrModels: rows(asrModels), chatModels,
    }
  }

  async function mediaRoute(req, res, pathname) {
    const route = pathname.slice(PREFIX.length + 1)
    const [section, action, ...tail] = route.split('/')
    if (tail.length > 0 || (section === 'local-models' ? !localModels : !media)) throw c10Fault('model_not_found')
    if (req.method === 'GET' && action === undefined) {
      json(res, 200, section === 'local-models' ? localModels.snapshot() : multimodalView())
      return
    }
    if (req.method !== 'POST' || action === undefined) throw c10Fault('model_not_found')
    const inference = section === 'multimodal' && ['speech', 'transcriptions', 'chat', 'vision'].includes(action)
    if (inference && stores.settings.get().enabled === false) throw c10Fault('forward_disabled')
    if (inference && (action === 'speech' || action === 'transcriptions')) {
      await serveC10Audio(req, res, media.audio, action, SECURITY_HEADERS, json)
      return
    }
    await withRequestSignal(req, res, async signal => {
      if (section === 'local-models' && !['refresh', 'config', 'select', 'unload', 'test'].includes(action)
        || section === 'multimodal' && !inference && !['config', 'test'].includes(action)) throw c10Fault('model_not_found')
      const body = await readMediaBody(req, inference ? STUDIO_BODY_BYTES : MAX_BODY_BYTES)
      signal.throwIfAborted()
      let result
      if (section === 'local-models') {
        const operation = action === 'config' ? 'configure' : action
        result = await localModels[operation](body, { signal })
      } else if (action === 'config') {
        const config = media.eacModels.validateConfig(body)
        const expected = readAggregate()
        if (!commitAggregate(expected, { ...expected, multimodal: config })) throw c10Fault('stale_configuration')
        result = multimodalView()
      } else if (action === 'test') {
        result = await media.eacModels.probe(body, { signal })
      } else {
        if (stores.settings.get().enabled === false) throw c10Fault('forward_disabled')
        const vision = action === 'vision'
        if (pausedSelection(body?.model, stores.settings.get().combos)) throw eacUnavailable()
        const turn = studioTurn(body, vision)
        if (!multimodalView().chatModels.some(row => row.id === turn.model && (!vision || row.vision === true))) {
          throw c10Fault('model_not_found', 'model')
        }
        const outcome = await runtime.complete({ model: turn.model, openAi: turn, chat: true, signal })
        signal.throwIfAborted()
        if (outcome.error !== undefined) throw c10UpstreamFault(outcome)
        if (typeof outcome.text !== 'string' || outcome.text.trim() === '') throw c10Fault('upstream_invalid_response')
        result = { model: turn.model, text: outcome.text }
      }
      if (!signal.aborted) json(res, 200, result)
    })
  }

  function mediaFailure(res, error) {
    if (res.destroyed || res.writableEnded) return
    if (res.headersSent) { res.destroy(); return }
    const failure = c10Failure(error, true)
    json(res, failure.status, failure.body, failure.headers)
  }
  const routingManagement = runtime ? createRoutingManagement({ stores, runtime, persist, readAccess }) : undefined
  const quotaCenter = createQuotaCenter({
    stores, subscriptions, nativeCandidate, channels, logger,
    usageReadModel: runtime ? createUsageReadModel({ stats: stores.stats, catalog: () => runtime.catalog ?? [] }) : undefined,
  })
  const library = workbench ? createWorkbenchLibrary({ dataDir, workbench }) : undefined
  const feedback = createFeedback({ settings: () => stores.settings.get(), persist })
  workbench?.setLibrary(library)
  const summary = req => {
    const eacAuth = readAccess()
    const state = runtime.state()
    const available = stores.availability.get()
    const engine = magpieEngine?.status?.() ?? { available: false, retired: true }
    // The full service reports routability per concrete row. A core runtime
    // only reports routable ids, so keep this management module usable by both.
    const routableRows = state.routableRows
    const routableIds = routableRows === undefined ? routableModelIds(state) : null
    const listedHidden = listedComboMembers(state.settings?.combos)
    return {
      ...info(),
      engine: { available: engine.available === true, retired: engine.retired === true, optional: optionalWorkbench !== undefined },
      channels: channels?.state(),
      nativeChannels: nativeChannels(),
      eacAuth,
      eacPreview: freshEacAuthorization(eacAuth) ? eacModelPreview() : [],
      settings: managementSettings(stores.settings.get(), sessionAuthenticated(req)),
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
      catalog: visibleModelRows(state.catalog, eacAuth)
        .filter(entry => entry.channel === 'combo' || !listedHidden.has(entry.id))
        .map(entry => {
        const testModelId = state.modelTestIds?.get(entry)
        const measured = modelAvailability(testModelId ?? entry.id, available, Boolean(entry.channel))
        return ({
        id: entry.id, name: entry.name, channel: entry.channel ?? 'anonymous',
        ...(entry.providerId ? { providerId: entry.providerId } : {}),
        ...(entry.channel === 'eac' ? { pinned: entry.pinned, popular: entry.popular, sortWeight: entry.sortWeight,
          hot: entry.hot, fast: entry.fast, isNew: entry.isNew } : {}),
        ...(testModelId === undefined ? {} : { testModelId }),
        needsReauth: entry.needsReauth === true,
        vision: entry.vision === true, reasoning: entry.reasoning === undefined ? undefined : entry.reasoning === true || (entry.reasoning !== null && typeof entry.reasoning === 'object'),
        ...modelFeatures(entry), inputModalities: entry.inputModalities,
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
      try { return new URL(info().baseUrl).origin } catch { return `${req.socket?.encrypted ? 'https' : 'http'}://${req.headers.host}` }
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
      // Compare host, not scheme: the same listener may be HTTP or HTTPS, and a
      // hard-coded `http://` origin rejected every login from an HTTPS page.
      let requestOrigin
      try { requestOrigin = new URL(String(req.headers.origin ?? '')) } catch { requestOrigin = null }
      if (requestOrigin === null || requestOrigin.host !== req.headers.host ||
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
      }
      if (sessions.size >= 64) throw fail(429, msg(req, '管理会话过多，请稍后重试', 'Too many management sessions; retry later'))
      // The bootstrap link is deliberately single-use (a test pins that: a
      // replayable one-time link is a replayable credential). What #557 asked
      // for is the *session* surviving normal use, which `touchSession` now
      // handles — a live console is renewed on every authenticated request
      // instead of dying at a fixed 8h mark.
      if (validBootstrap) bootstrap = null
      const id = crypto.randomBytes(32).toString('base64url')
      sessions.set(id, Date.now() + SESSION_MS)
      if (validBootstrap || validManagementKey) privilegedSessions.add(id)
      json(res, 200, { ok: true }, {
        'set-cookie': `${cookieName}=${id}; Path=${PREFIX}; HttpOnly; SameSite=Strict; Max-Age=${SESSION_MS / 1000}`,
      })
      return
    }
    const mediaPath = MEDIA_ROUTE.test(pathname)
    const managementApiRoute = pathname === PREFIX || pathname.startsWith(`${PREFIX}/`)
    // The inference key can also reach this origin. Keep the documented
    // compatibility surface explicit and deny every new management route by
    // default unless it is listed here or reached through a privileged
    // management session.
    const compatibilityReadRoutes = new Set([
      `${PREFIX}/summary`, `${PREFIX}/stats`, `${PREFIX}/local-optimize`,
      `${PREFIX}/disclaimer`, `${PREFIX}/eac/status`, `${PREFIX}/eac/login/poll`, `${PREFIX}/eac/pool`,
    ])
    const compatibilityWriteRoutes = new Set([
      `${PREFIX}/logout`, `${PREFIX}/settings`, `${PREFIX}/channels/rpc`, `${PREFIX}/disclaimer/ack`,
      `${PREFIX}/models/refresh`, `${PREFIX}/models/test`, `${PREFIX}/eac/login/start`,
      `${PREFIX}/eac/login/open`, `${PREFIX}/eac/login/cancel`, `${PREFIX}/eac/logout`,
    ])
    const compatibilityManagementRoute =
      (method === 'GET' && compatibilityReadRoutes.has(pathname))
      || (method === 'POST' && compatibilityWriteRoutes.has(pathname))
    // A sandboxed plugin page inside the workspace carries a per-run HMAC
    // capability in its own path; it has an opaque origin and cannot send this
    // console's session. The engine validates the capability and serves only
    // that plugin's files, exactly as it does for the plugin build. This has to
    // be decided before the session check for the same reason.
    const enginePluginAsset = ['GET', 'HEAD'].includes(req.method)
      && /^\/api\/management\/engine\/ui\/_magpie\/plugin\/[a-f0-9]{32}\/[^?]+$/.test(pathname)
    const pluginPageAsset = ['GET', 'HEAD'].includes(req.method) && pluginAssetPath(pathname)
    const nativePageAsset = ['GET', 'HEAD'].includes(req.method) && pathname.startsWith(`${PREFIX}/native/`) && isCandidatePageResource(pathname.slice(`${PREFIX}/native/`.length))
    if (pathname === `${PREFIX}/local-hub` || pathname.startsWith(`${PREFIX}/local-hub/`)) {
      if (!localHub) throw fail(503, msg(req, '本地工坊尚未就绪', 'Local Studio is not ready'))
      return localHub.handleRequest(req, res, { pathname, authenticated: authenticated(req), privileged: sessionAuthenticated(req) })
    }
    if (mediaPath && !authenticated(req)) throw c10Fault('management_unauthenticated')
    if (mediaPath && !sessionAuthenticated(req)) throw c10Fault('management_forbidden')
    if (mediaPath) return mediaRoute(req, res, pathname)
    const publicPageAsset = enginePluginAsset || pluginPageAsset || nativePageAsset
    if (!authenticated(req) && !publicPageAsset) throw fail(401, msg(req, '请先登录管理页面', 'Sign in to the management page first'))
    if (managementApiRoute && !publicPageAsset && !sessionAuthenticated(req) && !compatibilityManagementRoute) {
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
        // Native rows install through the plugin-platform store, not the VM
        // installer. The page needs the store's roster before it can turn a
        // native card's 安装 button into a real install, and it needs to know
        // whether the store is still booting versus absent.
        const nativeStatus = await nativeMarketStatus(nativeCandidate)
        const marketItemIds = [...new Set([
          ...(status.registry?.plugins ?? []).map(entry => entry.id),
          ...extensions.listInstalled().map(entry => entry.id),
          ...(nativeStatus.packages ?? []).map(entry => entry.id),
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
          native: nativeStatus,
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
          // A native row cannot go through extensions.install: that path is the
          // legacy VM installer, whose static scan admits only ofm:sdk imports
          // and rejects a native package's relative ones. Route it to the
          // installation store, which plans against the digest the signed index
          // published and verifies the bytes before mounting.
          const nativeRow = nativeMarketRow(extensions, id)
          if (nativeRow !== undefined) {
            const record = await installNativeMarketRow(nativeCandidate, nativeRow, { version: typeof body?.version === 'string' ? body.version : undefined })
            if (typeof marketStatsClient?.signal === 'function') {
              void marketStatsClient.signal(id, 'download', `install-${crypto.randomUUID()}`)
                .catch(error => { /* metrics stay outside the package install transaction */ })
            }
            return reply(200, { ok: true, record, nativeInstall: true, installed: extensions.listInstalled(), pages: extensions.pages() })
          }
          const record = await extensions.install(id, { version: typeof body?.version === 'string' ? body.version : undefined })
          if (typeof marketStatsClient?.signal === 'function') {
            void marketStatsClient.signal(id, 'download', `install-${crypto.randomUUID()}`)
              .catch(error => { /* metrics stay outside the package install transaction */ })
          }
          return reply(200, { ok: true, record, nativeInstall: false, installed: extensions.listInstalled(), pages: extensions.pages() })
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
          const id = String(body?.id ?? '')
          if (await isNativeMarketInstallation(extensions, nativeCandidate, id)) {
            const result = await uninstallNativeMarketRow(nativeCandidate, id)
            return reply(200, { ok: true, nativeUninstall: true, ...result, installed: extensions.listInstalled(), pages: extensions.pages() })
          }
          await extensions.uninstall(id)
          return reply(200, { ok: true, installed: extensions.listInstalled(), pages: extensions.pages() })
        } catch (error) {
          return reply(400, { error: String(error?.message ?? error) })
        }
      }
      if (method === 'POST' && suffix === '/toggle') {
        try {
          const body = await readJsonBody()
          const id = String(body?.id ?? ''), enabled = body?.enabled === true
          if (await isNativeMarketInstallation(extensions, nativeCandidate, id)) {
            const result = await setNativeMarketEnabled(nativeCandidate, id, enabled)
            return reply(200, { ok: true, nativeToggle: true, record: { ...result, state: result.enabled ? 'running' : 'stopped' }, installed: extensions.listInstalled(), pages: extensions.pages() })
          }
          const record = await extensions.setEnabled(id, enabled)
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
      json(res, 200, { ok: true }, { 'set-cookie': clearCookie() })
    } else if (pathname === `${PREFIX}/leaderboard` || pathname.startsWith(`${PREFIX}/leaderboard/`)) {
      const suffix = pathname.slice(`${PREFIX}/leaderboard`.length) || '/'
      const result = await leaderboardApi.dispatch({
        method, path: suffix, query: new URL(req.url ?? '/', 'http://localhost').searchParams,
        hasBody: !!req.headers['transfer-encoding'] || Number(req.headers['content-length']) > 0,
        readBody: () => readBody(req),
      })
      json(res, result.status, result.body)
    } else if (pathname === `${PREFIX}/desktop-update` && method === 'GET') {
      json(res, 200, desktopStatus())
    } else if (pathname === `${PREFIX}/desktop-update/check` && method === 'POST') {
      await readBody(req)
      const status = desktopUpdate.check()
      json(res, 200, { ...status, prompt: desktopPromptFor(status) })
    } else if (pathname === `${PREFIX}/desktop-update/download` && method === 'POST') {
      await readBody(req)
      const status = desktopUpdate.download()
      json(res, 200, { ...status, prompt: desktopPromptFor(status) })
    } else if (pathname === `${PREFIX}/desktop-update/prompt` && method === 'POST') {
      const body = await readBody(req)
      const current = desktopUpdate.status()
      const version = current.latest?.version ?? ''
      if (current.available !== true || version === '') {
        throw fail(409, msg(req, '当前没有可提醒的桌面更新', 'No desktop update is available to snooze'))
      }
      persist(updatePromptPatch(stores.settings.get(), body?.action, version, Date.now(), 'desktopUpdatePrompt'))
      json(res, 200, { ok: true, status: desktopStatus() })
    } else if (method === 'GET' && pathname === `${PREFIX}/summary`) {
      json(res, 200, summary(req))
    } else if (method === 'GET' && pathname === `${PREFIX}/stats`) {
      json(res, 200, usageWithHealth(stores.stats.get(), runtime.catalog))
    } else if (method === 'GET' && pathname === `${PREFIX}/token-saver`) {
      const savings = { ...emptySavings(), ...(stores.stats.get().savings ?? {}) }
      json(res, 200, {
        ...publicTokenSaver(stores.settings.get().tokenSaver),
        savings: { ...savings, percent: savingsPercent(savings), summary: describeSavingsTotal(savings) },
      })
    } else if (method === 'POST' && pathname === `${PREFIX}/token-saver`) {
      const body = await readBody(req)
      const next = validateTokenSaverPatch(body, stores.settings.get().tokenSaver)
      persist({ tokenSaver: next })
      json(res, 200, { ok: true, tokenSaver: publicTokenSaver(next) })
    } else if (method === 'POST' && pathname === `${PREFIX}/token-saver/headroom-test`) {
      const body = await readBody(req)
      const url = typeof body?.url === 'string' && body.url.trim() !== ''
        ? normalHeadroomUrl(body.url, { maxLength: 512 })
        : normalHeadroomUrl(stores.settings.get().tokenSaver?.headroom?.url ?? '', { maxLength: 512 })
      json(res, 200, await probeHeadroom(url, { timeoutMs: 5000 }))
    } else if (method === 'GET' && pathname === `${PREFIX}/local-optimize`) {
      json(res, 200, publicLocalOptimize(stores.settings.get().localOptimize))
    } else if (method === 'POST' && pathname === `${PREFIX}/local-optimize`) {
      const body = await readBody(req)
      const next = validateLocalOptimizePatch(body, stores.settings.get().localOptimize)
      persist({ localOptimize: next })
      json(res, 200, { ok: true, localOptimize: publicLocalOptimize(next) })
    } else if (pathname === `${PREFIX}/engine/optional` && method === 'GET') {
      if (!optionalWorkbench) {
        const retired = magpieEngine?.status?.().retired === true
        throw fail(retired ? 410 : 503, retired ? 'MAGPIE_ENGINE_RETIRED' : 'MAGPIE_OPTIONAL_NOT_AVAILABLE')
      }
      json(res, 200, await optionalWorkbench.snapshot())
    } else if (pathname.startsWith(`${PREFIX}/engine/optional/`) && method === 'POST') {
      if (!optionalWorkbench) {
        const retired = magpieEngine?.status?.().retired === true
        throw fail(retired ? 410 : 503, retired ? 'MAGPIE_ENGINE_RETIRED' : 'MAGPIE_OPTIONAL_NOT_AVAILABLE')
      }
      const body = await readBody(req)
      const controller = new AbortController(), abort = () => controller.abort()
      req.once('aborted', abort); res.once('close', abort)
      try { json(res, 200, await optionalWorkbench.dispatch(pathname.slice(`${PREFIX}/engine/optional/`.length), body, { signal: controller.signal })) }
      finally { req.removeListener('aborted', abort); res.removeListener('close', abort) }
    } else if (method === 'GET' && pathname === `${PREFIX}/engine/status`) {
      json(res, 200, { ...(magpieEngine?.status() ?? { state: 'unavailable', available: false }), optional: optionalWorkbench !== undefined })
    } else if (method === 'POST' && pathname === `${PREFIX}/engine/start`) {
      await readBody(req)
      if (optionalWorkbench) { json(res, 200, (await optionalWorkbench.dispatch('enable')).status); return }
      if (!magpieEngine) throw fail(503, msg(req, '模型工作台不可用', 'The model workspace is unavailable'))
      if (magpieEngine.status().retired) throw fail(410, 'MAGPIE_ENGINE_RETIRED')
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
      const combos = stores.settings.get().combos
      const clients = workbench.clients().map(client => pausedSelection(client.model, combos)
        ? { ...client, modelPaused: true } : client)
      json(res, 200, { clients, accounts: visibleAccounts(subscriptions?.list() ?? []), profiles: workbench.profiles() })
    } else if (pathname === `${PREFIX}/workbench/agent-graph` && method === 'GET' && agentSessions) {
      const search = new URL(req.url, 'http://127.0.0.1').searchParams
      const windowHours = Number(search.get('windowHours'))
      const limit = Number(search.get('limit'))
      const options = {
        ...(Number.isFinite(windowHours) && windowHours > 0 ? { windowHours } : {}),
        ...(Number.isFinite(limit) && limit > 0 ? { limit } : {}),
      }
      if (search.get('summary') === '1') json(res, 200, agentSessions.summary(options))
      else {
        const project = search.get('project')
        json(res, 200, agentSessions.graph({ ...options, ...(project ? { project } : {}) }))
      }
    } else if (pathname === `${PREFIX}/workbench/adapters/connect` && method === 'POST' && workbench) {
      const body = await readBody(req)
      json(res, 200, workbench.connectAdapter(String(body.id ?? '')))
    } else if (pathname === `${PREFIX}/workbench/adapters/disconnect` && method === 'POST' && workbench) {
      const body = await readBody(req)
      json(res, 200, workbench.disconnectAdapter(String(body.id ?? '')))
    } else if (pathname.startsWith(`${PREFIX}/workbench/clients/`) && method === 'POST' && workbench) {
      const body = await readBody(req)
      const action = pathname.slice(`${PREFIX}/workbench/clients/`.length)
      if (action === 'save') json(res, 200, workbench.save(body))
      else if (action === 'launch') json(res, 200, await workbench.launch(body))
      else if (action === 'stop') json(res, 200, await workbench.stop(body))
      else throw fail(404, msg(req, '客户端操作不存在', 'Client operation not found'))
    } else if (pathname.startsWith(`${PREFIX}/workbench/profiles/`) && method === 'POST' && workbench) {
      const body = await readBody(req)
      const action = pathname.slice(`${PREFIX}/workbench/profiles/`.length)
      if (action === 'save') json(res, 200, workbench.saveProfile(body))
      else if (action === 'apply') json(res, 200, workbench.applyProfile(body))
      else if (action === 'remove') json(res, 200, workbench.removeProfile(body))
      else throw fail(404, msg(req, '方案操作不存在', 'Profile operation not found'))
    } else if (pathname === `${PREFIX}/library` && method === 'GET' && library) {
      json(res, 200, library.list())
    } else if (pathname === `${PREFIX}/routing` && method === 'GET' && routingManagement) {
      json(res, 200, routingManagement.list())
    } else if (pathname.startsWith(`${PREFIX}/routing/`) && method === 'POST' && routingManagement) {
      const action = pathname.slice(`${PREFIX}/routing/`.length)
      if (!['save', 'remove', 'preview', 'import'].includes(action)) throw fail(404, msg(req, '路由组操作不存在', 'Routing group operation not found'))
      const limit = action === 'import' ? 2 * 1024 * 1024 + 8192 : 128 * 1024
      json(res, 200, routingManagement[action](await readBody(req, limit)))
    } else if (pathname.startsWith(`${PREFIX}/library/`) && method === 'POST' && library) {
      const action = pathname.slice(`${PREFIX}/library/`.length)
      const actions = {
        'profiles/save': 'saveProfile', 'profiles/preview': 'previewProfile', 'profiles/apply': 'applyProfile', 'profiles/remove': 'removeProfile',
        'resources/save': 'saveResource', 'resources/remove': 'removeResource',
      }
      const body = await readBody(req, 1024 * 1024 + 8192)
      if (!Object.hasOwn(actions, action)) throw fail(404, msg(req, '资源操作不存在', 'Library operation not found'))
      json(res, 200, library[actions[action]](body))
    } else if (pathname === `${PREFIX}/providers` && method === 'GET' && providerManagement) {
      if (pausedProvider(new URL(req.url, 'http://localhost').searchParams.get('id')?.trim())) throw eacUnavailable()
      const view = providerManagement.list()
      json(res, 200, { ...view, registry: view.registry.filter(row => row.id !== 'ofm_local'), configured: Object.fromEntries(Object.entries(view.configured).filter(([id]) => id !== 'ofm_local')) })
    } else if (pathname.startsWith(`${PREFIX}/providers/`) && method === 'POST' && providerManagement) {
      const action = pathname.slice(`${PREFIX}/providers/`.length)
      const handler = { save: 'save', remove: 'remove', test: 'test', discover: 'discover',
        saveCustom: 'saveCustom', removeCustom: 'removeCustom', 'custom/save': 'saveCustom', 'custom/remove': 'removeCustom' }[action]
      const body = await readBody(req, 128 * 1024)
      if (pausedProvider(String(body.providerId ?? '').trim())) throw eacUnavailable()
      if (body.providerId === 'ofm_local') throw fail(403, msg(req, 'OFM Local 由本地工坊管理', 'OFM Local is managed by Local Studio'))
      if (!handler) throw fail(404, msg(req, '供应商操作不存在', 'Provider operation not found'))
      const controller = new AbortController()
      const abort = () => controller.abort()
      res.once('close', abort)
      try { json(res, 200, await providerManagement[handler](body, controller.signal)) }
      finally { res.removeListener('close', abort) }
    } else if (pathname === `${PREFIX}/subscriptions` && method === 'GET' && subscriptions) {
      json(res, 200, { accounts: accountsWithHealth(subscriptions.list(), stores.stats.get()) })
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
        try {
          const account = await subscriptions.refreshQuota({ ...body, signal: controller.signal })
          // Optional stats must never interfere with the real quota refresh.
          try { observeQuota(stores.stats, account) } catch { /* keep the reading without a forecast */ }
        }
        finally { res.removeListener('close', abort) }
      } else throw fail(404, msg(req, '订阅操作不存在', 'Subscription operation not found'))
      runtime.syncAggregateCatalog()
      json(res, 200, { accounts: accountsWithHealth(subscriptions.list(), stores.stats.get()) })
    } else if (method === 'GET' && pathname === `${PREFIX}/quota`) {
      json(res, 200, await quotaCenter.view())
    } else if (method === 'POST' && pathname === `${PREFIX}/quota/refresh`) {
      if (!sessionAuthenticated(req)) throw fail(403, msg(req, '刷新额度需要已登录的本地管理会话', 'Refreshing quota requires a signed-in local management session'))
      const body = await readBody(req, 32 * 1024)
      const controller = new AbortController()
      const abort = () => controller.abort()
      res.once('close', abort)
      try {
        await quotaCenter.refresh({ signal: controller.signal,
          includeSubscriptions: body?.includeSubscriptions !== false,
          includeNative: body?.includeNative !== false,
          includeLegacy: body?.includeLegacy !== false })
        if (!controller.signal.aborted) json(res, 200, await quotaCenter.view())
      } finally { res.removeListener('close', abort) }
    } else if (method === 'POST' && pathname === `${PREFIX}/quota/settings`) {
      if (!sessionAuthenticated(req)) throw fail(403, msg(req, '修改额度提醒需要已登录的本地管理会话', 'Changing quota alerts requires a signed-in local management session'))
      const body = await readBody(req, 32 * 1024)
      quotaCenter.setSettings(body)
      json(res, 200, await quotaCenter.view())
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
    } else if (method === 'GET' && pathname === `${PREFIX}/channels/preferences`) {
      json(res, 200, { preferences: normalizeChannelPreferences(stores.settings.get().channelPreferences) })
    } else if (method === 'POST' && pathname === `${PREFIX}/channels/preferences`) {
      const body = await readBody(req, 64 * 1024)
      const preferences = normalizeChannelPreferences(body)
      persist({ channelPreferences: preferences })
      json(res, 200, { preferences })
    } else if (method === 'POST' && pathname === `${PREFIX}/channels/rpc` && channels) {
      // 渠道备份导入包含多账号凭据，仍限制总大小，但不能套设置表单的 16KB。
      const body = await readBody(req, 8 * 1024 * 1024)
      if (body?.method !== 'gateway.setEnabled' && !COMPATIBILITY_CHANNEL_METHODS.has(body?.method)
        && !sessionAuthenticated(req)) {
        throw fail(403, msg(req, '修改渠道账号或凭据需要已登录的本地管理会话',
          'Changing channel accounts or credentials requires a signed-in local management session'))
      }
      if (body.method === 'gateway.getEnabled' || body.method === 'gateway.setEnabled') {
        if (body.method === 'gateway.setEnabled') {
          if (!sessionAuthenticated(req)) {
            throw fail(403, msg(req, '切换推理服务状态需要已登录的本地管理会话', 'Toggling inference requires a signed-in local management session'))
          }
          if (typeof body.payload?.enabled !== 'boolean') throw fail(400, msg(req, 'enabled 必须是布尔值', 'enabled must be a boolean'))
          persist({ enabled: body.payload.enabled })
          await onSettingsChanged()
        }
        const base = new URL(info().baseUrl)
        json(res, 200, { ok: true, value: {
          enabled: stores.settings.get().enabled !== false, running: stores.settings.get().enabled !== false,
          blockedByEnv: false, address: { host: base.hostname, port: Number(base.port) },
          apiKey: { value: stores.settings.get().forwardKey, path: `${info().dataDir}/settings.json`, fromEnv: false },
          models: visibleModelRows(runtime.publicModelRows(), readAccess(), runtime.state().catalog), modelsSource: 'catalog',
        } })
      } else {
        const controller = new AbortController()
        const abort = () => controller.abort()
        res.once('close', abort)
        try {
          const result = await channels.rpc(body, controller.signal)
          if (body.method === 'account.list' && result?.ok === true && Array.isArray(result.value?.accounts)) {
            const accounts = accountsWithHealth(result.value.accounts, stores.stats.get(), Date.now(), 'channel')
            return json(res, 200, { ...result, value: { ...result.value, accounts } })
          }
          json(res, 200, result)
        } finally { res.removeListener('close', abort) }
      }
    } else if (eac && pathname.startsWith(`${PREFIX}/eac/`)) {
      const params = new URL(req.url, 'http://localhost').searchParams
      const route = pathname.slice(PREFIX.length)
      let result
      if (method === 'GET' && route === '/eac/status') {
        const auth = await eac.status()
        const aggregate = readAggregate()
        // Use the dispatcher's local configuration rules. Never return its
        // credentials, headers or endpoint, and don't probe a remote provider.
        result = { ...auth, eacConfigured: false, eacMaintenance: EAC_PAUSED }
      }
      else if (method === 'GET' && route === '/eac/diagnostics') result = eacNetworkDiagnostics({ auth: await eac.status(), settings: stores.settings.get() })
      else if (method === 'GET' && route === '/eac/login/poll') result = await eac.poll(params.get('link') ?? '')
      else if (method === 'GET' && route === '/eac/pool') result = await eac.pool()
      else if (method === 'POST') {
        await readBody(req)
        if (route === '/eac/login/start') result = await eac.start()
        else if (route === '/eac/login/open') result = await eac.open(params.get('link') ?? '')
        else if (route === '/eac/login/cancel') result = eac.cancel(params.get('link') ?? '')
        else if (route === '/eac/logout') result = await eac.logout()
      }
      if (result === undefined) throw fail(404, msg(req, 'EAC 接口不存在', 'EAC endpoint not found'))
      if (result.error || result.status === 'expired') {
        const failure = eacLoginFailure(result)
        json(res, failure.status, failure.body)
        return
      }
      if (result.ok === false) throw fail(500, msg(req, '无法移除本地授权', 'Unable to remove local authorization'))
      json(res, 200, result)
    } else if (method === 'GET' && pathname === `${PREFIX}/disclaimer`) {
      json(res, 200, { ...DISCLAIMER, acknowledged: disclaimerAcknowledged(stores.settings.get()) })
    } else if (method === 'POST' && pathname === `${PREFIX}/disclaimer/ack`) {
      persist({ disclaimerAck: DISCLAIMER_VERSION })
      json(res, 200, { ok: true, acknowledged: true })
    } else if (method === 'POST' && pathname === `${PREFIX}/settings`) {
      const body = await readBody(req)
      const privileged = sessionAuthenticated(req)
      if (!privileged && Object.keys(body).some(key => PRIVILEGED_SETTINGS_KEYS.has(key))) {
        throw fail(403, msg(req, '修改该安全设置需要已登录的本地管理会话', 'Changing this security setting requires a signed-in local management session'))
      }
      const currentSettings = stores.settings.get()
      const patch = validateSettings(body, langOf(req), currentSettings.egress ?? {}, currentSettings)
      persist(patch)
      await onSettingsChanged()
      json(res, 200, { settings: managementSettings(stores.settings.get(), privileged), lan: info().lan })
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
      sessions.clear()
      privilegedSessions.clear()
      if (until) sessions.set(id, until)
      if (until && privileged) privilegedSessions.add(id)
      bootstrap = null
      json(res, 200, { key: stores.settings.get().forwardKey })
    } else if (method === 'GET' && pathname === `${PREFIX}/gateway/keys`) {
      try {
        const usage = stores.stats?.get?.().gatewayKeys ?? {}
        json(res, 200, { keys: listGatewayKeys(stores.settings.get().gatewayKeys ?? []).map(key => ({
          ...key, ...(usage[key.id] && typeof usage[key.id] === 'object' ? { usage: usage[key.id] } : {}),
        })) })
      }
      catch { throw fail(500, msg(req, '已保存的网关 Key 数据无效', 'Stored gateway keys are invalid')) }
    } else if (method === 'POST' && pathname === `${PREFIX}/gateway/keys`) {
      if (!sessionAuthenticated(req)) throw fail(403, msg(req, '创建网关 Key 需要已登录的本地管理会话', 'Creating a gateway key requires a signed-in local management session'))
      const body = await readBody(req, 32 * 1024)
      let created
      try { created = createGatewayKey(stores.settings.get().gatewayKeys ?? [], body) }
      catch (error) { throw fail(400, msg(req, String(error?.message ?? error), String(error?.message ?? error))) }
      persist({ gatewayKeys: created.records })
      json(res, 200, { key: created.key, metadata: created.metadata, keys: listGatewayKeys(created.records) })
    } else if (method === 'POST' && pathname === `${PREFIX}/gateway/keys/revoke`) {
      if (!sessionAuthenticated(req)) throw fail(403, msg(req, '撤销网关 Key 需要已登录的本地管理会话', 'Revoking a gateway key requires a signed-in local management session'))
      const body = await readBody(req, 32 * 1024)
      let records
      try { records = revokeGatewayKey(stores.settings.get().gatewayKeys ?? [], body?.id) }
      catch (error) { throw fail(error?.code === 'NOT_FOUND' ? 404 : 400, msg(req, String(error?.message ?? error), String(error?.message ?? error))) }
      persist({ gatewayKeys: records })
      json(res, 200, { keys: listGatewayKeys(records) })
    } else if (method === 'POST' && pathname === `${PREFIX}/models/refresh`) {
      const body = await readBody(req)
      if (body.probe !== undefined && typeof body.probe !== 'boolean') throw fail(400, msg(req, 'probe 必须是布尔值', 'probe must be a boolean'))
      const requested = body.probe === true
      if (requested && !sessionAuthenticated(req)) {
        throw fail(403, msg(req, '主动探测模型需要已登录的本地管理会话', 'Active model probing requires a signed-in local management session'))
      }
      const { sources, probe } = await runtime.refreshCatalog({ probe: requested, force: requested, report: true })
      // A plain refresh may share an in-flight probe. Reply according to this request.
      json(res, 200, { ...summary(req), sources, ...(requested ? { probe } : {}) })
    } else if (method === 'POST' && pathname === `${PREFIX}/models/test`) {
      const body = await readBody(req)
      if (pausedSelection(body?.model, stores.settings.get().combos)) throw eacUnavailable()
      if (stores.settings.get().enabled === false) throw fail(503, msg(req, '推理服务已暂停，请先在服务设置中启用', 'Inference service paused; enable it in settings first'))
      if (typeof body.model !== 'string' || body.model.length > 300) throw fail(400, msg(req, '请选择有效模型', 'Select a valid model'))
      const controller = new AbortController()
      const abort = () => controller.abort()
      res.once('close', abort)
      try {
        // API callers may choose from the tested model's own effort menu.
        const effort = typeof body.effort === 'string' && body.effort !== '' ? body.effort : undefined
        const result = await runtime.testModel(body.model, effort, { signal: controller.signal })
        if (!controller.signal.aborted) json(res, 200, result)
      } catch (error) {
        if (!controller.signal.aborted) throw fail(error.status === 404 ? 404 : error.code === 'TIMEOUT' ? 504 : 502, String(error.message ?? msg(req, '模型测试失败', 'Model test failed')))
      } finally {
        res.removeListener('close', abort)
      }
    } else throw fail(404, msg(req, '管理接口不存在', 'Management endpoint not found'))
  }

  return {
    workbench, library, // Host-only composition; neither object enters a DTO.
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
      const malformedSource = [referer, origin].some(value => {
        if (value === undefined) return false
        if (typeof value !== 'string') return true
        try {
          const parsed = new URL(value)
          return !['http:', 'https:'].includes(parsed.protocol) || parsed.host !== req.headers.host
        } catch { return true }
      })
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
      else if ((malformedSource || structuralRejection(req) !== undefined) && MEDIA_ROUTE.test(pathname)) mediaFailure(res, c10Fault('management_forbidden'))
      else if (malformedSource || structuralRejection(req) !== undefined) json(res, 403, { error: msg(req, '管理接口仅允许本机同源访问', 'Management API allows only same-origin local access') })
      else if (asset) {
        if (req.method !== 'GET' && req.method !== 'HEAD') json(res, 405, { error: msg(req, '资源仅支持 GET 或 HEAD', 'Resource supports only GET or HEAD') })
        else {
          res.writeHead(200, { ...SECURITY_HEADERS, 'content-type': asset.type })
          res.end(req.method === 'HEAD' ? undefined : asset.body)
        }
      } else {
        try { await route(req, res, pathname) } catch (error) {
          if (MEDIA_ROUTE.test(pathname)) {
            if (!req.aborted) mediaFailure(res, error)
            return true
          }
          if (pathname === `${PREFIX}/engine/optional` || pathname.startsWith(`${PREFIX}/engine/optional/`) || optionalWorkbench && (
            pathname === `${PREFIX}/engine/start` || pathname === `${PREFIX}/engine/refresh` || pathname.startsWith(`${PREFIX}/engine/ui`)
          )) {
            if (!res.destroyed && !res.headersSent) { const failure = workbenchHttpFailure(error); json(res, failure.status, { error: failure.error }) }
            return true
          }
          if (!res.destroyed && !res.headersSent && error?.code === EAC_PAUSED.code) {
            json(res, 503, { error: EAC_PAUSED.message, code: EAC_PAUSED.code })
          } else if (!res.destroyed && !res.headersSent) json(res, error.statusCode ?? 500, {
            error: error.statusCode ? (langOf(req) === 'en' ? error.en ?? error.message : error.message) : msg(req, '管理操作失败，请查看服务日志', 'Management operation failed; check service logs'),
            ...['ROUTING_PERSIST_FAILED', 'ROUTING_NAME_EXISTS'].includes(error.code) ? { code: error.code } : {},
          })
        }
      }
      return true
    },
    dispose() { desktopUpdate.close(); quotaCenter.close(); closed = true; bootstrap = null; sessions.clear(); privilegedSessions.clear(); return workbench?.dispose() },
  }
}
