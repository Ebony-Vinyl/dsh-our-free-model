import { credentialRef, type CredentialRef } from '@deepseek-ai/dsh-credentials'
import { randomUUID } from 'node:crypto'
import { sanitizeAccounts, sanitizeDisabledModels, sanitizePermanentLocks } from './channel-pack-store.js'
import type { ChannelPackState, ModelDisableMap, PermanentLockMap } from './channel-pack-store.js'
import type { ProviderAccountEntry } from './types.js'
import { BACKUP_FORMAT, BACKUP_VERSION, type BackupPayload } from './types.js'

/**
 * 备份操作所需的账号池最小接口。
 *
 * 只声明实际用到的方法（结构化类型），使本模块可脱离 Cordis 上下文单测；
 * 真实的 {@link AccountPool} 结构上即满足此接口。
 */
export interface BackupPool {
  withBackupWrite?<T>(apply: () => Promise<T>): Promise<T>
  /** 读取完整状态快照（账号列表 + 模型黑名单 + Loomy 镜像字段）。 */
  getStateSnapshot(): ChannelPackState
  /**
   * 读取「锁定永久积分」表（权威值）。
   *
   * ⚠️ 它**不在**状态快照里：那份文档是同机多 profile 共享的，旧版本代码
   * 全量重写时不会携带自己不认识的键，所以锁定表住在独立文档
   * （`$DSH_HOME/channel-pack/permanent-locks.json`），备份时单独取。
   */
  permanentLocksSnapshot(): PermanentLockMap
  /** 整体替换账号列表、模型黑名单与各 provider 的永久积分锁定表。 */
  replaceAll(
    accounts: readonly ProviderAccountEntry[],
    disabledModels: ModelDisableMap,
    permanentLocks?: PermanentLockMap,
  ): Promise<void>
}

/** 备份操作所需的凭据服务最小接口（`ctx.credentials` 结构上满足）。 */
export interface BackupCredentials {
  resolve(ref: CredentialRef): Promise<{ value: string } | undefined>
  set(ref: CredentialRef, value: string): Promise<void>
  unset(ref: CredentialRef): Promise<void>
}

/** 导出结果。 */
export interface BackupExportResult {
  payload: BackupPayload
  /** 未能读取凭据的账号 id（凭据缺失/损坏，不中断导出）。 */
  warnings: string[]
}

/** 导入结果。 */
export interface BackupImportResult {
  /** 已恢复的账号凭据条数（含宿主已持有的同值凭据）。 */
  credentialsImported: number
  /** 写入的账号数。 */
  accountsImported: number
  /** 保留给读取旧版回执的调用方。成功导入时为空。 */
  skipped: string[]
  /**
   * 导入的账号中「凭据已过期」的条数（账号条目 `expiresAt <= 当前时刻`）。
   * 供前端提示：过期凭据若 refresh_token 仍有效会在请求时静默续期；
   * 若 refresh_token 也已失效则需重新登录。
   */
  expiredAccounts: number
  /**
   * 导入的账号中「凭据缺失」的条数：账号条目的 credentialRef 不在备份的
   * credentials 字典里。这类账号导入后无凭据，对应 provider 目录会被门控
   * 隐藏（像未登录一样），供前端提示重新登录。
   */
  missingCredentials: number
}

/** 备份文件格式校验失败。 */
export class BackupFormatError extends Error {}
export class BackupRecoveryError extends Error {}
export class BackupBusyError extends Error {}
export class BackupUnlinkedCredentialError extends Error {}

const activeBackups = new WeakSet<BackupPool>()

async function withBackupOperation<T>(pool: BackupPool, apply: () => Promise<T>): Promise<T> {
  if (activeBackups.has(pool)) throw new BackupBusyError('另一个账号备份操作正在进行，请稍后重试')
  activeBackups.add(pool)
  try { return await apply() }
  finally { activeBackups.delete(pool) }
}

const isBackupRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

function validRef(value: unknown): value is string {
  if (typeof value !== 'string' || value === '') return false
  try { credentialRef(value); return true } catch { return false }
}

/**
 * 导出全部账号 + 凭据 + 模型黑名单。
 *
 * 逐账号读取凭据；单个账号凭据缺失/损坏只记入 {@link BackupExportResult.warnings}，
 * 不中断整体导出 —— 换版本迁移场景下宁可先导出能导出的，也不要让一个坏账号
 * 挡住整份备份。
 */
export async function exportBackup(
  pool: BackupPool,
  credentials: BackupCredentials,
): Promise<BackupExportResult> {
  return withBackupOperation(pool, () => readBackup(pool, credentials))
}

async function readBackup(pool: BackupPool, credentials: BackupCredentials): Promise<BackupExportResult> {
  const state = pool.getStateSnapshot()
  const exported: Record<string, string> = {}
  const warnings: string[] = []
  for (const entry of state.accounts) {
    try {
      const resolved = await credentials.resolve(credentialRef(entry.credentialRef))
      if (resolved === undefined) {
        warnings.push(`${entry.id}: 凭据未配置`)
      } else {
        exported[entry.credentialRef] = resolved.value
      }
    } catch (error) {
      warnings.push(`${entry.id}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  // 锁定表从独立文档取（状态快照里没有它）。
  const locks = sanitizePermanentLocks(pool.permanentLocksSnapshot())
  return {
    payload: {
      format: BACKUP_FORMAT,
      version: BACKUP_VERSION,
      exportedAt: new Date().toISOString(),
      credentials: exported,
      accounts: state.accounts,
      disabledModels: state.disabledModels,
      // 权威表 + Loomy 兼容字段**同源**（老版本只读后者，缺了会看到
      // 「锁定悄悄失效」，而失效的后果是真把永久积分烧掉了）。
      permanentLocks: locks,
      loomyPermanentLocked: locks.loomy === true,
    },
    warnings,
  }
}

/**
 * 校验备份载荷的格式与版本；不合法时抛 {@link BackupFormatError}。
 *
 * 校验在前、写入在后：凭据与账号池都不可被错误格式的备份文件覆盖。
 */
export function assertBackupPayload(value: unknown): asserts value is BackupPayload {
  if (!isBackupRecord(value)) {
    throw new BackupFormatError('备份内容不是对象')
  }
  if (typeof value.format !== 'string' || !/^[a-z][a-z0-9-]*\/backup$/i.test(value.format)) {
    throw new BackupFormatError('不是可识别的渠道账号备份')
  }
  if (value.version !== BACKUP_VERSION) {
    throw new BackupFormatError(`仅支持 v${BACKUP_VERSION} 的渠道账号备份`)
  }
  if (typeof value.exportedAt !== 'string') {
    throw new BackupFormatError('备份缺少 exportedAt 字段')
  }
  if (!isBackupRecord(value.credentials) || Object.entries(value.credentials).some(([name, data]) => !validRef(name) || typeof data !== 'string' || !data.trim())) {
    throw new BackupFormatError('备份中有无效的凭据条目')
  }
  if (!Array.isArray(value.accounts)) throw new BackupFormatError('备份缺少账号列表')
  const ids = new Set<string>()
  for (const [index, account] of value.accounts.entries()) {
    if (!isBackupRecord(account) || typeof account.id !== 'string' || !account.id.trim() || ids.has(account.id)
      || typeof account.provider !== 'string' || !account.provider.trim() || !validRef(account.credentialRef)
      || ['enabled', 'refreshable'].some(key => account[key] !== undefined && typeof account[key] !== 'boolean')
      || ['nickname', 'opencodeProxy'].some(key => account[key] !== undefined && typeof account[key] !== 'string')
      || ['createdAt', 'suspendedUntil'].some(key => account[key] !== undefined && !Number.isFinite(account[key]))
      || ['traeCheckinDeviceGeneration', 'opencodeFingerprintGeneration'].some(key => account[key] !== undefined && !Number.isSafeInteger(account[key]))
      || (account.expiresAt != null && !Number.isFinite(account.expiresAt))
      || (account.modelRateLimits !== undefined && (!isBackupRecord(account.modelRateLimits) || !Object.values(account.modelRateLimits).every(Number.isFinite)))
      || (account.modelRateLimitReasons !== undefined && (!isBackupRecord(account.modelRateLimitReasons) || !Object.values(account.modelRateLimitReasons).every(v => v === 'quota' || v === 'rate-limit')))) {
      throw new BackupFormatError(`备份中的第 ${index + 1} 个账号无效或重复`)
    }
    ids.add(account.id)
  }
  const flags = (item: unknown) => isBackupRecord(item) && Object.values(item).every(flag => typeof flag === 'boolean')
  if (!isBackupRecord(value.disabledModels) || !Object.values(value.disabledModels).every(flags)) {
    throw new BackupFormatError('备份中的模型禁用设置无效')
  }
  if ((value.permanentLocks !== undefined && !flags(value.permanentLocks))
    || (value.loomyPermanentLocked !== undefined && typeof value.loomyPermanentLocked !== 'boolean')) {
    throw new BackupFormatError('备份中的永久积分锁定设置无效')
  }
}

/**
 * 从备份载荷里取出锁定表，并兼容**只有老字段**的备份。
 *
 * 三种情形必须区分清楚（判错会让用户「以为锁着、其实没锁」）：
 *
 * ⚠️ 老字段为 `false` 时**也**返回 `{}`（而不是 `undefined`）：既然这份备份
 * 明确表达了「Loomy 未锁定」，导入后就该解锁 —— 与「无从得知」不同。
 */
function locksFromPayload(payload: BackupPayload): PermanentLockMap | undefined {
  if (payload.permanentLocks !== undefined) {
    const locks = sanitizePermanentLocks(payload.permanentLocks)
    // 老字段是唯一权威时也要并进表：存在一份「只写了 loomyPermanentLocked
    // 却漏了表」的历史导出（本次改动上线前的版本），不能因为表为空就丢掉它。
    if (locks.loomy === undefined && payload.loomyPermanentLocked === true) locks.loomy = true
    return locks
  }
  if (typeof payload.loomyPermanentLocked === 'boolean') {
    return payload.loomyPermanentLocked ? { loomy: true } : {}
  }
  return undefined
}

/** Validate and stage the whole snapshot before updating either store. */
export async function importBackup(
  credentials: BackupCredentials,
  pool: BackupPool,
  raw: unknown,
): Promise<BackupImportResult> {
  assertBackupPayload(raw)
  const accounts = sanitizeAccounts(raw.accounts)
  const disabled = sanitizeDisabledModels(raw.disabledModels)
  const locks = locksFromPayload(raw)
  const linked = new Set(accounts.map(account => account.credentialRef))
  const entries = Object.entries(raw.credentials)
  const now = Date.now()
  const expiredAccounts = accounts.filter((entry) =>
    typeof entry.expiresAt === 'number' && Number.isFinite(entry.expiresAt) && entry.expiresAt <= now,
  ).length
  const missingCredentials = accounts.filter(entry => !Object.hasOwn(raw.credentials, entry.credentialRef)).length
  const apply = async () => {
    const refs = new Map<string, CredentialRef>()
    const staged: Array<{ ref: CredentialRef; value: string }> = []
    for (const [name, value] of entries) {
      const original = credentialRef(name)
      const unchanged = (await credentials.resolve(original))?.value === value
      if (!linked.has(name)) {
        // Standalone legacy refs have no account row to switch at commit.
        if (!unchanged) throw new BackupUnlinkedCredentialError('备份含未关联账号的凭据，无法安全导入')
        continue
      }
      if (unchanged) refs.set(name, original)
      else {
        // A staged ref is outside the legacy auto-discovery namespace.
        const ref = credentialRef('OFM_RESTORE_' + randomUUID().replaceAll('-', '').toUpperCase())
        refs.set(name, ref)
        staged.push({ ref, value })
      }
    }
    const nextAccounts = accounts.map(account => {
      const ref = refs.get(account.credentialRef)
      return ref && ref !== account.credentialRef ? { ...account, credentialRef: ref } : account
    })
    const attempted: CredentialRef[] = []
    try {
      for (const entry of staged) {
        attempted.push(entry.ref)
        await credentials.set(entry.ref, entry.value)
      }
      await pool.replaceAll(nextAccounts, disabled, locks)
      return { credentialsImported: refs.size, accountsImported: accounts.length, skipped: [], expiredAccounts, missingCredentials }
    } catch (error) {
      let failed = false
      for (const ref of attempted) {
        try { await credentials.unset(ref) }
        catch { failed = true }
      }
      if (failed) throw new BackupRecoveryError('部分备份写入无法恢复，请检查宿主存储')
      throw error
    }
  }
  return withBackupOperation(pool, () => pool.withBackupWrite ? pool.withBackupWrite(apply) : apply())
}
