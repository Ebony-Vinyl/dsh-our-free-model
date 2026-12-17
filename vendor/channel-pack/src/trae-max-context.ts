import type { Context } from '@deepseek-ai/cordis'
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { resolveChannelPackHome } from './channel-pack-store.js'
import { isTruthyFlag } from './trae-product.js'

function maxContextFile(ctx: Context): string {
  const home = resolveChannelPackHome(ctx)
  if (home === undefined) throw new Error('无法定位 TRAE 配置目录')
  // 多 profile 共用此目录，旧版整份写回 state.json 时不会覆盖此偏好。
  return join(home, 'channel-pack', 'trae-max-context.json')
}

export function readTraeMaxContext(ctx: Context): { on: boolean; overriddenByEnv: boolean } {
  const env = process.env.DSH_TRAE_MAX_MODE
  if (env !== undefined) return { on: isTruthyFlag(env), overriddenByEnv: true }
  try {
    const value = JSON.parse(readFileSync(maxContextFile(ctx), 'utf8'))
    return { on: value?.on === true, overriddenByEnv: false }
  } catch {
    return { on: false, overriddenByEnv: false }
  }
}

export function writeTraeMaxContext(ctx: Context, on: boolean): void {
  const file = maxContextFile(ctx)
  mkdirSync(dirname(file), { recursive: true })
  // 每次写入独占一个临时文件，避免同机 profile 并发写入时相互覆盖中间状态。
  const tmp = `${file}.${randomUUID()}.tmp`
  try {
    writeFileSync(tmp, JSON.stringify({ on }) + '\n', { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    renameSync(tmp, file)
  } catch (error) {
    try { unlinkSync(tmp) } catch { /* 文件可能尚未创建 */ }
    throw error
  }
}
