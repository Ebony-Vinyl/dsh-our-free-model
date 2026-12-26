export type C10Page = 'local-models' | 'multimodal-studio'
export type LocalStudioPage = 'overview' | 'models' | 'chat' | 'router' | 'review' | 'guard' | 'research' | 'vision' | 'retrieval' | 'structured' | 'image' | 'video' | 'voice' | 'agents' | 'channels' | 'monitor' | 'benchmarks' | 'settings'
export type Page = string
/** One manual probe round (#1249): verdicts by model id, or why nothing was probed. */
export type ProbeOutcome = { skipped: string, retryAt?: number, message?: string }
  | Record<string, { state: string, latencyMs?: number, ttftMs?: number, detail?: string }>
export type VisibilityLane = 'free' | 'kilo' | 'eac' | 'aggregate' | 'subscription' | 'combo' | 'account' | 'extension'

export interface VisibilityPolicy {
  mode: 'blocklist' | 'allowlist'
  hiddenLanes: VisibilityLane[]
  visibleIds: string[]
}

export interface Model {
  pinned?: boolean
  popular?: boolean
  sortWeight?: number
  hot?: boolean
  fast?: boolean
  isNew?: boolean
  id: string
  providerId?: string
  packageId?: string
  testModelId?: string
  name: string
  channel: string
  routable: boolean
  visibilityLane?: VisibilityLane
  hiddenByUser?: boolean
  hiddenIds?: string[]
  hiddenByGroup?: boolean
  hiddenByLane?: boolean
  hiddenByAllowlist?: boolean
  visibleIds?: string[]
  vision?: boolean
  reasoning?: boolean
  inputModalities?: string[]
  maxContextWindow?: number
  efforts?: string[]
  effortDefault?: string
  contextWindow?: number
  maxOutput?: number
  availabilitySource?: 'listing' | 'probe' | 'manual'
  detail?: string
  probedAt?: number
  latencyMs?: number
  availability?: string
  ttftMs?: number | null
}
export interface ModelTestResult { ok: boolean; text: string; latencyMs: number; ttftMs?: number; persisted?: boolean }
export interface ServiceSettings {
  enabled: boolean
  exposeRegionModels: boolean
  hiddenModelIds: string[]
  hideFreeModels: boolean
  hideEacModels: boolean
  visibilityPolicy: VisibilityPolicy
  streamRecovery: boolean
  standaloneProbe: boolean
  standaloneLanEnabled?: boolean
  standaloneLanPort?: number
  probeIntervalMinutes: number
  defaultMaxTokens: number
  developerPlugins: boolean
  autoUpdateExtensions: boolean
  /**
   * The OpenCode free lane's exit pool. `proxies` holds masked labels (protocol,
   * host and port only) — the addresses themselves never ride in a routine
   * payload, because a proxy URL routinely carries credentials in its userinfo.
   * On a write, `proxies` is optional: omitting it keeps the stored list.
   */
  freeLane?: { proxies?: string[]; maxTries: number }
  egress?: {
    enabled: boolean
    mode: 'client' | 'subscription'
    hasUrl?: boolean
    urlLabel?: string
    active?: boolean
    hasMihomoPath?: boolean
    subscriptionIntervalSeconds?: number
    mihomoPath?: string
    url?: string
    clearUrl?: boolean
  }
}

export interface PluginPermissions { network: string[]; secrets: string[]; storage: boolean }
export interface PluginConfigField {
  key: string
  type: 'text' | 'password' | 'toggle' | 'number' | 'select'
  label: string
  description: string
  default?: unknown
  options?: string[]
}
export interface PluginPage {
  id: string
  pluginId: string
  pageId: string
  title: string
  description?: string
  group: string
  order: number
  icon: string
  url: string
  builtin: boolean
  version: string
}
export interface PluginRecord {
  id: string
  name: string
  version: string
  /** Null means explicitly unpinned; older hosts may omit the field. */
  pinnedVersion?: string | null
  kind: string
  kinds: string[]
  type: string
  description: string
  author: string
  license: string
  homepage: string
  repository: string
  icon: string
  permissions: PluginPermissions
  config: PluginConfigField[]
  hooks: string[]
  enabled: boolean
  builtin: boolean
  essential: boolean
  source: 'registry' | 'local' | 'builtin' | string
  verified: boolean
  installedAt: string
  state: string
  error: string
  apiVersion: string
  requires: string[]
  provides: string[]
  selfTestAvailable: boolean
  secrets: { key: string; hasValue: boolean; hint: string }[]
  values: Record<string, unknown>
  pages: { id: string; title: string; entry: string; group: string; order: number; icon: string }[]
  pageCount: number
  fileCount: number
  modelCount?: number
  /** A row whose record is the native installation store's roster entry, not
   *  the legacy VM lock. Such a package has no config/secret/self-test surface. */
  nativeOwned?: boolean
}
export interface PluginRegistryEntry extends Omit<PluginRecord, 'enabled' | 'installedAt' | 'state' | 'error' | 'secrets' | 'values' | 'pageCount' | 'fileCount' | 'modelCount' | 'source' | 'verified' | 'builtin' | 'essential'> {
  summary?: string
  tags?: string[]
  publishedAt?: string
  changelog?: string[]
  sourceUrl?: string
  /** Registry provenance is optional for older indexes; the UI must show an
   * explicit unknown state instead of implying that every row came from the
   * signed authority. */
  source?: string
  verified?: boolean
  /** Compatibility data is returned by the signed registry when available. */
  minHost?: string
  apiCompatible?: boolean
  /** Optional signed history exposed by a registry that supports rollback. */
  versions?: PluginVersion[]
  models?: { id: string; name?: string }[]
  cover?: { url: string; size: number; sha256: string; contentType?: string }
  installed: boolean
  installedVersion?: string
  enabled: boolean
  updateAvailable: boolean
  installable: boolean
  state: string
  fileCount: number
  /** Present only on a row from an ofm-native-registry/1 index. It marks the
   *  install route: the plugin-platform store, not the legacy VM installer. */
  nativeArtifact?: unknown
  artifactDigest?: string
}
export interface PluginVersion {
  version: string
  publishedAt?: string
  installedAt?: string
  sha256?: string
  source?: string
  current?: boolean
  pinned?: boolean
  installable?: boolean
  rollbackAvailable?: boolean
  minHost?: string
  apiVersion?: string
  permissions?: PluginPermissions
  requires?: string[]
  provides?: string[]
}
export interface PluginMarketStat {
  itemId: string
  /** A local mutation can refresh one item while its peers remain cached. */
  freshness?: 'fresh' | 'stale' | 'unknown'
  known: boolean
  reason?: string
  sampledAt?: string
  likeCount: number | null
  downloads: number | null
  weekDownloads: number | null
  weekUses: number | null
  liked: boolean | null
  recommendedAt: string | null
  updatedAt: string | null
  externalMagpieUsers: number | null
}
export interface PluginMarketStats {
  items: PluginMarketStat[]
  freshness: 'fresh' | 'stale' | 'unknown'
  sampledAt: string | null
}
export interface PluginUpdate {
  id: string
  from: string
  to: string
  seenAt: number
  ready: boolean
  soakRemainingMs: number
  enabled: boolean
}

export interface RegistryMeta {
  source: string
  /** Every signed document that contributed to the shelf: native first. */
  sources?: string[]
  fetchedAt: number
  generatedAt: string
  soakHours: number
}

export interface PluginsSummary {
  installedCount: number
  builtinCount: number
  pages: PluginPage[]
  developerPlugins: boolean
}

export interface LanStatus {
  enabled: boolean
  running: boolean
  host: string
  requestedPort: number
  port: number | null
  addresses: string[]
  baseUrls: string[]
  error: string | null
}

export interface Summary {
  version: string
  baseUrl: string
  dataDir: string
  networkMode: string
  automaticRefresh: boolean
  catalogSyncedAt: number
  settings: ServiceSettings
  capabilities?: { anonymous?: boolean; kilo?: boolean; eac?: boolean; accountChannels?: boolean; webUi?: boolean; lan?: boolean; modelWorkspace?: boolean }
  lan?: LanStatus
  channels: { state: string; error?: string }
  nativeChannels?: NativeChannelRow[]
  eacAuth?: { available?: boolean; local?: boolean; authorized?: boolean; starred?: boolean; login?: string; repo?: string; regionUnavailable?: boolean
    mode?: string | null; unverified?: boolean; verificationFailure?: string | null; checkedAt?: number }
  eacPreview?: { id: string; kind: string; audioInput: boolean; vision: boolean }[]
  catalog: Model[]
  eacCatalog?: Model[]
  plugins?: PluginsSummary | null
}
export interface NativeChannelRow {
  packageId: string
  providerId: string
  id: string
  name: string
  kind: string
  state: 'ready' | 'pending' | 'disabled'
  accounts: { total: number; enabled: number; ready: number; expired: number; error: number }
  auth: { methods: number; kinds: string[] }
  actions: number
  source: { version?: string; source?: string; verifiedAt?: string; evidenceRef?: string } | null
}
export interface QuotaWindow {
  id: string
  label: string
  unit: string
  currency?: string | null
  used?: number | null
  limit?: number | null
  remaining?: number | null
  remainingPercent?: number | null
  resetsAt?: number | null
  startsAt?: number | null
  endsAt?: number | null
  state?: 'known' | 'unknown' | 'error'
}
export interface QuotaHistoryPoint {
  at: number
  windows: Record<string, number>
  credits: number | null
}
export interface QuotaAccount {
  key: string
  provider: { id: string; name: string; kind: string }
  account: { id: string; name: string; plan?: string | null; state: string }
  source: { kind: string; label: string; fetchedAt?: number | null; stale?: boolean; error?: { code: string; message: string } }
  windows: QuotaWindow[]
  credits: { amount?: number | null; unit: string; available?: boolean | null; unlimited?: boolean; source: string } | null
  usage: { source: string; calls: number; input: number; output: number; total: number; cacheRead: number; cacheWrite: number; errors: number } | null
  observedAt?: number | null
  lastAttemptAt?: number | null
  history?: QuotaHistoryPoint[]
}
export interface QuotaAlert {
  id: string
  kind: string
  severity: 'critical' | 'warning' | 'info'
  message: string
  accountId?: string
  windowId?: string
  remaining?: number
}
export interface QuotaView {
  version: number
  generatedAt: number
  updatedAt: number | null
  summary: {
    providers: number
    accounts: number
    healthy: number
    abnormal: number
    nearExhaustion: number
    upcomingResets: number
    availableQuota: { unit: string; amount: number }[]
    credits: { unit: string; amount: number }[]
    localUsage: { calls: number; input: number; output: number; total: number; week?: number; month?: number; source: string }
    sources: { official: number; local: number; unknown: number; stale: number }
  }
  settings: { autoRefreshMinutes: number; thresholds: number[]; alerts: boolean }
  accounts: QuotaAccount[]
  providers: {
    key: string
    id: string
    name: string
    kind: string
    accounts: QuotaAccount[]
    healthy: number
    abnormal: number
    nearExhaustion: number
    upcomingResets: number
    lastObservedAt: number | null
  }[]
  alerts: QuotaAlert[]
}
export interface AccountHealth {
  calls: number
  failed: number
  failures: Record<string, number>
  successPercent: number
  firstP50: number | null
  firstP95: number | null
  totalP50: number | null
  totalP95: number | null
  cooling: number
  cooldownUntil: number | null
}
export interface QuotaEstimate { validUntil: number; depletedAt: number | null; resetAt: number }
export interface Stats {
  health?: Record<number, AccountHealth | null>
  requests: number
  requestFailures: number
  requestFailuresEstimated?: boolean
  logicalEstimated?: boolean
  turns: number
  failedTurns: number
  recoveredTurns: number
  days: { day: string; total: number }[]
  grand: { input: number; output: number; reasoning: number; cacheRead?: number; cacheWrite?: number }
  models: UsageModel[]
  samples: {
    model?: string; paused?: boolean; ok?: boolean; error?: string; at?: number; ms?: number
    input?: number; output?: number; ttftMs?: number | null; tps?: number | null
    decodeMs?: number; decodeTokens?: number; effort?: string; origin?: string
    truncated?: boolean; noUsage?: boolean; recoveryId?: string; attempt?: number
    elapsedMs?: number; recoveryAttempt?: boolean; recoveryScheduled?: boolean
    recovered?: boolean; aborted?: boolean; code?: string; upstreamCode?: string
    status?: number; detail?: string; saved?: number; savedPrompt?: boolean
    unknownTokens?: boolean; unknownCost?: boolean
  }[]
  routeLog?: {
    at: number
    model: string
    ok: boolean
    attempts: number
    recovered: boolean
    policy: string
    decisions: { accountId: string | null; ok: boolean; code?: string; status?: number; attempt?: number }[]
  }[]
}
export interface UsageModel {
  paused?: boolean
  model: string
  name: string
  calls: number
  attempts?: number
  turns: number
  input: number
  output: number
  reasoning: number
  failed: number
  failedTurns: number
  recoveredTurns: number
  avgTtftMs?: number | null
  tps?: number | null
}
export type LeaderboardPeriod = 'today' | 'yesterday' | 'week' | 'month' | 'all'
export type LeaderboardKind = 'users'
export interface LeaderboardProfile {
  contribute: boolean
  public: boolean
  nickname: string | null
  createdAt?: string
  updatedAt?: string
}
export interface LeaderboardDevice {
  userCode: string
  verificationUri: string
  expiresAt: number
  interval: number
}
export interface LeaderboardStatus {
  configured: boolean
  endpoint: string
  signedIn: boolean
  user: LeaderboardProfile | null
  device: LeaderboardDevice | null
  lastError: { code: string; message: string } | null
  localOnly: boolean
  source?: string
}
export interface LeaderboardToday {
  tokens: number
  publicContributors: number
  anonymousContributors: number
}
export interface LeaderboardTrendPoint {
  day: string
  tokens: number
}
export interface LeaderboardGrowthPoint {
  day: string
  contributors: number
  tokens: number
}
export interface LeaderboardOverview {
  generatedAt: string
  stale?: boolean
  fetchedAt?: number
  today: LeaderboardToday
  trend7d: LeaderboardTrendPoint[]
  growth30d: LeaderboardGrowthPoint[]
  split: { input: number; output: number }
}
export interface LeaderboardEntry {
  rank: number
  nickname?: string | null
  name?: string | null
  tokens: number
  trend?: number | null
}
export interface LeaderboardTop {
  period: LeaderboardPeriod
  kind: LeaderboardKind
  generatedAt: string
  stale?: boolean
  fetchedAt?: number
  entries: LeaderboardEntry[]
}
export interface LeaderboardTotal {
  tokens: number
  requests: number
}
export interface LeaderboardPersonalModel {
  name: string
  tokens: number
  input: number
  output: number
  calls: number
  failed: number
  share: number
}
export interface LeaderboardPersonalChannel {
  name: string
  tokens: number
  calls: number
  share: number
}
export interface LeaderboardPersonalDay {
  day: string
  tokens: number
  input: number
  output: number
  calls: number
}
export interface LeaderboardPersonal {
  asOf: number
  timeZone: string
  trustedDays: boolean
  totals: {
    today: LeaderboardTotal
    week: LeaderboardTotal
    month: LeaderboardTotal
    all: LeaderboardTotal
  }
  success: { calls: number; failed: number; rate: number | null }
  topModel: { name: string; tokens: number; calls: number } | null
  topChannel: { name: string; tokens: number; calls: number } | null
  days: LeaderboardPersonalDay[]
  models: LeaderboardPersonalModel[]
  channels: LeaderboardPersonalChannel[]
  unknownCalls: number
}
export interface LeaderboardMe {
  public: boolean
  rank: number | null
  participants: number | null
  rankError?: { code: string; message: string } | null
  personal: LeaderboardPersonal
}
export interface Snapshot { summary: Summary; stats: Stats }
export interface Host {
  navigate(page: Page): void
  refresh(): Promise<void>
  copy(value: string): Promise<void>
  getApiKey(): Promise<string>
  rotateKey(): Promise<string>
  logout(): Promise<void>
  error(error: Error): void
  testModel(model: string, signal: AbortSignal): Promise<ModelTestResult>
  /** Resolves to the probe round's outcome when `probe` is set (#1249). */
  refreshModels(probe: boolean, signal: AbortSignal): Promise<ProbeOutcome | undefined>
  saveSettings(settings: Partial<ServiceSettings>): Promise<ServiceSettings>
  /** Lift the cooldown on every free-lane exit; returns how many were cleared. */
  clearLaneExits(): Promise<number>
  request<T = unknown>(path: string, body?: unknown, timeoutMs?: number, signal?: AbortSignal): Promise<T>
}
