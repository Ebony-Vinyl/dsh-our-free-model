import type { QoderCredential } from './qoder.js'
import { discardResponseBody } from '../../../src/response-body.js'
import { QoderEncryptedInfer } from './qoder-wasm.js'
import type { QoderFallbackModel, QoderModelPromotion, QoderProduct } from './qoder-product.js'

export const QODER_CATALOG_PATH = '/algo/api/v2/model/list'
export const QODER_CATALOG_SCENE = 'chat'

const QODER_CATALOG_TIMEOUT_MS = 15_000
const DEFAULT_CONTEXT_WINDOW = 200_000

export interface QoderLiveCatalog {
  models: readonly QoderFallbackModel[]
  refreshedAt: number
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function readString(source: Record<string, unknown>, key: string): string | undefined {
  const value = source[key]
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function readNumber(source: Record<string, unknown>, key: string): number | undefined {
  const value = source[key]
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return undefined
}

function readStringField(source: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = readString(source, key)
    if (value !== undefined) return value
  }
  return undefined
}

function readNumberField(source: Record<string, unknown>, ...keys: string[]): number | undefined {
  for (const key of keys) {
    const value = readNumber(source, key)
    if (value !== undefined) return value
  }
  return undefined
}

function readContextWindow(entry: Record<string, unknown>): number {
  const tiers = asRecord(entry.context_config)
  let max = 0
  if (tiers !== undefined) {
    for (const tier of Object.values(tiers)) {
      const record = asRecord(tier)
      if (record === undefined) continue
      const tokens = readNumber(record, 'token_count')
      if (tokens !== undefined && tokens > max) max = tokens
    }
  }
  if (max > 0) return max
  const maxInput = readNumber(entry, 'max_input_tokens')
  return maxInput !== undefined && maxInput > 0 ? maxInput : DEFAULT_CONTEXT_WINDOW
}

function readThinking(entry: Record<string, unknown>): Pick<QoderFallbackModel, 'efforts' | 'defaultEffort' | 'supportsDisable'> {
  const thinking = asRecord(entry.thinking_config)
  if (thinking === undefined) return {}
  const enabled = asRecord(thinking.enabled)
  const effortsRaw = enabled === undefined ? undefined : asRecord(enabled.efforts)
  const efforts = effortsRaw === undefined ? [] : Object.keys(effortsRaw)
  let defaultEffort: string | undefined
  if (effortsRaw !== undefined) {
    for (const key of Object.keys(effortsRaw)) {
      const record = asRecord(effortsRaw[key])
      if (record?.is_default === true) {
        defaultEffort = key
        break
      }
    }
  }
  return {
    ...efforts.length > 0 ? { efforts } : {},
    ...defaultEffort !== undefined ? { defaultEffort } : {},
    ...thinking.disabled !== undefined ? { supportsDisable: true } : {},
  }
}

function readPromotion(entry: Record<string, unknown>): QoderModelPromotion | undefined {
  // Upstream Qoder catalogs occasionally spell `promotion` as `prommotion`
  // (observed in ofm-extensions/packages/qoder/protocol.mjs).
  const promotion = asRecord(entry.promotion) ?? asRecord(entry.prommotion)
  if (promotion === undefined) return undefined
  const active = promotion.active === true
  const discountFactor = readNumberField(promotion, 'discount_factor', 'discountFactor')
  const beforePromotionPriceFactor = readNumberField(
    promotion,
    'before_promotion_price_factor',
    'beforePromotionPriceFactor',
  )
  const windowStart = readStringField(promotion, 'window_start', 'windowStart')
  const windowEnd = readStringField(promotion, 'window_end', 'windowEnd')
  const badge = asRecord(promotion.badge)
  const badgeZh = badge === undefined ? undefined : readString(badge, 'zh')
  return {
    active,
    ...discountFactor !== undefined ? { discountFactor } : {},
    ...beforePromotionPriceFactor !== undefined ? { beforePromotionPriceFactor } : {},
    ...windowStart !== undefined ? { windowStart } : {},
    ...windowEnd !== undefined ? { windowEnd } : {},
    ...badgeZh !== undefined ? { badgeZh } : {},
  }
}

function mapCatalogEntry(raw: unknown): QoderFallbackModel | undefined {
  const entry = asRecord(raw)
  if (entry === undefined || entry.enable === false) return undefined
  const id = readString(entry, 'key')
  const name = readString(entry, 'display_name')
  if (id === undefined || name === undefined) return undefined
  const promotion = readPromotion(entry)
  const priceFactor = readNumberField(entry, 'price_factor', 'priceFactor')
  const beforePromotionPriceFactor = promotion?.beforePromotionPriceFactor
    ?? readNumberField(entry, 'before_promotion_price_factor', 'beforePromotionPriceFactor')
  const originalPriceFactor = readNumberField(
    entry,
    'original_price_factor',
    'originalPriceFactor',
  ) ?? beforePromotionPriceFactor
  const rawIsFree = (entry.is_free ?? entry.isFree) === true
  const hasPaidPromotionBase = promotion?.active === true && (beforePromotionPriceFactor ?? 0) > 0
  const isFree = priceFactor === undefined
    ? (rawIsFree ? true : undefined)
    : (priceFactor === 0 && !hasPaidPromotionBase ? true : undefined)
  return {
    id,
    name,
    contextWindow: readContextWindow(entry),
    ...entry.is_vl === undefined ? {} : { supportsImage: entry.is_vl === true },
    ...entry.is_reasoning === undefined ? {} : { supportsThinking: entry.is_reasoning === true },
    ...isFree === undefined ? {} : { isFree },
    ...priceFactor === undefined ? {} : { priceFactor },
    ...originalPriceFactor === undefined ? {} : { originalPriceFactor },
    ...promotion === undefined ? {} : { promotion },
    ...readThinking(entry),
  }
}

export function parseQoderCatalog(body: unknown): QoderFallbackModel[] {
  const root = asRecord(body)
  if (root === undefined) return []
  const scene = root[QODER_CATALOG_SCENE]
  if (!Array.isArray(scene)) return []
  const seen = new Set<string>()
  const models: QoderFallbackModel[] = []
  for (const raw of scene) {
    const model = mapCatalogEntry(raw)
    if (model === undefined || seen.has(model.id)) continue
    seen.add(model.id)
    models.push(model)
  }
  return models
}

export async function fetchQoderLiveCatalog(
  credential: QoderCredential | undefined,
  product: QoderProduct,
  fetchImpl: typeof fetch = fetch,
  now: () => number = Date.now,
): Promise<QoderLiveCatalog | undefined> {
  if (credential === undefined) return undefined
  const token = credential.security_oauth_token ?? credential.access_token
  const machineId = credential.machine_id
  if (typeof token !== 'string' || token.length === 0) return undefined
  if (typeof machineId !== 'string' || machineId.length === 0) return undefined
  if (typeof credential.uid !== 'string' || credential.uid.length === 0) return undefined

  let client: QoderEncryptedInfer | undefined
  try {
    client = await QoderEncryptedInfer.create({
      user: { uid: credential.uid, securityOauthToken: token },
      machineId,
      metadata: { ...product.clientMetadata },
      host: product.encryptedInferBase,
    })
    const request = client.prepareAuthRequest({
      endpoint: product.encryptedInferBase,
      path: QODER_CATALOG_PATH,
      method: 'GET',
    })
    const response = await fetchImpl(request.url, {
      method: 'GET',
      headers: request.headers,
      signal: AbortSignal.timeout(QODER_CATALOG_TIMEOUT_MS),
    })
    if (!response.ok) {
      discardResponseBody(response)
      return undefined
    }
    const models = parseQoderCatalog(await response.json() as unknown)
    if (models.length === 0) return undefined
    return { models, refreshedAt: now() }
  } catch {
    return undefined
  } finally {
    client?.dispose()
  }
}
