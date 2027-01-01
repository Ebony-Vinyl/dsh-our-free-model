/**
 * Cherry Studio (CherryHQ's Electron chat client), ported from Magpie's
 * internal/agent/cherrystudio.go (revision 3bf298e7, MIT).
 *
 * Cherry Studio keeps its providers in its own SQLite database
 * (Data/cherrystudio.sqlite under its userData; 1.x kept them in Chromium's
 * Local Storage), so there is nothing for magpie to write. It takes a new one
 * through its providers link, which opens Settings → Model Provider with a
 * dialog for the user to confirm:
 *
 *   cherrystudio://providers/api-keys?v=1&data=<base64 of {id, baseUrl, apiKey, name, type}>
 *
 * Magpie's row is that link, the gateway as one OpenAI-compatible provider
 * named magpie; the base URL ends in /v1, and the data is standard base64,
 * query-escaped (Cherry Studio's URLSearchParams undoes it). Go reads
 * user_provider.endpoint_configs only to say whether the gateway is there; it
 * never writes the database.
 *
 * A file adapter has nothing to write here, and the runtime has no SQLite
 * layer nor a way to undo a database write at disconnect, so apply() refuses
 * with ADAPTER_UNSUPPORTED. Detection (a userData Cherry Studio has run in,
 * including the folders its boot-config moved it to) and the link builder are
 * still ported.
 */
import fs from 'node:fs'
import path from 'node:path'

const fail = code => { throw Object.assign(new Error(code), { code }) }
const isDir = dir => { try { return fs.statSync(dir).isDirectory() } catch { return false } }

function absoluteEnv(ctx, name) {
  const value = ctx.env?.[name]
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  return trimmed !== '' && path.isAbsolute(trimmed) ? path.resolve(trimmed) : ''
}

function userConfigDir(ctx) {
  if (ctx.platform === 'win32') {
    const roaming = absoluteEnv(ctx, 'APPDATA')
    return roaming !== '' ? roaming : path.join(ctx.home, 'AppData', 'Roaming')
  }
  if (ctx.platform === 'darwin') return path.join(ctx.home, 'Library', 'Application Support')
  const xdg = absoluteEnv(ctx, 'XDG_CONFIG_HOME')
  return xdg !== '' ? xdg : path.join(ctx.home, '.config')
}

/** cherryUserData is Cherry Studio's Electron userData by default: its package
 * name, CherryStudio. */
export function cherryUserData(ctx) {
  const config = userConfigDir(ctx)
  return config === '' ? '' : path.join(config, 'CherryStudio')
}

/**
 * cherryDirs is every userData Cherry Studio may use here: the default and
 * each one the user moved it to, which it keeps in
 * ~/.cherrystudio/boot-config.json under app.user_data_path (one per
 * executable). ok is false when that file is there but can't be read.
 */
export function cherryDirs(ctx) {
  const dirs = []
  const fallback = cherryUserData(ctx)
  if (fallback !== '') dirs.push(fallback)
  const boot = path.join(ctx.home, '.cherrystudio', 'boot-config.json')
  let text
  try {
    text = fs.readFileSync(boot, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return { dirs, ok: true }
    return { dirs, ok: false }
  }
  let config
  try { config = JSON.parse(text) } catch { return { dirs, ok: false } }
  const moved = config?.['app.user_data_path']
  if (moved && typeof moved === 'object' && !Array.isArray(moved)) {
    for (const value of Object.values(moved)) {
      if (typeof value === 'string' && path.isAbsolute(value)) dirs.push(path.normalize(value))
    }
  }
  return { dirs, ok: true }
}

/** cherryRan says Cherry Studio has run with userData dir: 2.x's Data folder,
 * or Chromium's Local Storage, where 1.x kept its providers. */
export function cherryRan(dir) {
  return isDir(path.join(dir, 'Data')) || isDir(path.join(dir, 'Local Storage'))
}

function gatewayOf(ctx) {
  const baseUrl = ctx.gateway?.baseUrl
  if (typeof baseUrl !== 'string' || /[\0\r\n]/.test(baseUrl)) fail('ADAPTER_GATEWAY_UNAVAILABLE')
  const base = baseUrl.replace(/\/+$/, '')
  if (base === '') fail('ADAPTER_GATEWAY_UNAVAILABLE')
  const key = ctx.gateway?.key
  if (typeof key !== 'string' || key === '' || /[\0\r\n]/.test(key)) fail('ADAPTER_GATEWAY_UNAVAILABLE')
  return { base, key }
}

/**
 * cherryStudioLink is the link that opens Cherry Studio's add-provider dialog
 * with the gateway as an OpenAI-compatible provider named magpie. Standard
 * base64, then query-escaped: Cherry Studio turns + into _ and / into - before
 * URLSearchParams reads it, so URL-safe base64 would decode wrong.
 */
export function cherryStudioLink(ctx) {
  const { base, key } = gatewayOf(ctx)
  const payload = {
    id: 'magpie',
    baseUrl: `${base}/v1`,
    apiKey: key,
    name: 'magpie',
    type: 'openai',
  }
  const data = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64')
  return `cherrystudio://providers/api-keys?v=1&data=${encodeURIComponent(data)}`
}

export const cherryStudio = {
  id: 'cherrystudio',
  name: 'Cherry Studio',
  path(ctx) {
    return cherryUserData(ctx)
  },
  detect(ctx) {
    try {
      return cherryDirs(ctx).dirs.some(cherryRan)
    } catch {
      return false
    }
  },
  apply() {
    throw Object.assign(new Error(
      'Cherry Studio keeps its providers in its own SQLite database (Data/cherrystudio.sqlite), and a new one ' +
      'is taken only through a cherrystudio://providers/api-keys link the user confirms — cherrystudio.go; ' +
      'nothing is written here',
    ), { code: 'ADAPTER_UNSUPPORTED' })
  },
}

export default cherryStudio
