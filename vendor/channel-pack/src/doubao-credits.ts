/**
 * 豆包额度读数：把「百分比窗口」翻译成 DSH 的积分余额结构。
 *
 * 豆包的额度不是「积分包」而是**按周期重置的百分比窗口**（月度 100%、活动赠送
 * 100%），服务端有时同时给 `total_amount` / `used_amount`（带千分位的字符串），
 * 有时只给 `used_percent`。这里两种形态都接受：有金额就按金额展示，没有就用
 * 百分比当基数（`unit: '%'`），绝不在缺数据时编一个总额。
 *
 * @module doubao-credits
 */

import { roundCredits, type CreditBalance, type CreditPackage } from './credits.js'
import {
  doubaoHeaders,
  parseDoubaoQuota,
  type DoubaoCredential,
  type DoubaoQuota,
} from './doubao-protocol.js'
import { DOUBAO } from './doubao-product.js'

/** 拉一次额度汇总（失败以 `error` 字段返回，不抛）。 */
export async function fetchDoubaoQuota(
  credential: DoubaoCredential,
  fetcher: typeof fetch = fetch,
): Promise<DoubaoQuota> {
  try {
    const response = await fetcher(`${DOUBAO.origin}${DOUBAO.quotaPath}`, {
      method: 'POST',
      headers: { ...doubaoHeaders(credential), 'content-type': 'application/json' },
      body: '{}',
      signal: AbortSignal.timeout(DOUBAO.requestTimeoutMs),
    })
    if (!response.ok) {
      return { windows: [], exhausted: false, error: `额度接口 HTTP ${response.status}` }
    }
    return parseDoubaoQuota(await response.json())
  } catch (error) {
    return {
      windows: [],
      exhausted: false,
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

/** ISO 时间串（毫秒 0 表示服务端没给，输出空串而不是 1970）。 */
function isoOf(ms: number): string {
  return ms > 0 ? new Date(ms).toISOString() : ''
}

/** 一个额度窗口 → 一个资源包。 */
function packageOf(window: DoubaoQuota['windows'][number]): CreditPackage {
  const hasAmount = window.totalAmount !== undefined && window.totalAmount > 0
  const total = hasAmount ? window.totalAmount! : 100
  // 有总额却缺「已用」时按百分比折算，不能把 45（百分比）当 45 额度从
  // 2100 里减掉 —— 那会得出一个看似精确、实际荒唐的剩余值。
  const used = hasAmount
    ? window.usedAmount ?? total * window.usedPercent / 100
    : window.usedPercent
  const remaining = Math.max(0, total - used)
  return {
    name: window.label,
    unit: hasAmount ? '额度' : '%',
    remaining: roundCredits(remaining),
    total: roundCredits(total),
    used: roundCredits(used),
    active: true,
    cycleStartTime: isoOf(window.startsAt),
    cycleEndTime: isoOf(window.resetsAt),
    expiredTime: '',
  }
}

/** 额度读数 → 余额（无窗口时返回 null，让 UI 显示「未获取到」而不是 0）。 */
export function doubaoBalanceOf(quota: DoubaoQuota): CreditBalance | null {
  if (quota.windows.length === 0) return null
  const packages = quota.windows.map(packageOf)
  const total = roundCredits(packages.reduce((sum, item) => sum + item.remaining, 0))
  return { total, packages, expiredTotal: 0 }
}

/** 套餐名（`免费体验` / `会员`），供卡片上的规格标签用。 */
export function doubaoPlanLabel(quota: DoubaoQuota): string | undefined {
  return quota.plan !== undefined && quota.plan !== '' ? quota.plan : undefined
}
