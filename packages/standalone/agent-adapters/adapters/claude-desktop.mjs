/**
 * Claude Desktop, ported from Magpie's internal/agent/claudedesktop.go,
 * claudedesktop_gateway.go and claudedesktop_models.go (revision 3bf298e7,
 * MIT), with internal/desktopdir.
 *
 * Desktop speaks to a third-party gateway in its "3p" deployment mode. Go
 * turns that on for every set of Desktop's folders it finds: deploymentMode
 * "3p" in Claude/claude_desktop_config.json and Claude-3p's, magpie's
 * profile in Claude-3p/configLibrary applied by _meta.json, and the user's
 * MCP servers carried into Claude-3p (3p mode reads its own file, so the
 * connectors added signed in with Anthropic were gone). The folders are
 * ~/Library/Application Support on macOS, %APPDATA%\Claude and
 * %LOCALAPPDATA%\Claude(-3p) on Windows — the MSIX package's LocalCache
 * copy too, which a packaged Desktop reads before the real one — and
 * $XDG_CONFIG_HOME on Linux (desktopdir.Sets).
 *
 * The profile is a gateway profile as CC Switch writes one: the gateway's
 * origin and key (this runtime hands one shared ctx.gateway.key, where Go
 * names a key per agent), "bearer", and the policies Go seeds once — no
 * deployment-mode chooser, Cowork on every host, Desktop's importer on,
 * tool search on, 1M preferred — each only where the profile has none, so a
 * value the user set in Desktop's window stays.
 *
 * Not written: the gateway field's https LAN address (a Magpie setting),
 * the per-tier picks and the inferenceModels list they need
 * (gateway.DesktopInferenceModels — this ctx carries no catalog, and
 * Desktop reads its profile at start-up), modelDiscoveryEnabled, the
 * locale carried from Claude/config.json into Claude-3p's, and the
 * isolated Claude-Magpie-3p app (a macOS-only Magpie feature with its own
 * setting). A profile imported from another computer and applied for
 * magpie's gateway is replaced by magpie's own: Go keeps it applied and
 * only fixes its key, which needs the gateway's key registry this runtime
 * does not expose; the imported file itself stays on disk.
 */
import fs from 'node:fs'
import path from 'node:path'
import { editConfig } from '../../../local-hub/agents/formats.mjs'
import { readConfig, restoreFile, snapshotFile, writeConfigText } from '../helpers.mjs'

const fail = code => { throw Object.assign(new Error(code), { code }) }

const PROFILE_ID = '00000000-0000-4000-8000-6d6167706965'
const PROFILE_NAME = 'magpie'
const SEEDS = [
  ['claudeAiImport', { enabled: true, bannerBehavior: 'detect' }],
  ['toolSearchEnabled', true],
  ['modelPrefer1mContext', true],
]

export function desktopSets(ctx) {
  switch (ctx.platform) {
    case 'darwin': {
      const base = path.join(ctx.home, 'Library', 'Application Support')
      const claude = path.join(base, 'Claude')
      return [{ data: claude, mode: claude, threeP: path.join(base, 'Claude-3p'), package: '' }]
    }
    case 'win32': {
      const local = envPath(ctx, 'LOCALAPPDATA', path.join(ctx.home, 'AppData', 'Local'))
      const roaming = envPath(ctx, 'APPDATA', path.join(ctx.home, 'AppData', 'Roaming'))
      const classic = {
        data: path.join(roaming, 'Claude'),
        mode: windowsDir(local, false),
        threeP: windowsDir(local, true),
        package: '',
      }
      const pkg = packageDir(local)
      if (pkg === '') return [classic]
      const packaged = {
        data: path.join(pkg, 'Roaming', 'Claude'),
        mode: path.join(pkg, 'Local', 'Claude'),
        threeP: path.join(pkg, 'Local', 'Claude-3p'),
        package: pkg,
      }
      // the set Desktop ran in last first; the package's when it ran there
      // and not later in the usual folders (desktopdir.Sets)
      const classicAt = lastRun(classic.data, classic.threeP)
      const packageAt = lastRun(packaged.data, packaged.threeP)
      if (classicAt > 0 && !(packageAt > classicAt)) return [classic, packaged]
      return [packaged, classic]
    }
    default: {
      const config = envPath(ctx, 'XDG_CONFIG_HOME', path.join(ctx.home, '.config'))
      const claude = path.join(config, 'Claude')
      return [{ data: claude, mode: claude, threeP: path.join(config, 'Claude-3p'), package: '' }]
    }
  }
}

export function desktopPaths(set) {
  const library = path.join(set.threeP, 'configLibrary')
  return {
    dir: set.mode,
    dir3p: set.threeP,
    config: path.join(set.mode, 'claude_desktop_config.json'),
    config3p: path.join(set.threeP, 'claude_desktop_config.json'),
    library,
    meta: path.join(library, '_meta.json'),
    prof: path.join(library, `${PROFILE_ID}.json`),
    app3p: path.join(set.threeP, 'config.json'),
    mcpFrom: path.join(set.mode, 'claude_desktop_config.json'),
  }
}

export function desktopPath(ctx) {
  // the usual folder's file, as the row shows it, not a package's copy
  const sets = desktopSets(ctx)
  return desktopPaths(sets.find(set => set.package === '') ?? sets[0]).config
}

function envPath(ctx, name, fallback) {
  const value = ctx.env?.[name]
  return typeof value === 'string' && value !== '' && path.isAbsolute(value) ? value : fallback
}

function isFile(file) {
  try { return fs.statSync(file).isFile() } catch { return false }
}

function isDirectory(dir) {
  try { return fs.statSync(dir).isDirectory() } catch { return false }
}

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/** lastRun: when Desktop last ran in a userData, by its Chromium Local State. */
function lastRun(...dirs) {
  let newest = 0
  for (const dir of dirs) {
    try { newest = Math.max(newest, fs.statSync(path.join(dir, 'Local State')).mtimeMs) } catch {}
  }
  return newest
}

/** windowsDir: %LOCALAPPDATA%\Claude(-3p), else the first Claude… folder. */
function windowsDir(local, threep) {
  const name = threep ? 'Claude-3p' : 'Claude'
  const exact = path.join(local, name)
  try { if (fs.statSync(exact)) return exact } catch {}
  let entries = []
  try { entries = fs.readdirSync(local, { withFileTypes: true }) } catch { return exact }
  const found = entries
    .filter(entry => entry.isDirectory() && entry.name.startsWith('Claude') && entry.name.includes('-3p') === threep)
    .map(entry => entry.name)
    .sort()
  return found.length > 0 ? path.join(local, found[0]) : exact
}

/** packageDir: the MSIX package's LocalCache folder, "" for none. */
function packageDir(local) {
  let entries = []
  try { entries = fs.readdirSync(path.join(local, 'Packages'), { withFileTypes: true }) } catch { return '' }
  const dirs = entries
    .filter(entry => entry.isDirectory() && (entry.name.startsWith('Claude_') || entry.name.startsWith('AnthropicPBC.Claude_')))
    .map(entry => path.join(local, 'Packages', entry.name, 'LocalCache'))
    .sort()
  for (const dir of dirs) {
    if (lastRun(path.join(dir, 'Roaming', 'Claude'), path.join(dir, 'Local', 'Claude-3p')) > 0) return dir
  }
  return dirs[0] ?? ''
}

/** packageInstalled: a packaged Desktop has its package folder (desktopdir.Installed). */
function packageInstalled(ctx) {
  const local = envPath(ctx, 'LOCALAPPDATA', path.join(ctx.home, 'AppData', 'Local'))
  if (isFile(path.join(local, 'AnthropicClaude', 'claude.exe'))) return true
  return packageDir(local) !== ''
}

function gatewayOf(ctx) {
  const baseUrl = ctx.gateway?.baseUrl
  const key = ctx.gateway?.key
  if (typeof baseUrl !== 'string' || baseUrl === '' || /[\0\r\n]/.test(baseUrl)) fail('ADAPTER_GATEWAY_UNAVAILABLE')
  if (typeof key !== 'string' || key === '' || /[\0\r\n]/.test(key)) fail('ADAPTER_GATEWAY_UNAVAILABLE')
  return { base: baseUrl.replace(/\/+$/, ''), key }
}

function readDocument(file) {
  const current = readConfig(file, 'jsonc')
  if (current.exists && current.text.trim() === '') return { exists: true, text: '{}\n', value: {} }
  return current
}

/** desktopObject: a file that is missing, empty or a JSON object. */
function asObject(current) {
  if (!current.exists) return {}
  if (!isObject(current.value)) fail('ADAPTER_CONFIG_MALFORMED')
  return current.value
}

/** desktopServers: the mcpServers object of a config, null for none or not one. */
function serversOf(value) {
  if (!isObject(value) || !Object.hasOwn(value, 'mcpServers')) return null
  return isObject(value.mcpServers) ? value.mcpServers : null
}

function profileText(current, base, key) {
  let text = current.exists ? current.text : '{}\n'
  const value = current.exists ? current.value : {}
  text = editConfig(text, 'jsonc', ['inferenceProvider'], 'gateway')
  text = editConfig(text, 'jsonc', ['inferenceGatewayBaseUrl'], base)
  text = editConfig(text, 'jsonc', ['inferenceGatewayApiKey'], key)
  text = editConfig(text, 'jsonc', ['inferenceGatewayAuthScheme'], 'bearer')
  if (!Object.hasOwn(value, 'disableDeploymentModeChooser')) {
    text = editConfig(text, 'jsonc', ['disableDeploymentModeChooser'], true)
  }
  if (!Object.hasOwn(value, 'coworkEgressAllowedHosts')) {
    text = editConfig(text, 'jsonc', ['coworkEgressAllowedHosts'], ['*'])
  }
  for (const [name, seed] of SEEDS) {
    if (!Object.hasOwn(value, name)) text = editConfig(text, 'jsonc', [name], seed)
  }
  return text
}

function planSet(set, base, key) {
  const files = desktopPaths(set)
  // everything is read before anything is written, for every set
  const config = readDocument(files.config)
  const config3p = readDocument(files.config3p)
  const prof = readDocument(files.prof)
  const meta = readDocument(files.meta)
  asObject(config)
  asObject(config3p)
  asObject(prof)
  const metaValue = asObject(meta)
  const entries = metaValue.entries ?? []
  if (!Array.isArray(entries)) fail('ADAPTER_CONFIG_MALFORMED')

  let mcpText = config3p.exists ? config3p.text : '{}\n'
  const own = serversOf(config.value)
  const have = serversOf(config3p.value)
  if (own && (have !== null || !Object.hasOwn(config3p.value ?? {}, 'mcpServers'))) {
    const merged = { ...(have ?? {}) }
    let added = false
    for (const [name, server] of Object.entries(own)) {
      if (Object.hasOwn(merged, name)) continue
      merged[name] = server
      added = true
    }
    if (added) mcpText = editConfig(mcpText, 'jsonc', ['mcpServers'], merged)
  }
  // the mode last: until every other file is written, Desktop starts as before
  mcpText = editConfig(mcpText, 'jsonc', ['deploymentMode'], '3p')
  const modeText = editConfig(config.exists ? config.text : '{}\n', 'jsonc', ['deploymentMode'], '3p')

  const wired = entries.some(entry => isObject(entry) && entry.id === PROFILE_ID)
  let metaText = meta.exists ? meta.text : '{}\n'
  if (!wired) metaText = editConfig(metaText, 'jsonc', ['entries'], [...entries, { id: PROFILE_ID, name: PROFILE_NAME }])
  metaText = editConfig(metaText, 'jsonc', ['appliedId'], PROFILE_ID)

  return {
    files,
    writes: [
      [files.prof, profileText(prof, base, key)],
      [files.meta, metaText],
      [files.config3p, mcpText],
      [files.config, modeText],
    ],
  }
}

export const claudeDesktop = {
  id: 'claude-desktop',
  name: 'Claude Desktop',
  format: 'jsonc',
  path: desktopPath,
  detect(ctx) {
    const sets = desktopSets(ctx)
    const wired = set => {
      const files = desktopPaths(set)
      try {
        const meta = readDocument(files.meta)
        const entries = meta.value?.entries
        return Array.isArray(entries) && entries.some(entry => isObject(entry) && entry.id === PROFILE_ID)
      } catch { return false }
    }
    // on Windows Desktop's uninstall leaves %APPDATA%\Claude behind, its
    // claude_desktop_config.json in it, so only its program says it is here
    if (ctx.platform === 'win32') return packageInstalled(ctx) || sets.some(wired)
    for (const set of sets) {
      for (const dir of [set.data, set.mode, set.threeP]) {
        if (isDirectory(dir)) return true
      }
    }
    return false
  },
  apply(ctx) {
    const { base, key } = gatewayOf(ctx)
    const plans = desktopSets(ctx).map(set => planSet(set, base, key))
    const touched = []
    for (const plan of plans) {
      for (const [file] of plan.writes) {
        if (!touched.some(snapshot => snapshot.path === file)) touched.push(snapshotFile(file))
      }
    }
    try {
      for (const plan of plans) {
        for (const [file, text] of plan.writes) writeConfigText(file, text)
      }
    } catch (error) {
      for (const snapshot of [...touched].reverse()) restoreFile(snapshot)
      throw error
    }
    return touched.map(before => ({ file: before.path, format: 'jsonc', before }))
  },
}

export default claudeDesktop
