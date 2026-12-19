import { useEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties } from 'react'
import { createPortal } from 'react-dom'
import { AlertCircle, Boxes, Check, Download, ExternalLink, Eye, Loader2, Lock, Network, Puzzle, RefreshCw, Search, ShieldAlert, ShieldCheck, Trash2, Upload, X } from './system/icons'
import { Button } from './components/ui'
import { t, numLocale } from './i18n.mjs'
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

/** `plugins.<group>.<id>`, or `fallback` for an id the dictionary does not know. */
function label(group: string, id: string, fallback = id): string {
  const key = `plugins.${group}.${id}`
  const text = t(key)
  return text === key ? fallback : text
}

function kindLabel(record: { kinds?: string[]; kind?: string }): string {
  const kinds = record.kinds ?? []
  if (kinds.includes('channel') && kinds.includes('page')) return t('plugins.kind.channelPage')
  if (kinds.includes('enhancement') && kinds.includes('page')) return t('plugins.kind.enhancementPage')
  return label('kind', kinds[0] ?? record.kind ?? '', t('plugins.kind.other'))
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
  return label('state', state)
}

function sourceLabel(source: string | undefined, builtin = false): string {
  if (builtin || source === 'builtin') return t('plugins.source.builtin')
  if (source === 'registry' || source === 'market') return t('plugins.source.registry')
  if (source === 'local') return t('plugins.source.local')
  if (source === undefined || source === '') return t('plugins.source.unknown')
  return source
}

function verificationLabel(verified: boolean | undefined): string {
  if (verified === true) return t('plugins.verify.verified')
  if (verified === false) return t('plugins.verify.failed')
  return t('plugins.verify.unknown')
}

function freshnessLabel(value: number | undefined): string {
  if (!Number.isFinite(value) || value === undefined || value <= 0) return t('plugins.fresh.unknown')
  const age = Date.now() - value
  if (age < 60_000) return t('plugins.fresh.justNow')
  if (age < 3_600_000) return t.format('plugins.fresh.minutes', { n: Math.max(1, Math.floor(age / 60_000)) })
  if (age < 86_400_000) return t.format('plugins.fresh.hours', { n: Math.max(1, Math.floor(age / 3_600_000)) })
  return t.format('plugins.fresh.days', { n: Math.max(1, Math.floor(age / 86_400_000)) })
}

function permissionsText(record: { permissions?: { network?: string[]; secrets?: string[]; storage?: boolean } }): string {
  const permissions = record.permissions ?? {}
  const parts = []
  if ((permissions.network ?? []).length > 0) parts.push(t.format('plugins.perm.networkCount', { n: permissions.network?.length }))
  if ((permissions.secrets ?? []).length > 0) parts.push(t.format('plugins.perm.secretCount', { n: permissions.secrets?.length }))
  if (permissions.storage === true) parts.push(t('plugins.perm.storage'))
  return parts.length === 0 ? t('plugins.perm.none') : parts.join(' · ')
}

function permissionList(record: { permissions?: { network?: string[]; secrets?: string[]; storage?: boolean } }): string[] {
  const permissions = record.permissions ?? {}
  const rows: string[] = []
  for (const origin of permissions.network ?? []) rows.push(t.format('plugins.perm.network', { origin }))
  for (const key of permissions.secrets ?? []) rows.push(t.format('plugins.perm.secret', { key }))
  if (permissions.storage === true) rows.push(t('plugins.perm.storageDetail'))
  return rows
}

/* 安装弹窗按行首挑图标。行首取自同一模板（占位符留空），换语言后前缀仍与 permissionList 产出的行一致。 */
const NETWORK_ROW_PREFIX = t.format('plugins.perm.network', { origin: '' })
const SECRET_ROW_PREFIX = t.format('plugins.perm.secret', { key: '' })

function dependencyList(record: { requires?: string[]; provides?: string[] }): string[] {
  const rows: string[] = []
  for (const requirement of record.requires ?? []) rows.push(t.format('plugins.dep.requires', { name: requirement }))
  for (const capability of record.provides ?? []) rows.push(t.format('plugins.dep.provides', { name: capability }))
  return rows
}

function compatibilityLabel(entry: PluginRegistryEntry): string {
  if (entry.installable) return t('plugins.compat.ok')
  if (entry.apiCompatible === false) return entry.apiVersion ? t.format('plugins.compat.api', { version: entry.apiVersion }) : t('plugins.compat.apiAny')
  if (entry.minHost) return t.format('plugins.compat.host', { version: entry.minHost })
  return t('plugins.compat.no')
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
  if (update.ready) return t('plugins.soak.ready')
  const hours = Math.max(1, Math.ceil(update.soakRemainingMs / 3_600_000))
  return t.format('plugins.soak.waiting', { hours })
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
      if (sequence === loadSequence.current) setError(reason instanceof Error ? reason.message : t('plugins.err.load'))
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
      try { await host.refresh() } catch { setError(t('plugins.err.navRefresh')) }
      if (!loaded) setError(t('plugins.err.listRefresh'))
      return true
    } catch (reason) {
      // A timeout may occur after the server committed. Reconcile without
      // closing the dialog or losing the user's selection/error.
      await load(true)
      const message = reason instanceof Error ? reason.message : t('plugins.err.action')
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
      .catch(reason => { if (!cancelled) setHistoryError(reason instanceof Error ? reason.message : t('plugins.err.history')) })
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
      setNotice(version === null ? t('plugins.notice.unpinned') : t.format('plugins.notice.pinned', { version }))
      setHistoryAttempt(current => current + 1)
    }
  }

  const rollback = async (record: PluginRecord) => {
    const selected = history?.find(candidate => candidate.version === rollbackVersion && candidate.rollbackAvailable === true)
    if (!selected) return
    if (await act('/plugins/rollback', { id: record.id, version: selected.version }, `rollback:${record.id}`, setVersionError)) {
      setNotice(t.format('plugins.notice.rolledBack', { version: selected.version }))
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
      // numLocale() 在中文界面给 zh-CN，与原先的 zh-Hans-CN 解析为同一拼音排序；英文界面按 en-US 排序。
      if (marketSort === 'name') return left.name.localeCompare(right.name, numLocale()) || left.id.localeCompare(right.id)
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
      setNotice(t('plugins.notice.configSaved'))
    }
  }

  const saveSecret = async (record: PluginRecord, key: string) => {
    const value = secretDrafts[`${record.id}:${key}`] ?? ''
    if (await act('/plugins/secret', { id: record.id, key, value }, `secret:${record.id}:${key}`)) {
      setSecretDrafts(current => ({ ...current, [`${record.id}:${key}`]: '' }))
      setNotice(t('plugins.notice.secretSaved'))
    }
  }

  const selfTest = async (record: PluginRecord) => {
    if (busy !== '') return
    setBusy(`self:${record.id}`)
    try {
      const result = await host.request<{ ok: boolean; message: string }>('/plugins/self-test', { id: record.id }, 60_000)
      setNotice(result.ok
        ? result.message ? t.format('plugins.notice.selfTestPassedWith', { message: result.message }) : t('plugins.notice.selfTestPassed')
        : t.format('plugins.notice.selfTestFailed', { message: result.message }))
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : t('plugins.err.selfTest'))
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
      if (!result.known) throw new Error(t.format('plugins.err.statsUnavailable', { reason: result.reason ?? t('plugins.err.statsUnknownReason') }))
      setData(current => current === undefined ? current : {
        ...current,
        marketStats: withMarketStat(current.marketStats, result),
      })
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : t('plugins.err.like'))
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
      setError(reason instanceof Error ? reason.message : t('plugins.err.settings'))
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
      setError(reason instanceof Error ? reason.message : t('plugins.err.settings'))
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
      setNotice(t('plugins.notice.registryRefreshed'))
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : t('plugins.err.registryRefresh'))
    } finally {
      setBusy('')
    }
  }

  /** 迁移助手：导出已安装清单（id、版本、启停、配置；密钥永不导出）。 */
  const exportShelf = () => {
    const installedAll = data?.installed ?? []
    if (installedAll.length === 0) { setNotice(t('plugins.notice.nothingToExport')); return }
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
    setNotice(t('plugins.notice.exported'))
  }

  /** 迁移助手：按清单逐个从签名市场重装并恢复配置；一个失败不拖累其余。 */
  const importShelf = async (file: File) => {
    if (busy !== '') return
    let shelf: { plugins?: { id?: unknown; enabled?: unknown; config?: unknown }[] }
    try { shelf = JSON.parse(await file.text()) } catch { setError(t('plugins.err.importJson')); return }
    const entries = Array.isArray(shelf?.plugins)
      ? shelf.plugins.filter(row => row !== null && typeof row === 'object' && typeof row.id === 'string')
      : []
    if (entries.length === 0) { setError(t('plugins.err.importEmpty')); return }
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
      setNotice(failed > 0 ? t.format('plugins.notice.restoredPartial', { n: restored, failed }) : t.format('plugins.notice.restored', { n: restored }))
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
          failed.push(t.format('plugins.err.updateItem', { name: record.name, reason: reason instanceof Error ? reason.message : t('plugins.err.update') }))
        }
        done += 1
        setUpdateProgress({ done, total: updateCandidates.length })
      }
      await load(true)
      try { await host.refresh() } catch { setError(t('plugins.err.updateNavRefresh')) }
      setNotice(failed.length > 0
        ? t.format('plugins.notice.updatedPartial', { n: updateCandidates.length - failed.length, failed: failed.length })
        : t.format('plugins.notice.updated', { n: updateCandidates.length - failed.length }))
      if (failed.length > 0) setError(failed.join(t('plugins.err.updateSeparator')))
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : t('plugins.err.update'))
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
      {record.config.length === 0 && <p className="plugin-muted">{t('plugins.config.empty')}</p>}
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
      <div className="plugin-actions"><Button onClick={() => { void saveConfig(record) }} disabled={busy !== ''}>{busy === `config:${record.id}` ? t('plugins.saving') : t('plugins.config.save')}</Button>
        <Button variant="ghost" onClick={() => setOpenConfig('')}>{t('plugins.config.collapse')}</Button></div>
    </div>
  }

  const renderSecrets = (record: PluginRecord) => record.secrets.length === 0 ? null : <div className="plugin-secrets">
    {record.secrets.map(secret => <label className="plugin-field" key={secret.key}>
      <span>{secret.key}<small>{secret.hasValue ? t.format('plugins.secret.saved', { hint: secret.hint }) : t('plugins.secret.unset')}</small></span>
      <div className="plugin-secret-row">
        <input type="password" autoComplete="off" placeholder={secret.hasValue ? t('plugins.secret.replace') : t('plugins.secret.enter')}
          value={secretDrafts[`${record.id}:${secret.key}`] ?? ''}
          onChange={event => setSecretDrafts(current => ({ ...current, [`${record.id}:${secret.key}`]: event.target.value }))} />
        <Button onClick={() => { void saveSecret(record, secret.key) }} disabled={busy !== ''}>{t('action.save')}</Button>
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
        <span className={`plugin-state ${record.state}`}>{record.builtin ? t('plugins.builtin') : stateLabel(record.state)}</span>
      </header>
      {record.description && <p className="plugin-description">{record.description}</p>}
      <div className="plugin-meta">
        <span>{permissionsText(record)}</span>
        <span className="plugin-provenance">{t.format('plugins.provenance', { source: sourceLabel(record.source, record.builtin) })}</span>
        <span className={record.verified === false ? 'plugin-provenance warning' : 'plugin-provenance'}>{verificationLabel(record.verified)}</span>
        {(record.requires ?? []).length > 0 && <span>{t.format('plugins.meta.requires', { n: record.requires.length })}</span>}
        {(record.provides ?? []).length > 0 && <span>{t.format('plugins.meta.provides', { n: record.provides.length })}</span>}
        {record.modelCount !== undefined && <span>{t.format('plugins.meta.models', { n: record.modelCount })}</span>}
        {record.pageCount > 0 && <span>{t.format('plugins.meta.pages', { n: record.pageCount })}</span>}
        {record.source === 'local' && <span className="plugin-badge warning">{t('plugins.badge.developer')}</span>}
        {record.verified === false && <span className="plugin-badge warning">{t('plugins.badge.unverified')}</span>}
        {record.pinnedVersion && <span className="plugin-badge warning"><Lock size={12} />{t.format('plugins.pinnedVersion', { version: record.pinnedVersion })}</span>}
      </div>
      {renderMarketStats(record.id, marketStat)}
      {record.error && <p className="plugin-error"><AlertCircle size={14} />{record.error}</p>}
      <div className="plugin-actions">
        {pages.map(page => <Button key={page.id} onClick={() => openPluginPage(record, page)}><ExternalLink size={14} />{t.format('plugins.action.openPage', { title: page.title })}</Button>)}
        {!record.builtin && <Button variant={record.enabled ? 'ghost' : 'default'} onClick={() => { void act('/plugins/toggle', { id: record.id, enabled: !record.enabled }, `toggle:${record.id}`) }} disabled={busy !== ''}>
          {record.enabled ? t('plugins.action.disable') : t('plugins.action.enable')}
        </Button>}
        {record.nativeOwned !== true && record.config.length > 0 && <Button variant="ghost" onClick={() => setOpenConfig(openConfig === record.id ? '' : record.id)}>{openConfig === record.id ? t('plugins.action.hideConfig') : t('plugins.action.configure')}</Button>}
        {record.nativeOwned !== true && record.selfTestAvailable && <Button variant="ghost" onClick={() => { void selfTest(record) }} disabled={busy !== ''}>{busy === `self:${record.id}` ? t('plugins.action.selfTesting') : t('plugins.action.selfTest')}</Button>}
        {record.nativeOwned !== true && !record.builtin && <Button variant="ghost" onClick={() => openVersions(record)} disabled={busy !== ''}>{t('plugins.action.versions')}</Button>}
        {record.nativeOwned !== true && !record.builtin && <Button variant="ghost" onClick={() => void pinVersion(record)} disabled={busy !== ''}>{busy === `pin:${record.id}` ? t('plugins.saving') : record.pinnedVersion ? t('plugins.action.unpin') : t('plugins.action.pin')}</Button>}
        {!record.pinnedVersion && update?.updateAvailable && update.installable && <Button onClick={() => openInstall(update)} disabled={busy !== ''}>{t.format('plugins.action.updateTo', { version: update.version })}</Button>}
        {record.pinnedVersion ? <p className="plugin-soak">{t('plugins.pinnedHint')}</p>
          : update?.updateAvailable && <p className="plugin-soak">{(update.changelog ?? [])[0] ?? ''}{(update.changelog ?? []).length > 0 ? ' · ' : ''}{soakHint(updatesById.get(record.id))}</p>}
        {record.nativeOwned === true && <p className="plugin-soak">{t('plugins.nativeManaged')}</p>}
        {!record.builtin && <Button variant="ghost" className="danger" onClick={() => { if (window.confirm(record.nativeOwned === true ? t.format('plugins.confirm.uninstallNative', { name: record.name }) : t.format('plugins.confirm.uninstall', { name: record.name }))) void act('/plugins/uninstall', { id: record.id }, `uninstall:${record.id}`) }} disabled={busy !== ''}>
          <Trash2 size={14} />{t('plugins.action.uninstall')}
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
    const blockedLabel = storeStarting ? t('plugins.native.startingLabel') : storeBroken ? t('plugins.native.brokenLabel') : t('plugins.incompatibleLabel')
    const blockedHint = storeStarting
      ? t('plugins.native.startingHint')
      : storeBroken
        ? t.format('plugins.native.brokenHint', { error: nativeStore?.error ?? 'NATIVE_STATUS_UNAVAILABLE' })
        : t('plugins.incompatibleHint')
    return <article className={`plugin-card kind-${kind}`} key={entry.id} style={{ '--i': String(index) } as CSSProperties}>
      {entry.cover !== undefined && <PluginCover id={entry.id} kind={kind} />}
      <header>
        <span className="plugin-icon"><Puzzle size={18} /></span>
        <div className="plugin-title"><strong>{entry.name}</strong>
          <span className="plugin-sub">{entry.id} · v{entry.version} · {kindLabel(entry)}</span>
        </div>
        {entry.installed && <span className="plugin-state ready">{entry.updateAvailable ? t('plugins.status.updatable') : t('plugins.status.installed')}</span>}
      </header>
      {entry.summary && <p className="plugin-description">{entry.summary}</p>}
      <div className="plugin-meta">
        <span>{permissionsText(entry)}</span>
        <span className="plugin-provenance">{t.format('plugins.provenance', { source: sourceLabel(entry.source) })}</span>
        <span className={entry.verified === false ? 'plugin-provenance warning' : 'plugin-provenance'}>{verificationLabel(entry.verified)}</span>
        {(entry.requires ?? []).length > 0 && <span>{t.format('plugins.meta.requires', { n: entry.requires.length })}</span>}
        {(entry.provides ?? []).length > 0 && <span>{t.format('plugins.meta.provides', { n: entry.provides.length })}</span>}
        {entry.pages.length > 0 && <span>{t.format('plugins.meta.pages', { n: entry.pages.length })}</span>}
        {entry.author && <button type="button" className="plugin-meta-btn" title={t.format('plugins.authorTitle', { author: entry.author })} onClick={() => { setTab('discover'); setSearch(entry.author ?? '') }}>{entry.author}</button>}
        {(entry.tags ?? []).slice(0, 3).map(tag => <button type="button" className="plugin-tag" key={tag} onClick={() => { setTab('discover'); setSearch(tag) }}>{tag}</button>)}
      </div>
      {renderMarketStats(entry.id, marketStat)}
      <div className="plugin-actions">
        {!entry.installed && <Button onClick={() => openInstall(entry)} disabled={blocked || busy !== ''} title={blocked ? blockedHint : undefined}>{blocked ? blockedLabel : <><Download size={14} />{t('plugins.action.install')}</>}</Button>}
        {entry.installed && !entry.pinnedVersion && entry.updateAvailable && <Button onClick={() => openInstall(entry)} disabled={blocked || busy !== ''} title={blocked ? blockedHint : undefined}>{t.format('plugins.action.updateTo', { version: entry.version })}</Button>}
        {entry.installed && entry.pinnedVersion ? <span className="plugin-muted"><Lock size={14} />{t.format('plugins.pinnedPaused', { version: entry.pinnedVersion })}</span>
          : entry.installed && !entry.updateAvailable && <span className="plugin-muted"><Check size={14} />{t('plugins.upToDate')}</span>}
        {entry.installed && !nativeRow && <Button variant="ghost" onClick={() => { const record = installedAll.find(item => item.id === entry.id); if (record) openVersions(record) }} disabled={busy !== ''}>{t('plugins.action.versions')}</Button>}
      </div>
    </article>
  }

  const renderMarketStats = (itemId: string, stat: PluginMarketStat | undefined) => {
    const freshness = marketFreshness(data?.marketStats, stat)
    const unknown = t('action.unknown')
    return <div className="plugin-market-stats" data-known={stat?.known === true ? 'true' : 'false'}>
    {stat?.known === true
      ? <span className="plugin-market-counts">{t.format('plugins.stats.counts', {
        likes: stat.likeCount?.toLocaleString() ?? unknown,
        downloads: stat.downloads?.toLocaleString() ?? unknown,
        weekDownloads: stat.weekDownloads?.toLocaleString() ?? unknown,
        weekUses: stat.weekUses?.toLocaleString() ?? unknown,
        recommended: stat.recommendedAt ? new Date(stat.recommendedAt).toLocaleDateString() : unknown,
        updated: stat.updatedAt ? new Date(stat.updatedAt).toLocaleDateString() : unknown,
        magpie: stat.externalMagpieUsers?.toLocaleString() ?? unknown,
        freshness: freshness === 'stale' ? t('plugins.stats.cached') : freshness === 'fresh' ? t('plugins.stats.live') : t('plugins.fresh.unknown'),
      })}{stat.sampledAt ? t.format('plugins.stats.sampledAt', { at: new Date(stat.sampledAt).toLocaleString() }) : ''}</span>
      : <span className="plugin-market-counts unknown">{stat?.reason ? t.format('plugins.stats.unknownWith', { reason: stat.reason }) : t('plugins.stats.unknown')}</span>}
    <Button variant="ghost" className="plugin-like" onClick={() => { if (stat?.known === true && typeof stat.liked === 'boolean') void toggleLike(itemId, stat.liked) }} disabled={busy !== '' || stat?.known !== true || typeof stat.liked !== 'boolean'}>
      {stat?.liked === true ? t('plugins.stats.unlike') : t('plugins.stats.like')}{stat?.known === true && stat.likeCount !== null ? ` · ${stat.likeCount.toLocaleString()}` : ''}
    </Button>
  </div>
  }

  const renderBuiltinCard = (record: PluginRecord, index: number) => <article className="plugin-card builtin" key={record.id} style={{ '--i': String(index) } as CSSProperties}>
    <header>
      <span className="plugin-icon"><Boxes size={18} /></span>
      <div className="plugin-title"><strong>{record.name}</strong><span className="plugin-sub">{record.id} · {kindLabel(record)}</span></div>
      <span className="plugin-state ready">{t('plugins.builtin')}</span>
    </header>
    {record.description && <p className="plugin-description">{record.description}</p>}
    <div className="plugin-meta">
      <span className="plugin-provenance">{t.format('plugins.provenance', { source: sourceLabel(record.source, true) })}</span>
      {record.modelCount !== undefined && record.modelCount > 0 && <span>{t.format('plugins.meta.contributions', { n: record.modelCount })}</span>}
      <span>{record.provides?.join(' · ') || t('plugins.meta.core')}</span>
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
      <div><span className="eyebrow">PLUGIN CENTER</span><h1>{t('plugins.heading')}</h1>
        <p>{t('plugins.intro')}</p></div>
      <div className="plugin-actions">
        <Button variant="ghost" onClick={() => void load()} disabled={busy !== ''}><RefreshCw size={14} />{t('action.refresh')}</Button>
        <Button variant="ghost" onClick={() => void refreshRegistry()} disabled={busy !== ''}>{busy === 'refresh' ? <Loader2 className="spin" size={14} /> : <RefreshCw size={14} />}{t('plugins.refreshRegistry')}</Button>
        <label className="plugin-import" title={t('plugins.importTitle')}>
          <input type="file" accept="application/json,.json" disabled={busy !== ''} hidden
            onChange={event => { const file = event.target.files?.[0]; if (file !== undefined) void importShelf(file); event.target.value = '' }} />
          <Upload size={14} />{t('plugins.import')}
        </label>
        <Button variant="ghost" onClick={exportShelf} disabled={busy !== ''} title={t('plugins.exportTitle')}><Download size={14} />{t('plugins.export')}</Button>
        <Button onClick={() => void updateAll()} disabled={busy !== '' || updateProgress !== null || updateCandidates.length === 0} title={updateCandidates.length === 0 ? t('plugins.updateAllNone') : undefined}>
          {updateProgress !== null ? t.format('plugins.updateAllProgress', { done: updateProgress.done, total: updateProgress.total }) : updateCandidates.length > 0 ? t.format('plugins.updateAllCount', { n: updateCandidates.length }) : t('plugins.updateAll')}
        </Button>
      </div>
      <div className="plugins-subrow">
        <label className="plugin-switch" title={t('plugins.autoUpdateTitle')}>
          <input type="checkbox" checked={data?.settings.autoUpdateExtensions === true} onChange={() => void toggleAutoUpdate()} disabled={busy !== ''} /><span>{t('plugins.autoUpdate')}</span>
        </label>
        {registryMeta?.source ? <span className="plugin-source" title={t.format('plugins.index.title', { source: registryMeta.source, generatedAt: registryMeta.generatedAt || '—' })}>
          {t.format('plugins.index.source', { source: registryMeta.source === 'bundled' ? t('plugins.index.bundled') : (() => { try { return new URL(registryMeta.source).hostname } catch { return registryMeta.source } })() })}
          <small>{freshnessLabel(registryMeta.fetchedAt)}</small>
        </span> : <span className="plugin-source stale">{t('plugins.index.unknown')}</span>}
      </div>
    </header>

    {error && <div className="notice error-notice" role="alert"><AlertCircle size={16} /><span>{error}</span></div>}
    {notice && <div className="notice" role="status">{notice}<button className="text-button" onClick={() => setNotice('')}>{t('action.close')}</button></div>}
    {data?.registryError && <div className="notice" role="status"><ShieldAlert size={16} /><span>{t.format('plugins.registryUnavailable', { error: data.registryError })}</span></div>}
    {data?.native?.starting === true && <div className="notice" role="status"><Loader2 className="spin" size={16} /><span>{t('plugins.native.startingNotice')}</span></div>}
    {data?.native?.available === false && data?.native?.starting !== true && data?.native?.error
      && <div className="notice error-notice" role="status"><AlertCircle size={16} /><span>{t.format('plugins.native.brokenNotice', { error: data.native.error })}</span></div>}

    {data && <div className="plugin-market-connection" role="status" data-state={statsConnection.state}><strong>{statsConnection.title}</strong><span>{statsConnection.detail}</span></div>}

    <div className="plugins-toolbar">
      <div className="plugin-tabs" role="tablist">
        {([['installed', t.format('plugins.tab.installed', { n: installed.length })], ['discover', t('plugins.tab.discover')], ['builtin', t.format('plugins.tab.builtin', { n: builtins.length })]] as [Tab, string][]).map(([id, label]) =>
          <button key={id} role="tab" aria-selected={tab === id} className={tab === id ? 'selected' : ''} onClick={() => setTab(id)}>{label}</button>)}
      </div>
      <label className="plugin-search"><Search size={15} /><input type="search" placeholder={t('plugins.search')} value={search} onChange={event => setSearch(event.target.value)} /></label>
    </div>

    {tab === 'discover' && <div className="plugin-kindbar" role="group" aria-label={t('plugins.filter.aria')}>
      {([['all', t('plugins.filter.all')], ['channel', t('plugins.filter.channel')], ['enhancement', t('plugins.filter.enhancement')], ['page', t('plugins.filter.page')]] as [KindFilter, string][]).map(([id, label]) =>
        <button key={id} type="button" aria-pressed={kindFilter === id} className={kindFilter === id ? 'selected' : ''}
          onClick={() => setKindFilter(id)}>{label}<span className="plugin-kindcount">{kindCounts[id]}</span></button>)}
      {filtersActive && <button type="button" className="plugin-clear" onClick={clearFilters}><X size={13} />{t('action.clearFilters')}</button>}
      <label className="plugin-market-sort">{t('plugins.sort.label')}
        <select value={marketSort} onChange={event => setMarketSort(event.target.value as MarketSort)} aria-label={t('plugins.sort.aria')}>
          <option value="registry">{t('plugins.sort.registry')}</option>
          <option value="name">{t('plugins.sort.name')}</option>
          <option value="likes">{t('plugins.sort.likes')}</option>
          <option value="downloads">{t('plugins.sort.downloads')}</option>
          <option value="weekDownloads">{t('plugins.sort.weekDownloads')}</option>
          <option value="weekUses">{t('plugins.sort.weekUses')}</option>
        </select>
      </label>
    </div>}

    {data === undefined ? <>
        {error && <div className="plugin-load-error" role="alert"><AlertCircle size={16} /><span>{error}</span><Button variant="ghost" onClick={() => void load()} disabled={busy !== ''}><RefreshCw size={14} />{t('action.retry')}</Button></div>}
        {skeleton()}
      </>
      : tab === 'installed' && <div className="plugin-grid">
        {installed.length === 0
          ? <p className="plugin-empty">{filtersActive ? <>{t('plugins.empty.noMatch')}<button className="text-button" onClick={clearFilters}>{t('action.clearFilters')}</button></> : t('plugins.empty.installed')}</p>
          : installed.map(renderInstalledCard)}
      </div>}
    {data !== undefined && tab === 'discover' && <div className="plugin-grid">
      {registry.length === 0
        ? <p className="plugin-empty">{filtersActive ? <>{t('plugins.empty.noMatch')}<button className="text-button" onClick={clearFilters}>{t('action.clearFilters')}</button></> : t('plugins.empty.registry')}</p>
        : registry.map(renderRegistryCard)}
    </div>}
    {data !== undefined && tab === 'builtin' && <div className="plugin-grid">
      {builtins.length === 0 ? <p className="plugin-empty">{t('plugins.empty.builtin')}</p> : builtins.map(renderBuiltinCard)}
    </div>}

    <section className="plugin-developer">
      <header><div><h2>{t('plugins.dev.title')}</h2><p>{t('plugins.dev.intro')}</p></div>
        <label className="plugin-switch"><input type="checkbox" checked={data?.settings.developerPlugins === true} onChange={() => void toggleDeveloper()} disabled={busy !== ''} /><span>{t('plugins.dev.allow')}</span></label>
      </header>
      {data?.settings.developerPlugins === true && <div className="plugin-developer-form">
        <label className="plugin-field"><span>{t('plugins.dev.dir')}<small>{t('plugins.dev.dirHint')}</small></span>
          <input type="text" placeholder="D:\\plugins\\my-plugin" value={developerPath} onChange={event => setDeveloperPath(event.target.value)} /></label>
        <label className="plugin-check"><input type="checkbox" checked={developerAck} onChange={event => setDeveloperAck(event.target.checked)} /><span>{t('plugins.dev.ack')}</span></label>
        <Button onClick={() => void installLocal()} disabled={busy !== '' || developerPath.trim() === '' || !developerAck}><Upload size={14} />{t('plugins.dev.install')}</Button>
      </div>}
    </section>

    <section className="plugin-audit">
      <h2>{t('plugins.audit.title')}</h2>
      {data === undefined || data.audit.length === 0 ? <p className="plugin-muted">{t('plugins.audit.empty')}</p> : <ul>{data.audit.slice().reverse().slice(0, 20).map((entry, index) =>
        <li key={`${entry.at}-${index}`}><span>{new Date(entry.at).toLocaleString()}</span><strong>{label('auditAction', entry.action)}</strong><code>{entry.id}</code>{entry.version && <span>v{entry.version}</span>}{entry.enabled !== undefined && <span>{entry.enabled ? t('plugins.audit.enabled') : t('plugins.audit.disabled')}</span>}</li>)}</ul>}
    </section>

    {versionTarget !== undefined && createPortal(<div className="plugin-modal-backdrop" role="presentation" onClick={() => { if (busy === '') setVersionTarget(undefined) }}>
      <div className="plugin-modal" role="dialog" aria-modal="true" aria-label={t('plugins.action.versions')} data-testid="plugin-version-dialog" aria-busy={busy !== '' || history === undefined && !historyError} onClick={event => event.stopPropagation()}>
        <header><h2>{t.format('plugins.versions.heading', { name: versionTarget.name })}</h2><button className="text-button" onClick={() => setVersionTarget(undefined)} disabled={busy !== ''} aria-label={t('plugins.versions.close')}><X size={16} /></button></header>
        {managedRecord === undefined ? <p className="plugin-error" role="alert">{t('plugins.versions.gone')}</p> : <>
          <p className="plugin-sub">{managedRecord.pinnedVersion
            ? t.format('plugins.versions.summaryPinned', { id: managedRecord.id, version: managedRecord.version, pinned: managedRecord.pinnedVersion })
            : t.format('plugins.versions.summary', { id: managedRecord.id, version: managedRecord.version })}</p>
          <div className="plugin-actions"><Button variant="ghost" onClick={() => void pinVersion(managedRecord)} disabled={busy !== ''}>{busy.startsWith('pin:') ? t('plugins.saving') : managedRecord.pinnedVersion ? t('plugins.action.unpin') : t('plugins.action.pin')}</Button></div>
          <p className="plugin-muted">{t('plugins.versions.hint')}</p>
          {versionError && <p className="plugin-error" role="alert">{versionError}</p>}
          {historyError && <div className="plugin-load-error" role="alert"><span>{historyError}</span><Button variant="ghost" onClick={() => setHistoryAttempt(value => value + 1)} disabled={busy !== ''}>{t('plugins.versions.retry')}</Button></div>}
          {history === undefined && !historyError && <p className="plugin-muted" role="status">{t('plugins.versions.loading')}</p>}
          {history !== undefined && <>
            <ul className="plugin-version-list" aria-label={t('plugins.versions.listAria')}>{history.map(candidate => <li key={candidate.version}>
              <strong>v{candidate.version}</strong>
              <span>{candidate.current ? t('plugins.versions.current') : candidate.source === 'registry' ? t('plugins.source.registry') : t('plugins.versions.local')}{candidate.pinned ? ` · ${t('plugins.versions.pinned')}` : ''}{candidate.installable === false && !candidate.current ? ` · ${t('plugins.versions.unavailable')}${candidate.minHost ? t.format('plugins.versions.needsHost', { version: candidate.minHost }) : ''}` : ''}</span>
              {candidate.publishedAt && <small>{new Date(candidate.publishedAt).toLocaleString()}</small>}
            </li>)}</ul>
            {history.some(candidate => candidate.rollbackAvailable === true) ? <>
              <label className="plugin-field"><span>{t('plugins.rollback.label')}</span><select aria-label={t('plugins.rollback.aria')} value={rollbackVersion} onChange={event => { setRollbackVersion(event.target.value); setVersionError('') }} disabled={busy !== ''}>
                <option value="">{t('plugins.rollback.choose')}</option>
                {history.filter(candidate => candidate.rollbackAvailable === true).map(candidate => <option key={candidate.version} value={candidate.version}>{candidate.version}</option>)}
              </select></label>
              {rollbackVersion && <div className="plugin-permissions"><strong>{t.format('plugins.rollback.heading', { version: rollbackVersion })}</strong><p className="plugin-muted">{t('plugins.rollback.warning')}</p>
                <ul>{[...permissionList(history.find(candidate => candidate.version === rollbackVersion) ?? {}), ...dependencyList(history.find(candidate => candidate.version === rollbackVersion) ?? {})].map(row => <li key={row}>{row}</li>)}</ul>
                <Button onClick={() => void rollback(managedRecord)} disabled={busy !== ''}>{busy.startsWith('rollback:') ? t('plugins.rollback.busy') : t('plugins.rollback.confirm')}</Button>
              </div>}
            </> : <p className="plugin-muted">{t('plugins.rollback.none')}</p>}
          </>}
        </>}
        <div className="plugin-actions"><Button variant="ghost" onClick={() => setVersionTarget(undefined)} disabled={busy !== ''}>{t('action.close')}</Button></div>
      </div>
    </div>, document.body)}

    {installTarget !== undefined && createPortal(<div className="plugin-modal-backdrop" role="presentation" onClick={() => { if (busy === '') setInstallTarget(undefined) }}>
      <div className="plugin-modal" role="dialog" aria-modal="true" aria-label={t('plugins.install.aria')} onClick={event => event.stopPropagation()}>
        <header><h2>{installTarget.installed ? t.format('plugins.install.headingUpdate', { name: installTarget.name }) : t.format('plugins.install.heading', { name: installTarget.name })}</h2><button className="text-button" onClick={() => setInstallTarget(undefined)} disabled={busy !== ''} aria-label={t('action.close')}><X size={16} /></button></header>
        {installError && <p className="plugin-error" role="alert">{installError}</p>}
        <div className="plugin-modal-band">
          <span className={`plugin-kindchip kind-${kindOf(installTarget)}`}>{label('kind', kindOf(installTarget), '')}</span>
          {installTarget.cover !== undefined && <img className="plugin-modal-cover" src={`/api/management/plugins/cover?id=${encodeURIComponent(installTarget.id)}`} alt="" />}
        </div>
        <p className="plugin-sub">{installTarget.id} · v{installTarget.version} · {installTarget.author || t('plugins.install.unknownAuthor')}</p>
        {installChoices.length > 0 && <label className="plugin-field"><span>{t('plugins.install.version')}<small>{t('plugins.install.versionHint')}</small></span>
          <select aria-label={t('plugins.install.version')} value={installVersion} onChange={event => { setInstallVersion(event.target.value); setInstallError('') }} disabled={busy !== ''}>
            {installChoices.map(candidate => <option value={candidate.version} key={candidate.version} disabled={candidate.installable !== true}>{candidate.version}{candidate.version === installTarget.version ? t('plugins.install.latest') : ''}{candidate.installable !== true ? t('plugins.install.incompatibleSuffix') : ''}</option>)}
          </select>
        </label>}
        <div className="plugin-modal-facts">
          <span className={selectedInstallable ? '' : 'plugin-provenance warning'}>{selectedInstallable ? t('plugins.install.compatible') : t('plugins.install.incompatible')}</span>
          {installTarget.installedVersion && <span>{t.format('plugins.install.installedVersion', { version: installTarget.installedVersion })}</span>}
          {installTarget.pinnedVersion && <span>{t.format('plugins.pinnedVersion', { version: installTarget.pinnedVersion })}</span>}
          {installTarget.apiVersion && <span>{t.format('plugins.install.api', { version: installTarget.apiVersion })}</span>}
        </div>
        {installTarget.summary && <p>{installTarget.summary}</p>}
        {(installTarget.tags ?? []).length > 0 && <div className="plugin-meta">{(installTarget.tags ?? []).map(tag => <span className="plugin-tag" key={tag}>{tag}</span>)}</div>}
        <div className="plugin-modal-facts">
          {installTarget.license && <span><ShieldCheck size={13} />{installTarget.license}</span>}
          {typeof installTarget.publishedAt === 'string' && installTarget.publishedAt !== '' && <span><Eye size={13} />{t.format('plugins.install.published', { date: new Date(installTarget.publishedAt).toLocaleDateString() })}</span>}
          {(installTarget.models?.length ?? 0) > 0 && <span><Puzzle size={13} />{t.format('plugins.meta.models', { n: installTarget.models?.length })}</span>}
          {installTarget.pages.length > 0 && <span><ExternalLink size={13} />{t.format('plugins.meta.pages', { n: installTarget.pages.length })}</span>}
        </div>
        {(installTarget.models ?? []).length > 0 && <div className="plugin-models">
          {installTarget.models?.slice(0, 12).map(model => <span className="plugin-model" key={model.id} title={model.id}>{model.name ?? model.id}</span>)}
          {(installTarget.models?.length ?? 0) > 12 && <span className="plugin-muted">+{installTarget.models!.length - 12}</span>}
        </div>}
        <div className="plugin-permissions">
          <strong>{t('plugins.install.permissions')}</strong>
          {permissionList(installDisclosure).length === 0 ? <p className="plugin-muted"><ShieldCheck size={14} />{t('plugins.install.noPermissions')}</p> : <ul>{permissionList(installDisclosure).map(row => <li key={row}>{row.startsWith(NETWORK_ROW_PREFIX) ? <Network size={12} /> : row.startsWith(SECRET_ROW_PREFIX) ? <Lock size={12} /> : null}{row}</li>)}</ul>}
        </div>
        <div className="plugin-permissions">
          <strong>{t('plugins.install.dependencies')}</strong>
          {dependencyList(installDisclosure).length === 0
            ? <p className="plugin-muted">{t('plugins.install.noDependencies')}</p>
            : <ul>{dependencyList(installDisclosure).map(row => <li key={row}>{row}</li>)}</ul>}
        </div>
        {(installTarget.changelog ?? []).length > 0 && <div className="plugin-changelog">
          <strong>{t('plugins.install.changelog')}</strong>
          <ul>{installTarget.changelog?.map((row, index) => <li key={index} className={index === 0 ? 'latest' : ''}>{row}</li>)}</ul>
        </div>}
        <p className="plugin-muted">{t('plugins.install.verifyNote')}</p>
        {installIsNative && (nativeStoreReady
          ? <p className="plugin-muted">{t('plugins.install.nativeNote')}</p>
          : <p className="plugin-error" role="status">{nativeStoreStarting
            ? t('plugins.install.nativeStarting')
            : t.format('plugins.install.nativeBroken', { error: nativeStore?.error ?? 'NATIVE_STATUS_UNAVAILABLE' })}</p>)}
        {(installTarget.homepage || installTarget.repository || installTarget.sourceUrl) && <div className="plugin-actions">
          {installTarget.sourceUrl && <a className="plugin-link" href={installTarget.sourceUrl} target="_blank" rel="noopener noreferrer"><ExternalLink size={13} />{t('plugins.install.viewSource')}</a>}
          {installTarget.homepage && <a className="plugin-link" href={installTarget.homepage} target="_blank" rel="noopener noreferrer"><ExternalLink size={13} />{t('plugins.install.homepage')}</a>}
          {installTarget.repository && <a className="plugin-link" href={installTarget.repository} target="_blank" rel="noopener noreferrer"><ExternalLink size={13} />{t('plugins.install.repository')}</a>}
        </div>}
        <div className="plugin-actions"><Button onClick={() => { void (async () => { if (await act('/plugins/install', { id: installTarget.id, version: installVersion }, `install:${installTarget.id}`, setInstallError)) setInstallTarget(undefined) })() }} disabled={busy !== '' || !selectedInstallable}>
          {busy.startsWith('install:') ? <Loader2 className="spin" size={14} /> : <Download size={14} />}{installTarget.installed ? t('plugins.install.confirmUpdate') : t('plugins.install.confirm')}
        </Button><Button variant="ghost" onClick={() => setInstallTarget(undefined)} disabled={busy !== ''}>{t('action.cancel')}</Button></div>
      </div>
    </div>, document.body)}
  </section>
}
