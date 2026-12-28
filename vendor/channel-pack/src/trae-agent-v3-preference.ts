import type { Context } from '@deepseek-ai/cordis'
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { resolveChannelPackHome } from './channel-pack-store.js'
import { isTruthyFlag } from './trae-product.js'

function agentV3File(ctx: Context): string {
  const home = resolveChannelPackHome(ctx)
  if (home === undefined) throw new Error('无法定位 TRAE 配置目录')
  // 独立于 state.json 保存，避免多 profile 整份写回状态时覆盖此开关。
  return join(home, 'channel-pack', 'trae-agent-v3.json')
}

export function readTraeAgentV3Preference(ctx: Context): { on: boolean; overriddenByEnv: boolean } {
  const env = process.env.DSH_TRAE_AGENT_V3
  if (env !== undefined) return { on: isTruthyFlag(env), overriddenByEnv: true }
  try {
    const value = JSON.parse(readFileSync(agentV3File(ctx), 'utf8'))
    return { on: value?.on === true, overriddenByEnv: false }
  } catch {
    return { on: false, overriddenByEnv: false }
  }
}

export function writeTraeAgentV3Preference(ctx: Context, on: boolean): void {
  const file = agentV3File(ctx)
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
