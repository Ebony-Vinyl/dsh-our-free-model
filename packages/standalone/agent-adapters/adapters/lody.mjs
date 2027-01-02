/**
 * Lody (a desktop app that runs several coding agents), ported from Magpie's
 * internal/agent/lody.go (revision 3bf298e7, MIT).
 *
 * Lody has no config file: a provider is added only through its local-machine
 * import link, which opens a confirmation dialog in Lody:
 *
 *   lody://provider/import?v=1&data=<base64url of the provider's JSON>
 *
 * LodyLink accepts only a loopback HTTP address (127.0.0.1, localhost, [::1]),
 * no user info, query or fragment, port 80 omitted; it never carries a LAN key
 * or a vendor credential, and offers one endpoint per runtime (anthropic-
 * messages for claude-code, openai-responses for codex, openai-chat for pi,
 * dsh, kimi-code, grok and bub). Go says outright that there is no public
 * status API, and never infers import success from a click, generated runtime
 * files or Lody's private document store.
 *
 * A file adapter has nothing to write here, and a deeplink cannot be applied
 * or taken back out by the runtime, so apply() refuses with
 * ADAPTER_UNSUPPORTED; detection (the marks in ~/.lody / ~/.lody-oss, its
 * userData folders, and on a Mac its app bundle) and the link builder are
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

// lodyNames are the names Lody's builds go by: its app bundle on a Mac and its
// data folder under the OS's config folder.
const lodyNames = ['Lody', 'Lody OSS', 'Lody Nightly']
// lodyMarks are entries Lody makes in its home folder once it has run: a
// folder of that name another tool made, with none of them in it, isn't Lody.
const lodyMarks = ['workspace-catalog.json', 'loro-repo', 'agent-binaries', 'code-collab-v2']

export function lodyHomes(ctx) {
  return [path.join(ctx.home, '.lody'), path.join(ctx.home, '.lody-oss')]
}

export function lodyDirs(ctx) {
  const config = userConfigDir(ctx)
  if (config === '') return []
  return lodyNames.map(name => path.join(config, name))
}

// plistIDRe is desktopapp.go's CFBundleIdentifier read: a plist that isn't XML
// (no id) says nothing either way, and another vendor's Lody.app isn't Lody's.
const PLIST_ID = /<key>CFBundleIdentifier<\/key>\s*<string>([^<]+)<\/string>/

export function lodyBundle(ctx) {
  for (const dir of ['/Applications', path.join(ctx.home, 'Applications')]) {
    for (const name of lodyNames) {
      let text
      try { text = fs.readFileSync(path.join(dir, `${name}.app`, 'Contents', 'Info.plist'), 'utf8') } catch { continue }
      const id = PLIST_ID.exec(text)
      if (id === null || id[1].trim().startsWith('ai.lody.')) return true
    }
  }
  return false
}

function gatewayKeyOf(ctx) {
  const key = ctx.gateway?.key
  if (typeof key !== 'string' || key === '' || /[\0\r\n]/.test(key)) fail('ADAPTER_GATEWAY_UNAVAILABLE')
  return key
}

// lodyBase is Go's LodyLink address rule: loopback HTTP only, no user info,
// query or fragment, path empty or "/", a trailing colon refused, and port 80
// left out. "" for an address Lody won't take.
function lodyBase(base) {
  if (typeof base !== 'string' || base === '' || /[\0\r\n]/.test(base)) return ''
  // Go's u.RawQuery and u.ForceQuery: any '?' at all, even a bare one
  if (base.includes('?') || base.includes('#')) return ''
  const scheme = base.indexOf('://')
  if (scheme < 0) return ''
  let url
  try { url = new URL(base) } catch { return '' }
  if (url.protocol !== 'http:') return ''
  if (url.pathname !== '' && url.pathname !== '/') return ''
  const rest = base.slice(scheme + 3)
  const cut = rest.search(/[\/?#]/)
  const authority = cut < 0 ? rest : rest.slice(0, cut)
  if (authority.includes('@')) return ''
  if (authority.endsWith(':')) return ''
  const hostname = url.hostname
  if (!['127.0.0.1', 'localhost', '::1', '[::1]'].includes(hostname)) return ''
  let host = hostname === '::1' ? '[::1]' : hostname
  if (url.port !== '') {
    const port = Number(url.port)
    if (!Number.isInteger(port) || port < 1 || port > 65535) return ''
    if (port !== 80) host += `:${port}`
  }
  return `http://${host}`
}

/**
 * lodyLink offers all supported runtimes the gateway at ctx.gateway.baseUrl.
 * "" when Lody won't take the address (not loopback HTTP), as Go's LodyLink
 * returns.
 */
export function lodyLink(ctx) {
  const base = lodyBase(ctx.gateway?.baseUrl)
  if (base === '') return ''
  const v1 = `${base}/v1`
  const models = `${v1}/models`
  const payload = {
    kind: 'custom',
    id: 'magpie',
    name: 'Magpie',
    auth: { method: 'apiKey', apiKey: gatewayKeyOf(ctx) },
    endpoints: [
      { protocol: 'anthropic-messages', baseUrl: base, targets: ['claude-code'], modelsUrl: models },
      { protocol: 'openai-responses', baseUrl: v1, targets: ['codex'], modelsUrl: models },
      { protocol: 'openai-chat', baseUrl: v1, targets: ['pi', 'dsh', 'kimi-code', 'grok', 'bub'], modelsUrl: models },
    ],
  }
  return `lody://provider/import?v=1&data=${Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')}`
}

export const lody = {
  id: 'lody',
  name: 'Lody',
  path() { return '' },
  detect(ctx) {
    try {
      for (const dir of lodyHomes(ctx)) {
        for (const mark of lodyMarks) {
          try { fs.statSync(path.join(dir, mark)); return true } catch {}
        }
      }
      if (lodyDirs(ctx).some(isDir)) return true
      return ctx.platform === 'darwin' && lodyBundle(ctx)
    } catch {
      return false
    }
  },
  apply() {
    throw Object.assign(new Error(
      'Lody has no config file: a provider is added only through a lody://provider/import link the user ' +
      'confirms, and there is no public status API — lody.go; nothing is written here',
    ), { code: 'ADAPTER_UNSUPPORTED' })
  },
}

export default lody
