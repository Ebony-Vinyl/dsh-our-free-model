/**
 * OpenClaw, ported from Magpie's internal/agent/openclaw.go (revision
 * 3bf298e7, MIT).
 *
 * openclaw.json follows OpenClaw's own resolveConfigPath: $OPENCLAW_CONFIG_PATH,
 * else openclaw.json in $OPENCLAW_STATE_DIR, else in ~/.openclaw-<profile>
 * for a named $OPENCLAW_PROFILE, else in ~/.openclaw, where ~ is
 * $OPENCLAW_HOME when that is set.
 *
 * A provider of the user's own is an entry of models.providers: a baseUrl, an
 * apiKey, an api ("openai-completions" is chat completions) and its models.
 * Magpie adds itself as "magpie" at the gateway's /v1, one model entry per
 * catalog model, and makes `agents.defaults.model` primary — a ref or an
 * object's primary, as `openclaw models set` writes it — and adds the ref to
 * `agents.defaults.models` and "magpie/*" to a non-empty modelPolicy.allow.
 *
 * The schema is strict, so only the keys OpenClaw knows are written. Keys the
 * user added in magpie's provider or model entries (headers, timeoutSeconds,
 * a model's maxTokens) stay as written. OpenClaw writes JSON but reads JSON5;
 * a file that isn't JSON/JSONC this runtime can read is refused rather than
 * taken as empty. A window this port does not know is 128000, the fallback
 * openclaw.go uses for a model whose context magpie doesn't know.
 */
import fs from 'node:fs'
import path from 'node:path'
import { editConfig, parseConfig } from '../../../local-hub/agents/formats.mjs'
import { snapshotFile, writeConfigText } from '../helpers.mjs'

const fail = code => { throw Object.assign(new Error(code), { code }) }

const PROVIDER = 'magpie'
const WINDOW = 128000
const MAX_CONFIG = 2 * 1024 * 1024
const ALLOW_ALL = `${PROVIDER}/*`
const PROVIDER_PATH = ['models', 'providers', PROVIDER]
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)

// The shared JSON/JSONC editor refuses a shape it cannot splice into; its
// errors come back as the adapter's own codes.
function editJson(text, keys, value) {
  try { return editConfig(text, 'jsonc', keys, value) } catch (error) {
    if (error?.code === 'CONFIG_UNSUPPORTED_SYNTAX') fail('ADAPTER_CONFIG_UNSUPPORTED')
    if (error?.code === 'CONFIG_SCHEMA_CONFLICT') fail('ADAPTER_CONFIG_SCHEMA')
    if (error?.code === 'CONFIG_MALFORMED') fail('ADAPTER_CONFIG_MALFORMED')
    throw error
  }
}

function gatewayOf(ctx) {
  const baseUrl = ctx.gateway?.baseUrl
  const key = ctx.gateway?.key
  if (typeof baseUrl !== 'string' || baseUrl === '' || /[\0\r\n]/.test(baseUrl)) fail('ADAPTER_GATEWAY_UNAVAILABLE')
  if (typeof key !== 'string' || key === '' || /[\0\r\n]/.test(key)) fail('ADAPTER_GATEWAY_UNAVAILABLE')
  return { v1: `${baseUrl.replace(/\/+$/, '')}/v1`, key }
}

function modelId(ctx) {
  const model = ctx.model
  if (typeof model !== 'string' || model.trim() === '') fail('ADAPTER_MODEL_REQUIRED')
  if (/[\0\r\n]/.test(model)) fail('ADAPTER_MODEL_INVALID')
  return model
}

function isFile(target) {
  try { return fs.statSync(target).isFile() } catch { return false }
}

// openclaw.json as JSONC: OpenClaw writes JSON but reads JSON5, and a file
// this runtime cannot read is refused rather than taken as empty. An empty
// file is the empty object, as openclaw.go takes it.
function readJsonc(file) {
  let text
  try { text = fs.readFileSync(file, 'utf8') } catch (error) {
    if (error.code === 'ENOENT') return { exists: false, text: '', value: {} }
    throw error
  }
  if (text.length > MAX_CONFIG) fail('ADAPTER_CONFIG_TOO_LARGE')
  if (text.trim() === '') return { exists: true, text: '', value: {} }
  try { return { exists: true, text, value: parseConfig(text, 'jsonc') } } catch { fail('ADAPTER_CONFIG_MALFORMED') }
}

// openClawTilde is p with a leading ~ as home; a path that is still relative
// is no path the Go `getenv` would hand back.
function tilde(value, home) {
  if (value === '~') return home
  if (value.startsWith('~/') || value.startsWith('~\\')) return path.join(home, value.slice(2))
  return value
}

// openClawHome is $OPENCLAW_HOME ("undefined"/"null" as unset, as
// resolveEffectiveHomeDir reads it), else the user's home.
export function openClawHome(ctx) {
  const raw = String(ctx.env?.OPENCLAW_HOME ?? '').trim()
  if (raw === '' || raw === 'undefined' || raw === 'null') return ctx.home
  const home = tilde(raw, ctx.home)
  return path.isAbsolute(home) ? path.normalize(home) : ctx.home
}

// openClawProfile is a profile name OpenClaw takes (profile-utils.ts).
const profileName = value => value.length <= 64 && /^[a-z0-9][a-z0-9_-]*$/i.test(value)

export function openClawPaths(ctx) {
  const home = openClawHome(ctx)
  let dir = path.join(home, '.openclaw')
  const profile = String(ctx.env?.OPENCLAW_PROFILE ?? '').trim()
  if (profile !== '' && profile.toLowerCase() !== 'default' && profileName(profile)) {
    dir = path.join(home, `.openclaw-${profile}`)
  }
  const state = String(ctx.env?.OPENCLAW_STATE_DIR ?? '').trim()
  if (state !== '') {
    const moved = tilde(state, home)
    if (path.isAbsolute(moved)) dir = path.normalize(moved)
  }
  let file = path.join(dir, 'openclaw.json')
  const custom = String(ctx.env?.OPENCLAW_CONFIG_PATH ?? '').trim()
  if (custom !== '') {
    const chosen = tilde(custom, home)
    if (path.isAbsolute(chosen)) file = path.normalize(chosen)
  }
  return { dir, file }
}

export function openClawPath(ctx) {
  return openClawPaths(ctx).file
}

const LEFTOVER = new Set(['logs', 'log', 'debug', 'diagnostics', 'cache'])

function agentDir(dir) {
  let entries
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false
    try { return fs.statSync(dir).isDirectory() } catch { return false }
  }
  if (entries.length === 0) return true
  return entries.some(entry => {
    const name = entry.name
    if (name === 'skills' || name === '.DS_Store') return false
    return !(entry.isDirectory() && LEFTOVER.has(name.toLowerCase()))
  })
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

// openClawEntry is the selected model as OpenClaw is told it: id and name, no
// reasoning switch and no image input (this port knows neither), the fallback
// window openclaw.go gives a model whose context magpie doesn't know.
function modelEntry(have, model) {
  const entry = { id: model, name: model, reasoning: false, input: ['text'], contextWindow: WINDOW }
  if (!isObject(have)) return entry
  return { ...have, ...entry }
}

export const openclaw = {
  id: 'openclaw',
  name: 'OpenClaw',
  format: 'jsonc',
  path: openClawPath,
  detect(ctx) {
    let paths
    try { paths = openClawPaths(ctx) } catch { return false }
    if (isFile(paths.file)) return true
    if (agentDir(paths.dir)) return true
    return onPath(ctx, 'openclaw')
  },
  apply(ctx) {
    const file = openClawPath(ctx)
    const { v1, key } = gatewayOf(ctx)
    const model = modelId(ctx)
    const ref = `${PROVIDER}/${model}`

    const before = snapshotFile(file)
    const current = readJsonc(file)
    const root = current.value
    if (!isObject(root)) fail('ADAPTER_CONFIG_MALFORMED')
    if (Object.hasOwn(root, 'models') && !isObject(root.models)) fail('ADAPTER_CONFIG_MALFORMED')
    if (isObject(root.models) && Object.hasOwn(root.models, 'providers') && !isObject(root.models.providers)) {
      fail('ADAPTER_CONFIG_MALFORMED')
    }
    if (isObject(root.models?.providers) && Object.hasOwn(root.models.providers, PROVIDER)
      && !isObject(root.models.providers[PROVIDER])) {
      fail('ADAPTER_CONFIG_MALFORMED')
    }
    if (Object.hasOwn(root, 'agents') && !isObject(root.agents)) fail('ADAPTER_CONFIG_MALFORMED')
    if (isObject(root.agents) && Object.hasOwn(root.agents, 'defaults') && !isObject(root.agents.defaults)) {
      fail('ADAPTER_CONFIG_MALFORMED')
    }
    if (isObject(root.agents?.defaults) && Object.hasOwn(root.agents.defaults, 'modelPolicy')
      && !isObject(root.agents.defaults.modelPolicy)) {
      fail('ADAPTER_CONFIG_MALFORMED')
    }

    // only the keys magpie writes are replaced: the user's own keys in the
    // provider and in the model's entry are not read back and rewritten
    const prior = root.models?.providers?.[PROVIDER]
    const priorModel = Array.isArray(prior?.models)
      ? prior.models.find(item => isObject(item) && item.id === model)
      : null
    let text = current.text || '{}\n'
    text = editJson(text, [...PROVIDER_PATH, 'baseUrl'], v1)
    text = editJson(text, [...PROVIDER_PATH, 'api'], 'openai-completions')
    text = editJson(text, [...PROVIDER_PATH, 'apiKey'], key)
    text = editJson(text, [...PROVIDER_PATH, 'models'], [modelEntry(priorModel, model)])

    // the model OpenClaw runs on: a ref, or the primary of an object, as
    // `openclaw models set` writes it
    const defaults = root.agents?.defaults
    if (isObject(defaults?.model)) {
      text = editJson(text, ['agents', 'defaults', 'model', 'primary'], ref)
    } else {
      text = editJson(text, ['agents', 'defaults', 'model'], ref)
    }
    // `openclaw models set` adds the ref to agents.defaults.models, which a
    // config from before 2026.8.1 still reads as the models allowed
    if (isObject(defaults?.models) && !Object.hasOwn(defaults.models, ref)) {
      text = editJson(text, ['agents', 'defaults', 'models', ref], {})
    }
    // a non-empty modelPolicy.allow is the models allowed: magpie adds
    // "magpie/*" when nothing of magpie's is in it
    const allow = defaults?.modelPolicy?.allow
    if (Array.isArray(allow) && allow.length > 0) {
      const first = model.includes('/') ? model.slice(0, model.indexOf('/')) : model
      const ours = entry => entry === '*' || entry === ref || entry === ALLOW_ALL || entry === `${PROVIDER}/${first}/*`
      if (!allow.some(ours)) text = editJson(text, ['agents', 'defaults', 'modelPolicy', 'allow'], [...allow, ALLOW_ALL])
    }
    writeConfigText(file, text)
    return [{ file, format: 'jsonc', before }]
  },
}

export default openclaw
