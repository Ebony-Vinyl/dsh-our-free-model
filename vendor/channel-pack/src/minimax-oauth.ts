/**
 * MiniMax Code 的 OAuth **设备码 + PKCE** 登录流程。
 *
 * ## 为什么用设备码而不是本地回调
 *
 * ## ⚠️ 最容易踩的坑：`pending` 是 **HTTP 200**
 *
 * OAuth 标准的设备码轮询用 **400 + `error=authorization_pending`** 表示「还在等」，
 * 而 MiniMax 的账号服务用 **200 + `status=pending`**。
 * 只认标准形态会**立刻抛错**，用户来不及授权。
 * 故**两种形态都必须认**（asar `oauth-client.js:70-114` 也是分开处理的）。
 */

import { discardResponseBody } from '../../../src/response-body.js'
import { createHash, randomBytes } from 'node:crypto'
import {
  MINIMAX,
  MINIMAX_DEVICE_CODE_PATH,
  MINIMAX_OAUTH_TIMEOUT_MS,
  MINIMAX_TOKEN_PATH,
  type MinimaxProduct,
} from './minimax-product.js'
import {
  decodeJwtExpMs,
  decodeJwtSub,
  type MinimaxCredential,
} from './minimax.js'

/** 用户拒绝授权。 */
export class MinimaxLoginCancelledError extends Error {
  constructor(message = '用户取消了 MiniMax 授权') {
    super(message)
    this.name = 'MinimaxLoginCancelledError'
  }
}

/** 设备码过期。 */
export class MinimaxLoginExpiredError extends Error {
  constructor(message = 'MiniMax 设备码已过期，请重新登录') {
    super(message)
    this.name = 'MinimaxLoginExpiredError'
  }
}

/** 设备码授权会话。 */
export interface MinimaxDeviceAuthorization {
  deviceCode: string
  /** MiniMax also issues an authorization that polls with user_code. */
  pollByUserCode?: boolean
  codeVerifier: string
  userCode: string
  verificationUri: string
  /** 含 `user_code` 的完整授权链接（**优先用它**，用户点开即完成）。 */
  verificationUriComplete: string
  expiresInSec: number
  /** ⚠️ 单位是**秒**（asar 里有一处 `/1000` 换算，仅用于 `user_code` 轮询分支）。 */
  intervalSec: number
}

// 和登录窗口共用十分钟上限。只在服务端未返回任何时限时使用。
const DEFAULT_DEVICE_LIFETIME_SEC = 10 * 60

/** 读非空字符串。 */
function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

/** 读正数。 */
function positiveNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
}

/** 构造设备码请求体（PKCE S256）。 */
export function buildMinimaxDeviceCodeBody(
  codeChallenge: string,
  product: MinimaxProduct = MINIMAX,
): URLSearchParams {
  return new URLSearchParams({
    client_id: product.clientId,
    scope: product.scope,
    audience: product.audience,
    code_challenge: codeChallenge,
    code_challenge_method: 'S256',
  })
}

/** 构造轮询请求体。 */
export function buildMinimaxPollBody(
  auth: MinimaxDeviceAuthorization,
  product: MinimaxProduct = MINIMAX,
): URLSearchParams {
  return new URLSearchParams({
    grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
    ...(auth.pollByUserCode ? { user_code: auth.userCode } : { device_code: auth.deviceCode }),
    client_id: product.clientId,
    code_verifier: auth.codeVerifier,
  })
}

/** 构造续期请求体。 */
export function buildMinimaxRefreshBody(
  refreshToken: string,
  product: MinimaxProduct = MINIMAX,
): URLSearchParams {
  return new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    client_id: product.clientId,
    scope: product.scope,
    audience: product.audience,
  })
}

/** 解析设备码响应；形状不对返回 undefined。 */
export function parseMinimaxDeviceAuthorization(
  payload: unknown,
): MinimaxDeviceAuthorization | undefined {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return undefined
  const record = payload as Record<string, unknown>
  const deviceCode = nonEmptyString(record.device_code)
  const userCode = nonEmptyString(record.user_code)
  const verificationUri = nonEmptyString(record.verification_uri)
    ?? nonEmptyString(record.verification_url)
  const expiredIn = positiveNumber(record.expired_in)
  const byUserCode = deviceCode === undefined && userCode !== undefined && expiredIn !== undefined
  const alternativeExpiry = expiredIn === undefined ? undefined
    : expiredIn < 1e12 ? expiredIn : Math.ceil((expiredIn - Date.now()) / 1000)
  const expiresInSec = record.expires_in === undefined && record.expired_in === undefined
    ? DEFAULT_DEVICE_LIFETIME_SEC
    : positiveNumber(record.expires_in) ?? positiveNumber(alternativeExpiry)
  if ((!deviceCode && !byUserCode) || userCode === undefined
    || verificationUri === undefined || expiresInSec === undefined) {
    return undefined
  }
  // 以 user_code 轮询的变体使用毫秒。标准 device_code 使用秒。
  const interval = positiveNumber(record.interval)
  const intervalSec = byUserCode && interval !== undefined ? interval / 1000 : interval ?? 5
  return {
    deviceCode: deviceCode ?? userCode,
    ...(byUserCode ? { pollByUserCode: true } : {}),
    codeVerifier: '',
    userCode,
    verificationUri,
    verificationUriComplete: nonEmptyString(record.verification_uri_complete) ?? verificationUri,
    expiresInSec,
    intervalSec,
  }
}

/**
 * 解析令牌响应（轮询与续期共用）。
 *
 * 要求 access_token 与正数 expires_in。refresh_token、token_type 与
 * scope 缺失时沿用 Magpie 的兼容方式，已提供的 token_type 和 scope
 * 仍检查；续期响应未返回 refresh_token 时保留上一个值。
 */
export function parseMinimaxTokenGrant(
  payload: unknown,
  previousRefreshToken?: string,
  product: MinimaxProduct = MINIMAX,
): MinimaxCredential {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    throw new Error('MiniMax 令牌响应不是对象')
  }
  const record = payload as Record<string, unknown>
  const accessToken = nonEmptyString(record.access_token)
  const refreshToken = nonEmptyString(record.refresh_token) ?? previousRefreshToken
  const tokenType = nonEmptyString(record.token_type)
  const expiresInSec = positiveNumber(record.expires_in)
  if (accessToken === undefined) throw new Error('MiniMax 令牌响应缺少 access_token')
  if (tokenType !== undefined && tokenType.toLowerCase() !== 'bearer') {
    throw new Error('MiniMax 令牌响应的 token_type 不是 Bearer')
  }
  if (expiresInSec === undefined) throw new Error('MiniMax 令牌响应缺少 expires_in')

  const rawScope = record.scope
  const scope = typeof rawScope === 'string' ? rawScope : ''
  // 显式返回 scope 时核对授权范围；部分上游成功响应省略该字段。
  if (scope !== '' && !scope.split(/\s+/u).filter(Boolean).includes(product.scope)) {
    throw new Error(`MiniMax 令牌响应的 scope 不含 ${product.scope}`)
  }

  // ⚠️ **过期时间以 `expires_in` 为准，不能指望从 token 里解** ——
  // 实测 access_token **不是 JWT**（`mmoat_` 前缀、60 字符、0 个点）。
  // 若这里改成「优先解 JWT」并在解不出时**不写** `expires_at`，
  // 过期时间会彻底丢失、账号永远显示「未知」。
  const expiresAt = Date.now() + expiresInSec * 1000
  // JWT 路径仅作兜底兼容（上游将来改发 JWT 时用），当前恒不命中。
  const fromJwt = decodeJwtExpMs(accessToken)
  const accountId = decodeJwtSub(accessToken)

  return {
    access_token: accessToken,
    ...(refreshToken === undefined ? {} : { refresh_token: refreshToken }),
    token_type: 'Bearer',
    // JWT 声称更长时不能覆盖上游 expires_in；较短的 JWT 到期时间仍应尊重。
    expires_at: String(fromJwt === undefined ? expiresAt : Math.min(fromJwt, expiresAt)),
    scope,
    ...accountId === undefined ? {} : { account_id: accountId },
  }
}

/** 生成 PKCE code_verifier / code_challenge。 */
export function createMinimaxPkce(): { codeVerifier: string; codeChallenge: string } {
  const codeVerifier = randomBytes(32).toString('base64url')
  const codeChallenge = createHash('sha256').update(codeVerifier, 'ascii').digest('base64url')
  return { codeVerifier, codeChallenge }
}

/** 申请设备码。 */
export async function startMinimaxDeviceAuthorization(
  fetcher: typeof fetch = fetch,
  product: MinimaxProduct = MINIMAX,
): Promise<MinimaxDeviceAuthorization> {
  const pkce = createMinimaxPkce()
  const response = await fetcher(`${product.accountHost}${MINIMAX_DEVICE_CODE_PATH}`, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: buildMinimaxDeviceCodeBody(pkce.codeChallenge, product),
    signal: AbortSignal.timeout(MINIMAX_OAUTH_TIMEOUT_MS),
  })
  if (!response.ok) {
    discardResponseBody(response)
    throw new Error(`MiniMax 设备码申请失败（HTTP ${response.status}）`)
  }
  const parsed = parseMinimaxDeviceAuthorization(await response.json().catch(() => undefined))
  if (parsed === undefined) throw new Error('MiniMax 设备码响应无法解析')
  return { ...parsed, codeVerifier: pkce.codeVerifier }
}

/** 轮询选项。 */
export interface PollMinimaxOptions {
  fetcher?: typeof fetch
  /** 可注入的 sleep（测试用）。 */
  sleep?: (ms: number) => Promise<void>
  /** 可注入的时钟（测试用）。 */
  now?: () => number
  signal?: AbortSignal
  product?: MinimaxProduct
}

/**
 * 轮询直到拿到令牌。
 *
 * ⚠️ **两种「还在等」的形态都要认**（见文件头注释）。
 */
export async function pollMinimaxDeviceToken(
  auth: MinimaxDeviceAuthorization,
  options: PollMinimaxOptions = {},
): Promise<MinimaxCredential> {
  const fetcher = options.fetcher ?? fetch
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const now = options.now ?? Date.now
  const product = options.product ?? MINIMAX
  const deadline = now() + auth.expiresInSec * 1000
  let intervalMs = auth.intervalSec * 1000
  let failures = 0
  // 轮询允许有限次重试；刷新令牌接口不重试，避免重复消费一次性令牌。
  const pause = async (delay: number): Promise<void> => {
    const ms = Math.max(0, Math.min(delay, deadline - now()))
    const signal = options.signal
    signal?.throwIfAborted()
    if (options.sleep === undefined) {
      await new Promise<void>((resolve, reject) => {
        const finish = (): void => { signal?.removeEventListener('abort', abort); resolve() }
        const abort = (): void => { clearTimeout(timer); signal?.removeEventListener('abort', abort); reject(signal?.reason) }
        const timer = setTimeout(finish, ms)
        if (signal?.aborted) abort()
        else signal?.addEventListener('abort', abort, { once: true })
      })
      return
    }
    const sleeping = sleep(ms)
    if (!signal) { await sleeping; return }
    await new Promise<void>((resolve, reject) => {
      const abort = (): void => { signal.removeEventListener('abort', abort); reject(signal.reason) }
      signal.addEventListener('abort', abort, { once: true })
      sleeping.then(() => { signal.removeEventListener('abort', abort); resolve() }, error => { signal.removeEventListener('abort', abort); reject(error) })
      if (signal.aborted) abort()
    })
  }
  const retryPause = async (): Promise<void> => {
    await pause(Math.max(intervalMs, Math.min(30_000, Math.max(intervalMs, 1_000) * 2 ** failures)))
  }

  while (now() < deadline) {
    options.signal?.throwIfAborted()
    const timeout = AbortSignal.timeout(Math.max(1, Math.min(MINIMAX_OAUTH_TIMEOUT_MS, deadline - now())))
    let response: Response | undefined
    let body: unknown
    try {
      response = await fetcher(`${product.accountHost}${MINIMAX_TOKEN_PATH}`, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: buildMinimaxPollBody(auth, product),
        signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
      })
      // 收到响应头后仍可能断线，读取正文也属于本次网络请求。
      body = await response.json()
    } catch (error) {
      options.signal?.throwIfAborted()
      if (now() >= deadline) throw new MinimaxLoginExpiredError()
      const candidate = error as { name?: unknown; code?: unknown; cause?: { code?: unknown } }
      const code = candidate?.code ?? candidate?.cause?.code
      const transient = error instanceof TypeError || candidate?.name === 'TimeoutError'
        || (candidate?.name === 'ChannelNetworkError' && (code === 'TRANSPORT' || code === 'TIMEOUT'))
        || ['ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'ECONNREFUSED', 'EAI_AGAIN'].includes(String(code))
      const status = response?.status
      const retryable = status === 400 || status === 408 || status === 429 || (status !== undefined && status >= 500)
      if (!retryable && response && !response.ok) throw new Error(`MiniMax 授权失败（HTTP ${status}）`)
      if (!transient && !(retryable && error instanceof SyntaxError)) throw error
      if (++failures > 3) {
        if (status !== undefined) throw new Error(`MiniMax 授权服务暂时不可用（HTTP ${status}）`)
        throw error
      }
      await retryPause()
      continue
    }
    options.signal?.throwIfAborted()
    if (now() >= deadline) throw new MinimaxLoginExpiredError()
    const record = typeof body === 'object' && body !== null && !Array.isArray(body)
      ? body as Record<string, unknown>
      : {}
    const status = nonEmptyString(record.status)
    const error = nonEmptyString(record.error)
    // 供应商 status 和标准 OAuth error 都可能携带终态，优先于 HTTP 状态与令牌。
    if (error === 'access_denied' || error === 'denied' || status === 'denied' || status === 'access_denied') {
      throw new MinimaxLoginCancelledError()
    }
    if (error === 'expired_token' || error === 'expired' || status === 'expired' || status === 'expired_token') {
      throw new MinimaxLoginExpiredError()
    }
    if (error === 'authorization_pending' || error === 'slow_down'
      || (!error && response.ok && (status === 'pending' || status === 'slow_down'))) {
      failures = 0
      if ((error ?? status) === 'slow_down') intervalMs += 5000
      await pause(intervalMs)
      continue
    }
    const refused = error === 'invalid_grant' || error === 'invalid_client' || error === 'unauthorized_client'
    if (!refused && (response.status === 408 || response.status === 429 || response.status >= 500)) {
      if (++failures > 3) throw new Error(`MiniMax 授权服务暂时不可用（HTTP ${response.status}）`)
      await retryPause()
      continue
    }
    if (error || !response.ok) throw new Error(`MiniMax 授权失败（HTTP ${response.status}）`)
    return parseMinimaxTokenGrant(body, undefined, product)
  }
  throw new MinimaxLoginExpiredError()
}

/** 仅保留固定分类和状态码，响应原文可能包含凭据。 */
export class MinimaxRefreshResponseError extends Error {
  constructor(status: number, readonly terminal: boolean) {
    super(`MiniMax 续期失败（HTTP ${status}）`)
  }
}

/** 续期。 */
export async function refreshMinimaxCredential(
  refreshToken: string,
  fetcher: typeof fetch = fetch,
  product: MinimaxProduct = MINIMAX,
): Promise<MinimaxCredential> {
  const response = await fetcher(`${product.accountHost}${MINIMAX_TOKEN_PATH}`, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: buildMinimaxRefreshBody(refreshToken, product),
    signal: AbortSignal.timeout(MINIMAX_OAUTH_TIMEOUT_MS),
  })
  const body: unknown = await response.json().catch(() => undefined)
  const reason = typeof body === 'object' && body !== null
    ? nonEmptyString((body as Record<string, unknown>).error)
    : undefined
  if (!response.ok || reason) {
    // 429、5xx 或网络证书过期等临时故障不能把账号写成不可续期。
    const terminal = (response.ok || [400, 401, 403].includes(response.status))
      && /^(?:invalid_grant|invalid_refresh_token|(?:refresh_token_|token_)?(?:expired|revoked)|expired_token)$/i.test(reason ?? '')
    throw new MinimaxRefreshResponseError(response.status, terminal)
  }
  return parseMinimaxTokenGrant(body, refreshToken, product)
}
