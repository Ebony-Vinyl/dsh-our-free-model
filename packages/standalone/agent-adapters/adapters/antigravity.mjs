/**
 * Antigravity, Google's desktop app, ported from Magpie's
 * internal/agent/antigravity.go (revision 3bf298e7, MIT).
 *
 * The app sends its requests to a gateway of the user's instead of Google
 * when its settings file turns one on:
 *   {"gateway":{"enabled":true,"url":…,"apiKey":…,"wireProtocol":"openai"},
 *    "models":{"defaultModelId":…,"list":[…],"listSource":…}}
 * It reads that from ~/.antigravity/settings.json up to 2.29 and from
 * ~/.gemini/config/config.json from 2.30 on, and each version reads its own
 * file alone, so Go writes the same block into both.
 *
 * What is written, per file: `gateway` (enabled, the gateway origin, the key,
 * wireProtocol "openai"), `models.listSource` = <gateway>/v1/models?format=
 * antigravity (the catalog the app reads a window per model from), and
 * `models.defaultModelId` = the selected model (Go appends the level its
 * picker starts on, gateway.AntigravityModel; without the catalog this port
 * writes the model id as it is). A `models.list` of the user's would hide
 * magpie's models from the picker and is read ahead of the catalog, so it is
 * deleted; the journal's snapshot puts it back on disconnect.
 *
 * A file already on magpie keeps what the user added inside its `gateway`
 * object (theirsKept) — Go does that only for a wired file, and writes a
 * fresh block into one that is not.
 *
 * Two files are touched, so both are read and edited in memory before the
 * first write, and a write that fails puts every one of them back.
 *
 * Not ported: Go's notices (an organisation's admin_settings.json or
 * AGY_LLM_GATEWAY_* outrank the file — it still writes, and says so), and the
 * per-agent key name (agentKey). This runtime hands one shared
 * ctx.gateway.key. The OFM gateway does not implement `format=antigravity`
 * yet, so the app's per-model windows may fall back to its own 200K default.
 */
import fs from 'node:fs'
import path from 'node:path'
import { editConfig } from '../../../local-hub/agents/formats.mjs'
import { readConfig, restoreFile, snapshotFile, writeConfigText } from '../helpers.mjs'

const fail = code => { throw Object.assign(new Error(code), { code }) }
const FORMAT = 'antigravity'
const MIN_VERSION = '2.15.0'
const BUNDLE_ID = 'com.google.antigravity'
const PLIST_ID = /<key>CFBundleIdentifier<\/key>\s*<string>([^<]+)<\/string>/
const PLIST_VERSION = /<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/

function isFile(file) {
  try { return fs.statSync(file).isFile() } catch { return false }
}

function isDirectory(dir) {
  try { return fs.statSync(dir).isDirectory() } catch { return false }
}

function statTaken(target) {
  let current = path.resolve(target)
  for (;;) {
    try { return !fs.statSync(current).isDirectory() } catch {}
    const parent = path.dirname(current)
    if (parent === current) return false
    current = parent
  }
}

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function gatewayOf(ctx) {
  const baseUrl = ctx.gateway?.baseUrl
  const key = ctx.gateway?.key
  if (typeof baseUrl !== 'string' || baseUrl === '' || /[\0\r\n]/.test(baseUrl)) fail('ADAPTER_GATEWAY_UNAVAILABLE')
  if (typeof key !== 'string' || key === '' || /[\0\r\n]/.test(key)) fail('ADAPTER_GATEWAY_UNAVAILABLE')
  return { base: baseUrl.replace(/\/+$/, ''), key }
}

function modelOf(ctx) {
  const model = ctx.model
  if (typeof model !== 'string' || model.trim() === '' || /[\0\r\n]/.test(model)) fail('ADAPTER_MODEL_INVALID')
  return model
}

/** antigravityFiles: the files the app reads its gateway from, newest first. */
export function antigravityFiles(ctx) {
  return [
    path.join(ctx.home, '.gemini', 'config', 'config.json'),
    path.join(ctx.home, '.antigravity', 'settings.json'),
  ]
}

export function antigravityPath(ctx) {
  return antigravityFiles(ctx).at(-1)
}

/** gateway block as antigravityGateway in antigravity.go builds it. */
function gatewayBlock(base, key) {
  return { enabled: true, url: base, apiKey: key, wireProtocol: 'openai' }
}

/** wired: the file's gateway is on and carries the key this port would write. */
function wiredIn(value, key) {
  const gateway = isObject(value?.gateway) ? value.gateway : null
  return Boolean(gateway) && gateway.enabled === true && gateway.apiKey === key
}

/** mergeTheirs: the user's own keys inside an existing gateway block stay. */
function gatewayKept(existing, block) {
  if (!isObject(existing)) return block
  const kept = {}
  for (const [name, value] of Object.entries(existing)) {
    if (!Object.hasOwn(block, name)) kept[name] = value
  }
  return { ...kept, ...block }
}

function listSource(base) {
  return `${base}/v1/models?format=${FORMAT}`
}

/** newer: a is a later version than b, dot-separated numbers as Go's Newer. */
function newer(a, b) {
  const left = a.split('.').map(part => Number.parseInt(part, 10) || 0)
  const right = b.split('.').map(part => Number.parseInt(part, 10) || 0)
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const one = left[i] ?? 0
    const other = right[i] ?? 0
    if (one !== other) return one > other
  }
  return false
}

function plistInfo(bundle) {
  let text
  try { text = fs.readFileSync(path.join(bundle, 'Contents', 'Info.plist'), 'utf8') } catch { return null }
  const id = PLIST_ID.exec(text)?.[1].trim()
  const version = PLIST_VERSION.exec(text)?.[1].trim()
  if (!id || !version) return null
  return { id, version }
}

function macApp(ctx) {
  const bundles = [
    path.join('/Applications', 'Antigravity.app'),
    path.join(ctx.home, 'Applications', 'Antigravity.app'),
  ]
  for (const bundle of bundles) {
    const info = plistInfo(bundle)
    if (info && info.id === BUNDLE_ID && !newer(MIN_VERSION, info.version)) return true
  }
  return false
}

function appInstalled(ctx) {
  if (ctx.platform === 'darwin') return macApp(ctx)
  if (ctx.platform !== 'win32') return false
  // Go reads the installer's registered version (AppVersion, by the
  // uninstall guid); this port takes its executable under
  // %LOCALAPPDATA%\Programs, the folder appFolders looks in. An install
  // older than 2.15 is therefore taken for the app; its own
  // ~/.antigravity/settings.json is what a run makes.
  const local = String(ctx.env?.LOCALAPPDATA ?? '')
  const base = local !== '' && path.isAbsolute(local) ? local : path.join(ctx.home, 'AppData', 'Local')
  return isFile(path.join(base, 'Programs', 'antigravity', 'Antigravity.exe'))
}

export const antigravity = {
  id: 'antigravity',
  name: 'Antigravity',
  format: 'json',
  path: antigravityPath,
  detect(ctx) {
    // ~/.antigravity is also where Antigravity IDE and agy keep theirs, so
    // the folder says nothing of the app (dirShared): its own settings file,
    // the file only its backend writes, or an installed app does.
    if (statTaken(path.join(ctx.home, '.antigravity'))) return false
    if (isFile(antigravityPath(ctx))) return true
    if (isFile(path.join(ctx.home, '.gemini', 'antigravity', 'agyhub_summaries_proto.pb'))) return true
    return appInstalled(ctx)
  },
  apply(ctx) {
    const { base, key } = gatewayOf(ctx)
    const model = modelOf(ctx)
    const files = antigravityFiles(ctx)
    // Every file is read and edited in memory before the first write: a
    // malformed one refuses the connect with all of them untouched.
    const current = files.map(file => readConfig(file, 'json'))
    const texts = files.map((file, index) => {
      const before = current[index]
      let text = before.exists ? before.text : '{}\n'
      // a list of the user's would hide magpie's models from the picker
      text = editConfig(text, 'json', ['models', 'list'], undefined, true)
      const gateway = wiredIn(before.value, key)
        ? gatewayKept(before.value?.gateway, gatewayBlock(base, key))
        : gatewayBlock(base, key)
      text = editConfig(text, 'json', ['gateway'], gateway)
      text = editConfig(text, 'json', ['models', 'listSource'], listSource(base))
      text = editConfig(text, 'json', ['models', 'defaultModelId'], model)
      return text
    })

    const touched = files.map(file => snapshotFile(file))
    try {
      files.forEach((file, index) => writeConfigText(file, texts[index]))
    } catch (error) {
      for (const snapshot of [...touched].reverse()) restoreFile(snapshot)
      throw error
    }
    return touched.map(snapshot => ({ file: snapshot.path, format: 'json', before: snapshot }))
  },
}

export default antigravity
