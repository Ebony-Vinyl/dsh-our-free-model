/**
 * 补丁作者：酷安@ying5544（TRAE 1M 上下文补丁 · ofm-patch）
 *
 * TRAE「更大上下文（Max）」运行时开关。
 *
 * 状态住在独立文档 `$DSH_HOME/channel-pack/trae-max-context.json`（`{ "on": boolean }`）。
 * 与 `permanent-locks.json` 同因：`state.json` 是同机多 profile 共享的文档，旧版本
 * 整体重写时不带自己不认识的新键，放进去会被静默抹掉。
 *
 * 语义：
 * - 文档不存在 / 读不动 → **开启**（与面板默认给出 1M 一致）；
 * - 显式 `{ "on": false }` → 只声明远端 `dev` 档（200K）；
 * - 环境变量 `DSH_TRAE_MAX_MODE` 仍然优先（`0/false/no/off` 关闭，其余开启）。
 *
 * 实测依据（2026-12-11，真实账号）：`solo_agent` 通道 + `strategy=max` 单次
 * 803,095 prompt tokens 完整送达且首/中/尾标记全部命中，故 1M 是真实可用的声明上限；
 * 200K 只是远端 `context_window_tokens.dev`，不是上游的硬限制。
 */
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** 补丁作者标识；出现在开关日志与模型面板的 tooltip 里。 */
export const TRAE_MAX_CONTEXT_AUTHOR = '酷安@ying5544'

const DOC_NAME = 'trae-max-context.json'
/** 同一毫秒内多次请求只 stat 一次；面板改完到生效最多迟这么久。 */
const REREAD_MS = 1_000

let home: string | undefined
let cached: boolean | undefined
let cachedStamp = -1
let checkedAt = 0

/**
 * 记录 Channel Pack 的 DSH home。
 *
 * ⚠️ 必须在 `createChannelPackStore()` 的**任何后端分支之前**调用：
 * 只在 FileStore 分支登记时，宿主提供 settings 服务的那一刻开关就写不进去了
 * （写入会抛「无法定位 DSH home」）。
 */
export function registerMaxContextHome(value: string | undefined): void {
  home = value
}

function docPath(): string | undefined {
  return home === undefined ? undefined : join(home, 'channel-pack', DOC_NAME)
}

/** 读取开关；文档缺省时视为开启。 */
export function readTraeMaxContext(): boolean {
  const file = docPath()
  if (file === undefined) return true
  const now = Date.now()
  if (cached !== undefined && now - checkedAt < REREAD_MS) return cached
  checkedAt = now
  try {
    const stamp = statSync(file).mtimeMs
    if (cached !== undefined && stamp === cachedStamp) return cached
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as { on?: unknown }
    cached = parsed.on !== false
    cachedStamp = stamp
    return cached
  } catch {
    // 文档不存在 / 读不动 → 保持「开启」，与升级前行为一致。
    return cached ?? true
  }
}

/** 写入开关（就地建目录、单文件写）。返回落盘后的实际值。 */
export function writeTraeMaxContext(on: boolean): boolean {
  const file = docPath()
  if (file === undefined) throw new Error('无法定位 DSH home，开关无法持久化')
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, `${JSON.stringify({ on: on === true }, null, 2)}\n`, 'utf8')
  cached = on === true
  cachedStamp = statSync(file).mtimeMs
  checkedAt = Date.now()
  return cached
}

/** 请求期最终判定：环境变量优先，其次文档。 */
export function traeMaxContextEnabled(): boolean {
  const raw = process.env.DSH_TRAE_MAX_MODE
  if (raw !== undefined) {
    const value = raw.trim().toLowerCase()
    return !(value === '0' || value === 'false' || value === 'no' || value === 'off')
  }
  return readTraeMaxContext()
}
