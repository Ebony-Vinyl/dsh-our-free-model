/**
 * MiniMax Code, read from Magpie's internal/agent/minimax.go and
 * internal/appdir/minimax.go (revision 3bf298e7, MIT).
 *
 * The mcode CLI and the desktop app share config.yaml in $MINIMAX_DATA_DIR,
 * $MAVIS_DATA_DIR, the folder the desktop app moved it to, or ~/.minimax.
 * Magpie writes custom_provider.magpie — name, kind "custom", enabled, api
 * "anthropic-messages", options.apiKey/baseURL/authMode/headers, its models
 * with limits and thinking levels — and starts sessions on
 * "custom_provider:magpie/<flat id>" through defaultModel/defaultModelVariant.
 *
 * This port keeps the path and detection usable but refuses the write: the
 * file is YAML, MiniMax Code rewrites it itself with comments kept, and the
 * shared config editors (packages/local-hub/agents/formats.mjs) are bounded
 * JSON/JSONC/TOML editors that never guess YAML. A serializer would drop the
 * user's comments and formatting, which the adapter contract forbids, so no
 * safe connect exists here.
 */
import fs from 'node:fs'
import path from 'node:path'

function isFile(target) {
  try { return fs.statSync(target).isFile() } catch { return false }
}

function absolute(value, home) {
  return path.isAbsolute(value) ? path.normalize(value) : path.resolve(home, value)
}

const LEFTOVER = new Set(['logs', 'log', 'debug', 'diagnostics', 'cache'])

function agentDir(dir) {
  let entries
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false
    try { return fs.statSync(dir).isDirectory() } catch { return false }
  }
  if (entries.length === 0) return true
  return entries.some(entry => entry.name !== 'skills' && entry.name !== '.DS_Store' && !(entry.isDirectory() && LEFTOVER.has(entry.name.toLowerCase())))
}

function taken(target) {
  let current = path.resolve(target)
  for (;;) {
    try { return !fs.statSync(current).isDirectory() } catch {}
    const parent = path.dirname(current)
    if (parent === current) return false
    current = parent
  }
}

function onPath(ctx, name) {
  const dirs = String(ctx.env?.PATH ?? '').split(path.delimiter).filter(Boolean)
  const extensions = ctx.platform === 'win32'
    ? String(ctx.env?.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
    : ['']
  for (const dir of dirs) {
    for (const extension of extensions) {
      try { if (fs.statSync(path.join(dir, name + extension)).isFile()) return true } catch {}
    }
  }
  return false
}

// The desktop app's Settings can move the data folder; it keeps the parent
// as config.localRuntimeDataParentDir in its electron-store file (China
// build first, as appdir.MiniMaxDirIn does).
const DESKTOP_STORES = [['MiniMax', 'minimax-agent-cn-config.json'], ['MiniMax Agent', 'minimax-agent-config.json']]

function desktopParent(ctx) {
  let base = ''
  if (ctx.platform === 'darwin') base = path.join(ctx.home, 'Library', 'Application Support')
  else if (ctx.platform === 'win32') base = String(ctx.env?.APPDATA ?? '') || path.join(ctx.home, 'AppData', 'Roaming')
  if (base === '') return ''
  for (const [app, file] of DESKTOP_STORES) {
    try {
      const store = JSON.parse(fs.readFileSync(path.join(base, app, file), 'utf8'))
      const parent = typeof store?.config?.localRuntimeDataParentDir === 'string' ? store.config.localRuntimeDataParentDir.trim() : ''
      if (parent !== '' && path.isAbsolute(parent)) return path.normalize(parent)
    } catch {}
  }
  return ''
}

export function miniMaxDir(ctx) {
  for (const name of ['MINIMAX_DATA_DIR', 'MAVIS_DATA_DIR']) {
    const value = String(ctx.env?.[name] ?? '').trim()
    if (value !== '') return absolute(value, ctx.home)
  }
  const parent = desktopParent(ctx)
  if (parent !== '') return path.join(parent, '.minimax')
  return path.join(ctx.home, '.minimax')
}

export function miniMaxPath(ctx) {
  return path.join(miniMaxDir(ctx), 'config.yaml')
}

export const minimax = {
  id: 'minimax',
  name: 'MiniMax Code',
  format: 'yaml',
  path: miniMaxPath,
  detect(ctx) {
    if (taken(miniMaxDir(ctx))) return false
    if (isFile(miniMaxPath(ctx))) return true
    if (agentDir(miniMaxDir(ctx))) return true
    return onPath(ctx, 'mcode')
  },
  apply() {
    const error = new Error('MiniMax Code: internal/agent/minimax.go writes config.yaml (custom_provider.magpie, defaultModel) with edit.SetYAML; this runtime has no comment-preserving YAML editor')
    error.code = 'ADAPTER_UNSUPPORTED'
    throw error
  },
}

export default minimax
