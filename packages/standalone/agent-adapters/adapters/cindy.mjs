/**
 * Cindy (a desktop app that runs Claude Code, Codex and Pi), ported from
 * Magpie's internal/agent/cindy.go (revision 3bf298e7, MIT).
 *
 * Cindy keeps its providers in its own SQLite databases (cindy-<account>.db
 * once signed in, cindy-local-v1.db before, under Cindy/ or CindyGlobal/ in
 * the user config folder), their keys encrypted, and takes a new one only
 * through its import link, which the user confirms in Cindy:
 *
 *   cindy://provider/import?v=1&data=<base64url of the provider's JSON>
 *
 * Magpie's provider there is one custom provider, Magpie, with an endpoint for
 * each of Cindy's runtimes (anthropic-messages for claude-code,
 * openai-responses for codex, openai-chat for pi) and a key named for Cindy.
 * Go only ever reads Cindy's databases to say whether it already has this
 * gateway (cindyHas: id/name, or the gateway's address in runtimes); it never
 * writes them.
 *
 * There is nothing here a file adapter can write: the providers are app-owned
 * SQLite with encrypted keys, and a new one takes the user's confirmation of
 * a deeplink inside Cindy. The runtime has no SQLite layer and no way to undo
 * a database write at disconnect, so apply() refuses with ADAPTER_UNSUPPORTED.
 * Detection (the folders Cindy made) and the link builder are still ported.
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

/** cindyDirs are where Cindy keeps its data (Cindy, and CindyGlobal for its
 * global build), those there first: there once Cindy was installed and
 * opened. */
export function cindyDirs(ctx) {
  const config = userConfigDir(ctx)
  if (config === '') return []
  const have = []
  const missing = []
  for (const name of ['Cindy', 'CindyGlobal']) {
    const dir = path.join(config, name)
    if (isDir(dir)) have.push(dir)
    else missing.push(dir)
  }
  return [...have, ...missing]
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
 * cindyLink is the link that adds the gateway to Cindy as the provider
 * Magpie, keyed so its requests are counted as Cindy's. The base64 is
 * unpadded URL-safe, as Go's RawURLEncoding writes it.
 */
export function cindyLink(ctx) {
  const { base, key } = gatewayOf(ctx)
  const v1 = `${base}/v1`
  const models = `${v1}/models`
  const payload = {
    kind: 'custom',
    name: 'Magpie',
    id: 'magpie',
    auth: { method: 'apiKey', apiKey: key },
    endpoints: [
      { protocol: 'anthropic-messages', baseUrl: base, targets: ['claude-code'], modelsUrl: models },
      { protocol: 'openai-responses', baseUrl: v1, targets: ['codex'], modelsUrl: models },
      { protocol: 'openai-chat', baseUrl: v1, targets: ['pi'], modelsUrl: models },
    ],
  }
  return `cindy://provider/import?v=1&data=${Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')}`
}

export const cindy = {
  id: 'cindy',
  name: 'Cindy',
  path(ctx) {
    return cindyDirs(ctx)[0] ?? ''
  },
  detect(ctx) {
    try {
      return cindyDirs(ctx).some(isDir)
    } catch {
      return false
    }
  },
  apply() {
    throw Object.assign(new Error(
      'Cindy keeps its providers in its own SQLite databases (cindy-*.db) with encrypted keys, and a new one ' +
      'is taken only through a cindy://provider/import link the user confirms in Cindy — cindy.go; ' +
      'nothing is written here',
    ), { code: 'ADAPTER_UNSUPPORTED' })
  },
}

export default cindy
