/**
 * AionUi (an Electron app that runs Claude Code, Codex, Gemini CLI and its own
 * chat), ported from Magpie's internal/agent/aionui.go (revision 3bf298e7,
 * MIT).
 *
 * AionUi keeps its providers in its own SQLite database
 * (aionui/aionui-backend.db under its Electron userData), their keys
 * encrypted, and takes a new one only through its deeplink, which opens its
 * add-model form filled in for the user to confirm:
 *
 *   aionui://add-provider?api_key=…&base_url=…&name=…&platform=…
 *
 * Magpie's row is that link, the gateway as one OpenAI-compatible ("custom")
 * provider named magpie at <gateway>/v1, keyed so its requests are counted as
 * AionUi's. Go reads the providers table only to say whether the gateway is
 * there (instr(base_url, gw)); it never writes the database.
 *
 * A file adapter has nothing to write here — app-owned SQLite with encrypted
 * keys, added only through a deeplink the user confirms — and the runtime has
 * no SQLite layer nor a way to undo a database write at disconnect. apply()
 * refuses with ADAPTER_UNSUPPORTED; detection (AionUi's userData with its
 * aionui folder) and the link builder are still ported.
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

/** aionuiDir is AionUi's Electron userData (…/AionUi); its database is
 * aionui/aionui-backend.db in it. */
export function aionuiDir(ctx) {
  const config = userConfigDir(ctx)
  return config === '' ? '' : path.join(config, 'AionUi')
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
 * aionuiLink is the link that opens AionUi's add-model form with the gateway
 * as an OpenAI-compatible provider named magpie, keyed so its requests are
 * counted as AionUi's. Its base URL ends in /v1, as AionUi's own OpenAI preset
 * does; the query keys are in the order Go's url.Values.Encode sorts them.
 */
export function aionuiLink(ctx) {
  const { base, key } = gatewayOf(ctx)
  const params = new URLSearchParams()
  params.set('api_key', key)
  params.set('base_url', `${base}/v1`)
  params.set('name', 'magpie')
  params.set('platform', 'custom')
  return `aionui://add-provider?${params.toString()}`
}

export const aionui = {
  id: 'aionui',
  name: 'AionUi',
  path(ctx) {
    return aionuiDir(ctx)
  },
  detect(ctx) {
    try {
      const dir = aionuiDir(ctx)
      return dir !== '' && isDir(path.join(dir, 'aionui'))
    } catch {
      return false
    }
  },
  apply() {
    throw Object.assign(new Error(
      'AionUi keeps its providers in its own SQLite database (aionui/aionui-backend.db) with encrypted keys, ' +
      'and a new one is taken only through an aionui://add-provider link the user confirms — aionui.go; ' +
      'nothing is written here',
    ), { code: 'ADAPTER_UNSUPPORTED' })
  },
}

export default aionui
