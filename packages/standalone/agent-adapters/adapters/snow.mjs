/**
 * Snow CLI (`snow`, npm snow-ai), ported from Magpie's internal/agent/snow.go
 * (revision 3bf298e7, MIT).
 *
 * Snow keeps each API setup as a profile, profiles/<name>.json ({"snowcfg":
 * {baseUrl, baseUrlMode, apiKey, requestMethod, advancedModel, basicModel,
 * maxContextTokens, maxTokens, …}, …}); active-profile.json names the one in
 * use ("default" when it is missing, with the older active-profile.txt read
 * first), and config.json is a copy of it Snow writes again at every start.
 *
 * A connect copies the profile the user is on into profiles/magpie.json with
 * the gateway's /v1 as baseUrl, the key, Chat Completions and the picked model
 * as advancedModel and basicModel (the light model follows the main one on a
 * connect). The user's subscription sign-in (snowcfg.oauth) is left out, and a
 * vision model of theirs comes along only with an endpoint and key of its own,
 * as in snowOwnVision. It then makes magpie's profile the active one and
 * copies it to config.json, as Snow's own profile switch does. A Snow from
 * before profiles gets profiles/default.json made from its config.json first,
 * so its next start copies the user's settings and not magpie's.
 *
 * Disconnect is the journal's byte-level restore: active-profile.json and
 * config.json come back exactly, profiles/magpie.json goes (or the user's own
 * profile of that name returns byte for byte), and the default profile this
 * connect made goes.
 *
 * Magpie's catalog is not part of this port: the window, output limit and
 * image support are Snow's own defaults for a model it knows no limits of
 * (200000 / 64000, text-only), exactly what Go writes for an unknown model.
 * Go's "the user changed a synced value in Snow, keep it" only applies to a
 * profile with a stash of what magpie last wrote; without one Go overwrites
 * them all, which is what this port does.
 */
import fs from 'node:fs'
import path from 'node:path'
import { readConfig, snapshotFile, writeConfigText } from '../helpers.mjs'

const fail = code => { throw Object.assign(new Error(code), { code }) }

const MAGPIE = 'magpie'
// Snow's own defaults for a model whose limits magpie doesn't know.
const SNOW_CONTEXT = 200000
const SNOW_OUTPUT = 64000
const SNOW_VISION = ['visionModel', 'visionBaseUrl', 'visionBaseUrlMode', 'visionApiKey', 'visionRequestMethod']
const LEFTOVER = new Set(['logs', 'log', 'debug', 'diagnostics', 'cache'])
const BOM = '\ufeff'

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const isFile = file => { try { return fs.statSync(file).isFile() } catch { return false } }
const taken = dir => { try { return !fs.statSync(dir).isDirectory() } catch { return false } }
const stripBom = text => text.startsWith(BOM) ? text.slice(1) : text
const keepBom = (original, text) => {
  const body = stripBom(text)
  return original.startsWith(BOM) ? BOM + body : body
}
const clone = value => JSON.parse(JSON.stringify(value))

function absoluteEnv(ctx, name) {
  const value = ctx.env?.[name]
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  return trimmed !== '' && path.isAbsolute(trimmed) ? path.resolve(trimmed) : ''
}

export function snowDir(ctx) {
  return absoluteEnv(ctx, 'SNOW_CONFIG_DIR') || path.join(ctx.home, '.snow')
}

export function snowFiles(ctx) {
  const dir = snowDir(ctx)
  const profiles = path.join(dir, 'profiles')
  return {
    dir,
    profiles,
    ours: path.join(profiles, `${MAGPIE}.json`),
    active: path.join(dir, 'active-profile.json'),
    legacy: path.join(dir, 'active-profile.txt'),
    config: path.join(dir, 'config.json'),
    defaultProfile: path.join(profiles, 'default.json'),
  }
}

// Magpie's agentDir: a folder the agent made itself, nothing else in its
// place, and one holding only a skill installer's "skills" (or the folders an
// agent writes as it runs and leaves behind) is not it.
function agentDir(dir) {
  let stat
  try { stat = fs.statSync(dir) } catch { return false }
  if (!stat.isDirectory()) return false
  let entries
  try { entries = fs.readdirSync(dir) } catch { return true }
  return entries.length === 0 || entries.some(name => {
    if (name === 'skills' || name === '.DS_Store') return false
    if (!LEFTOVER.has(name.toLowerCase())) return true
    try { return !fs.statSync(path.join(dir, name)).isDirectory() } catch { return true }
  })
}

function onPath(ctx, name) {
  const extensions = ctx.platform === 'win32'
    ? String(ctx.env?.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
    : ['']
  return String(ctx.env?.PATH ?? '').split(path.delimiter).filter(Boolean).some(root =>
    extensions.some(extension => [...new Set([extension, extension.toLowerCase(), extension.toUpperCase()])]
      .some(suffix => isFile(path.join(root, name + suffix)))))
}

function readProfile(file) {
  const config = readConfig(file, 'jsonc')
  if (config.exists && !isObject(config.value)) fail('ADAPTER_CONFIG_MALFORMED')
  return config
}

function readLegacy(file) {
  try { return stripBom(fs.readFileSync(file, 'utf8')) } catch (error) {
    if (error.code === 'ENOENT') return ''
    throw error
  }
}

function scalarText(value) {
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return ''
}

// The profile Snow starts on, as Snow reads it: active-profile.json, then the
// older active-profile.txt, then "default".
function activeName(active, legacyText) {
  if (active.exists) {
    const value = active.value.activeProfile
    if (value !== undefined) return scalarText(value)
  }
  const legacy = legacyText.trim()
  return legacy !== '' ? legacy : 'default'
}

// A key magpie gave a profile. This port has one gateway key and not the
// gateway's token catalog, so only that key marks a profile as magpie's; one
// left with an older key is read as the user's own and restored on disconnect.
const ourKeyOf = (value, key) => typeof value === 'string' && value !== '' && value === key
const apiKeyOf = config => config?.value?.snowcfg?.apiKey

// snowOwnVision keeps, of the user's profile, a vision model with an endpoint
// and key of its own, on the protocol and URL mode it was asked with there;
// any other goes, so it never takes the gateway's address or magpie's key.
function snowOwnVision(snowcfg) {
  const model = typeof snowcfg.visionModel === 'string' ? snowcfg.visionModel.trim() : ''
  const url = typeof snowcfg.visionBaseUrl === 'string' ? snowcfg.visionBaseUrl.trim() : ''
  const key = typeof snowcfg.visionApiKey === 'string' ? snowcfg.visionApiKey.trim() : ''
  if (model === '' || url === '' || key === '') {
    for (const name of SNOW_VISION) delete snowcfg[name]
    return
  }
  for (const [own, inherited] of [['visionRequestMethod', 'requestMethod'], ['visionBaseUrlMode', 'baseUrlMode']]) {
    if (typeof snowcfg[own] === 'string' && snowcfg[own] !== '') continue
    if (typeof snowcfg[inherited] === 'string' && snowcfg[inherited] !== '') snowcfg[own] = snowcfg[inherited]
  }
}

// snowProfileFor is the profile magpie writes: from (the user's profile, or a
// profile of magpie's own already) with the gateway set in and the sign-in
// left out, or Snow's defaults where from is null.
export function snowProfileFor(from, ours, v1, key, ref) {
  const config = from ? clone(from) : {}
  const snowcfg = isObject(config.snowcfg) ? config.snowcfg : {}
  delete snowcfg.oauth
  if (!ours) snowOwnVision(snowcfg)
  snowcfg.maxContextTokens = SNOW_CONTEXT
  snowcfg.maxTokens = Math.min(SNOW_OUTPUT, SNOW_CONTEXT)
  snowcfg.supportsVision = false
  snowcfg.baseUrl = v1
  snowcfg.baseUrlMode = 'base'
  snowcfg.apiKey = key
  snowcfg.requestMethod = 'chat'
  // The light model follows the main one, unless it was picked apart from it
  // on magpie's own profile, where it stays through a new main model.
  let small = ref
  if (ours) {
    const was = typeof snowcfg.advancedModel === 'string' ? snowcfg.advancedModel : ''
    const picked = typeof snowcfg.basicModel === 'string' ? snowcfg.basicModel : ''
    if (picked !== '' && picked !== was) small = picked
  }
  snowcfg.advancedModel = ref
  snowcfg.basicModel = small
  config.snowcfg = snowcfg
  return goJson(config)
}

// Go marshals the profile as a sorted map, two spaces per level, no trailing
// newline; HTML-sensitive characters come out escaped as encoding/json does.
export function goJson(value, indent = '') {
  const inner = `${indent}  `
  if (value === null) return 'null'
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) fail('ADAPTER_CONFIG_MALFORMED')
    return JSON.stringify(value)
  }
  if (typeof value === 'string') {
    return JSON.stringify(value).replace(/[<>&\u2028\u2029]/g, character => {
      switch (character) {
        case '<': return '\\u003c'
        case '>': return '\\u003e'
        case '&': return '\\u0026'
        case '\u2028': return '\\u2028'
        default: return '\\u2029'
      }
    })
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return '[]'
    return `[\n${value.map(item => inner + goJson(item, inner)).join(',\n')}\n${indent}]`
  }
  if (!isObject(value)) fail('ADAPTER_CONFIG_MALFORMED')
  const keys = Object.keys(value).sort()
  if (keys.length === 0) return '{}'
  return `{\n${keys.map(name => `${inner}${JSON.stringify(name)}: ${goJson(value[name], inner)}`).join(',\n')}\n${indent}}`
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

function modelOf(ctx) {
  const model = ctx.model
  if (typeof model !== 'string' || model.trim() === '' || /[\0\r\n]/.test(model)) fail('ADAPTER_MODEL_INVALID')
  return model
}

function profileName(name) {
  // a name that isn't one file of profiles/: Go's filepath.Join would read
  // out of the folder (or off the drive on Windows)
  if (/[\\/:]/.test(name) || name === '..') fail('ADAPTER_PATH_UNSAFE')
  return `${name}.json`
}

export const snow = {
  id: 'snow',
  name: 'Snow CLI',
  format: 'jsonc',
  path(ctx) {
    return snowFiles(ctx).ours
  },
  detect(ctx) {
    try {
      const files = snowFiles(ctx)
      // a file where Snow keeps its folder is another tool's: Snow can't be here
      if (taken(files.dir)) return false
      if (isFile(files.ours)) return true
      if (agentDir(files.dir)) return true
      return onPath(ctx, 'snow')
    } catch {
      return false
    }
  },
  apply(ctx) {
    const files = snowFiles(ctx)
    const { base, key } = gatewayOf(ctx)
    const ref = modelOf(ctx)
    const v1 = `${base}/v1`

    // Every file a connect reads or writes is read and parsed before the first
    // write: a malformed one refuses the whole connect, byte for byte intact.
    const ours = readProfile(files.ours)
    const active = readConfig(files.active, 'jsonc')
    if (active.exists && !isObject(active.value)) fail('ADAPTER_CONFIG_MALFORMED')
    const config = readProfile(files.config)
    const legacyText = readLegacy(files.legacy)

    const name = activeName(active, legacyText)
    const onOurs = name === MAGPIE && ourKeyOf(apiKeyOf(ours), key)
    const mine = ours.exists && ourKeyOf(apiKeyOf(ours), key)

    let from = null
    if (mine) {
      from = ours.value
    } else if (!onOurs && name !== '') {
      const profile = name === MAGPIE ? ours : readProfile(path.join(files.profiles, profileName(name)))
      if (profile.exists) from = profile.value
      else if (config.exists) from = config.value
    }

    // A Snow from before profiles copies config.json into a new default
    // profile at its next start and makes that the active one: made here, it
    // is the user's config that is copied, not magpie's.
    const addDefault = !onOurs
      && !fs.existsSync(files.defaultProfile)
      && config.exists
      && !ourKeyOf(apiKeyOf(config), key)

    const output = snowProfileFor(from, mine, v1, key, ref)
    const activeText = `{\n  "activeProfile": ${JSON.stringify(MAGPIE)}\n}`

    const entries = [
      { file: files.ours, format: 'jsonc', before: snapshotFile(files.ours) },
      { file: files.active, format: 'json', before: snapshotFile(files.active) },
      { file: files.config, format: 'jsonc', before: snapshotFile(files.config) },
    ]
    if (addDefault) entries.push({ file: files.defaultProfile, format: 'jsonc', before: snapshotFile(files.defaultProfile) })

    writeConfigText(files.ours, keepBom(ours.text, output))
    writeConfigText(files.active, keepBom(active.text, activeText))
    writeConfigText(files.config, keepBom(config.text, output))
    if (addDefault) writeConfigText(files.defaultProfile, stripBom(config.text))
    return entries
  },
}

export default snow
