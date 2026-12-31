/**
 * miniQ, ported from Magpie's internal/agent/miniq.go (revision 3bf298e7,
 * MIT). settings.json sits in the daemon's data folder: $MINIQ_DATA_DIR, else
 * the folder named by miniq-data-dir.json beside the default, else
 * %LOCALAPPDATA%\miniq or ~/.local/share/miniq. The Go constructor replaces
 * "provider" with the gateway's /v1, miniQ's key and apiProtocol
 * chat_completions, and tells a running daemon over its local WebSocket.
 *
 * This port writes the file only. The settings.update push is not ported
 * (apply is synchronous and the daemon's socket is outside the config layer),
 * so a running daemon keeps the provider it started with until it restarts —
 * the same fallback miniq.go documents for a daemon that can't be told.
 */
import fs from 'node:fs'
import path from 'node:path'
import { editConfig } from '../../../local-hub/agents/formats.mjs'
import { readConfig, snapshotFile, writeConfigText } from '../helpers.mjs'

const fail = code => { throw Object.assign(new Error(code), { code }) }
const v1 = ctx => `${ctx.gateway.baseUrl.replace(/\/+$/, '')}/v1`
const model = ctx => {
  if (typeof ctx.model !== 'string' || ctx.model === '') fail('ADAPTER_MODEL_REQUIRED')
  return ctx.model
}

function isFile(file) {
  try { return fs.statSync(file).isFile() } catch { return false }
}

function agentDir(dir) {
  let entries
  try { entries = fs.readdirSync(dir) } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false
    try { return fs.statSync(dir).isDirectory() } catch { return false }
  }
  return entries.length === 0 || entries.some(name => name !== 'skills' && name !== '.DS_Store')
}

function onPath(bin, env, platform) {
  const names = platform === 'win32'
    ? [bin, ...(env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean).map(ext => bin + ext.toLowerCase())]
    : [bin]
  return (env.PATH ?? '').split(path.delimiter).some(root => {
    if (root === '') return false
    return names.some(name => {
      try { return fs.existsSync(path.join(root, name)) } catch { return false }
    })
  })
}

// miniqDataDir follows miniq-local's data_dir: the variable, the pointer
// beside the default, the default itself (LOCALAPPDATA or ~/.local/share).
export function miniqDataDir(ctx) {
  const env = ctx.env ?? {}
  if (env.MINIQ_DATA_DIR) return env.MINIQ_DATA_DIR
  const fallback = env.LOCALAPPDATA ? path.join(env.LOCALAPPDATA, 'miniq') : path.join(ctx.home, '.local', 'share', 'miniq')
  try {
    const pointer = JSON.parse(fs.readFileSync(path.join(path.dirname(fallback), 'miniq-data-dir.json'), 'utf8'))
    if (pointer && typeof pointer.data_dir === 'string' && pointer.data_dir !== '') return pointer.data_dir
  } catch {}
  return fallback
}

function miniqFile(ctx) {
  return path.join(miniqDataDir(ctx), 'settings.json')
}

export const miniq = {
  id: 'miniq', name: 'miniQ', format: 'json',
  path(ctx) { return miniqFile(ctx) },
  detect(ctx) {
    const dir = miniqDataDir(ctx)
    if (isFile(path.join(dir, 'settings.json'))) return true
    if (agentDir(dir)) return true
    return onPath('miniq', ctx.env ?? {}, ctx.platform)
  },
  apply(ctx) {
    const file = miniqFile(ctx)
    const current = readConfig(file, 'json')
    const before = snapshotFile(file)
    let text = current.text || '{}\n'
    text = editConfig(text, 'json', ['provider'], {
      baseUrl: v1(ctx),
      apiKey: ctx.gateway.key,
      model: model(ctx),
      apiProtocol: 'chat_completions',
    })
    writeConfigText(file, text)
    return [{ file, format: 'json', before }]
  },
}

export default miniq
