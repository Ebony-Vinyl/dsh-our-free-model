import './../me.css'

import {
  Activity,
  Blocks,
  BookOpen,
  ChevronRight,
  CircleAlert,
  CircleCheck,
  Coffee,
  Copy,
  Database,
  Download,
  Eye,
  EyeOff,
  FileUp,
  Globe,
  Heart,
  KeyRound,
  Laptop,
  Link2,
  LogOut,
  MessageSquare,
  Palette,
  RefreshCw,
  RotateCcw,
  Search,
  Settings2,
  Shield,
  ShieldCheck,
  Smartphone,
  Sparkles,
  Trash2,
  UserRound,
  WifiOff,
  X,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { mobileApi } from '../api'
import { useMobileRuntime } from '../state'
import type {
  MobileBackup,
  MobileDevice,
  MobileModel,
  MobileSettings,
} from '../types'
import {
  Badge,
  Button,
  Card,
  ErrorState,
  LogoMark,
  Sheet,
  Skeleton,
  Toggle,
  cx,
  haptic,
  useToast,
} from '../ui'
import {
  backupFileName,
  copyText,
  formatBytes,
  formatDateTime,
  formatRelativeTime,
  maskKey,
  readFileText,
  triggerDownload,
  useMotionPreference,
  validateBackup,
} from './meHelpers'

type ThemeMode = 'auto' | 'light' | 'dark'
type LanguageMode = 'zh' | 'en'
type PickerKind = 'model' | 'character' | 'preset' | 'persona'
type ConfirmAction =
  | { kind: 'rotate-key' }
  | { kind: 'import'; name: string; backup: MobileBackup }
  | { kind: 'clear-chats' }
  | { kind: 'revoke-device'; device: MobileDevice }
  | { kind: 'logout' }
type InfoKind = 'about' | 'license' | 'disclaimer'

interface PickerOption {
  value: string
  title: string
  subtitle?: string
  detail?: string
}

const DEFAULT_SETTINGS: MobileSettings = {
  schemaVersion: 1,
  defaultModel: '',
  defaultPresetId: null,
  defaultPersonaId: null,
  defaultCharacterId: null,
  memoryEnabled: true,
  autoMemory: false,
  memoryTopK: 6,
  memoryBudget: 4000,
  historyDepth: 30,
  authorNote: '',
  streaming: true,
  haptics: true,
  updatedAt: '',
}

function originLabel(): string {
  try {
    return new URL(location.origin).host || location.origin
  } catch {
    return location.origin
  }
}

function modelLabel(model: MobileModel | undefined, fallback: string): string {
  if (!fallback) return '未设置'
  if (!model) return fallback
  return model.name?.trim() || model.id || fallback
}

function itemName<T extends { name?: string; title?: string; id: string }>(item: T): string {
  return item.name?.trim() || item.title?.trim() || item.id
}

function SettingRow({
  icon,
  title,
  subtitle,
  detail,
  trailing,
  onClick,
  destructive = false,
  disabled = false,
  ariaLabel,
}: {
  icon?: ReactNode
  title: string
  subtitle?: string
  detail?: string
  trailing?: ReactNode
  onClick?: () => void
  destructive?: boolean
  disabled?: boolean
  ariaLabel?: string
}) {
  const content = (
    <>
      {icon ? <span className="me-row-icon" aria-hidden="true">{icon}</span> : null}
      <span className="me-row-copy">
        <strong className={destructive ? 'is-destructive' : undefined}>{title}</strong>
        {subtitle ? <small>{subtitle}</small> : null}
      </span>
      {detail ? <span className="me-row-detail">{detail}</span> : null}
      {trailing ?? (onClick ? <ChevronRight size={17} className="me-row-chevron" aria-hidden="true" /> : null)}
    </>
  )
  return onClick ? (
    <button
      type="button"
      className={cx('me-row', 'is-interactive', destructive && 'is-danger')}
      aria-label={ariaLabel ?? (detail ? `${title}：${detail}` : title)}
      disabled={disabled}
      onClick={() => {
        if (disabled) return
        haptic(5)
        onClick()
      }}
    >
      {content}
    </button>
  ) : (
    <div className="me-row">{content}</div>
  )
}

function SettingGroup({
  title,
  subtitle,
  children,
  danger = false,
  className,
}: {
  title?: string
  subtitle?: string
  children: ReactNode
  danger?: boolean
  className?: string
}) {
  return (
    <section className={cx('me-group', danger && 'me-group--danger', className)} aria-label={title}>
      {title ? (
        <div className="me-group-heading">
          <h2>{title}</h2>
          {subtitle ? <p>{subtitle}</p> : null}
        </div>
      ) : null}
      <div className="me-group-body">{children}</div>
    </section>
  )
}

function ToggleRow({
  title,
  subtitle,
  checked,
  onChange,
  disabled = false,
}: {
  title: string
  subtitle?: string
  checked: boolean
  onChange(next: boolean): void
  disabled?: boolean
}) {
  return (
    <div className={cx('me-row', 'me-toggle-row')}>
      <span className="me-row-copy">
        <strong>{title}</strong>
        {subtitle ? <small>{subtitle}</small> : null}
      </span>
      <Toggle checked={checked} onChange={onChange} label={title} disabled={disabled} />
    </div>
  )
}

function FieldRow({
  label,
  value,
  onChange,
  min,
  max,
  suffix,
  disabled = false,
}: {
  label: string
  value: number
  onChange(next: number): void
  min: number
  max: number
  suffix?: string
  disabled?: boolean
}) {
  const [draft, setDraft] = useState(String(value))
  useEffect(() => setDraft(String(value)), [value])
  const commit = () => {
    const parsed = Number(draft)
    if (!Number.isFinite(parsed)) {
      setDraft(String(value))
      return
    }
    const next = Math.max(min, Math.min(max, Math.round(parsed)))
    setDraft(String(next))
    if (next !== value) onChange(next)
  }
  return (
    <div className="me-row me-number-row">
      <span className="me-row-copy">
        <strong>{label}</strong>
        <small>{min}–{max}{suffix ? ` ${suffix}` : ''}</small>
      </span>
      <span className="me-number-control">
        <input
          type="number"
          inputMode="numeric"
          min={min}
          max={max}
          step={1}
          value={draft}
          disabled={disabled}
          aria-label={label}
          onChange={event => setDraft(event.target.value)}
          onBlur={commit}
          onKeyDown={event => {
            if (event.key === 'Enter') {
              event.preventDefault()
              commit()
            }
          }}
        />
        {suffix ? <span>{suffix}</span> : null}
      </span>
    </div>
  )
}

function ConfirmSheet({
  open,
  title,
  message,
  confirmLabel,
  busy = false,
  danger = true,
  onConfirm,
  onClose,
}: {
  open: boolean
  title: string
  message: string
  confirmLabel: string
  busy?: boolean
  danger?: boolean
  onConfirm(): void
  onClose(): void
}) {
  return createPortal(
    <Sheet
      open={open}
      onClose={onClose}
      title={title}
      size="auto"
      dismissible={!busy}
      footer={(
        <div className="me-sheet-actions">
          <Button variant="secondary" full onClick={onClose} disabled={busy}>取消</Button>
          <Button variant={danger ? 'danger' : 'primary'} full busy={busy} onClick={onConfirm}>{confirmLabel}</Button>
        </div>
      )}
    >
      <p className="me-sheet-message">{message}</p>
    </Sheet>,
    document.body,
  )
}

function PickerSheet({
  open,
  title,
  subtitle,
  searchable = false,
  options,
  value,
  loading = false,
  onSelect,
  onClose,
}: {
  open: boolean
  title: string
  subtitle?: string
  searchable?: boolean
  options: PickerOption[]
  value: string
  loading?: boolean
  onSelect(value: string): void
  onClose(): void
}) {
  const [query, setQuery] = useState('')
  useEffect(() => {
    if (!open) setQuery('')
  }, [open])
  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase()
    if (!needle) return options
    return options.filter(option => `${option.title} ${option.subtitle ?? ''} ${option.detail ?? ''}`.toLowerCase().includes(needle))
  }, [options, query])
  return createPortal(
    <Sheet open={open} onClose={onClose} title={title} subtitle={subtitle} size={searchable ? 'large' : 'medium'}>
      <div className="me-picker">
        {searchable ? (
          <label className="me-search-field">
            <Search size={17} aria-hidden="true" />
            <input
              type="search"
              value={query}
              placeholder="搜索模型名称或 ID"
              aria-label="搜索模型"
              autoComplete="off"
              onChange={event => setQuery(event.target.value)}
            />
            {query ? (
              <button type="button" aria-label="清除搜索" onClick={() => setQuery('')}>
                <X size={16} />
              </button>
            ) : null}
          </label>
        ) : null}
        {loading ? (
          <div className="me-picker-skeletons" aria-label="正在加载选项">
            <Skeleton height={56} radius={14} />
            <Skeleton height={56} radius={14} />
            <Skeleton height={56} radius={14} />
          </div>
        ) : filtered.length === 0 ? (
          <div className="me-picker-empty" role="status">
            <strong>没有可选项</strong>
            <p>{searchable ? '没有匹配的模型，请调整搜索词。' : '请先在对应页面创建或导入内容。'}</p>
          </div>
        ) : (
          <div className="me-picker-list" role="listbox" aria-label={title}>
            {filtered.map(option => {
              const selected = option.value === value
              return (
                <button
                  key={option.value || 'none'}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  className={cx('me-picker-option', selected && 'is-selected')}
                  onClick={() => {
                    haptic(6)
                    onSelect(option.value)
                  }}
                >
                  <span className="me-picker-copy">
                    <strong>{option.title}</strong>
                    {option.subtitle ? <small>{option.subtitle}</small> : null}
                    {option.detail ? <em>{option.detail}</em> : null}
                  </span>
                  {selected ? <CircleCheck size={19} aria-hidden="true" /> : null}
                </button>
              )
            })}
          </div>
        )}
      </div>
    </Sheet>,
    document.body,
  )
}

function InfoSheet({
  open,
  kind,
  version,
  onClose,
}: {
  open: boolean
  kind: InfoKind | null
  version: string
  onClose(): void
}) {
  const title = kind === 'about' ? '关于 Our Free Model' : kind === 'license' ? '许可证与第三方声明' : '使用须知与免责声明'
  return createPortal(
    <Sheet open={open} onClose={onClose} title={title} size="large">
      {kind === 'about' ? (
        <div className="me-info-sheet">
          <div className="me-about-mark">
            <LogoMark size={64} />
            <div>
              <h2>Our Free Model</h2>
              <p>版本 {version || '未知'}</p>
            </div>
          </div>
          <p>OFM 是一个本地模型网关与个人 AI 工作台。手机端连接到本机服务后，可以管理对话、酒馆资料、模型渠道、用量与本地工具。</p>
          <dl className="me-facts">
            <div><dt>应用</dt><dd>OFM 手机端</dd></div>
            <div><dt>当前服务版本</dt><dd>{version || '未知'}</dd></div>
            <div><dt>运行方式</dt><dd>本地服务 + 浏览器 / PWA</dd></div>
            <div><dt>数据位置</dt><dd>服务端 dataDir/mobile</dd></div>
          </dl>
          <div className="me-info-note">
            <ShieldCheck size={17} />
            <p>OFM 不会把你的设备凭据或 API Key 写入导出备份；对话与角色资料保存在你连接的本机服务中。</p>
          </div>
        </div>
      ) : null}
      {kind === 'license' ? (
        <div className="me-info-sheet">
          <p>OFM 自写代码采用 MIT 许可证。第三方组件保留各自许可证与来源记录，完整条款随仓库和发行包分发。</p>
          <dl className="me-facts">
            <div><dt>OFM</dt><dd>MIT</dd></div>
            <div><dt>free-claude-code</dt><dd>AGPL-3.0-only（历史参考）</dd></div>
            <div><dt>opencode2api</dt><dd>GPL-3.0（历史参考）</dd></div>
            <div><dt>Magpie</dt><dd>MIT 与第三方依赖条款</dd></div>
            <div><dt>models.dev</dt><dd>MIT</dd></div>
          </dl>
          <div className="me-info-note">
            <BookOpen size={17} />
            <p>完整许可证文本位于仓库根目录 LICENSE、LICENSES/ 与 vendor/ 下的 NOTICE 文件。具体版本以随包分发文件为准。</p>
          </div>
        </div>
      ) : null}
      {kind === 'disclaimer' ? (
        <div className="me-info-sheet">
          <p>本应用是个人学习与技术研究项目，按“现状”提供，不构成商业服务或产品承诺。</p>
          <h3>不提供的渠道</h3>
          <p>本构建不包含 WorkBuddy 国内版、WorkBuddy 国际版与华为云 Huawei Cloud MaaS，也不会通过导入配置或第三方插件重新启用。</p>
          <h3>第三方服务责任</h3>
          <p>你通过本应用之外的方式配置、登录或使用第三方渠道，属于个人行为；请自行确认服务商条款、所在地法律与账号安全。</p>
          <h3>凭据与数据</h3>
          <p>凭据只保存在本机服务中；调用模型或刷新额度时会向所选服务商发送认证材料。请妥善保管设备、备份文件与 API Key。</p>
          <h3>无担保</h3>
          <p>项目不对正确性、稳定性或特定用途适用性作出担保。请合法合规使用，并自行评估相关风险。</p>
        </div>
      ) : null}
    </Sheet>,
    document.body,
  )
}

function SectionSkeleton() {
  return (
    <div className="me-skeletons" aria-label="正在加载我的设置">
      <Skeleton height={128} radius={20} />
      <Skeleton height={20} width="28%" radius={8} />
      <Skeleton height={196} radius={16} />
      <Skeleton height={20} width="32%" radius={8} />
      <Skeleton height={148} radius={16} />
    </div>
  )
}

export function MeTab() {
  const runtime = useMobileRuntime()
  const toast = useToast()
  const { library, summary, settings: runtimeSettings, lang, theme, text } = runtime
  const [localSettings, setLocalSettings] = useState<MobileSettings | undefined>(runtimeSettings)
  const settingsRef = useRef<MobileSettings>(runtimeSettings ?? DEFAULT_SETTINGS)
  const sessionGatewayRef = useRef<boolean | null>(null)
  const currentDeviceIdRef = useRef('')
  const currentDeviceNameRef = useRef('')
  const [savingKeys, setSavingKeys] = useState<Set<string>>(new Set())
  const [error, setError] = useState('')
  const [picker, setPicker] = useState<PickerKind | null>(null)
  const [confirm, setConfirm] = useState<ConfirmAction | null>(null)
  const [busyAction, setBusyAction] = useState('')
  const [apiKey, setApiKey] = useState('')
  const [keyVisible, setKeyVisible] = useState(false)
  const [keyLoading, setKeyLoading] = useState(false)
  const keyOwner = useRef<AbortController | null>(null)
  const [devices, setDevices] = useState<MobileDevice[]>([])
  const [currentDeviceId, setCurrentDeviceId] = useState('')
  const [currentDeviceName, setCurrentDeviceName] = useState('')
  const [sessionGateway, setSessionGateway] = useState<boolean | null>(null)
  const devicesLoadingRef = useRef(false)
  const [devicesLoading, setDevicesLoading] = useState(false)
  const [devicesError, setDevicesError] = useState('')
  const [exporting, setExporting] = useState(false)
  const [importing, setImporting] = useState(false)
  const [copied, setCopied] = useState('')
  const [infoKind, setInfoKind] = useState<InfoKind | null>(null)
  const [pendingDevice, setPendingDevice] = useState<string | null>(null)
  const fileInput = useRef<HTMLInputElement>(null)
  const motion = useMotionPreference()
  const copyTimer = useRef<number | undefined>(undefined)
  const mounted = useRef(true)
  const settings = localSettings ?? runtimeSettings ?? DEFAULT_SETTINGS

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      if (copyTimer.current) window.clearTimeout(copyTimer.current)
      keyOwner.current?.abort()
    }
  }, [])

  useEffect(() => {
    setLocalSettings(runtimeSettings)
    if (runtimeSettings) settingsRef.current = runtimeSettings
  }, [runtimeSettings])

  useEffect(() => {
    if (!runtime.online) setError('')
  }, [runtime.online])

  const showToast = useCallback((message: string, tone: 'neutral' | 'success' | 'danger' = 'neutral') => {
    toast.show(message, tone)
  }, [toast.show])

  const rememberCopy = useCallback((id: string, message: string) => {
    setCopied(id)
    showToast(message, 'success')
    if (copyTimer.current) window.clearTimeout(copyTimer.current)
    copyTimer.current = window.setTimeout(() => {
      if (mounted.current) setCopied(current => current === id ? '' : current)
    }, 1800)
  }, [showToast])

  const copyValue = useCallback(async (id: string, value: string, message: string) => {
    if (!value) return
    try {
      await copyText(value)
      rememberCopy(id, message)
    } catch (reason) {
      showToast(reason instanceof Error ? reason.message : '复制失败，请长按文本手动复制', 'danger')
    }
  }, [rememberCopy, showToast])

  const updateSetting = useCallback(async (key: keyof MobileSettings, value: MobileSettings[keyof MobileSettings]) => {
    if (savingKeys.has(key)) return
    setSavingKeys(previous => new Set(previous).add(key))
    if (key === 'haptics') document.documentElement.dataset.haptics = value === false ? '0' : '1'
    setError('')
    const previousSettings = settingsRef.current
    const optimistic = { ...previousSettings, [key]: value } as MobileSettings
    settingsRef.current = optimistic
    setLocalSettings(optimistic)
    try {
      const patch: Partial<MobileSettings> =
        key === 'defaultModel' ? { defaultModel: value as string }
          : key === 'defaultCharacterId' ? { defaultCharacterId: value as string | null }
            : key === 'defaultPresetId' ? { defaultPresetId: value as string | null }
              : key === 'defaultPersonaId' ? { defaultPersonaId: value as string | null }
                : key === 'memoryEnabled' ? { memoryEnabled: value as boolean }
                  : key === 'autoMemory' ? { autoMemory: value as boolean }
                    : key === 'memoryTopK' ? { memoryTopK: value as number }
                      : key === 'memoryBudget' ? { memoryBudget: value as number }
                        : key === 'streaming' ? { streaming: value as boolean }
                          : key === 'haptics' ? { haptics: value as boolean }
                            : {}
      const saved = await runtime.saveMobileSettings(patch)
      if (mounted.current) {
        settingsRef.current = saved
        setLocalSettings(saved)
      }
    } catch (reason) {
      if (mounted.current) {
        settingsRef.current = previousSettings
        setLocalSettings(previousSettings)
        if (key === 'haptics') document.documentElement.dataset.haptics = previousSettings.haptics === false ? '0' : '1'
        const message = reason instanceof Error ? reason.message : '设置保存失败'
        setError(message)
        showToast(message, 'danger')
      }
    } finally {
      if (mounted.current) {
        setSavingKeys(previous => {
          const next = new Set(previous)
          next.delete(key)
          return next
        })
      }
    }
  }, [runtime, savingKeys, showToast])

  const toggleSetting = useCallback((key: 'memoryEnabled' | 'autoMemory' | 'streaming' | 'haptics', next: boolean) => {
    void updateSetting(key, next)
  }, [updateSetting])

  const loadDevices = useCallback(async (quiet = false) => {
    if (devicesLoadingRef.current) return
    devicesLoadingRef.current = true
    if (!quiet) setDevicesLoading(true)
    try {
      const result = await mobileApi.devices()
      if (mounted.current) {
        const nextDevices = result.devices ?? []
        setDevices(nextDevices)
        setDevicesError('')
      }
    } catch (reason) {
      if (mounted.current) {
        const message = reason instanceof Error ? reason.message : '无法读取已连接设备'
        setDevicesError(message)
      }
    } finally {
      devicesLoadingRef.current = false
      if (mounted.current) setDevicesLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadDevices()
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible' && runtime.online) void loadDevices(true)
    }, 30_000)
    return () => window.clearInterval(timer)
  }, [loadDevices, runtime.online])

  useEffect(() => {
    if (!runtime.online) return
    if (runtime.connectMode !== 'gateway') {
      currentDeviceIdRef.current = ''
      currentDeviceNameRef.current = ''
      setCurrentDeviceId('')
      setCurrentDeviceName('')
      setSessionGateway(false)
      sessionGatewayRef.current = false
      return
    }
    let cancelled = false
    void mobileApi.mobileSession().then(session => {
      if (!cancelled && mounted.current) {
        const deviceId = session.device?.id ?? ''
        const deviceName = session.device?.name ?? ''
        currentDeviceIdRef.current = deviceId
        currentDeviceNameRef.current = deviceName
        setCurrentDeviceId(deviceId)
        setCurrentDeviceName(deviceName)
        setSessionGateway(session.gateway)
        sessionGatewayRef.current = session.gateway
      }
    }).catch(() => {})
    return () => { cancelled = true }
  }, [runtime.connectMode, runtime.online])

  useEffect(() => {
    if (runtime.online && !summary) void runtime.refreshSummary().catch(() => {})
  }, [runtime.online, runtime.refreshSummary, summary])

  const loadKey = useCallback(async (): Promise<string> => {
    if (keyLoading) return ''
    keyOwner.current?.abort()
    const controller = new AbortController()
    keyOwner.current = controller
    setKeyLoading(true)
    setError('')
    try {
      const result = await mobileApi.apiKey(controller.signal)
      if (mounted.current && !controller.signal.aborted) setApiKey(result.key)
      return result.key
    } catch (reason) {
      if (mounted.current && !controller.signal.aborted) setError(reason instanceof Error ? reason.message : '无法读取 API Key')
      return ''
    } finally {
      if (mounted.current && keyOwner.current === controller) setKeyLoading(false)
    }
  }, [keyLoading])

  const toggleKey = useCallback(async () => {
    if (keyVisible) {
      setKeyVisible(false)
      return
    }
    const loaded = apiKey || (keyLoading ? '' : await loadKey())
    if (mounted.current) setKeyVisible(Boolean(loaded))
  }, [apiKey, keyLoading, keyVisible, loadKey])

  const copyKey = useCallback(async () => {
    const key = apiKey || (keyLoading ? '' : await loadKey())
    if (!key) return
    await copyValue('key', key, 'API Key 已复制')
  }, [apiKey, copyValue, keyLoading, loadKey])

  const rotateKey = useCallback(async () => {
    if (busyAction === 'rotate') return
    setBusyAction('rotate')
    setError('')
    try {
      const result = await mobileApi.rotateKey()
      if (mounted.current) {
        setApiKey(result.key)
        setKeyVisible(false)
        setConfirm(null)
        showToast('API Key 已轮换，旧 Key 已失效', 'success')
      }
    } catch (reason) {
      if (mounted.current) {
        const message = reason instanceof Error ? reason.message : '轮换 API Key 失败'
        setError(message)
        showToast(message, 'danger')
      }
    } finally {
      if (mounted.current) setBusyAction('')
    }
  }, [busyAction, showToast])

  const exportBackup = useCallback(async () => {
    if (exporting) return
    setExporting(true)
    setError('')
    try {
      const backup = await mobileApi.backup()
      if (!mounted.current) return
      triggerDownload(
        backupFileName(new Date()),
        JSON.stringify(backup, null, 2),
        'application/json',
      )
      showToast('全部数据已导出为 JSON', 'success')
    } catch (reason) {
      if (mounted.current) {
        const message = reason instanceof Error ? reason.message : '导出备份失败'
        setError(message)
        showToast(message, 'danger')
      }
    } finally {
      if (mounted.current) setExporting(false)
    }
  }, [exporting, showToast])

  const readBackupFile = useCallback(async (file: File) => {
    try {
      if (file.size > 32 * 1024 * 1024) throw new Error('备份文件不能超过 32 MB')
      const raw = await readFileText(file)
      let parsed: unknown
      try {
        parsed = JSON.parse(raw)
      } catch {
        throw new Error('无法解析备份 JSON')
      }
      const backup = validateBackup(parsed)
      if (mounted.current) setConfirm({ kind: 'import', name: file.name, backup })
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : '读取备份失败'
      setError(message)
      showToast(message, 'danger')
    }
  }, [showToast])

  const importBackup = useCallback(async () => {
    if (!confirm || confirm.kind !== 'import' || importing) return
    setImporting(true)
    setBusyAction('import')
    setError('')
    try {
      const result = await mobileApi.importBackup(confirm.backup)
      await runtime.refreshAll()
      if (!mounted.current) return
      const counts = Object.entries(result.imported)
        .filter(([, count]) => Number.isFinite(count))
        .map(([name, count]) => `${name} ${count}`)
        .join(text('、', ', '))
      setConfirm(null)
      showToast(counts
        ? text(`导入完成：${counts}`, `Import complete: ${counts}`)
        : text('备份导入完成', 'Backup imported'), 'success')
    } catch (reason) {
      if (mounted.current) {
        const message = reason instanceof Error ? reason.message : '导入备份失败'
        setError(message)
        showToast(message, 'danger')
      }
    } finally {
      if (mounted.current) {
        setImporting(false)
        setBusyAction('')
      }
    }
  }, [confirm, importing, runtime, showToast])

  const clearChats = useCallback(async () => {
    if (busyAction === 'clear-chats') return
    setBusyAction('clear-chats')
    setError('')
    try {
      const result = await mobileApi.clearChats()
      await runtime.refreshAll()
      if (!mounted.current) return
      setConfirm(null)
      showToast(text(`已清空 ${result.removed} 个对话`, `Cleared ${result.removed} chats`), 'success')
    } catch (reason) {
      if (mounted.current) {
        const message = reason instanceof Error ? reason.message : '清空对话失败'
        setError(message)
        showToast(message, 'danger')
      }
    } finally {
      if (mounted.current) setBusyAction('')
    }
  }, [busyAction, runtime, showToast])

  const revokeDevice = useCallback(async () => {
    if (!confirm || confirm.kind !== 'revoke-device') return
    setPendingDevice(confirm.device.id)
    setError('')
    try {
      await mobileApi.revokeDevice(confirm.device.id)
      await loadDevices(true)
      if (!mounted.current) return
      setConfirm(null)
      showToast(text(`已吊销“${confirm.device.name}”的连接`, `Revoked “${confirm.device.name}”`), 'success')
    } catch (reason) {
      if (mounted.current) {
        const message = reason instanceof Error ? reason.message : '吊销设备失败'
        setError(message)
        showToast(message, 'danger')
      }
    } finally {
      if (mounted.current) setPendingDevice(null)
    }
  }, [confirm, loadDevices, showToast])

  const logout = useCallback(async () => {
    if (busyAction === 'logout') return
    setBusyAction('logout')
    setError('')
    try {
      await runtime.logout()
    } catch (reason) {
      if (mounted.current) {
        const message = reason instanceof Error ? reason.message : '退出连接失败'
        setError(message)
        showToast(message, 'danger')
      }
    } finally {
      if (mounted.current) setBusyAction('')
    }
  }, [busyAction, runtime, showToast])

  const openConnection = () => {
    runtime.setTab('ofm')
    showToast(text('已转到 OFM → 连接手机，可管理网关、配对码和设备', 'Opened OFM → Connect phone for gateway, pairing, and devices'), 'neutral')
  }

  const openClassic = (page: string, title: string, subtitle?: string, subpage?: string) => {
    runtime.openClassic({ page, title, subtitle, subpage })
  }

  const openLocalStudio = () => {
    runtime.openClassic({
      page: 'local-hub',
      title: text('本地工具', 'Local Studio'),
      subtitle: text('选择要打开的本地功能', 'Choose a local tool'),
      subpage: 'overview',
    })
  }

  const selectPicker = useCallback(async (value: string) => {
    if (!picker) return
    setPicker(null)
    if (picker === 'model') await updateSetting('defaultModel', value)
    else if (picker === 'character') await updateSetting('defaultCharacterId', value || null)
    else if (picker === 'preset') await updateSetting('defaultPresetId', value || null)
    else await updateSetting('defaultPersonaId', value || null)
  }, [picker, updateSetting])

  const models = summary?.catalog ?? []
  const characters = library?.characters ?? []
  const presets = library?.presets ?? []
  const personas = library?.personas ?? []
  const storage = library?.storage
  const usageRatio = storage && storage.quotaBytes > 0 ? Math.min(1, storage.bytes / storage.quotaBytes) : 0
  const currentModel = models.find(model => model.id === settings.defaultModel)
  const currentCharacter = characters.find(character => character.id === settings.defaultCharacterId)
  const currentPreset = presets.find(preset => preset.id === settings.defaultPresetId)
  const currentPersona = personas.find(persona => persona.id === settings.defaultPersonaId)
  const isDeviceSession = sessionGateway ?? sessionGatewayRef.current ?? false
  const deviceId = currentDeviceId || currentDeviceIdRef.current
  const deviceName = currentDeviceName || currentDeviceNameRef.current
  const hasDevices = devices.length > 0
  const hasDeviceError = Boolean(devicesError)
  const endpoint = summary?.baseUrl || location.origin
  const apiBaseUrl = `${summary?.baseUrl ?? location.origin}/v1`
  const version = summary?.version || ''
  const busy = Boolean(busyAction)
  const sortedDevices = useMemo(() => [...devices].sort((left, right) => {
    if (left.current !== right.current) return left.current ? -1 : 1
    return Date.parse(right.lastSeenAt) - Date.parse(left.lastSeenAt)
  }), [devices])

  const pickerConfig: {
    title: string
    subtitle: string
    searchable: boolean
    options: PickerOption[]
    value: string
  } | null = picker === 'model'
    ? {
        title: '默认模型',
        subtitle: '新建对话时优先使用的模型',
        searchable: true,
        options: models.map<PickerOption>(model => ({
          value: model.id,
          title: model.name?.trim() || model.id,
          subtitle: model.id,
          detail: model.channel ? `${model.channel}${model.reasoning ? ' · 推理' : ''}${model.vision ? ' · 视觉' : ''}` : undefined,
        })),
        value: settings.defaultModel,
      }
    : picker === 'character'
      ? {
          title: '默认角色',
          subtitle: '新建对话时自动带入的角色',
          searchable: false,
          options: [
            { value: '', title: '不指定角色' },
            ...characters.map<PickerOption>(character => ({
              value: character.id,
              title: itemName(character),
              subtitle: character.tagline || character.description?.slice(0, 60) || '角色卡',
            })),
          ],
          value: settings.defaultCharacterId ?? '',
        }
      : picker === 'preset'
        ? {
            title: '默认预设',
            subtitle: '新建对话时使用的生成预设',
            searchable: false,
            options: [
              { value: '', title: '不指定预设' },
              ...presets.map<PickerOption>(preset => ({
                value: preset.id,
                title: itemName(preset),
                subtitle: preset.description || `温度 ${preset.temperature} · 上下文 ${preset.historyDepth} 条`,
              })),
            ],
            value: settings.defaultPresetId ?? '',
          }
        : picker === 'persona'
          ? {
              title: '默认人格',
              subtitle: '新建对话时使用的用户人格',
              searchable: false,
              options: [
                { value: '', title: '不指定人格' },
                ...personas.map<PickerOption>(persona => ({
                  value: persona.id,
                  title: itemName(persona),
                  subtitle: persona.description || (persona.default ? '默认人格' : '用户人格'),
                })),
              ],
              value: settings.defaultPersonaId ?? '',
            }
          : null

  const confirmCopy = confirm
    ? confirm.kind === 'rotate-key'
      ? {
          title: '轮换 API Key？',
          message: '旧 API Key 会立即失效，正在使用它的客户端、脚本与智能体将无法继续调用，直到更新为新 Key。',
          label: '确认轮换',
          danger: true,
        }
      : confirm.kind === 'import'
        ? {
            title: '导入备份数据？',
            message: `将从“${confirm.name}”导入角色、人格、世界书、记忆、预设、正则、对话和设置。后端会用备份中提供的对应集合替换当前内容；设备与 API Key 不在备份中，不会改变。`,
            label: '确认导入',
            danger: true,
          }
        : confirm.kind === 'clear-chats'
          ? {
              title: '清空全部对话？',
              message: '这会永久删除全部对话及其消息记录，角色、世界书、记忆、预设和设置不会被删除。此操作无法撤销。',
              label: '清空全部对话',
              danger: true,
            }
          : confirm.kind === 'revoke-device'
            ? {
                title: '吊销这台设备？',
                message: `“${confirm.device.name}”会立即退出登录，之后必须重新输入新的配对码。此操作不可撤销。`,
                label: '确认吊销',
                danger: true,
              }
            : {
                title: '退出当前连接？',
                message: isDeviceSession
                  ? '退出后，这台设备需要重新输入配对码才能访问当前服务；服务端数据不会被删除。'
                  : '退出后需要重新登录本机管理会话；服务端数据不会被删除。',
                label: '退出连接',
                danger: true,
              }
    : null

  const confirmBusy = confirm?.kind === 'rotate-key'
    ? busyAction === 'rotate'
    : confirm?.kind === 'import'
      ? importing
      : confirm?.kind === 'clear-chats'
        ? busyAction === 'clear-chats'
        : confirm?.kind === 'revoke-device'
          ? Boolean(pendingDevice)
          : busyAction === 'logout'

  const handleConfirm = () => {
    if (!confirm) return
    if (confirm.kind === 'rotate-key') void rotateKey()
    else if (confirm.kind === 'import') void importBackup()
    else if (confirm.kind === 'clear-chats') void clearChats()
    else if (confirm.kind === 'revoke-device') void revokeDevice()
    else void logout()
  }

  return (
    <div className="m-page me-page" data-tab-scroll>
      <div className="me-root-header">
        <div>
          <h1>{text('我的', 'Me')}</h1>
          <p>{text('身份、偏好、数据与连接', 'Identity, preferences, data, and connection')}</p>
        </div>
      </div>

      {!runtime.online ? (
        <div className="me-inline-banner is-warning" role="status">
          <WifiOff size={16} />
          <span>{text('当前离线，已加载的设置仍可查看；写入与刷新会在联网后可用。', 'You are offline. Loaded settings stay visible; writes and refreshes need a connection.')}</span>
        </div>
      ) : null}
      {error ? (
        <div className="me-inline-banner is-danger" role="alert">
          <CircleAlert size={16} />
          <span>{error}</span>
          <button type="button" onClick={() => { setError(''); void runtime.refreshAll().catch(() => {}) }}>{text('重试', 'Retry')}</button>
        </div>
      ) : null}

      {runtime.libraryLoading && !library ? (
        <SectionSkeleton />
      ) : runtime.libraryError && !library ? (
        <ErrorState message={runtime.libraryError} onRetry={() => { void runtime.refreshLibrary().catch(() => {}) }} />
      ) : (
        <div className="me-content">
          <Card tone="elevated" className="me-profile-card">
            <div className="me-profile-top">
              <span className="me-profile-logo"><LogoMark size={44} /></span>
              <div className="me-profile-copy">
                <div className="me-profile-title-row">
                  <h2>Our Free Model</h2>
                  <Badge tone={runtime.online ? 'success' : 'warning'} dot>
                    {runtime.online ? text('在线', 'Online') : text('离线', 'Offline')}
                  </Badge>
                </div>
                <p className="me-profile-origin"><Globe size={14} aria-hidden="true" /><span className="me-truncate">{originLabel()}</span></p>
              </div>
            </div>
            <dl className="me-profile-facts">
              <div>
                <dt>{text('当前服务', 'Current service')}</dt>
                <dd title={endpoint}><span className="me-truncate">{endpoint}</span></dd>
              </div>
              <div>
                <dt>{text('版本', 'Version')}</dt>
                <dd>{version || '—'}</dd>
              </div>
              <div>
                <dt>{text('本次身份', 'This session')}</dt>
                <dd>
                  {isDeviceSession
                    ? (deviceName || text('局域网设备', 'LAN device'))
                    : text('本机管理会话', 'Local admin session')}
                </dd>
              </div>
            </dl>
            <div className="me-profile-foot">
              {isDeviceSession ? <Smartphone size={15} /> : <Laptop size={15} />}
              <span>
                {isDeviceSession
                  ? text('通过一次性配对码连接的手机设备', 'A phone connected with a one-time pairing code')
                  : text('通过本机管理令牌登录的会话', 'A session signed in with the local management token')}
              </span>
            </div>
          </Card>

          <SettingGroup
            title={text('对话偏好', 'Chat preferences')}
            subtitle={text('新建对话和生成时使用的默认值', 'Defaults for new chats and generation')}
          >
            <SettingRow
              icon={<Sparkles size={17} />}
              title={text('默认模型', 'Default model')}
              subtitle={text('从服务目录选择', 'Choose from the service catalog')}
              detail={modelLabel(currentModel, settings.defaultModel)}
              onClick={() => setPicker('model')}
              ariaLabel={`${text('默认模型', 'Default model')}：${modelLabel(currentModel, settings.defaultModel)}`}
            />
            <SettingRow
              icon={<UserRound size={17} />}
              title={text('默认角色', 'Default character')}
              subtitle={text('新建对话时带入', 'Used when starting a chat')}
              detail={currentCharacter ? itemName(currentCharacter) : text('不指定', 'None')}
              onClick={() => setPicker('character')}
            />
            <SettingRow
              icon={<Settings2 size={17} />}
              title={text('默认预设', 'Default preset')}
              subtitle={text('生成参数与提示词', 'Generation settings and prompts')}
              detail={currentPreset ? itemName(currentPreset) : text('不指定', 'None')}
              onClick={() => setPicker('preset')}
            />
            <SettingRow
              icon={<Heart size={17} />}
              title={text('默认人格', 'Default persona')}
              subtitle={text('用户身份描述', 'Your persona for new chats')}
              detail={currentPersona ? itemName(currentPersona) : text('不指定', 'None')}
              onClick={() => setPicker('persona')}
            />
            <ToggleRow
              title={text('记忆总开关', 'Memory')}
              subtitle={text('允许记忆参与对话上下文', 'Allow memories in chat context')}
              checked={settings.memoryEnabled}
              onChange={next => toggleSetting('memoryEnabled', next)}
              disabled={savingKeys.has('memoryEnabled')}
            />
            <ToggleRow
              title={text('自动记忆', 'Automatic memory')}
              subtitle={text('对话完成后自动记录摘要', 'Save a memory after a reply')}
              checked={settings.autoMemory}
              onChange={next => toggleSetting('autoMemory', next)}
              disabled={!settings.memoryEnabled || savingKeys.has('autoMemory')}
            />
            <FieldRow
              label={text('记忆条数', 'Memory items')}
              value={settings.memoryTopK}
              min={0}
              max={32}
              suffix={text('条', 'items')}
              disabled={!settings.memoryEnabled || savingKeys.has('memoryTopK')}
              onChange={next => void updateSetting('memoryTopK', next)}
            />
            <FieldRow
              label={text('记忆预算', 'Memory budget')}
              value={settings.memoryBudget}
              min={0}
              max={64000}
              suffix={text('tokens', 'tokens')}
              disabled={!settings.memoryEnabled || savingKeys.has('memoryBudget')}
              onChange={next => void updateSetting('memoryBudget', next)}
            />
            <ToggleRow
              title={text('流式输出', 'Streaming responses')}
              subtitle={text('回复生成时逐步显示', 'Show replies as they are generated')}
              checked={settings.streaming}
              onChange={next => toggleSetting('streaming', next)}
              disabled={savingKeys.has('streaming')}
            />
          </SettingGroup>

          <SettingGroup
            title={text('外观与语言', 'Appearance & language')}
            subtitle={text('只影响这台设备上的界面', 'Applies only to the interface on this device')}
          >
            <div className="me-row me-choice-row">
              <span className="me-row-icon" aria-hidden="true"><Palette size={17} /></span>
              <div className="me-choice-copy">
                <strong>{text('主题', 'Theme')}</strong>
                <small>{text('跟随系统、浅色或深色', 'Follow the system, light, or dark')}</small>
                <div className="me-segmented" role="radiogroup" aria-label={text('主题', 'Theme')}>
                  {([
                    ['auto', text('跟随系统', 'System')],
                    ['light', text('浅色', 'Light')],
                    ['dark', text('深色', 'Dark')],
                  ] as [ThemeMode, string][]).map(([value, label]) => (
                    <button
                      key={value}
                      type="button"
                      role="radio"
                      aria-checked={theme === value}
                      className={theme === value ? 'is-selected' : undefined}
                      onClick={() => { haptic(5); runtime.setTheme(value) }}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>
            </div>
            <div className="me-row me-choice-row">
              <span className="me-row-icon" aria-hidden="true"><Globe size={17} /></span>
              <div className="me-choice-copy">
                <strong>{text('语言', 'Language')}</strong>
                <small>{text('简体中文或 English', 'Simplified Chinese or English')}</small>
                <div className="me-segmented" role="radiogroup" aria-label={text('语言', 'Language')}>
                  {([
                    ['zh', '简体中文'],
                    ['en', 'English'],
                  ] as [LanguageMode, string][]).map(([value, label]) => (
                    <button
                      key={value}
                      type="button"
                      role="radio"
                      aria-checked={lang === value}
                      className={lang === value ? 'is-selected' : undefined}
                      onClick={() => { haptic(5); runtime.setLang(value) }}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>
            </div>
            <ToggleRow
              title={text('界面动效', 'Interface motion')}
              subtitle={text('只影响界面动画，不改变对话内容或功能', 'Only changes interface animation, not chat content or features')}
              checked={motion.enabled && !motion.systemReduced}
              onChange={next => motion.setEnabled(next)}
              disabled={motion.systemReduced}
            />
            <div className="me-row me-note-row">
              <span className="me-row-icon" aria-hidden="true"><Activity size={17} /></span>
              <span className="me-row-copy">
                <strong>{text('减少动态效果', 'Reduce motion')}</strong>
                <small>
                  {motion.systemReduced
                    ? text('系统已要求减少动态效果，界面已自动降级。', 'Your system asks for reduced motion; the interface follows it automatically.')
                    : text('跟随系统“减少动态效果”提示；关闭动效时立即生效。', 'Follows the system Reduce Motion preference; turning motion off applies immediately.')}
                </small>
              </span>
              <Badge tone={motion.systemReduced ? 'success' : 'neutral'}>
                {motion.systemReduced ? text('系统优先', 'System') : text('已跟随', 'Following')}
              </Badge>
            </div>
          </SettingGroup>

          <SettingGroup
            title={text('API 与访问', 'API & access')}
            subtitle={text('本机服务的接入地址与密钥', 'Endpoint and key for this local service')}
          >
            <div className="me-row me-copy-row">
              <span className="me-row-icon" aria-hidden="true"><Link2 size={17} /></span>
              <span className="me-row-copy">
                <strong>Base URL</strong>
                <small className="me-break" title={apiBaseUrl}>{apiBaseUrl}</small>
              </span>
              <button
                type="button"
                className="me-copy-button"
                aria-label={text('复制 Base URL', 'Copy Base URL')}
                onClick={() => void copyValue('base', apiBaseUrl, text('Base URL 已复制', 'Base URL copied'))}
              >
                {copied === 'base' ? <CircleCheck size={17} /> : <Copy size={17} />}
              </button>
            </div>
            <div className="me-row me-key-row">
              <span className="me-row-icon" aria-hidden="true"><KeyRound size={17} /></span>
              <span className="me-row-copy">
                <strong>API Key</strong>
                <code className="me-key-value" aria-label={keyVisible ? text('API Key 已显示', 'API key visible') : text('API Key 已掩码', 'API key masked')}>
                  {keyVisible && apiKey ? apiKey : apiKey ? maskKey(apiKey) : text('默认掩码，按需查看', 'Masked by default; reveal when needed')}
                </code>
              </span>
              <span className="me-key-actions">
                <button
                  type="button"
                  className="me-copy-button"
                  aria-label={keyVisible ? text('隐藏 API Key', 'Hide API Key') : text('显示 API Key', 'Show API Key')}
                  disabled={keyLoading}
                  onClick={() => void toggleKey()}
                >
                  {keyLoading ? <RefreshCw size={16} className="me-spin" /> : keyVisible ? <EyeOff size={17} /> : <Eye size={17} />}
                </button>
                <button
                  type="button"
                  className="me-copy-button"
                  aria-label={text('复制 API Key', 'Copy API Key')}
                  disabled={keyLoading}
                  onClick={() => void copyKey()}
                >
                  {copied === 'key' ? <CircleCheck size={17} /> : <Copy size={17} />}
                </button>
              </span>
            </div>
            <SettingRow
              icon={<RotateCcw size={17} />}
              title={text('轮换 API Key', 'Rotate API Key')}
              subtitle={text('旧 Key 会立即失效', 'Invalidates the old key immediately')}
              onClick={() => setConfirm({ kind: 'rotate-key' })}
              disabled={!runtime.online}
            />
            <SettingRow
              icon={<Smartphone size={17} />}
              title={text('连接与配对入口', 'Connection & pairing')}
              subtitle={text('转到 OFM → 连接手机，管理网关、配对码和设备', 'Go to OFM → Connect phone for gateway, pairing, and devices')}
              onClick={openConnection}
            />
          </SettingGroup>

          <SettingGroup
            title={text('已连接设备', 'Connected devices')}
            subtitle={text('局域网设备配对凭据', 'LAN device pairing credentials')}
          >
            <div className="me-devices-head">
              <span>{devices.length ? text(`${devices.length} 台设备`, `${devices.length} devices`) : text('暂无设备', 'No devices')}</span>
              <Button
                variant="ghost"
                size="sm"
                busy={devicesLoading}
                icon={<RefreshCw size={14} />}
                onClick={() => void loadDevices()}
              >
                {text('刷新', 'Refresh')}
              </Button>
            </div>
            {hasDeviceError && hasDevices ? (
              <div className="me-inline-banner is-danger" role="alert">
                <CircleAlert size={15} />
                <span>{devicesError}</span>
                <button type="button" onClick={() => { setDevicesError(''); void loadDevices() }}>{text('重试', 'Retry')}</button>
              </div>
            ) : null}
            {devicesLoading && devices.length === 0 ? (
              <div className="me-device-skeletons"><Skeleton height={58} radius={12} /><Skeleton height={58} radius={12} /></div>
            ) : hasDeviceError && devices.length === 0 ? (
              <div className="me-empty-inline" role="alert">
                <CircleAlert size={20} />
                <span>{devicesError}</span>
                <button type="button" className="me-inline-link" onClick={() => { setDevicesError(''); void loadDevices() }}>{text('重试', 'Retry')}</button>
              </div>
            ) : devices.length === 0 ? (
              <div className="me-empty-inline">
                <Smartphone size={20} />
                <span>{text('还没有已配对设备。可在 OFM → 连接手机生成一次性配对码。', 'No paired devices yet. Create a one-time code in OFM → Connect phone.')}</span>
              </div>
            ) : (
              <div className="me-device-list">
                {sortedDevices.map(device => (
                  <div className="me-device-row" key={device.id}>
                    <span className="me-row-icon" aria-hidden="true"><Smartphone size={17} /></span>
                    <span className="me-row-copy">
                      <strong>
                        {device.name}
                        {device.current || device.id === deviceId
                          ? <Badge tone="accent">{text('当前设备', 'This device')}</Badge>
                          : null}
                      </strong>
                      <small>
                        {text('最近活动', 'Last seen')} {formatRelativeTime(device.lastSeenAt)}
                        {' · '}
                        {text('到期', 'Expires')} {formatDateTime(device.expiresAt)}
                      </small>
                    </span>
                    <button
                      type="button"
                      className="me-danger-icon"
                      aria-label={text(`吊销 ${device.name}`, `Revoke ${device.name}`)}
                      disabled={pendingDevice === device.id}
                      onClick={() => setConfirm({ kind: 'revoke-device', device })}
                    >
                      <Trash2 size={17} />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </SettingGroup>

          <SettingGroup
            title={text('数据与隐私', 'Data & privacy')}
            subtitle={text('备份、恢复与本地存储', 'Backup, restore, and local storage')}
          >
            <SettingRow
              icon={<Download size={17} />}
              title={text('导出全部数据', 'Export all data')}
              subtitle={text('生成 JSON 备份；不含 API Key 与设备凭据', 'JSON backup without API Key or device credentials')}
              trailing={exporting ? <RefreshCw size={16} className="me-spin" /> : undefined}
              onClick={() => void exportBackup()}
              disabled={exporting || !runtime.online}
            />
            <SettingRow
              icon={<FileUp size={17} />}
              title={text('导入备份', 'Import backup')}
              subtitle={text('选择 JSON 后先校验，再由你确认', 'Choose a JSON file, validate it, then confirm')}
              trailing={importing ? <RefreshCw size={16} className="me-spin" /> : undefined}
              onClick={() => fileInput.current?.click()}
              disabled={importing || !runtime.online}
            />
            <input
              ref={fileInput}
              type="file"
              accept=".json,application/json"
              className="me-file-input"
              onChange={event => {
                const file = event.target.files?.[0]
                if (file) void readBackupFile(file)
                event.target.value = ''
              }}
            />
            <SettingRow
              icon={<Trash2 size={17} />}
              title={text('清空全部对话', 'Clear all chats')}
              subtitle={text('只删除会话与消息，保留角色、记忆与设置', 'Deletes chats and messages only; keeps characters, memories, and settings')}
              destructive
              onClick={() => setConfirm({ kind: 'clear-chats' })}
              disabled={!runtime.online}
            />
            <div className="me-storage-row">
              <span className="me-row-icon" aria-hidden="true"><Database size={17} /></span>
              <div className="me-row-copy">
                <strong>{text('附件与头像存储', 'Attachment & avatar storage')}</strong>
                <small>
                  {storage
                    ? `${formatBytes(storage.bytes)} / ${formatBytes(storage.quotaBytes)} · ${storage.blobs} ${text('个文件', 'files')}`
                    : text('暂无存储统计', 'No storage statistics')}
                </small>
                <div className="me-storage-bar" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(usageRatio * 100)} aria-label={text('存储用量', 'Storage usage')}>
                  <span style={{ transform: `scaleX(${usageRatio})` }} />
                </div>
              </div>
            </div>
            <div className="me-note-row me-note-row--plain">
              <Shield size={17} aria-hidden="true" />
              <p>{text('业务状态保存在服务端本机 dataDir/mobile；API Key 与设备凭据不写入导出包。备份包含敏感对话内容，请妥善保管。', 'Business state lives in the service’s local dataDir/mobile. API Key and device credentials are not written to exports. Backups contain sensitive chat content — keep them safe.')}</p>
            </div>
          </SettingGroup>

          <SettingGroup
            title={text('更多功能', 'More')}
            subtitle={text('经典服务设置、扩展与帮助', 'Classic service settings, extensions, and help')}
          >
            <SettingRow
              icon={<Settings2 size={17} />}
              title={text('经典服务设置', 'Classic service settings')}
              subtitle={text('探测、恢复、可见性与运行参数', 'Probes, recovery, visibility, and runtime')}
              onClick={() => openClassic('settings', text('服务设置', 'Service settings'), text('经典控制台', 'Classic console'))}
            />
            <SettingRow
              icon={<Blocks size={17} />}
              title={text('扩展市场', 'Extension marketplace')}
              subtitle={text('安装、更新与管理插件', 'Install, update, and manage plugins')}
              onClick={() => openClassic('plugins', text('扩展市场', 'Extension marketplace'), text('插件与扩展', 'Plugins & extensions'))}
            />
            <SettingRow
              icon={<MessageSquare size={17} />}
              title={text('反馈与许愿', 'Feedback')}
              subtitle={text('报告问题或提出功能建议', 'Report an issue or request a feature')}
              onClick={() => openClassic('feedback', text('反馈与许愿', 'Feedback'), text('问题与建议', 'Issues & ideas'))}
            />
            <SettingRow
              icon={<Coffee size={17} />}
              title={text('赞助项目', 'Sponsor')}
              subtitle={text('支持 Our Free Model 持续维护', 'Support ongoing OFM maintenance')}
              onClick={() => openClassic('sponsor', text('赞助项目', 'Sponsor'), text('支持项目', 'Support the project'))}
            />
            <SettingRow
              icon={<Laptop size={17} />}
              title={text('OFM 原生工作台', 'OFM native workbench')}
              subtitle={text('在移动端打开完整工作区', 'Open the full workspace on mobile')}
              onClick={() => openClassic('workspace', text('模型工作台', 'Model workspace'), text('经典工作区', 'Classic workspace'))}
            />
            <SettingRow
              icon={<TerminalIcon />}
              title={text('本地控制台', 'Local console')}
              subtitle={text('打开本地工具与运行监控', 'Open local tools and runtime monitoring')}
              onClick={openLocalStudio}
            />
            <SettingRow
              icon={<CircleAlert size={17} />}
              title={text('使用须知与免责声明', 'Usage notes & disclaimer')}
              subtitle={text('第三方渠道与责任边界', 'Third-party channels and responsibility')}
              onClick={() => setInfoKind('disclaimer')}
            />
            <SettingRow
              icon={<BookOpen size={17} />}
              title={text('许可证与第三方声明', 'Licenses & notices')}
              subtitle={text('开源许可证与来源记录', 'Open-source licenses and provenance')}
              onClick={() => setInfoKind('license')}
            />
            <SettingRow
              icon={<CircleCheck size={17} />}
              title={text('关于', 'About')}
              subtitle={`${text('版本', 'Version')} ${version || '—'}`}
              onClick={() => setInfoKind('about')}
            />
          </SettingGroup>

          <SettingGroup
            title={text('连接管理', 'Connection management')}
            className="me-group--danger"
          >
            <SettingRow
              icon={<LogOut size={17} />}
              title={text('退出连接 / 切换服务器', 'Sign out / switch server')}
              subtitle={isDeviceSession
                ? text('需要重新配对才能访问当前服务', 'Pair again to access this service')
                : text('需要重新登录本机管理会话', 'Sign in again to the local admin session')}
              destructive
              onClick={() => setConfirm({ kind: 'logout' })}
              disabled={busy}
            />
          </SettingGroup>

          <p className="me-footnote">
            <ShieldCheck size={14} aria-hidden="true" />
            {text('所有业务设置与数据均由你连接的本机 OFM 服务保存。', 'All business settings and data are stored by the local OFM service you are connected to.')}
          </p>
        </div>
      )}

      {pickerConfig ? (
        <PickerSheet
          open={Boolean(picker)}
          title={pickerConfig.title}
          subtitle={pickerConfig.subtitle}
          searchable={pickerConfig.searchable}
          options={pickerConfig.options}
          value={pickerConfig.value}
          loading={picker === 'model' && !summary}
          onSelect={value => void selectPicker(value)}
          onClose={() => setPicker(null)}
        />
      ) : null}

      <ConfirmSheet
        open={Boolean(confirm)}
        title={confirmCopy?.title ?? ''}
        message={confirmCopy?.message ?? ''}
        confirmLabel={confirmCopy?.label ?? '确认'}
        danger={confirmCopy?.danger ?? true}
        busy={confirmBusy}
        onConfirm={handleConfirm}
        onClose={() => { if (!confirmBusy) setConfirm(null) }}
      />

      <InfoSheet open={Boolean(infoKind)} kind={infoKind} version={version} onClose={() => setInfoKind(null)} />
    </div>
  )
}

function TerminalIcon() {
  return (
    <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="3" y="4" width="18" height="16" rx="3" />
      <path d="m7 9 3 3-3 3" />
      <path d="M13 15h4" />
    </svg>
  )
}
