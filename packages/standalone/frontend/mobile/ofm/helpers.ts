import type { MobileModel, MobileStats } from '../types'
import type { LocalStudioPage, VisibilityLane } from '../../types'

export type OfmSection = 'dashboard' | 'models' | 'usage' | 'connect' | 'console'
export type UsageRange = 'today' | '7d' | '30d'
export type ModelFilter = 'all' | 'available' | 'reasoning' | 'vision' | 'unavailable'

export const LANE_ORDER: VisibilityLane[] = ['free', 'kilo', 'eac', 'subscription', 'account', 'aggregate', 'combo', 'extension']

export const LANE_META: Record<VisibilityLane, { zh: string; en: string; shortZh: string; shortEn: string }> = {
  free: { zh: '匿名免费', en: 'Anonymous free', shortZh: '匿名', shortEn: 'Free' },
  kilo: { zh: 'Kilo 免费池', en: 'Kilo free pool', shortZh: 'Kilo', shortEn: 'Kilo' },
  eac: { zh: 'EAC 协付', en: 'EAC shared', shortZh: 'EAC', shortEn: 'EAC' },
  subscription: { zh: '订阅渠道', en: 'Subscriptions', shortZh: '订阅', shortEn: 'Subs' },
  account: { zh: '原生账户', en: 'Native accounts', shortZh: '账户', shortEn: 'Account' },
  aggregate: { zh: '聚合渠道', en: 'Aggregated', shortZh: '聚合', shortEn: 'Aggregate' },
  combo: { zh: '组合路由', en: 'Combos', shortZh: '组合', shortEn: 'Combo' },
  extension: { zh: '扩展提供', en: 'Extensions', shortZh: '扩展', shortEn: 'Ext.' },
}

export function laneOf(model: MobileModel): VisibilityLane {
  if (model.visibilityLane) return model.visibilityLane
  if (model.channel === 'kilo') return 'kilo'
  if (model.channel === 'eac' || model.providerId === 'eac_models' || model.id.startsWith('eac_models/')) return 'eac'
  if (model.channel === 'anonymous') return 'free'
  if (model.channel === 'combo') return 'combo'
  if (model.channel === 'extension' || model.channel.startsWith('ext:')) return 'extension'
  if (model.channel === 'subscription' || model.channel === 'account') return model.channel
  return 'aggregate'
}

export function channelLabel(channel: string, lang: 'zh' | 'en'): string {
  if (channel === 'anonymous') return lang === 'zh' ? '匿名免费' : 'Anonymous free'
  if (channel === 'kilo') return lang === 'zh' ? 'Kilo 免费池' : 'Kilo free pool'
  if (channel === 'eac' || channel === 'eac_models') return lang === 'zh' ? 'EAC 协付' : 'EAC shared'
  return channel
}

export function compactNumber(value: number | undefined | null, lang: 'zh' | 'en'): string {
  if (value === undefined || value === null || !Number.isFinite(value)) return '—'
  const locale = lang === 'zh' ? 'zh-CN' : 'en-US'
  if (Math.abs(value) < 1000) return Math.round(value).toLocaleString(locale)
  if (Math.abs(value) < 1_000_000) return `${(value / 1000).toFixed(value >= 100_000 ? 0 : 1).replace(/\.0$/, '')}K`
  if (Math.abs(value) < 1_000_000_000) return `${(value / 1_000_000).toFixed(value >= 100_000_000 ? 0 : 1).replace(/\.0$/, '')}M`
  return `${(value / 1_000_000_000).toFixed(1).replace(/\.0$/, '')}B`
}

export function fullNumber(value: number | undefined | null, lang: 'zh' | 'en'): string {
  if (value === undefined || value === null || !Number.isFinite(value)) return '—'
  return Math.round(value).toLocaleString(lang === 'zh' ? 'zh-CN' : 'en-US')
}

export function formatContext(value: number | undefined | null, lang: 'zh' | 'en'): string {
  if (!value || !Number.isFinite(value)) return lang === 'zh' ? '未知' : 'Unknown'
  return compactNumber(value, lang)
}

export function formatDuration(ms: number | undefined | null): string {
  if (ms === undefined || ms === null || !Number.isFinite(ms)) return '—'
  if (ms < 1000) return `${Math.max(0, Math.round(ms))} ms`
  return `${(ms / 1000).toFixed(ms >= 10_000 ? 0 : 1)} s`
}

export function relativeTime(value: string | number | undefined | null, lang: 'zh' | 'en'): string {
  if (!value) return lang === 'zh' ? '未知' : 'Unknown'
  const time = typeof value === 'number' ? value : Date.parse(value)
  if (!Number.isFinite(time)) return lang === 'zh' ? '未知' : 'Unknown'
  const seconds = Math.max(0, Math.round((Date.now() - time) / 1000))
  if (seconds < 45) return lang === 'zh' ? '刚刚' : 'Just now'
  if (seconds < 3600) {
    const minutes = Math.round(seconds / 60)
    return lang === 'zh' ? `${minutes} 分钟前` : `${minutes}m ago`
  }
  if (seconds < 86400) {
    const hours = Math.round(seconds / 3600)
    return lang === 'zh' ? `${hours} 小时前` : `${hours}h ago`
  }
  const days = Math.round(seconds / 86400)
  return lang === 'zh' ? `${days} 天前` : `${days}d ago`
}

export function localDayKey(date: Date): string {
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

export function dayKeysForRange(range: UsageRange, now = new Date()): string[] {
  const count = range === 'today' ? 1 : range === '7d' ? 7 : 30
  const keys: string[] = []
  for (let index = count - 1; index >= 0; index -= 1) {
    const date = new Date(now.getFullYear(), now.getMonth(), now.getDate() - index)
    keys.push(localDayKey(date))
  }
  return keys
}

export function trendDays(stats: MobileStats | undefined, range: UsageRange): { day: string; total: number }[] {
  const values = new Map((stats?.days ?? []).map(entry => [entry.day, Number(entry.total) || 0]))
  return dayKeysForRange(range).map(day => ({ day, total: values.get(day) ?? 0 }))
}

export function shortDay(day: string, lang: 'zh' | 'en', includeWeekday = false): string {
  const parsed = new Date(`${day}T00:00:00`)
  if (!Number.isFinite(parsed.getTime())) return day.slice(5)
  if (includeWeekday) {
    return parsed.toLocaleDateString(lang === 'zh' ? 'zh-CN' : 'en-US', { month: 'numeric', day: 'numeric', weekday: 'short' })
  }
  return parsed.toLocaleDateString(lang === 'zh' ? 'zh-CN' : 'en-US', { month: 'numeric', day: 'numeric' })
}

export function sourceTotals(models: MobileModel[]): { lane: VisibilityLane; count: number; routable: number }[] {
  const totals = new Map<VisibilityLane, { lane: VisibilityLane; count: number; routable: number }>()
  for (const model of models) {
    const lane = laneOf(model)
    const row = totals.get(lane) ?? { lane, count: 0, routable: 0 }
    row.count += 1
    if (model.routable) row.routable += 1
    totals.set(lane, row)
  }
  return [...totals.values()].sort((left, right) => right.count - left.count || LANE_ORDER.indexOf(left.lane) - LANE_ORDER.indexOf(right.lane))
}

export function modelAvailability(model: MobileModel, lang: 'zh' | 'en'): { label: string; tone: 'success' | 'warning' | 'danger' | 'neutral' } {
  const state = model.availability ?? (model.routable ? 'listed' : 'unknown')
  const names: Record<string, { zh: string; en: string }> = {
    available: { zh: '可用', en: 'Available' },
    listed: { zh: '已列出', en: 'Listed' },
    unknown: { zh: '待检测', en: 'Unchecked' },
    unavailable: { zh: '不可用', en: 'Unavailable' },
    throttled: { zh: '限流', en: 'Throttled' },
    'region-blocked': { zh: '地区受限', en: 'Region blocked' },
  }
  const label = names[state]?.[lang] ?? state
  const tone = state === 'available' ? 'success' : state === 'listed' ? 'neutral' : state === 'unknown' ? 'neutral' : 'warning'
  return { label, tone }
}

export function matchesModelFilter(model: MobileModel, filter: ModelFilter): boolean {
  if (filter === 'available') return model.routable && !model.hiddenByUser && !model.hiddenByLane
  if (filter === 'reasoning') return model.reasoning === true
  if (filter === 'vision') return model.vision === true
  if (filter === 'unavailable') return !model.routable || model.hiddenByUser || model.hiddenByLane || ['unavailable', 'throttled', 'region-blocked'].includes(model.availability ?? '')
  return true
}

export function successfulRate(stats: MobileStats | undefined): number | null {
  if (!stats || !Number.isFinite(stats.turns) || stats.turns <= 0) return null
  const failed = Math.max(0, Number(stats.failedTurns) || 0)
  return Math.max(0, Math.min(1, 1 - failed / stats.turns))
}

export function failureSamples(stats: MobileStats | undefined) {
  return (stats?.samples ?? []).filter(sample => sample.ok === false || typeof sample.error === 'string')
    .slice(-6).reverse()
}

export function failureDetail(sample: { model?: string; error?: string; at?: number; ms?: number }, lang: 'zh' | 'en'): string {
  const reason = sample.error?.trim()
  if (reason) return reason
  return lang === 'zh' ? '请求未成功完成' : 'Request did not complete'
}

export function copyText(value: string): Promise<void> {
  if (navigator.clipboard?.writeText) return navigator.clipboard.writeText(value)
  return new Promise((resolve, reject) => {
    try {
      const field = document.createElement('textarea')
      field.value = value
      field.setAttribute('readonly', '')
      field.style.position = 'fixed'
      field.style.opacity = '0'
      document.body.appendChild(field)
      field.select()
      const ok = document.execCommand('copy')
      document.body.removeChild(field)
      if (ok) resolve()
      else reject(new Error('copy failed'))
    } catch (reason) {
      reject(reason)
    }
  })
}

export function maskKey(value: string): string {
  if (!value) return ''
  if (value.length <= 10) return '•'.repeat(Math.min(12, value.length))
  return `${value.slice(0, 4)}${'•'.repeat(10)}${value.slice(-4)}`
}

export function mobilePairLink(base: string, code: string): string {
  const trimmed = base.replace(/\/+$/, '')
  const url = trimmed.endsWith('/mobile') ? trimmed : `${trimmed}/mobile`
  return `${url}#pair=${encodeURIComponent(code)}`
}

export function localMobileOrigin(): string {
  return location.origin
}

export function expiryLabel(iso: string): string {
  const time = Date.parse(iso)
  if (!Number.isFinite(time)) return '—'
  return new Date(time).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' })
}

export function secondsUntil(iso: string | undefined, now = Date.now()): number {
  if (!iso) return 0
  const time = Date.parse(iso)
  return Number.isFinite(time) ? Math.max(0, Math.ceil((time - now) / 1000)) : 0
}

export function countdown(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds))
  return `${String(Math.floor(safe / 60)).padStart(2, '0')}:${String(safe % 60).padStart(2, '0')}`
}

export const LOCAL_STUDIO_GROUPS: { title: string; titleEn: string; pages: { id: LocalStudioPage; zh: string; en: string }[] }[] = [
  {
    title: '模型与生成',
    titleEn: 'Models & generation',
    pages: [
      { id: 'overview', zh: '概览', en: 'Overview' },
      { id: 'models', zh: '本地模型', en: 'Local models' },
      { id: 'chat', zh: '对话', en: 'Chat' },
      { id: 'image', zh: '图像', en: 'Image' },
      { id: 'video', zh: '视频', en: 'Video' },
      { id: 'voice', zh: '语音', en: 'Voice' },
    ],
  },
  {
    title: '智能与路由',
    titleEn: 'Intelligence & routing',
    pages: [
      { id: 'router', zh: '路由', en: 'Router' },
      { id: 'review', zh: '审查', en: 'Review' },
      { id: 'guard', zh: '安全防护', en: 'Guard' },
      { id: 'research', zh: '研究', en: 'Research' },
      { id: 'vision', zh: '视觉', en: 'Vision' },
      { id: 'retrieval', zh: '检索', en: 'Retrieval' },
      { id: 'structured', zh: '结构化输出', en: 'Structured' },
    ],
  },
  {
    title: '运行与设置',
    titleEn: 'Runtime & settings',
    pages: [
      { id: 'agents', zh: '智能体', en: 'Agents' },
      { id: 'channels', zh: '连接渠道', en: 'Channels' },
      { id: 'monitor', zh: '运行监控', en: 'Monitor' },
      { id: 'benchmarks', zh: '基准测试', en: 'Benchmarks' },
      { id: 'settings', zh: '设置', en: 'Settings' },
    ],
  },
]
