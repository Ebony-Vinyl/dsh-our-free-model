/** OFM's existing v1/v2 normalization moved here as the sole shared authority.
 * Source: this repository's src/plugins.js; behavior retained for signed packages. */
import { compareVersions, parseVersion } from './legacy-semver.mjs'

/** The plugin API this host implements. Manifests may ask for a compatible range. */
export const PLUGIN_API_VERSION = '2.0.0'

export const PLUGIN_KINDS = new Set(['channel', 'enhancement', 'page', 'bundle'])

/** Icons a page contribution may name. The console maps each to a lucide icon. */
export const PAGE_ICONS = new Set([
  'puzzle', 'sparkles', 'chart', 'tool', 'image', 'globe',
  'terminal', 'book', 'palette', 'activity', 'boxes', 'route',
])

/** Capabilities a plugin may require. They are host features, not other plugins. */
export const PLUGIN_CAPABILITIES = new Set([
  'ui', 'channels', 'enhancements', 'providers', 'clients', 'formats',
  'network', 'storage', 'secrets', 'http',
])

const MANIFEST_ID_RE = /^[a-z][a-z0-9-]{1,47}$/
const PAGE_ID_RE = /^[a-z][a-z0-9-]{1,31}$/
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[\w.]+)?$/
const NETWORK_ORIGIN_RE = /^https?:\/\//
const COVER_NAME_RE = /^[\w.-]+\.(?:png|jpe?g|webp|svg)$/i

const FILE_EXTENSIONS = new Set([
  '.mjs', '.js', '.css', '.html', '.svg', '.png', '.jpg', '.jpeg',
  '.webp', '.gif', '.woff2', '.json', '.txt',
])
const MAX_FILES = 64
const MAX_PAGE_FILES = 32
const MAX_FILE_PATH = 200
const MAX_PAGES = 8

/**
 * A relative package path: no absolute root, no drive letter, no backslash, no
 * `..` segment, no empty segment, and a short allowlisted extension. This is
 * the only path grammar the installer will copy or serve.
 */
export function safePluginPath(value) {
  if (typeof value !== 'string') return null
  const text = value.trim()
  if (text === '' || text.length > MAX_FILE_PATH || text.startsWith('/') || text.includes('\\')) return null
  if (text.includes('\0') || text.split('/').some(part => part === '' || part === '.' || part === '..')) return null
  if (!/^[A-Za-z0-9._@+-]+(?:\/[A-Za-z0-9._@+-]+)*$/.test(text)) return null
  const dot = text.lastIndexOf('.')
  if (dot <= 0 || !FILE_EXTENSIONS.has(text.slice(dot).toLowerCase())) return null
  return text
}

function safeUrl(value) {
  if (typeof value !== 'string' || value === '') return ''
  try {
    const parsed = new URL(value)
    return parsed.protocol === 'https:' ? parsed.href : ''
  } catch { return '' }
}

function normalizePermissions(raw) {
  const permissions = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const network = (Array.isArray(permissions.network) ? permissions.network : [])
    .map(origin => String(origin ?? '').trim().replace(/\/+$/, ''))
    .filter(origin => NETWORK_ORIGIN_RE.test(origin) && origin.length <= 128)
    .slice(0, 8)
  const secrets = (Array.isArray(permissions.secrets) ? permissions.secrets : [])
    .map(key => String(key ?? '').trim())
    .filter(key => /^[\w-]{1,64}$/.test(key))
    .slice(0, 8)
  return { network, secrets, storage: permissions.storage === true }
}

function normalizeHooks(raw) {
  const allowed = new Set(['onRequest', 'onModels', 'onUsage'])
  const hooks = (Array.isArray(raw) ? raw : []).filter(hook => allowed.has(hook))
  return hooks.length > 0 ? hooks : ['onRequest']
}

function normalizeConfig(raw) {
  const rows = Array.isArray(raw) ? raw : []
  const out = []
  for (const row of rows.slice(0, 12)) {
    if (row === null || typeof row !== 'object' || Array.isArray(row)) continue
    const key = typeof row.key === 'string' && /^[\w-]{1,64}$/.test(row.key) ? row.key : ''
    if (key === '' || ['__proto__', 'prototype', 'constructor'].includes(key)) continue
    const type = ['text', 'password', 'toggle', 'number', 'select'].includes(row.type) ? row.type : 'text'
    out.push({
      key,
      type,
      label: typeof row.label === 'string' ? row.label.slice(0, 80) : key,
      description: typeof row.description === 'string' ? row.description.slice(0, 200) : '',
      default: row.default,
      ...(type === 'select' && Array.isArray(row.options) ? { options: row.options.slice(0, 16).map(String) } : {}),
    })
  }
  return out
}

function normalizeFiles(raw) {
  const rows = Array.isArray(raw) ? raw : []
  const out = []
  const seen = new Set()
  for (const row of rows.slice(0, MAX_FILES)) {
    const file = safePluginPath(row)
    if (file === null || seen.has(file)) continue
    seen.add(file)
    out.push(file)
  }
  return out
}

function normalizePages(raw, { files }) {
  const rows = Array.isArray(raw) ? raw : []
  const pages = []
  const seen = new Set()
  for (const row of rows.slice(0, MAX_PAGES)) {
    if (row === null || typeof row !== 'object' || Array.isArray(row)) continue
    const id = typeof row.id === 'string' && PAGE_ID_RE.test(row.id) ? row.id : ''
    if (id === '' || seen.has(id)) continue
    const entry = safePluginPath(row.entry)
    if (entry === null || !entry.toLowerCase().endsWith('.html')) throw new Error(`page "${id}" must name a relative .html entry`)
    if (files.length > 0 && !files.includes(entry)) throw new Error(`page "${id}" entry "${entry}" is not in the manifest files list`)
    const order = Number.isInteger(row.order) ? Math.max(-1000, Math.min(1000, row.order)) : 100
    const icon = typeof row.icon === 'string' && PAGE_ICONS.has(row.icon) ? row.icon : 'puzzle'
    const group = typeof row.group === 'string' && row.group.trim() !== '' ? row.group.trim().slice(0, 40) : '插件'
    pages.push({
      id,
      title: typeof row.title === 'string' && row.title.trim() !== '' ? row.title.trim().slice(0, 60) : id,
      description: typeof row.description === 'string' ? row.description.slice(0, 200) : '',
      entry,
      slot: 'sidebar',
      group,
      order,
      icon,
    })
    seen.add(id)
  }
  return pages
}

function normalizeStringList(raw, { pattern, max }) {
  const rows = Array.isArray(raw) ? raw : []
  const seen = new Set()
  const out = []
  for (const row of rows) {
    const value = typeof row === 'string' ? row.trim() : ''
    if (value === '' || value.length > 64 || !pattern.test(value) || seen.has(value)) continue
    seen.add(value)
    out.push(value)
    if (out.length >= max) break
  }
  return out
}

function normalizeApiVersion(raw) {
  if (raw === undefined || raw === null || raw === '') return ''
  if (typeof raw !== 'string' || raw.length > 32) throw new Error('manifest apiVersion must be a short string')
  const value = raw.trim()
  if (!/^(?:\^|~)?\d+(?:\.\d+){0,2}(?:\.x)?$|^\*\*$|^\*$|^>=\s*\d+(?:\.\d+){0,2}(?:\s+<\s*\d+(?:\.\d+){0,2})?$/.test(value)) {
    throw new Error(`manifest apiVersion "${value}" is not a supported range`)
  }
  return value
}

/**
 * Does `range` accept `host`? Only the compact forms authors actually write:
 * `^2`, `^2.0.0`, `~2.1`, `2.x`, `2`, `>=2 <3`, `*`.
 */
export function satisfiesApiVersion(range, host = PLUGIN_API_VERSION) {
  if (typeof range !== 'string' || range.trim() === '' || range.trim() === '*') return true
  const hostVersion = parseVersion(host)
  if (hostVersion === null) return false
  const value = range.trim()
  const major = hostVersion.major
  if (value === '**') return true
  const caret = /^\^(\d+)(?:\.(\d+))?(?:\.(\d+))?$/.exec(value)
  if (caret !== null) {
    const atMajor = Number(caret[1])
    if (atMajor !== major) return false
    if (caret[2] === undefined) return true
    const atMinor = Number(caret[2])
    if (hostVersion.minor !== atMinor) return hostVersion.minor > atMinor
    if (caret[3] === undefined) return true
    return compareVersions(host, `${atMajor}.${atMinor}.${Number(caret[3])}`) >= 0
  }
  const tilde = /^~(\d+)(?:\.(\d+))?(?:\.(\d+))?$/.exec(value)
  if (tilde !== null) {
    if (Number(tilde[1]) !== major) return false
    if (tilde[2] === undefined) return true
    if (Number(tilde[2]) !== hostVersion.minor) return false
    if (tilde[3] === undefined) return true
    return compareVersions(host, `${tilde[1]}.${tilde[2]}.${Number(tilde[3])}`) >= 0
  }
  const xRange = /^(\d+)(?:\.(\d+))?\.x$/.exec(value)
  if (xRange !== null) {
    if (Number(xRange[1]) !== major) return false
    return xRange[2] === undefined || Number(xRange[2]) === hostVersion.minor
  }
  const exact = /^(\d+)\.(\d+)(?:\.(\d+))?$/.exec(value)
  if (exact !== null) return hostVersion.major === Number(exact[1]) && hostVersion.minor === Number(exact[2]) && (exact[3] === undefined || hostVersion.patch === Number(exact[3]))
  const bare = /^(\d+)$/.exec(value)
  if (bare !== null) return Number(bare[1]) === major
  const bounded = /^>=\s*(\d+(?:\.\d+){0,2})(?:\s+<\s*(\d+(?:\.\d+){0,2}))?$/.exec(value)
  if (bounded !== null) {
    if (compareVersions(host, bounded[1]) < 0) return false
    return bounded[2] === undefined || compareVersions(host, bounded[2]) < 0
  }
  return false
}

/** One manifest, v1 or v2, normalized. Throws with a human-readable reason. */
export function parseLegacyManifest(raw, { source = 'registry' } = {}) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('manifest must be a JSON object')
  if (raw.schemaVersion !== undefined && raw.schemaVersion !== 1 && raw.schemaVersion !== 2) {
    throw new Error('manifest schemaVersion must be 1 or 2')
  }
  const schemaVersion = raw.schemaVersion === 2 ? 2 : 1
  const id = typeof raw.id === 'string' ? raw.id.trim() : ''
  if (!MANIFEST_ID_RE.test(id)) throw new Error(`manifest id "${id}" must match /^[a-z][a-z0-9-]{1,47}$/`)
  const version = typeof raw.version === 'string' ? raw.version.trim() : ''
  if (!SEMVER_RE.test(version)) throw new Error(`manifest version "${version}" is not semver`)

  const contributes = raw.contributes !== null && typeof raw.contributes === 'object' && !Array.isArray(raw.contributes)
    ? raw.contributes : {}
  const rawChannels = contributes.channels !== undefined ? contributes.channels : (Array.isArray(raw.models) ? [{ models: raw.models }] : [])
  const channelRows = Array.isArray(rawChannels) ? rawChannels : []
  const channelModels = channelRows.flatMap(row => Array.isArray(row?.models) ? row.models : []).slice(0, 256)
  const enhancementHooks = contributes.enhancements !== undefined
    ? normalizeHooks(contributes.enhancements?.hooks)
    : normalizeHooks(raw.hooks)
  const files = normalizeFiles(raw.files)
  const pages = normalizePages(contributes.pages !== undefined ? contributes.pages : raw.pages, { files })

  const kind = (() => {
    if (PLUGIN_KINDS.has(raw.kind)) return raw.kind
    if (raw.type === 'channel' || raw.type === 'enhancement') return raw.type
    if (raw.type === 'page') return 'page'
    const hasChannels = channelRows.length > 0 || channelModels.length > 0
    const hasEnhancements = contributes.enhancements !== undefined
      || (Array.isArray(raw.hooks) && raw.hooks.length > 0)
    const hasPages = pages.length > 0
    if (hasChannels && (hasEnhancements || hasPages)) return 'bundle'
    if (hasChannels) return 'channel'
    if (hasEnhancements) return 'enhancement'
    if (hasPages) return 'page'
    return 'bundle'
  })()
  const hasChannels = channelRows.length > 0 || channelModels.length > 0 || kind === 'channel'
  const hasEnhancements = contributes.enhancements !== undefined || (schemaVersion === 1 && raw.type === 'enhancement') || kind === 'enhancement'
  const kinds = []
  if (hasChannels) kinds.push('channel')
  if (hasEnhancements) kinds.push('enhancement')
  if (pages.length > 0) kinds.push('page')
  if (kinds.length === 0) kinds.push(kind === 'page' ? 'page' : 'bundle')

  // A page-only package has no code entry; a channel/enhancement package must
  // name one. `main` stays optional in the manifest when the registry supplies
  // its own file list, but a code contribution without `main` can never load.
  // A registry entry inlines the manifest and uses `main` for the signed file
  // object (`{path, url, size, sha256}`); a package's own `ofm-plugin.json`
  // uses a string. Accept both without making the registry carry a second name.
  const rawMain = typeof raw.main === 'string'
    ? raw.main.trim()
    : (raw.main !== null && typeof raw.main === 'object' && !Array.isArray(raw.main)
      ? String(raw.main.path ?? '').trim()
      : '')
  if (rawMain !== '' && (safePluginPath(rawMain) === null || !rawMain.toLowerCase().endsWith('.mjs'))) {
    throw new Error('manifest main must be a relative .mjs file name')
  }
  const needsMain = hasChannels || hasEnhancements
  const main = rawMain !== '' ? rawMain : (needsMain ? 'main.mjs' : '')
  if (main !== '' && files.length > 0 && !files.includes(main)) throw new Error(`manifest main "${main}" is not in the files list`)

  const apiVersion = schemaVersion === 2 ? normalizeApiVersion(raw.apiVersion) : ''
  const apiCompatible = apiVersion === '' || satisfiesApiVersion(apiVersion)

  const name = typeof raw.name === 'string' && raw.name.trim() !== '' ? raw.name.trim().slice(0, 64) : id
  const cover = typeof raw.cover === 'string' && COVER_NAME_RE.test(raw.cover) && !raw.cover.includes('..') ? raw.cover : undefined
  const permissions = normalizePermissions(raw.permissions)
  const minHost = typeof raw.minHost === 'string' && SEMVER_RE.test(raw.minHost.trim()) ? raw.minHost.trim() : '0.0.0'
  // Keep unknown capabilities on purpose: a manifest that requires something
  // this host does not provide must mount as `pending`, not silently pretend
  // the requirement was satisfied.
  const requires = normalizeStringList(raw.requires, { pattern: /^[a-z][a-z0-9-]{0,31}$/, max: 16 })
  const provides = normalizeStringList(raw.provides, { pattern: /^[a-z][a-z0-9-]{0,31}(?::[a-z0-9][a-z0-9-]{0,31})?$/, max: 16 })

  return {
    schemaVersion,
    id,
    version,
    kind,
    kinds,
    // Legacy consumers read `type`; keep it faithful to their two-value world.
    type: hasChannels ? 'channel' : hasEnhancements ? 'enhancement' : 'page',
    name,
    description: typeof raw.description === 'string' ? raw.description.slice(0, 400) : '',
    author: typeof raw.author === 'string' ? raw.author.slice(0, 80) : '',
    license: typeof raw.license === 'string' ? raw.license.slice(0, 40) : '',
    homepage: safeUrl(raw.homepage),
    repository: safeUrl(raw.repository),
    icon: typeof raw.icon === 'string' ? raw.icon.slice(0, 200) : '',
    minHost,
    apiVersion,
    apiCompatible,
    main,
    permissions,
    requires,
    provides,
    replaces: typeof raw.replaces === 'string' ? raw.replaces : undefined,
    ...(cover !== undefined ? { cover } : {}),
    ...(hasEnhancements ? { hooks: enhancementHooks } : {}),
    ...(hasChannels && channelModels.length > 0 ? { models: channelModels } : {}),
    files,
    pages,
    config: normalizeConfig(raw.config),
    // Built-ins set this; a registry manifest cannot make itself uninstallable.
    essential: source === 'builtin' && raw.essential === true,
    ...(source === 'builtin' ? { builtin: true } : {}),
  }
}

