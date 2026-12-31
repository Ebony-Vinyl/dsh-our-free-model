import type { Context } from '@deepseek-ai/cordis'
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { resolveChannelPackHome } from './channel-pack-store.js'
import { isTruthyFlag } from './trae-product.js'

export type TraeAgentTransport = 'v3' | 'v5' | 'incremental'

const TRANSPORT_PREFERENCE: Record<TraeAgentTransport, { env: string, file: string }> = {
  v3: { env: 'DSH_TRAE_AGENT_V3', file: 'trae-agent-v3.json' },
  v5: { env: 'DSH_TRAE_AGENT_V5', file: 'trae-agent-v5.json' },
  incremental: { env: 'DSH_TRAE_AGENT_INCREMENTAL', file: 'trae-agent-incremental.json' },
}

function agentPreferenceFile(ctx: Context, transport: TraeAgentTransport): string {
  const home = resolveChannelPackHome(ctx)
  if (home === undefined) throw new Error('无法定位 TRAE 配置目录')
  // 独立于 state.json 保存，避免多 profile 整份写回状态时覆盖此开关。
  return join(home, 'channel-pack', TRANSPORT_PREFERENCE[transport].file)
}

function readAgentPreference(ctx: Context, transport: TraeAgentTransport, fallback = false): { on: boolean; overriddenByEnv: boolean } {
  const env = process.env[TRANSPORT_PREFERENCE[transport].env]
  if (env !== undefined) return { on: isTruthyFlag(env), overriddenByEnv: true }
  try {
    const value = JSON.parse(readFileSync(agentPreferenceFile(ctx, transport), 'utf8'))
    return { on: value?.on === true, overriddenByEnv: false }
  } catch (error) {
    return { on: fallback && (error as NodeJS.ErrnoException).code === 'ENOENT', overriddenByEnv: false }
  }
}

function writeAgentPreference(ctx: Context, transport: TraeAgentTransport, on: boolean): void {
  const file = agentPreferenceFile(ctx, transport)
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

export function readTraeAgentV3Preference(ctx: Context): { on: boolean; overriddenByEnv: boolean } {
  return readAgentPreference(ctx, 'v3')
}

export function writeTraeAgentV3Preference(ctx: Context, on: boolean): void {
  writeAgentPreference(ctx, 'v3', on)
}

export function readTraeAgentV5Preference(ctx: Context): { on: boolean; overriddenByEnv: boolean } {
  return readAgentPreference(ctx, 'v5')
}

export function writeTraeAgentV5Preference(ctx: Context, on: boolean): void {
  writeAgentPreference(ctx, 'v5', on)
}

export function readTraeAgentIncrementalPreference(ctx: Context): { on: boolean; overriddenByEnv: boolean } {
  return readAgentPreference(ctx, 'incremental')
}

export function writeTraeAgentIncrementalPreference(ctx: Context, on: boolean): void {
  writeAgentPreference(ctx, 'incremental', on)
}

// An absent preference keeps automatic refusal recovery, but never opts into v3 first.
export function allowsTraeAgentV3Fallback(ctx: Context): boolean {
  return readAgentPreference(ctx, 'v3', true).on
}
