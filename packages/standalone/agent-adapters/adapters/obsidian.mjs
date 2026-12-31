/**
 * Obsidian with Copilot for Obsidian (logancyang/obsidian-copilot), ported
 * from Magpie's internal/agent/obsidian.go (revision 3bf298e7, MIT).
 *
 * Obsidian has no AI of its own: its community plugin Copilot brings it, and
 * Copilot keeps its settings in <vault>/.obsidian/plugins/copilot/data.json.
 * Obsidian lists its vaults in obsidian.json — ~/Library/Application Support/
 * obsidian on a Mac, %APPDATA%\obsidian on Windows, and the XDG, Flatpak and
 * Snap config folders on Linux — so magpie wires Copilot in every vault that
 * has it installed (a manifest.json beside the settings).
 *
 * Copilot 4 keeps endpoints under `providers`, its models under
 * `configuredModels`, each backend's on models under
 * `backends.<name>.enabledModels`, and the model it starts on in
 * `defaultModelKey`. Magpie adds the keyless provider "magpie" at the
 * gateway's /agent/obsidian/v1 (requiresApiKey false is Copilot's own keyless
 * custom endpoint, whose requests carry no Authorization; the path names
 * Obsidian, whose window sends a browser's User-Agent), one configured model
 * for the model picked — its id a UUID v5 of "magpie/<id>" in magpie's
 * Obsidian namespace, as Copilot's are — turns it on in chat, and makes it
 * the default the first time.
 *
 * A provider of the user's own named magpie, at another address, is theirs:
 * magpie neither counts it as connected nor takes it out (the connect is
 * refused, as Go refuses). A vault whose Copilot is 3 (its manifest says so)
 * is left alone and named in the error, and a data.json Copilot wouldn't read
 * is refused before anything is written. Every vault file is snapshotted
 * before the first write; a write that fails part way puts the files already
 * written back, and disconnect restores every file's bytes.
 *
 * This runtime carries no model catalog, so one model is written, with no
 * limits or reasoning levels (Copilot falls back to its own), and the default
 * model Copilot had is not stashed: the journal's byte restore puts it back.
 */
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { editConfig } from '../../../local-hub/agents/formats.mjs'
import { restoreFile, snapshotFile, writeConfigText } from '../helpers.mjs'

const fail = code => { throw Object.assign(new Error(code), { code }) }

const PROVIDER = 'magpie'
const PLUGIN = 'copilot'
const MAX_CONFIG = 2 * 1024 * 1024
const NAME_SPACE_URL = '6ba7b811-9dad-11d1-80b4-00c04fd430c8'

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isFile(target) {
  try { return fs.statSync(target).isFile() } catch { return false }
}

function isDir(target) {
  try { return fs.statSync(target).isDirectory() } catch { return false }
}

function absoluteEnv(ctx, name) {
  const value = ctx.env?.[name]
  return typeof value === 'string' && value !== '' && path.isAbsolute(value) ? value : ''
}

function gatewayOf(ctx) {
  const baseUrl = ctx.gateway?.baseUrl
  const key = ctx.gateway?.key
  if (typeof baseUrl !== 'string' || baseUrl === '' || /[\0\r\n]/.test(baseUrl)) fail('ADAPTER_GATEWAY_UNAVAILABLE')
  if (typeof key !== 'string' || key === '' || /[\0\r\n]/.test(key)) fail('ADAPTER_GATEWAY_UNAVAILABLE')
  return baseUrl.replace(/\/+$/, '')
}

function modelId(ctx) {
  const model = ctx.model
  if (typeof model !== 'string' || model.trim() === '' || /[\0\r\n]/.test(model)) fail('ADAPTER_MODEL_REQUIRED')
  return model
}

// obsidianDirs are the folders Obsidian may keep obsidian.json in, the one it
// uses on this system first (obsidianDirsOn).
export function obsidianDirs(ctx) {
  if (ctx.platform === 'darwin') return [path.join(ctx.home, 'Library', 'Application Support', 'obsidian')]
  if (ctx.platform === 'win32') {
    const roaming = absoluteEnv(ctx, 'APPDATA') || path.join(ctx.home, 'AppData', 'Roaming')
    return [path.join(roaming, 'obsidian')]
  }
  const config = absoluteEnv(ctx, 'XDG_CONFIG_HOME') || path.join(ctx.home, '.config')
  return [
    path.join(config, 'obsidian'),
    path.join(ctx.home, '.var', 'app', 'md.obsidian.Obsidian', 'config', 'obsidian'),
    path.join(ctx.home, 'snap', 'obsidian', 'current', '.config', 'obsidian'),
  ]
}

function obsidianJson(ctx) {
  const dirs = obsidianDirs(ctx)
  for (const dir of dirs) if (isFile(path.join(dir, 'obsidian.json'))) return path.join(dir, 'obsidian.json')
  return path.join(dirs[0], 'obsidian.json')
}

export function obsidianPath(ctx) {
  return obsidianJson(ctx)
}

// vaults are the vault folders obsidian.json in dirs lists that are still
// there, each once, in the order of their ids.
export function obsidianVaults(ctx) {
  const out = []
  for (const dir of obsidianDirs(ctx)) {
    let text
    try { text = fs.readFileSync(path.join(dir, 'obsidian.json'), 'utf8') } catch { continue }
    if (text.length > MAX_CONFIG) continue
    let doc
    try { doc = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text) } catch { continue }
    if (!isObject(doc) || !isObject(doc.vaults)) continue
    const ids = Object.keys(doc.vaults).sort()
    for (const id of ids) {
      const entry = doc.vaults[id]
      const folder = isObject(entry) && typeof entry.path === 'string' ? entry.path : ''
      if (folder === '' || !isDir(folder)) continue
      const clean = path.resolve(folder)
      if (!out.includes(clean)) out.push(clean)
    }
  }
  return out
}

export function copilotDir(vault) {
  return path.join(vault, '.obsidian', 'plugins', PLUGIN)
}

export function copilotData(vault) {
  return path.join(copilotDir(vault), 'data.json')
}

function manifestMajor(vault) {
  let text
  try { text = fs.readFileSync(path.join(copilotDir(vault), 'manifest.json'), 'utf8') } catch { return 0 }
  let manifest
  try { manifest = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text) } catch { return 0 }
  const version = isObject(manifest) && typeof manifest.version === 'string' ? manifest.version : ''
  const major = Number.parseInt(version.split('.')[0], 10)
  return Number.isFinite(major) ? major : 0
}

// ours says a provider named magpie is the one magpie wrote: its baseUrl is
// magpie's Obsidian route, on whatever port.
function ours(provider) {
  if (!isObject(provider) || typeof provider.baseUrl !== 'string') return false
  return provider.baseUrl.replace(/\/+$/, '').endsWith('/agent/obsidian/v1')
}

function wired(file) {
  let text
  try { text = fs.readFileSync(file, 'utf8') } catch { return false }
  if (text.trim() === '') return false
  let doc
  try { doc = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text) } catch { return false }
  return isObject(doc) && isObject(doc.providers) && ours(doc.providers[PROVIDER])
}

function uuidV5(namespace, name) {
  const space = Buffer.from(namespace.replaceAll('-', ''), 'hex')
  const bytes = Buffer.from(createHash('sha1').update(space).update(Buffer.from(name, 'utf8')).digest().subarray(0, 16))
  bytes[6] = (bytes[6] & 0x0f) | 0x50
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = bytes.toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

let modelSpace = ''

/** copilotModelID is magpie's configured model id for a model id. */
export function copilotModelID(model) {
  if (modelSpace === '') modelSpace = uuidV5(NAME_SPACE_URL, 'https://usemagpie.ai/obsidian/copilot')
  return uuidV5(modelSpace, `magpie/${model}`)
}

// readSettings is data.json as an object, with Copilot 3 and a file Copilot
// wouldn't read refused, and one that isn't there or holds nothing an empty
// one.
function readSettings(file) {
  let text
  try { text = fs.readFileSync(file, 'utf8') } catch (error) {
    if (error.code === 'ENOENT') return { text: '', value: {} }
    throw error
  }
  if (text.length > MAX_CONFIG) fail('ADAPTER_CONFIG_TOO_LARGE')
  if (text.trim() === '') return { text: '', value: {} }
  let value
  try { value = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text) } catch { fail('ADAPTER_CONFIG_SCHEMA') }
  if (!isObject(value)) fail('ADAPTER_CONFIG_SCHEMA')
  return { text, value }
}

function stringsOf(value) {
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) fail('ADAPTER_CONFIG_SCHEMA')
  return value
}

function plan(doc, base, model, now) {
  const value = doc.value
  const providers = value.providers === undefined || value.providers === null ? {} : value.providers
  if (!isObject(providers)) fail('ADAPTER_CONFIG_SCHEMA')
  const previousProvider = providers[PROVIDER]
  const first = previousProvider === undefined || previousProvider === null
  if (!first && !ours(previousProvider)) fail('ADAPTER_CONFIG_CONFLICT')
  const want = {
    providerId: PROVIDER, providerType: 'openai-compatible', displayName: 'magpie',
    baseUrl: `${base}/agent/obsidian/v1`, enableCors: false, apiKeyKeychainId: null,
    requiresApiKey: false, origin: { kind: 'byok' }, addedAt: now,
  }
  if (!first) {
    if (typeof previousProvider.displayName === 'string' && previousProvider.displayName !== '') want.displayName = previousProvider.displayName
    if (typeof previousProvider.addedAt === 'number') want.addedAt = previousProvider.addedAt
    if (typeof previousProvider.apiKeyKeychainId === 'string') want.apiKeyKeychainId = previousProvider.apiKeyKeychainId
  }
  const list = value.configuredModels === undefined || value.configuredModels === null ? [] : value.configuredModels
  if (!Array.isArray(list)) fail('ADAPTER_CONFIG_SCHEMA')
  const had = new Map()
  const kept = []
  for (const entry of list) {
    if (!isObject(entry)) fail('ADAPTER_CONFIG_SCHEMA')
    if (entry.providerId === PROVIDER) {
      had.set(entry.configuredModelId, entry)
      continue
    }
    kept.push(entry)
  }
  const id = copilotModelID(model)
  const configured = {
    configuredModelId: id, providerId: PROVIDER,
    info: { id: model, displayName: model, modalities: { input: ['text'], output: ['text'] } },
    configuredAt: now,
  }
  const before = had.get(id)
  if (before && typeof before.configuredAt === 'number') configured.configuredAt = before.configuredAt
  kept.push(configured)
  const oursIds = new Set([id])
  const sets = [
    [['providers', PROVIDER], want],
    [['configuredModels'], kept],
  ]
  const backends = value.backends === undefined || value.backends === null ? {} : value.backends
  if (!isObject(backends)) fail('ADAPTER_CONFIG_SCHEMA')
  for (const [name, backend] of Object.entries(backends)) {
    if (!isObject(backend)) fail('ADAPTER_CONFIG_SCHEMA')
    if (backend.enabledModels === undefined) {
      if (name !== 'chat') continue
      sets.push([['backends', name, 'enabledModels'], [id]])
      continue
    }
    const ids = stringsOf(backend.enabledModels)
    const next = []
    for (const candidate of ids) {
      if (had.has(candidate) && !oursIds.has(candidate)) continue
      next.push(candidate)
    }
    if (name === 'chat') {
      for (const mine of oursIds) if (!next.includes(mine)) next.push(mine)
    }
    sets.push([['backends', name, 'enabledModels'], next])
  }
  if (!Object.hasOwn(backends, 'chat')) sets.push([['backends', 'chat', 'enabledModels'], [id]])
  const current = typeof value.defaultModelKey === 'string' ? value.defaultModelKey : ''
  if (first) {
    sets.push([['defaultModelKey'], id])
  } else if (current !== '' && !oursIds.has(current) && had.has(current)) {
    sets.push([['defaultModelKey'], id])
  }
  let text = doc.text === '' ? '{}\n' : doc.text
  for (const [keys, item] of sets) text = editConfig(text, 'json', keys, item)
  return text
}

export const obsidian = {
  id: 'obsidian', name: 'Obsidian', format: 'json',
  path: obsidianPath,
  // listed when a vault has Copilot (installed, or magpie's provider already
  // written): the app or its config folder alone gives magpie nothing to set
  detect(ctx) {
    return obsidianVaults(ctx).some(vault => isFile(path.join(copilotDir(vault), 'manifest.json')) || wired(copilotData(vault)))
  },
  apply(ctx) {
    const base = gatewayOf(ctx)
    const model = modelId(ctx)
    const now = Date.now()
    const plans = []
    for (const vault of obsidianVaults(ctx)) {
      const file = copilotData(vault)
      if (!isFile(path.join(copilotDir(vault), 'manifest.json'))) continue
      const major = manifestMajor(vault)
      if (major > 0 && major < 4) {
        throw Object.assign(new Error(`Copilot for Obsidian ${major}.x is in ${vault}: magpie sets Copilot 4 and later — update it in Obsidian's Settings › Community plugins`), { code: 'ADAPTER_UNSUPPORTED' })
      }
      const doc = readSettings(file)
      plans.push({ file, text: plan(doc, base, model, now) })
    }
    if (plans.length === 0) {
      throw Object.assign(new Error('no Obsidian vault here has Copilot for Obsidian: install Copilot from Obsidian\'s Settings › Community plugins first'), { code: 'ADAPTER_CONFIG_MISSING' })
    }
    const snapshots = plans.map(entry => snapshotFile(entry.file))
    const written = []
    try {
      for (const entry of plans) {
        writeConfigText(entry.file, entry.text)
        written.push(entry)
      }
    } catch (error) {
      for (const entry of written) {
        try { restoreFile(snapshots[plans.indexOf(entry)]) } catch {}
      }
      throw error
    }
    return plans.map((entry, index) => ({ file: entry.file, format: 'json', before: snapshots[index] }))
  },
}

export default obsidian
