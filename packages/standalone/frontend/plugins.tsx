import { useEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties } from 'react'
import { createPortal } from 'react-dom'
import { AlertCircle, Boxes, Check, Download, ExternalLink, Eye, Loader2, Lock, Network, Puzzle, RefreshCw, Search, ShieldAlert, ShieldCheck, Trash2, Upload, X } from 'lucide-react'
import { Button } from './components/ui'
import { marketConnection, marketFreshness, withMarketStat } from './market-stats-data.mjs'
import type { Host, PluginMarketStat, PluginMarketStats, PluginPage, PluginRecord, PluginRegistryEntry, PluginUpdate, PluginVersion, RegistryMeta, Summary } from './types'

interface Marketplace {
  installed: PluginRecord[]
  /** The native installation store's own roster. Missing on a host that did not
   *  send one; never treat that as an empty store. */
  native?: { available: boolean; starting?: boolean; error?: string; packages: { id: string; version: string; enabled: boolean }[] }
  registry: { generatedAt: string; plugins: PluginRegistryEntry[] } | null
  registryError: string
  marketStats?: PluginMarketStats
  pages: PluginPage[]
  audit: { at: string; action: string; id: string; version?: string; enabled?: boolean; key?: string }[]
  updates?: PluginUpdate[]
  registryMeta?: RegistryMeta
  settings: { developerPlugins: boolean; autoUpdateExtensions: boolean }
}

type Tab = 'installed' | 'discover' | 'builtin'
type KindFilter = 'all' | 'channel' | 'enhancement' | 'page'
type MarketSort = 'registry' | 'name' | 'likes' | 'downloads' | 'weekDownloads' | 'weekUses'

const KIND_LABEL: Record<string, string> = {
  channel: '渠道插件',
  enhancement: '增强插件',
  page: '页面插件',
  bundle: '组合插件',
}

const AUDIT_LABEL: Record<string, string> = {
  install: '安装',
  'install-local': '本地安装',
  uninstall: '卸载',
  'set-enabled': '启停',
  config: '配置',
  secret: '密钥',
  'self-test': '自检',
  'registry-refresh': '刷新市场',
  'auto-update': '自动更新',
  pin: '固定版本',
  rollback: '回滚版本',
}

function kindLabel(record: { kinds?: string[]; kind?: string }): string {
  const kinds = record.kinds ?? []
  if (kinds.includes('channel') && kinds.includes('page')) return '渠道 + 页面'
  if (kinds.includes('enhancement') && kinds.includes('page')) return '增强 + 页面'
  return KIND_LABEL[kinds[0] ?? record.kind ?? ''] ?? '插件'
}

function kindOf(record: { kinds?: string[]; kind?: string; type?: string }): KindFilter {
  const kinds = record.kinds ?? []
  if (kinds.includes('channel')) return 'channel'
  if (kinds.includes('enhancement')) return 'enhancement'
  if (kinds.includes('page')) return 'page'
  const type = record.type ?? record.kind ?? ''
  return type === 'channel' || type === 'enhancement' || type === 'page' ? type : 'all'
}

function stateLabel(state: string): string {
  return ({ ready: '运行中', starting: '启动中', stopped: '已停止', disabled: '已停用', pending: '等待依赖', failed: '失败' } as Record<string, string>)[state] ?? state
}

function sourceLabel(source: string | undefined, builtin = false): string {
  if (builtin || source === 'builtin') return '主程序内置'
  if (source === 'registry' || source === 'market') return '签名市场'
  if (source === 'local') return '本地目录'
  if (source === undefined || source === '') return '来源未知'
  return source
}

function verificationLabel(verified: boolean | undefined): string {
  if (verified === true) return '签名已核验'
  if (verified === false) return '未通过签名核验'
  return '签名状态未知'
}

function freshnessLabel(value: number | undefined): string {
  if (!Number.isFinite(value) || value === undefined || value <= 0) return '更新时间未知'
  const age = Date.now() - value
  if (age < 60_000) return '刚刚更新'
  if (age < 3_600_000) return `${Math.max(1, Math.floor(age / 60_000))} 分钟前更新`
  if (age < 86_400_000) return `${Math.max(1, Math.floor(age / 3_600_000))} 小时前更新`
  return `${Math.max(1, Math.floor(age / 86_400_000))} 天前更新`
}

function permissionsText(record: { permissions?: { network?: string[]; secrets?: string[]; storage?: boolean } }): string {
  const permissions = record.permissions ?? {}
  const parts = []
  if ((permissions.network ?? []).length > 0) parts.push(`${permissions.network?.length} 个网络域`)
  if ((permissions.secrets ?? []).length > 0) parts.push(`${permissions.secrets?.length} 个密钥`)
  if (permissions.storage === true) parts.push('本地存储')
  return parts.length === 0 ? '无额外权限' : parts.join(' · ')
}

function permissionList(record: { permissions?: { network?: string[]; secrets?: string[]; storage?: boolean } }): string[] {
  const permissions = record.permissions ?? {}
  const rows: string[] = []
  for (const origin of permissions.network ?? []) rows.push(`网络：${origin}`)
  for (const key of permissions.secrets ?? []) rows.push(`密钥：${key}`)
  if (permissions.storage === true) rows.push('本地存储：读写该插件自己的键值空间')
  return rows
}

function dependencyList(record: { requires?: string[]; provides?: string[] }): string[] {
  const rows: string[] = []
  for (const requirement of record.requires ?? []) rows.push(`依赖：${requirement}`)
  for (const capability of record.provides ?? []) rows.push(`提供：${capability}`)
  return rows
}

function compatibilityLabel(entry: PluginRegistryEntry): string {
  if (entry.installable) return '当前主机兼容'
  if (entry.apiCompatible === false) return `需要插件 API ${entry.apiVersion || '兼容版本'}`
  if (entry.minHost) return `需要主机 ≥ ${entry.minHost}`
  return '当前主机不兼容'
}

function defaultsOf(record: PluginRecord): Record<string, unknown> {
  const values: Record<string, unknown> = {}
  for (const field of record.config) values[field.key] = field.default
  return { ...values, ...record.values }
}

/** 签名市场的封面横幅。服务端按摘要校验字节；加载失败只是没有横幅，卡片照常。
 *  字节到位后淡入 —— 一张慢图不应该把卡片骨架撕开一个洞。 */
function PluginCover({ id, kind }: { id: string; kind: string }) {
  const [failed, setFailed] = useState(false)
  const [loaded, setLoaded] = useState(false)
  if (failed) return null
  return <div className={`plugin-cover ${kind}${loaded ? ' loaded' : ''}`}>
    <img src={`/api/management/plugins/cover?id=${encodeURIComponent(id)}`} alt="" loading="lazy" decoding="async"
      onLoad={() => setLoaded(true)} onError={() => setFailed(true)} />
  </div>
}

/** soak 倒计时的一句话：就绪的更新与仍在窗口里的更新读法不同。 */
function soakHint(update: PluginUpdate | undefined): string {
  if (update === undefined) return ''
  if (update.ready) return '已过观察窗口，点「全部更新」或单个「更新」立即安装'
  const hours = Math.max(1, Math.ceil(update.soakRemainingMs / 3_600_000))
  return `观察窗口还剩约 ${hours} 小时（新版本上线后先沉淀，防供应链投毒）；也可手动立即更新`
}

export function Plugins({ summary, host, active }: { summary: Summary; host: Host; active: boolean }) {
  const [data, setData] = useState<Marketplace>()
  const [tab, setTab] = useState<Tab>('installed')
  const [search, setSearch] = useState('')
  const [kindFilter, setKindFilter] = useState<KindFilter>('all')
  const [marketSort, setMarketSort] = useState<MarketSort>('registry')
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [installTarget, setInstallTarget] = useState<PluginRegistryEntry>()
  const [installVersion, setInstallVersion] = useState('')
  const [installError, setInstallError] = useState('')
  const [versionTarget, setVersionTarget] = useState<PluginRecord>()
  const [history, setHistory] = useState<PluginVersion[]>()
  const [historyError, setHistoryError] = useState('')
  const [historyAttempt, setHistoryAttempt] = useState(0)
  const [versionError, setVersionError] = useState('')
  const [rollbackVersion, setRollbackVersion] = useState('')
  const mutationBusy = useRef(false)
  const loadSequence = useRef(0)
  const [openConfig, setOpenConfig] = useState('')
  const [drafts, setDrafts] = useState<Record<string, Record<string, unknown>>>({})
  const [secretDrafts, setSecretDrafts] = useState<Record<string, string>>({})
  const [developerPath, setDeveloperPath] = useState('')
  const [developerAck, setDeveloperAck] = useState(false)
  const [updateProgress, setUpdateProgress] = useState<{ done: number; total: number } | null>(null)

  const openInstall = (entry: PluginRegistryEntry) => {
    if (busy !== '' || entry.pinnedVersion) return
    setInstallTarget(entry)
    setInstallVersion(entry.version)
    setInstallError('')
  }

  const load = async (quiet = false) => {
    const sequence = ++loadSequence.current
    if (!quiet) setBusy(current => current === '' ? 'load' : current)
    try {
      const value = await host.request<Marketplace>('/plugins', undefined, 30_000)
      if (sequence !== loadSequence.current) return false
      setData(value)
      if (!quiet) setError('')
      return true
    } catch (reason) {
      if (sequence === loadSequence.current) setError(reason instanceof Error ? reason.message : '插件中心加载失败')
      return false
    } finally {
      if (!quiet) setBusy(current => current === 'load' ? '' : current)
    }
  }

  useEffect(() => { if (active) void load() }, [active])
  // A native store installs the shipped built-ins on first boot; that is
  // minutes, not milliseconds. Keep asking while it says starting, or the page
  // would leave every native card disabled forever after one early look.
  useEffect(() => {
    if (!active || data?.native?.starting !== true) return
    const timer = window.setTimeout(() => { void load(true) }, 3000)
    return () => window.clearTimeout(timer)
  }, [active, data?.native?.starting, data])
  useEffect(() => { if (notice === '') return; const timer = window.setTimeout(() => setNotice(''), 5000); return () => window.clearTimeout(timer) }, [notice])

  const act = async (path: string, body: unknown, key: string, inlineError?: (message: string) => void): Promise<boolean> => {
    if (busy !== '' || mutationBusy.current) return false
    mutationBusy.current = true
    ++loadSequence.current // Invalidate reads started before this mutation.
    setBusy(key)
    setError('')
    setNotice('')
    inlineError?.('')
    try {
      const result = await host.request<{ record?: PluginRecord; installed?: PluginRecord[]; registry?: Marketplace['registry'] }>(path, body, 120_000)
      // Apply the authoritative mutation response even when the follow-up GET
      // fails. Never show an old pin/version as if the operation did not happen.
      setData(current => current === undefined ? current : {
        ...current,
        installed: result.installed ?? current.installed,
        registry: result.registry ?? (current.registry === null ? null : {
          ...current.registry,
          plugins: current.registry.plugins.map(row => row.id !== result.record?.id ? row : {
            ...row, installed: true, installedVersion: result.record.version,
            pinnedVersion: result.record.pinnedVersion,
            updateAvailable: !result.record.pinnedVersion && result.record.version !== row.version,
          }),
        }),
      })
      const loaded = await load(true)
      try { await host.refresh() } catch { setError('操作已完成，但导航状态刷新失败；请点击刷新，不必重复操作。') }
      if (!loaded) setError('操作已完成，但列表刷新失败；当前版本已按服务端响应同步，请点击刷新重试。')
      return true
    } catch (reason) {
      // A timeout may occur after the server committed. Reconcile without
      // closing the dialog or losing the user's selection/error.
      await load(true)
      const message = reason instanceof Error ? reason.message : '操作失败'
      setError(message)
      inlineError?.(message)
      return false
    } finally {
      mutationBusy.current = false
      setBusy('')
    }
  }

  const managedRecord = versionTarget === undefined ? undefined : data?.installed.find(record => record.id === versionTarget.id)
  useEffect(() => {
    if (versionTarget === undefined && installTarget === undefined) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || busy !== '') return
      if (installTarget !== undefined) setInstallTarget(undefined)
      else if (versionTarget !== undefined) setVersionTarget(undefined)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [versionTarget, installTarget, busy])
  useEffect(() => {
    if (versionTarget === undefined) return
    let cancelled = false
    setHistory(undefined)
    setHistoryError('')
    void host.request<{ id: string; versions: PluginVersion[] }>(`/plugins/history?id=${encodeURIComponent(versionTarget.id)}`, undefined, 30_000)
      .then(result => { if (!cancelled) setHistory(result.versions) })
      .catch(reason => { if (!cancelled) setHistoryError(reason instanceof Error ? reason.message : '版本历史加载失败') })
    return () => { cancelled = true }
  }, [versionTarget?.id, historyAttempt])

  const openVersions = (record: PluginRecord) => {
    if (busy !== '') return
    setVersionTarget(record)
    setRollbackVersion('')
    setVersionError('')
    setHistory(undefined)
    setHistoryError('')
  }

  const pinVersion = async (record: PluginRecord) => {
    const version = record.pinnedVersion ? null : record.version
    if (await act('/plugins/pin', { id: record.id, version }, `pin:${record.id}`, setVersionError)) {
      setNotice(version === null ? '已取消固定；现在可手动更新，自动更新将重新经过观察窗口。' : `已固定 v${version}；单独、批量和自动更新均跳过此插件。`)
      setHistoryAttempt(current => current + 1)
    }
  }

  const rollback = async (record: PluginRecord) => {
    const selected = history?.find(candidate => candidate.version === rollbackVersion && candidate.rollbackAvailable === true)
    if (!selected) return
    if (await act('/plugins/rollback', { id: record.id, version: selected.version }, `rollback:${record.id}`, setVersionError)) {
      setNotice(`已回滚并固定到 v${selected.version}；需要更新时请先取消固定。`)
      setRollbackVersion('')
      setHistoryAttempt(current => current + 1)
    }
  }

  const needle = search.trim().toLowerCase()
  const matches = (record: { name?: string; id?: string; description?: string; summary?: string; author?: string; tags?: string[] }) =>
    needle === '' || [record.name, record.id, record.description, record.summary, record.author, ...(record.tags ?? [])]
      .some(value => String(value ?? '').toLowerCase().includes(needle))

  /* A native install lands in the store, not the VM lock, so the Installed tab —
     which reads that lock — would never list it. Merge the store's roster in. */
  const nativeStore = data?.native
  const nativeById = useMemo(() => new Map((nativeStore?.packages ?? []).map(row => [row.id, row])), [nativeStore])
  const vmInstalled = useMemo(() => (data?.installed ?? []).filter(record => record.builtin !== true), [data])
  const nativeInstalledRows = useMemo<PluginRecord[]>(() => (nativeStore?.packages ?? [])
    .filter(row => !vmInstalled.some(record => record.id === row.id))
    .map(row => {
      const entry = data?.registry?.plugins.find(item => item.id === row.id)
      return {
        id: row.id, name: entry?.name ?? row.id, version: row.version, pinnedVersion: undefined,
        kind: entry?.kind ?? 'channel', kinds: entry?.kinds ?? [], type: entry?.type ?? entry?.kind ?? 'channel',
        description: entry?.description ?? '', author: entry?.author ?? '', license: entry?.license ?? '',
        homepage: entry?.homepage ?? '', repository: entry?.repository ?? '', icon: entry?.icon ?? '',
        permissions: entry?.permissions ?? { network: [], secrets: [], storage: false },
        config: entry?.config ?? [], hooks: entry?.hooks ?? [], enabled: row.enabled === true,
        builtin: false, essential: false, source: 'native', verified: true, installedAt: '',
        state: row.enabled === true ? 'running' : 'stopped', error: '', apiVersion: entry?.apiVersion ?? '3',
        requires: entry?.requires ?? [], provides: entry?.provides ?? [], selfTestAvailable: false,
        secrets: [], values: {}, pages: entry?.pages ?? [], pageCount: entry?.pages?.length ?? 0,
        fileCount: entry?.fileCount ?? 0, modelCount: entry?.models?.length, nativeOwned: true,
      }
    }), [nativeStore, vmInstalled, data?.registry])
  const installedAll = useMemo(() => [...vmInstalled, ...nativeInstalledRows], [vmInstalled, nativeInstalledRows])
  const installed = useMemo(() => installedAll.filter(matches), [installedAll, needle])
  const builtins = useMemo(() => (data?.installed ?? []).filter(record => record.builtin === true && matches(record)), [data, needle])
  const registryRows = useMemo(() => (data?.registry?.plugins ?? []).map(entry => {
    const owned = nativeById.get(entry.id)
    return owned === undefined ? entry : { ...entry, installed: true, installedVersion: owned.version, enabled: owned.enabled === true }
  }), [data, nativeById])
  const kindCounts = useMemo(() => {
    const counts: Record<KindFilter, number> = { all: registryRows.length, channel: 0, enhancement: 0, page: 0 }
    for (const entry of registryRows) counts[kindOf(entry)] += 1
    return counts
  }, [registryRows])
  const statsById = useMemo(() => new Map((data?.marketStats?.items ?? []).map(stat => [stat.itemId, stat])), [data])
  const registry = useMemo(() => {
    const rows = registryRows.filter(entry => matches(entry) && (kindFilter === 'all' || kindOf(entry) === kindFilter))
    if (marketSort === 'registry') return rows
    return rows.sort((left, right) => {
      if (marketSort === 'name') return left.name.localeCompare(right.name, 'zh-Hans-CN') || left.id.localeCompare(right.id)
      const metric = marketSort === 'likes' ? 'likeCount' : marketSort
      const leftValue = statsById.get(left.id)?.[metric]
      const rightValue = statsById.get(right.id)?.[metric]
      const a = typeof leftValue === 'number' ? leftValue : Number.NEGATIVE_INFINITY
      const b = typeof rightValue === 'number' ? rightValue : Number.NEGATIVE_INFINITY
      return b - a || left.id.localeCompare(right.id)
    })
  }, [registryRows, needle, kindFilter, marketSort, statsById])

  const updatesById = useMemo(() => new Map((data?.updates ?? []).map(update => [update.id, update])), [data])
  const registryMeta = data?.registryMeta
  const updateCandidates = useMemo(() => (data?.installed ?? [])
    .filter(record => record.builtin !== true && record.nativeOwned !== true && !record.pinnedVersion)
    .filter(record => {
      const entry = registryRows.find(item => item.id === record.id)
      return entry !== undefined && !entry.pinnedVersion && entry.installed && entry.updateAvailable && entry.installable
    }), [data, registryRows])
  const installChoices = installTarget === undefined ? [] : [...new Map([
    { version: installTarget.version, installable: installTarget.installable, permissions: installTarget.permissions, requires: installTarget.requires, provides: installTarget.provides, minHost: installTarget.minHost, apiVersion: installTarget.apiVersion },
    ...(installTarget.versions ?? []),
  ].map(candidate => [candidate.version, candidate])).values()]
  const installSelection = installChoices.find(candidate => candidate.version === installVersion)
  const installIsNative = installTarget?.nativeArtifact !== undefined
  const nativeStoreReady = nativeStore?.available === true
  const nativeStoreStarting = installIsNative && !nativeStoreReady && nativeStore?.starting === true
  const nativeStoreBroken = installIsNative && !nativeStoreReady && !nativeStoreStarting
  const selectedInstallable = installSelection?.installable === true && !installTarget?.pinnedVersion
    && !nativeStoreStarting && !nativeStoreBroken
  const installDisclosure = installSelection ?? {}

  const openPluginPage = (record: PluginRecord, page: PluginRecord['pages'][number]) => {
    host.navigate(`plugin:${record.id}:${page.id}`)
  }

  const saveConfig = async (record: PluginRecord) => {
    const values = drafts[record.id] ?? defaultsOf(record)
    if (await act('/plugins/config', { id: record.id, values }, `config:${record.id}`)) {
      setOpenConfig('')
      setNotice('配置已保存')
    }
  }

  const saveSecret = async (record: PluginRecord, key: string) => {
    const value = secretDrafts[`${record.id}:${key}`] ?? ''
    if (await act('/plugins/secret', { id: record.id, key, value }, `secret:${record.id}:${key}`)) {
      setSecretDrafts(current => ({ ...current, [`${record.id}:${key}`]: '' }))
      setNotice('密钥已保存')
    }
  }

  const selfTest = async (record: PluginRecord) => {
    if (busy !== '') return
    setBusy(`self:${record.id}`)
    try {
      const result = await host.request<{ ok: boolean; message: string }>('/plugins/self-test', { id: record.id }, 60_000)
      setNotice(result.ok ? `自检通过${result.message ? '：' + result.message : ''}` : `自检未通过：${result.message}`)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '自检失败')
    } finally {
      setBusy('')
    }
  }

  const toggleLike = async (itemId: string, liked: boolean) => {
    if (busy !== '') return
    setBusy(`like:${itemId}`)
    setError('')
    try {
      const result = await host.request<PluginMarketStat>(`/plugins/market-stats/${liked ? 'unlike' : 'like'}`, {
        id: itemId,
        idempotencyKey: `market-${crypto.randomUUID()}`,
      })
      if (!result.known) throw new Error(`市场统计服务暂不可用（${result.reason ?? '状态未知'}）`)
      setData(current => current === undefined ? current : {
        ...current,
        marketStats: withMarketStat(current.marketStats, result),
      })
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '点赞状态更新失败')
    } finally {
      setBusy('')
    }
  }

  const installLocal = async () => {
    if (developerPath.trim() === '' || !developerAck) return
    if (await act('/plugins/install-local', { path: developerPath.trim(), acknowledgeUnsigned: true }, 'install-local')) {
      setDeveloperPath('')
      setDeveloperAck(false)
    }
  }

  const toggleDeveloper = async () => {
    if (data === undefined || busy !== '') return
    setBusy('developer')
    try {
      await host.saveSettings({ developerPlugins: data.settings.developerPlugins !== true })
      await load(true)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '设置保存失败')
    } finally {
      setBusy('')
    }
  }

  const toggleAutoUpdate = async () => {
    if (data === undefined || busy !== '') return
    setBusy('autoupdate')
    try {
      await host.saveSettings({ autoUpdateExtensions: data.settings.autoUpdateExtensions !== true })
      await load(true)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '设置保存失败')
    } finally {
      setBusy('')
    }
  }

  const refreshRegistry = async () => {
    if (busy !== '') return
    setBusy('refresh')
    setError('')
    try {
      await host.request('/plugins/registry/refresh', {}, 60_000)
      await load(true)
      setNotice('插件市场已刷新')
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '市场刷新失败')
    } finally {
      setBusy('')
    }
  }

  /** 迁移助手：导出已安装清单（id、版本、启停、配置；密钥永不导出）。 */
  const exportShelf = () => {
    const installedAll = data?.installed ?? []
    if (installedAll.length === 0) { setNotice('还没有可导出的插件'); return }
    const shelf = {
      version: 1,
      exportedAt: new Date().toISOString(),
      host: summary?.version ?? '',
      plugins: installedAll.filter(record => record.builtin !== true).map(record => ({
        id: record.id,
        version: record.version,
        enabled: record.enabled === true,
        config: record.values ?? {},
      })),
    }
    const blob = new Blob([JSON.stringify(shelf, null, 2)], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = `ofm-plugins-${new Date().toISOString().slice(0, 10)}.json`
    link.click()
    URL.revokeObjectURL(url)
    setNotice('插件清单已导出（JSON，不含密钥）')
  }

  /** 迁移助手：按清单逐个从签名市场重装并恢复配置；一个失败不拖累其余。 */
  const importShelf = async (file: File) => {
    if (busy !== '') return
    let shelf: { plugins?: { id?: unknown; enabled?: unknown; config?: unknown }[] }
    try { shelf = JSON.parse(await file.text()) } catch { setError('清单文件不是有效的 JSON'); return }
    const entries = Array.isArray(shelf?.plugins)
      ? shelf.plugins.filter(row => row !== null && typeof row === 'object' && typeof row.id === 'string')
      : []
    if (entries.length === 0) { setError('清单里没有可安装的插件'); return }
    setBusy('import')
    setError('')
    let restored = 0
    let failed = 0
    try {
      for (const entry of entries) {
        try {
          await host.request('/plugins/install', { id: entry.id }, 120_000)
          if (entry.config !== null && typeof entry.config === 'object' && !Array.isArray(entry.config)) {
            await host.request('/plugins/config', { id: entry.id, values: entry.config }, 30_000)
          }
          if (entry.enabled === true) await host.request('/plugins/toggle', { id: entry.id, enabled: true }, 60_000)
          restored += 1
        } catch {
          failed += 1
        }
      }
      await load(true)
      await host.refresh()
      setNotice(`已恢复 ${restored} 个插件${failed > 0 ? `，${failed} 个失败（可能已下架或不兼容）` : ''}`)
    } finally {
      setBusy('')
    }
  }

  /** 全部更新：逐个装，一个被拒绝不拖累其余 —— 与 DSH 控制台同一契约。 */
  const updateAll = async () => {
    if (busy !== '' || mutationBusy.current || updateCandidates.length === 0) return
    mutationBusy.current = true
    ++loadSequence.current
    setBusy('update-all')
    setError('')
    setNotice('')
    setUpdateProgress({ done: 0, total: updateCandidates.length })
    const failed: string[] = []
    try {
      let done = 0
      for (const record of updateCandidates) {
        try {
          await host.request('/plugins/install', { id: record.id }, 120_000)
        } catch (reason) {
          failed.push(`${record.name}：${reason instanceof Error ? reason.message : '更新失败'}`)
        }
        done += 1
        setUpdateProgress({ done, total: updateCandidates.length })
      }
      await load(true)
      try { await host.refresh() } catch { setError('更新已处理，但导航状态刷新失败；请点击刷新。') }
      setNotice(`已更新 ${updateCandidates.length - failed.length} 个插件${failed.length > 0 ? `，${failed.length} 个失败或已固定` : ''}`)
      if (failed.length > 0) setError(failed.join('；'))
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '更新失败')
    } finally {
      mutationBusy.current = false
      setBusy('')
      setUpdateProgress(null)
    }
  }

  const renderConfig = (record: PluginRecord) => {
    const values = drafts[record.id] ?? defaultsOf(record)
    const set = (key: string, value: unknown) => setDrafts(current => ({ ...current, [record.id]: { ...values, [key]: value } }))
    return <div className="plugin-config">
      {record.config.length === 0 && <p className="plugin-muted">这个插件没有可配置项。</p>}
      {record.config.map(field => <label className="plugin-field" key={field.key}>
        <span>{field.label}{field.description ? <small>{field.description}</small> : null}</span>
        {field.type === 'toggle'
          ? <input type="checkbox" checked={values[field.key] === true} onChange={event => set(field.key, event.target.checked)} />
          : field.type === 'select'
            ? <select value={String(values[field.key] ?? '')} onChange={event => set(field.key, event.target.value)}>
              {(field.options ?? []).map(option => <option value={option} key={option}>{option}</option>)}
            </select>
            : <input type={field.type === 'number' ? 'number' : field.type === 'password' ? 'password' : 'text'}
              value={String(values[field.key] ?? '')} onChange={event => set(field.key, field.type === 'number' ? Number(event.target.value) : event.target.value)} />}
      </label>)}
      <div className="plugin-actions"><Button onClick={() => { void saveConfig(record) }} disabled={busy !== ''}>{busy === `config:${record.id}` ? '保存中…' : '保存配置'}</Button>
        <Button variant="ghost" onClick={() => setOpenConfig('')}>收起</Button></div>
    </div>
  }

  const renderSecrets = (record: PluginRecord) => record.secrets.length === 0 ? null : <div className="plugin-secrets">
    {record.secrets.map(secret => <label className="plugin-field" key={secret.key}>
      <span>{secret.key}<small>{secret.hasValue ? `已保存 ${secret.hint}` : '尚未设置'}</small></span>
      <div className="plugin-secret-row">
        <input type="password" autoComplete="off" placeholder={secret.hasValue ? '输入新值以替换' : '输入密钥'}
          value={secretDrafts[`${record.id}:${secret.key}`] ?? ''}
          onChange={event => setSecretDrafts(current => ({ ...current, [`${record.id}:${secret.key}`]: event.target.value }))} />
        <Button onClick={() => { void saveSecret(record, secret.key) }} disabled={busy !== ''}>保存</Button>
      </div>
    </label>)}
  </div>

  const renderInstalledCard = (record: PluginRecord, index: number) => {
    const update = data?.registry?.plugins.find(entry => entry.id === record.id)
    const marketStat = statsById.get(record.id)
    const pages = record.pages ?? []
    const kind = kindOf(record)
    return <article className={`plugin-card kind-${kind}`} key={record.id} style={{ '--i': String(index) } as CSSProperties}>
      {update?.cover !== undefined && <PluginCover id={record.id} kind={kind} />}
      <header>
        <span className="plugin-icon"><Puzzle size={18} /></span>
        <div className="plugin-title"><strong>{record.name}</strong>
          <span className="plugin-sub">{record.id} · v{record.version} · {kindLabel(record)}</span>
        </div>
        <span className={`plugin-state ${record.state}`}>{record.builtin ? '内置' : stateLabel(record.state)}</span>
      </header>
      {record.description && <p className="plugin-description">{record.description}</p>}
      <div className="plugin-meta">
        <span>{permissionsText(record)}</span>
        <span className="plugin-provenance">来源：{sourceLabel(record.source, record.builtin)}</span>
        <span className={record.verified === false ? 'plugin-provenance warning' : 'plugin-provenance'}>{verificationLabel(record.verified)}</span>
        {(record.requires ?? []).length > 0 && <span>依赖 {record.requires.length}</span>}
        {(record.provides ?? []).length > 0 && <span>提供 {record.provides.length}</span>}
        {record.modelCount !== undefined && <span>{record.modelCount} 个模型</span>}
        {record.pageCount > 0 && <span>{record.pageCount} 个页面</span>}
        {record.source === 'local' && <span className="plugin-badge warning">开发者包</span>}
        {record.verified === false && <span className="plugin-badge warning">未验证</span>}
        {record.pinnedVersion && <span className="plugin-badge warning"><Lock size={12} />已固定 v{record.pinnedVersion}</span>}
      </div>
      {renderMarketStats(record.id, marketStat)}
      {record.error && <p className="plugin-error"><AlertCircle size={14} />{record.error}</p>}
      <div className="plugin-actions">
        {pages.map(page => <Button key={page.id} onClick={() => openPluginPage(record, page)}><ExternalLink size={14} />打开 {page.title}</Button>)}
        {!record.builtin && <Button variant={record.enabled ? 'ghost' : 'default'} onClick={() => { void act('/plugins/toggle', { id: record.id, enabled: !record.enabled }, `toggle:${record.id}`) }} disabled={busy !== ''}>
          {record.enabled ? '停用' : '启用'}
        </Button>}
        {record.nativeOwned !== true && record.config.length > 0 && <Button variant="ghost" onClick={() => setOpenConfig(openConfig === record.id ? '' : record.id)}>{openConfig === record.id ? '收起配置' : '配置'}</Button>}
        {record.nativeOwned !== true && record.selfTestAvailable && <Button variant="ghost" onClick={() => { void selfTest(record) }} disabled={busy !== ''}>{busy === `self:${record.id}` ? '自检中…' : '自检'}</Button>}
        {record.nativeOwned !== true && !record.builtin && <Button variant="ghost" onClick={() => openVersions(record)} disabled={busy !== ''}>版本管理</Button>}
        {record.nativeOwned !== true && !record.builtin && <Button variant="ghost" onClick={() => void pinVersion(record)} disabled={busy !== ''}>{busy === `pin:${record.id}` ? '保存中…' : record.pinnedVersion ? '取消固定' : '固定当前版本'}</Button>}
        {!record.pinnedVersion && update?.updateAvailable && update.installable && <Button onClick={() => openInstall(update)} disabled={busy !== ''}>更新到 v{update.version}</Button>}
        {record.pinnedVersion ? <p className="plugin-soak">已固定，单独、批量与自动更新均跳过；取消固定后才能更新。</p>
          : update?.updateAvailable && <p className="plugin-soak">{(update.changelog ?? [])[0] ?? ''}{(update.changelog ?? []).length > 0 ? ' · ' : ''}{soakHint(updatesById.get(record.id))}</p>}
        {record.nativeOwned === true && <p className="plugin-soak">原生包由本地安装库管理；启停与卸载直接作用于安装库，卸载会保留已保存的数据。</p>}
        {!record.builtin && <Button variant="ghost" className="danger" onClick={() => { if (window.confirm(record.nativeOwned === true ? `卸载 ${record.name}？已保存的数据会保留，重新安装后可继续使用。` : `卸载 ${record.name}？它的配置、密钥与本地存储会一起删除。`)) void act('/plugins/uninstall', { id: record.id }, `uninstall:${record.id}`) }} disabled={busy !== ''}>
          <Trash2 size={14} />卸载
        </Button>}
      </div>
      {openConfig === record.id && renderConfig(record)}
      {renderSecrets(record)}
    </article>
  }

  const renderRegistryCard = (entry: PluginRegistryEntry, index: number) => {
    const kind = kindOf(entry)
    const marketStat = statsById.get(entry.id)
    /* A native card may only offer the install once the store that owns it is
       mounted. "Not ready" is not "not installed": an uninstalled native row is
       absent from the roster by design. */
    const nativeRow = entry.nativeArtifact !== undefined
    const storeReady = nativeStore?.available === true
    const storeStarting = nativeRow && !storeReady && nativeStore?.starting === true
    const storeBroken = nativeRow && !storeReady && !storeStarting
    const blocked = entry.installable === false || storeStarting || storeBroken
    const blockedLabel = storeStarting ? '原生安装库启动中' : storeBroken ? '原生安装库不可用' : '当前版本不兼容'
    const blockedHint = storeStarting
      ? '原生安装库首次启动要校验随包的 22 个内置包，通常需要几十秒到几分钟'
      : storeBroken
        ? `原生安装库没有就绪：${nativeStore?.error ?? 'NATIVE_STATUS_UNAVAILABLE'}`
        : '当前主机不满足这个插件的版本或插件 API 要求'
    return <article className={`plugin-card kind-${kind}`} key={entry.id} style={{ '--i': String(index) } as CSSProperties}>
      {entry.cover !== undefined && <PluginCover id={entry.id} kind={kind} />}
      <header>
        <span className="plugin-icon"><Puzzle size={18} /></span>
        <div className="plugin-title"><strong>{entry.name}</strong>
          <span className="plugin-sub">{entry.id} · v{entry.version} · {kindLabel(entry)}</span>
        </div>
        {entry.installed && <span className="plugin-state ready">{entry.updateAvailable ? '可更新' : '已安装'}</span>}
      </header>
      {entry.summary && <p className="plugin-description">{entry.summary}</p>}
      <div className="plugin-meta">
        <span>{permissionsText(entry)}</span>
        <span className="plugin-provenance">来源：{sourceLabel(entry.source)}</span>
        <span className={entry.verified === false ? 'plugin-provenance warning' : 'plugin-provenance'}>{verificationLabel(entry.verified)}</span>
        {(entry.requires ?? []).length > 0 && <span>依赖 {entry.requires.length}</span>}
        {(entry.provides ?? []).length > 0 && <span>提供 {entry.provides.length}</span>}
        {entry.pages.length > 0 && <span>{entry.pages.length} 个页面</span>}
        {entry.author && <button type="button" className="plugin-meta-btn" title={`查看 ${entry.author} 的其他插件`} onClick={() => { setTab('discover'); setSearch(entry.author ?? '') }}>{entry.author}</button>}
        {(entry.tags ?? []).slice(0, 3).map(tag => <button type="button" className="plugin-tag" key={tag} onClick={() => { setTab('discover'); setSearch(tag) }}>{tag}</button>)}
      </div>
      {renderMarketStats(entry.id, marketStat)}
      <div className="plugin-actions">
        {!entry.installed && <Button onClick={() => openInstall(entry)} disabled={blocked || busy !== ''} title={blocked ? blockedHint : undefined}>{blocked ? blockedLabel : <><Download size={14} />安装</>}</Button>}
        {entry.installed && !entry.pinnedVersion && entry.updateAvailable && <Button onClick={() => openInstall(entry)} disabled={blocked || busy !== ''} title={blocked ? blockedHint : undefined}>更新到 v{entry.version}</Button>}
        {entry.installed && entry.pinnedVersion ? <span className="plugin-muted"><Lock size={14} />已固定 v{entry.pinnedVersion}，更新已暂停</span>
          : entry.installed && !entry.updateAvailable && <span className="plugin-muted"><Check size={14} />已是最新</span>}
        {entry.installed && !nativeRow && <Button variant="ghost" onClick={() => { const record = installedAll.find(item => item.id === entry.id); if (record) openVersions(record) }} disabled={busy !== ''}>版本管理</Button>}
      </div>
    </article>
  }

  const renderMarketStats = (itemId: string, stat: PluginMarketStat | undefined) => {
    const freshness = marketFreshness(data?.marketStats, stat)
    return <div className="plugin-market-stats" data-known={stat?.known === true ? 'true' : 'false'}>
    {stat?.known === true
      ? <span className="plugin-market-counts">喜欢 {stat.likeCount?.toLocaleString() ?? '未知'} · 下载 {stat.downloads?.toLocaleString() ?? '未知'} · 周下载 {stat.weekDownloads?.toLocaleString() ?? '未知'} · 周使用 {stat.weekUses?.toLocaleString() ?? '未知'} · 推荐 {stat.recommendedAt ? new Date(stat.recommendedAt).toLocaleDateString() : '未知'} · 更新 {stat.updatedAt ? new Date(stat.updatedAt).toLocaleDateString() : '未知'} · 外部 Magpie 热度 {stat.externalMagpieUsers?.toLocaleString() ?? '未知'} · {freshness === 'stale' ? '缓存数据' : freshness === 'fresh' ? '实时数据' : '更新时间未知'}{stat.sampledAt ? `（${new Date(stat.sampledAt).toLocaleString()}）` : ''}</span>
      : <span className="plugin-market-counts unknown">市场统计未知{stat?.reason ? `：${stat.reason}` : ''}</span>}
    <Button variant="ghost" className="plugin-like" onClick={() => { if (stat?.known === true && typeof stat.liked === 'boolean') void toggleLike(itemId, stat.liked) }} disabled={busy !== '' || stat?.known !== true || typeof stat.liked !== 'boolean'}>
      {stat?.liked === true ? '取消喜欢' : '喜欢'}{stat?.known === true && stat.likeCount !== null ? ` · ${stat.likeCount.toLocaleString()}` : ''}
    </Button>
  </div>
  }

  const renderBuiltinCard = (record: PluginRecord, index: number) => <article className="plugin-card builtin" key={record.id} style={{ '--i': String(index) } as CSSProperties}>
    <header>
      <span className="plugin-icon"><Boxes size={18} /></span>
      <div className="plugin-title"><strong>{record.name}</strong><span className="plugin-sub">{record.id} · {kindLabel(record)}</span></div>
      <span className="plugin-state ready">内置</span>
    </header>
    {record.description && <p className="plugin-description">{record.description}</p>}
    <div className="plugin-meta">
      <span className="plugin-provenance">来源：{sourceLabel(record.source, true)}</span>
      {record.modelCount !== undefined && record.modelCount > 0 && <span>{record.modelCount} 项贡献</span>}
      <span>{record.provides?.join(' · ') || '内核组成'}</span>
    </div>
  </article>

  const skeleton = (count = 6) => <div className="plugin-grid" aria-hidden="true">
    {Array.from({ length: count }, (_, index) => <div className="plugin-skel" key={index} style={{ '--i': String(index) } as CSSProperties}>
      <i style={{ width: '44%' }} /><i style={{ width: '72%' }} /><i style={{ width: '88%' }} /><i style={{ width: '56%' }} />
    </div>)}
  </div>

  const clearFilters = () => { setSearch(''); setKindFilter('all') }
  const filtersActive = needle !== '' || kindFilter !== 'all'
  const statsConnection = marketConnection(data?.marketStats)

  return <section className="plugins-page" data-testid="plugins-page" aria-busy={data === undefined && busy === 'load'}>
    <header className="plugins-header">
      <div><span className="eyebrow">PLUGIN CENTER</span><h1>插件中心</h1>
        <p>渠道、增强与页面都走同一套签名清单、权限与沙箱；内置能力也在这里登记。</p></div>
      <div className="plugin-actions">
        <Button variant="ghost" onClick={() => void load()} disabled={busy !== ''}><RefreshCw size={14} />刷新</Button>
        <Button variant="ghost" onClick={() => void refreshRegistry()} disabled={busy !== ''}>{busy === 'refresh' ? <Loader2 className="spin" size={14} /> : <RefreshCw size={14} />}刷新市场</Button>
        <label className="plugin-import" title="从清单文件恢复插件（不含密钥）">
          <input type="file" accept="application/json,.json" disabled={busy !== ''} hidden
            onChange={event => { const file = event.target.files?.[0]; if (file !== undefined) void importShelf(file); event.target.value = '' }} />
          <Upload size={14} />导入清单
        </label>
        <Button variant="ghost" onClick={exportShelf} disabled={busy !== ''} title="导出已安装插件与配置（不含密钥）"><Download size={14} />导出清单</Button>
        <Button onClick={() => void updateAll()} disabled={busy !== '' || updateProgress !== null || updateCandidates.length === 0} title={updateCandidates.length === 0 ? '没有可更新的插件' : undefined}>
          {updateProgress !== null ? `更新中 ${updateProgress.done}/${updateProgress.total}` : `全部更新${updateCandidates.length > 0 ? `（${updateCandidates.length}）` : ''}`}
        </Button>
      </div>
      <div className="plugins-subrow">
        <label className="plugin-switch" title="注册表定时刷新时，自动安装已过观察窗口且处于启用状态的更新；已固定的插件始终跳过">
          <input type="checkbox" checked={data?.settings.autoUpdateExtensions === true} onChange={() => void toggleAutoUpdate()} disabled={busy !== ''} /><span>自动更新插件</span>
        </label>
        {registryMeta?.source ? <span className="plugin-source" title={`索引来源：${registryMeta.source} · 生成于 ${registryMeta.generatedAt || '—'}`}>
          索引来源 {registryMeta.source === 'bundled' ? '本地内置快照' : (() => { try { return new URL(registryMeta.source).hostname } catch { return registryMeta.source } })()}
          <small>{freshnessLabel(registryMeta.fetchedAt)}</small>
        </span> : <span className="plugin-source stale">索引来源未知 · 更新时间未知</span>}
      </div>
    </header>

    {error && <div className="notice error-notice" role="alert"><AlertCircle size={16} /><span>{error}</span></div>}
    {notice && <div className="notice" role="status">{notice}<button className="text-button" onClick={() => setNotice('')}>关闭</button></div>}
    {data?.registryError && <div className="notice" role="status"><ShieldAlert size={16} /><span>市场暂不可用，正在显示本地缓存：{data.registryError}</span></div>}
    {data?.native?.starting === true && <div className="notice" role="status"><Loader2 className="spin" size={16} /><span>原生安装库首次启动中：正在校验随包内置包，完成后原生插件即可安装。</span></div>}
    {data?.native?.available === false && data?.native?.starting !== true && data?.native?.error
      && <div className="notice error-notice" role="status"><AlertCircle size={16} /><span>原生安装库不可用（{data.native.error}），原生包暂时装不了；旧版插件市场仍可使用。</span></div>}

    {data && <div className="plugin-market-connection" role="status" data-state={statsConnection.state}><strong>{statsConnection.title}</strong><span>{statsConnection.detail}</span></div>}

    <div className="plugins-toolbar">
      <div className="plugin-tabs" role="tablist">
        {([['installed', `已安装 ${installed.length}`], ['discover', '发现'], ['builtin', `内置 ${builtins.length}`]] as [Tab, string][]).map(([id, label]) =>
          <button key={id} role="tab" aria-selected={tab === id} className={tab === id ? 'selected' : ''} onClick={() => setTab(id)}>{label}</button>)}
      </div>
      <label className="plugin-search"><Search size={15} /><input type="search" placeholder="搜索插件（名称、ID、作者、标签）" value={search} onChange={event => setSearch(event.target.value)} /></label>
    </div>

    {tab === 'discover' && <div className="plugin-kindbar" role="group" aria-label="按类型筛选">
      {([['all', '全部'], ['channel', '渠道'], ['enhancement', '增强'], ['page', '页面']] as [KindFilter, string][]).map(([id, label]) =>
        <button key={id} type="button" aria-pressed={kindFilter === id} className={kindFilter === id ? 'selected' : ''}
          onClick={() => setKindFilter(id)}>{label}<span className="plugin-kindcount">{kindCounts[id]}</span></button>)}
      {filtersActive && <button type="button" className="plugin-clear" onClick={clearFilters}><X size={13} />清除筛选</button>}
      <label className="plugin-market-sort">排序
        <select value={marketSort} onChange={event => setMarketSort(event.target.value as MarketSort)} aria-label="市场排序">
          <option value="registry">市场默认</option>
          <option value="name">名称</option>
          <option value="likes">喜欢数</option>
          <option value="downloads">下载数</option>
          <option value="weekDownloads">本周下载</option>
          <option value="weekUses">本周使用</option>
        </select>
      </label>
    </div>}

    {data === undefined ? <>
        {error && <div className="plugin-load-error" role="alert"><AlertCircle size={16} /><span>{error}</span><Button variant="ghost" onClick={() => void load()} disabled={busy !== ''}><RefreshCw size={14} />重试</Button></div>}
        {skeleton()}
      </>
      : tab === 'installed' && <div className="plugin-grid">
        {installed.length === 0
          ? <p className="plugin-empty">{filtersActive ? <>没有匹配的插件。<button className="text-button" onClick={clearFilters}>清除筛选</button></> : '还没有安装插件。到“发现”里挑一个，或在下方用开发者模式安装本地包。'}</p>
          : installed.map(renderInstalledCard)}
      </div>}
    {data !== undefined && tab === 'discover' && <div className="plugin-grid">
      {registry.length === 0
        ? <p className="plugin-empty">{filtersActive ? <>没有匹配的插件。<button className="text-button" onClick={clearFilters}>清除筛选</button></> : '市场为空。'}</p>
        : registry.map(renderRegistryCard)}
    </div>}
    {data !== undefined && tab === 'builtin' && <div className="plugin-grid">
      {builtins.length === 0 ? <p className="plugin-empty">没有匹配的内置能力。</p> : builtins.map(renderBuiltinCard)}
    </div>}

    <section className="plugin-developer">
      <header><div><h2>开发者模式</h2><p>从本机目录安装未签名的插件包，用于自研与调试。安装后仍运行在同一沙箱里，但会显示“未验证”。</p></div>
        <label className="plugin-switch"><input type="checkbox" checked={data?.settings.developerPlugins === true} onChange={() => void toggleDeveloper()} disabled={busy !== ''} /><span>允许本地未签名插件</span></label>
      </header>
      {data?.settings.developerPlugins === true && <div className="plugin-developer-form">
        <label className="plugin-field"><span>插件目录<small>目录内必须有 ofm-plugin.json，并在 files 中列出全部文件</small></span>
          <input type="text" placeholder="D:\\plugins\\my-plugin" value={developerPath} onChange={event => setDeveloperPath(event.target.value)} /></label>
        <label className="plugin-check"><input type="checkbox" checked={developerAck} onChange={event => setDeveloperAck(event.target.checked)} /><span>我理解未签名插件不受市场审核与签名保护，仅安装我信任的代码。</span></label>
        <Button onClick={() => void installLocal()} disabled={busy !== '' || developerPath.trim() === '' || !developerAck}><Upload size={14} />安装本地插件</Button>
      </div>}
    </section>

    <section className="plugin-audit">
      <h2>最近操作</h2>
      {data === undefined || data.audit.length === 0 ? <p className="plugin-muted">暂无记录。</p> : <ul>{data.audit.slice().reverse().slice(0, 20).map((entry, index) =>
        <li key={`${entry.at}-${index}`}><span>{new Date(entry.at).toLocaleString()}</span><strong>{AUDIT_LABEL[entry.action] ?? entry.action}</strong><code>{entry.id}</code>{entry.version && <span>v{entry.version}</span>}{entry.enabled !== undefined && <span>{entry.enabled ? '启用' : '停用'}</span>}</li>)}</ul>}
    </section>

    {versionTarget !== undefined && createPortal(<div className="plugin-modal-backdrop" role="presentation" onClick={() => { if (busy === '') setVersionTarget(undefined) }}>
      <div className="plugin-modal" role="dialog" aria-modal="true" aria-label="版本管理" data-testid="plugin-version-dialog" aria-busy={busy !== '' || history === undefined && !historyError} onClick={event => event.stopPropagation()}>
        <header><h2>版本管理 · {versionTarget.name}</h2><button className="text-button" onClick={() => setVersionTarget(undefined)} disabled={busy !== ''} aria-label="关闭版本管理"><X size={16} /></button></header>
        {managedRecord === undefined ? <p className="plugin-error" role="alert">插件已卸载，请关闭此窗口并刷新列表。</p> : <>
          <p className="plugin-sub">{managedRecord.id} · 当前 v{managedRecord.version}{managedRecord.pinnedVersion ? ` · 已固定 v${managedRecord.pinnedVersion}` : ' · 未固定'}</p>
          <div className="plugin-actions"><Button variant="ghost" onClick={() => void pinVersion(managedRecord)} disabled={busy !== ''}>{busy.startsWith('pin:') ? '保存中…' : managedRecord.pinnedVersion ? '取消固定' : '固定当前版本'}</Button></div>
          <p className="plugin-muted">固定后单独、批量与自动更新都会跳过此插件。回滚会同时固定目标版本，保留配置、密钥与启停状态。</p>
          {versionError && <p className="plugin-error" role="alert">{versionError}</p>}
          {historyError && <div className="plugin-load-error" role="alert"><span>{historyError}</span><Button variant="ghost" onClick={() => setHistoryAttempt(value => value + 1)} disabled={busy !== ''}>重试历史</Button></div>}
          {history === undefined && !historyError && <p className="plugin-muted" role="status">正在加载签名版本历史…</p>}
          {history !== undefined && <>
            <ul className="plugin-version-list" aria-label="签名版本历史">{history.map(candidate => <li key={candidate.version}>
              <strong>v{candidate.version}</strong>
              <span>{candidate.current ? '当前版本' : candidate.source === 'registry' ? '签名市场' : '本地记录'}{candidate.pinned ? ' · 已固定' : ''}{candidate.installable === false && !candidate.current ? ` · 不兼容或不可安装${candidate.minHost ? `（需要主机 ≥ ${candidate.minHost}）` : ''}` : ''}</span>
              {candidate.publishedAt && <small>{new Date(candidate.publishedAt).toLocaleString()}</small>}
            </li>)}</ul>
            {history.some(candidate => candidate.rollbackAvailable === true) ? <>
              <label className="plugin-field"><span>回滚到签名版本</span><select aria-label="回滚版本" value={rollbackVersion} onChange={event => { setRollbackVersion(event.target.value); setVersionError('') }} disabled={busy !== ''}>
                <option value="">请选择旧版本</option>
                {history.filter(candidate => candidate.rollbackAvailable === true).map(candidate => <option key={candidate.version} value={candidate.version}>{candidate.version}</option>)}
              </select></label>
              {rollbackVersion && <div className="plugin-permissions"><strong>确认回滚至 v{rollbackVersion} 并固定</strong><p className="plugin-muted">旧版本可能缺少新修复；以下是该版本声明的权限和依赖。</p>
                <ul>{[...permissionList(history.find(candidate => candidate.version === rollbackVersion) ?? {}), ...dependencyList(history.find(candidate => candidate.version === rollbackVersion) ?? {})].map(row => <li key={row}>{row}</li>)}</ul>
                <Button onClick={() => void rollback(managedRecord)} disabled={busy !== ''}>{busy.startsWith('rollback:') ? '回滚中…' : '确认回滚'}</Button>
              </div>}
            </> : <p className="plugin-muted">签名目录没有可回滚的兼容旧版本；不会用本机残留文件冒充历史制品。</p>}
          </>}
        </>}
        <div className="plugin-actions"><Button variant="ghost" onClick={() => setVersionTarget(undefined)} disabled={busy !== ''}>关闭</Button></div>
      </div>
    </div>, document.body)}

    {installTarget !== undefined && createPortal(<div className="plugin-modal-backdrop" role="presentation" onClick={() => { if (busy === '') setInstallTarget(undefined) }}>
      <div className="plugin-modal" role="dialog" aria-modal="true" aria-label="安装插件" onClick={event => event.stopPropagation()}>
        <header><h2>{installTarget.installed ? '更新' : '安装'} {installTarget.name}</h2><button className="text-button" onClick={() => setInstallTarget(undefined)} disabled={busy !== ''} aria-label="关闭"><X size={16} /></button></header>
        {installError && <p className="plugin-error" role="alert">{installError}</p>}
        <div className="plugin-modal-band">
          <span className={`plugin-kindchip kind-${kindOf(installTarget)}`}>{KIND_LABEL[kindOf(installTarget)]}</span>
          {installTarget.cover !== undefined && <img className="plugin-modal-cover" src={`/api/management/plugins/cover?id=${encodeURIComponent(installTarget.id)}`} alt="" />}
        </div>
        <p className="plugin-sub">{installTarget.id} · v{installTarget.version} · {installTarget.author || '未知作者'}</p>
        {installChoices.length > 0 && <label className="plugin-field"><span>安装版本<small>版本来自签名清单。维护已安装插件的旧版本请使用“版本管理”回滚并固定，避免自动更新覆盖。</small></span>
          <select aria-label="安装版本" value={installVersion} onChange={event => { setInstallVersion(event.target.value); setInstallError('') }} disabled={busy !== ''}>
            {installChoices.map(candidate => <option value={candidate.version} key={candidate.version} disabled={candidate.installable !== true}>{candidate.version}{candidate.version === installTarget.version ? '（最新）' : ''}{candidate.installable !== true ? '（不兼容或兼容性未知）' : ''}</option>)}
          </select>
        </label>}
        <div className="plugin-modal-facts">
          <span className={selectedInstallable ? '' : 'plugin-provenance warning'}>{selectedInstallable ? '所选版本与当前主机兼容' : '所选版本不兼容或兼容性未知'}</span>
          {installTarget.installedVersion && <span>已安装 v{installTarget.installedVersion}</span>}
          {installTarget.pinnedVersion && <span>已固定 v{installTarget.pinnedVersion}</span>}
          {installTarget.apiVersion && <span>插件 API {installTarget.apiVersion}</span>}
        </div>
        {installTarget.summary && <p>{installTarget.summary}</p>}
        {(installTarget.tags ?? []).length > 0 && <div className="plugin-meta">{(installTarget.tags ?? []).map(tag => <span className="plugin-tag" key={tag}>{tag}</span>)}</div>}
        <div className="plugin-modal-facts">
          {installTarget.license && <span><ShieldCheck size={13} />{installTarget.license}</span>}
          {typeof installTarget.publishedAt === 'string' && installTarget.publishedAt !== '' && <span><Eye size={13} />发布于 {new Date(installTarget.publishedAt).toLocaleDateString()}</span>}
          {(installTarget.models?.length ?? 0) > 0 && <span><Puzzle size={13} />{installTarget.models?.length} 个模型</span>}
          {installTarget.pages.length > 0 && <span><ExternalLink size={13} />{installTarget.pages.length} 个页面</span>}
        </div>
        {(installTarget.models ?? []).length > 0 && <div className="plugin-models">
          {installTarget.models?.slice(0, 12).map(model => <span className="plugin-model" key={model.id} title={model.id}>{model.name ?? model.id}</span>)}
          {(installTarget.models?.length ?? 0) > 12 && <span className="plugin-muted">+{installTarget.models!.length - 12}</span>}
        </div>}
        <div className="plugin-permissions">
          <strong>这个插件会获得</strong>
          {permissionList(installDisclosure).length === 0 ? <p className="plugin-muted"><ShieldCheck size={14} />无额外权限。</p> : <ul>{permissionList(installDisclosure).map(row => <li key={row}>{row.startsWith('网络') ? <Network size={12} /> : row.startsWith('密钥') ? <Lock size={12} /> : null}{row}</li>)}</ul>}
        </div>
        <div className="plugin-permissions">
          <strong>依赖与能力</strong>
          {dependencyList(installDisclosure).length === 0
            ? <p className="plugin-muted">未声明额外依赖或能力。</p>
            : <ul>{dependencyList(installDisclosure).map(row => <li key={row}>{row}</li>)}</ul>}
        </div>
        {(installTarget.changelog ?? []).length > 0 && <div className="plugin-changelog">
          <strong>更新内容</strong>
          <ul>{installTarget.changelog?.map((row, index) => <li key={index} className={index === 0 ? 'latest' : ''}>{row}</li>)}</ul>
        </div>}
        <p className="plugin-muted">安装前会校验签名市场给出的文件大小与 SHA-256，并在写入前做静态扫描。</p>
        {installIsNative && (nativeStoreReady
          ? <p className="plugin-muted">这是原生包：由本地安装库按签名索引的制品摘要安装，不走旧的 VM 插件安装器。</p>
          : <p className="plugin-error" role="status">{nativeStoreStarting
            ? '原生安装库正在首次启动（校验随包内置包），完成后这里会自动可以安装。'
            : `原生安装库不可用，暂时装不了这个原生包：${nativeStore?.error ?? 'NATIVE_STATUS_UNAVAILABLE'}`}</p>)}
        {(installTarget.homepage || installTarget.repository || installTarget.sourceUrl) && <div className="plugin-actions">
          {installTarget.sourceUrl && <a className="plugin-link" href={installTarget.sourceUrl} target="_blank" rel="noopener noreferrer"><ExternalLink size={13} />查看源码</a>}
          {installTarget.homepage && <a className="plugin-link" href={installTarget.homepage} target="_blank" rel="noopener noreferrer"><ExternalLink size={13} />主页</a>}
          {installTarget.repository && <a className="plugin-link" href={installTarget.repository} target="_blank" rel="noopener noreferrer"><ExternalLink size={13} />源码仓库</a>}
        </div>}
        <div className="plugin-actions"><Button onClick={() => { void (async () => { if (await act('/plugins/install', { id: installTarget.id, version: installVersion }, `install:${installTarget.id}`, setInstallError)) setInstallTarget(undefined) })() }} disabled={busy !== '' || !selectedInstallable}>
          {busy.startsWith('install:') ? <Loader2 className="spin" size={14} /> : <Download size={14} />}{installTarget.installed ? '确认更新' : '确认安装'}
        </Button><Button variant="ghost" onClick={() => setInstallTarget(undefined)} disabled={busy !== ''}>取消</Button></div>
      </div>
    </div>, document.body)}
  </section>
}
