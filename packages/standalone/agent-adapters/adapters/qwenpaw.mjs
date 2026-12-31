/**
 * QwenPaw (agentscope-ai/QwenPaw, formerly CoPaw), ported from Magpie's
 * internal/agent/qwenpaw.go (revision 3bf298e7, MIT).
 *
 * Its working folder is QWENPAW_WORKING_DIR, else ~/.copaw when that legacy
 * folder is there, else ~/.qwenpaw; its secret folder is QWENPAW_SECRET_DIR
 * (from the environment or the working folder's .env), else "<working
 * folder>.secret". <working folder>/config.json lists the agents, and each
 * agent's <workspace_dir>/agent.json names its model:
 * `active_model: {provider_id, model}`.
 *
 * Providers are files under <secret folder>/providers: magpie writes
 * custom/magpie.json — OpenAI Chat at the gateway's /v1 with a key naming
 * QwenPaw and one model of extra_models for each of magpie's — and sets the
 * default agent's active_model to {provider_id: "magpie", model:
 * "<provider>/<model>"}. QwenPaw keeps api_key encrypted and takes one
 * written in plain text, encrypting it at its next start; a key already
 * encrypted there cannot be read back, so it is written again in plain text.
 *
 * What the user changed in magpie's provider in QwenPaw's console (a model's
 * window, the provider's headers) stays: only the keys qwenpawOwned /
 * qwenpawModelOwned name are magpie's, and an owned key the user overrode
 * (config_overrides) is theirs too. Model fields this port cannot know —
 * windows, reply limits, the thinking ladder — are left to QwenPaw's defaults
 * instead of invented. The backend check is the Go one: an agent on an ACP
 * backend doesn't run QwenPaw's model, so connecting it is refused.
 */
import fs from 'node:fs'
import path from 'node:path'
import { editConfig } from '../../../local-hub/agents/formats.mjs'
import { readConfig, restoreFile, snapshotFile, writeConfigText } from '../helpers.mjs'

const fail = code => { throw Object.assign(new Error(code), { code }) }

const PROVIDER = 'magpie'
const DEFAULT_AGENT = 'default'
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)

// The keys of one of magpie's models that are magpie's to say, unless the
// user changed one in QwenPaw (the model's config_overrides names it).
const MODEL_OWNED = [
  'id', 'name', 'source', 'supports_image', 'supports_multimodal', 'supports_tool_calling',
  'max_input_length', 'max_input_length_configured', 'max_output_length',
  'thinking_param_style', 'reasoning_effort_options',
]

// The shared JSON editor refuses a shape it cannot splice into; its errors
// come back as the adapter's own codes.
function editJson(text, keys, value) {
  try { return editConfig(text, 'json', keys, value) } catch (error) {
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

function exists(target) {
  try { fs.statSync(target); return true } catch { return false }
}

function isFile(target) {
  try { return fs.statSync(target).isFile() } catch { return false }
}

// qwenpawPath moves a folder variable as QwenPaw's own resolution does: "~"
// and "~/" are the user's home, anything else has to be a folder name that
// doesn't depend on the working folder.
function homePath(value, ctx) {
  const raw = value.trim()
  if (raw === '~') return ctx.home
  if (raw.startsWith('~/') || raw.startsWith('~\\')) return path.join(ctx.home, raw.slice(2))
  return path.isAbsolute(raw) ? path.normalize(raw) : ''
}

export function qwenpawWorking(ctx) {
  let dir = homePath(String(ctx.env?.QWENPAW_WORKING_DIR ?? ''), ctx)
  if (dir === '') {
    dir = path.join(ctx.home, '.qwenpaw')
    const legacy = path.join(ctx.home, '.copaw')
    if (exists(legacy)) dir = legacy
  }
  try { return fs.realpathSync(dir) } catch { return dir }
}

// dotenvValue is a variable's value in a .env file as python-dotenv reads
// one: KEY=value lines, an optional "export ", quotes, # for a comment; the
// last one wins.
function dotenvValue(file, name) {
  let text
  try { text = fs.readFileSync(file, 'utf8') } catch { return '' }
  let value = ''
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim().replace(/^export\s+/, '').trim()
    const at = trimmed.indexOf('=')
    if (at < 0 || trimmed.slice(0, at).trim() !== name) continue
    let raw = trimmed.slice(at + 1).trim()
    if (raw.length >= 2 && (raw[0] === '"' || raw[0] === "'")) {
      const end = raw.indexOf(raw[0], 1)
      if (end >= 0) raw = raw.slice(1, end)
    } else {
      const comment = raw.indexOf(' #')
      if (comment >= 0) raw = raw.slice(0, comment).trim()
    }
    value = raw
  }
  return value
}

export function qwenpawSecret(ctx, work) {
  let dir = homePath(String(ctx.env?.QWENPAW_SECRET_DIR ?? ''), ctx)
  if (dir === '') dir = homePath(dotenvValue(path.join(work, '.env'), 'QWENPAW_SECRET_DIR'), ctx)
  return dir === '' ? `${work}.secret` : dir
}

// qwenpawWorkspace is the default agent's workspace: agents.profiles.default.
// workspace_dir as config.json names it, else <working folder>/workspaces/
// default. A relative one is resolved under the working folder.
function qwenpawWorkspace(ctx, work) {
  let dir = ''
  try {
    const config = JSON.parse(fs.readFileSync(path.join(work, 'config.json'), 'utf8'))
    const raw = config?.agents?.profiles?.[DEFAULT_AGENT]?.workspace_dir
    if (typeof raw === 'string') {
      const wanted = homePath(raw, ctx)
      if (wanted !== '') dir = wanted
      else if (raw.trim() !== '') dir = path.resolve(work, raw.trim())
    }
  } catch {}
  return dir === '' ? path.join(work, 'workspaces', DEFAULT_AGENT) : dir
}

export function qwenpawDir(ctx) {
  return qwenpawWorking(ctx)
}

export function qwenpawPath(ctx) {
  const work = qwenpawWorking(ctx)
  return path.join(qwenpawWorkspace(ctx, work), 'agent.json')
}

export function qwenpawProviderPath(ctx) {
  const work = qwenpawWorking(ctx)
  return path.join(qwenpawSecret(ctx, work), 'providers', 'custom', `${PROVIDER}.json`)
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

// qwenpawBackend is the backend an agent.json names, "qwenpaw" when none.
function backendOf(value) {
  const raw = typeof value.backend === 'string' ? value.backend.trim() : ''
  return raw === '' ? 'qwenpaw' : raw
}

// qwenpawModelJSON is one of magpie's models as a model of QwenPaw's: every
// one is said to take tools, and none is said to see images or to think — a
// model's window, reply limit and level ladder are QwenPaw's defaults until
// this port carries Magpie's catalog.
function qwenpawModel(have, model) {
  const entry = {
    id: model,
    name: model,
    source: 'user',
    supports_image: false,
    supports_multimodal: false,
    supports_tool_calling: true,
  }
  if (!isObject(have)) return entry
  const overrides = Array.isArray(have.config_overrides)
    ? have.config_overrides.filter(item => typeof item === 'string')
    : []
  for (const [key, value] of Object.entries(have)) {
    if (!MODEL_OWNED.includes(key) || overrides.includes(key) || !Object.hasOwn(entry, key)) entry[key] = value
  }
  return entry
}

// qwenpawProviderJSON is magpie's provider file as it should be, from what is
// there: OpenAI Chat at the gateway's /v1, its key, and the selected model.
function qwenpawProvider(have, v1, key, model) {
  const out = isObject(have) ? { ...have } : {}
  const defaults = {
    enabled: true,
    support_model_discovery: false,
    support_connection_check: false,
    models: [],
    generate_kwargs: {},
    custom_headers: {},
    snapshot_schema_version: 2,
  }
  for (const [name, value] of Object.entries(defaults)) {
    if (!Object.hasOwn(out, name)) out[name] = value
  }
  const prior = Array.isArray(out.extra_models)
    ? out.extra_models.find(item => isObject(item) && item.id === model)
    : null
  out.id = PROVIDER
  out.name = PROVIDER
  out.base_url = v1
  out.chat_model = 'OpenAIChatModel'
  out.is_custom = true
  out.api_key = key
  out.extra_models = [qwenpawModel(prior, model)]
  return out
}

export const qwenpaw = {
  id: 'qwenpaw',
  name: 'QwenPaw',
  format: 'json',
  path: qwenpawPath,
  detect(ctx) {
    let work
    try { work = qwenpawWorking(ctx) } catch { return false }
    if (isFile(qwenpawPath(ctx))) return true
    if (agentDir(work)) return true
    return onPath(ctx, 'qwenpaw')
  },
  apply(ctx) {
    const agentFile = qwenpawPath(ctx)
    const providerFile = qwenpawProviderPath(ctx)
    const { v1, key } = gatewayOf(ctx)
    const model = modelId(ctx)

    const beforeAgent = snapshotFile(agentFile)
    const beforeProvider = snapshotFile(providerFile)
    if (!beforeAgent.existed) fail('ADAPTER_CONFIG_UNSUPPORTED')

    const agent = readConfig(agentFile, 'json')
    if (!isObject(agent.value)) fail('ADAPTER_CONFIG_MALFORMED')
    if (backendOf(agent.value) !== 'qwenpaw') fail('ADAPTER_CONFIG_UNSUPPORTED')

    const provider = readConfig(providerFile, 'json')
    if (!isObject(provider.value)) fail('ADAPTER_CONFIG_MALFORMED')

    const active = isObject(agent.value.active_model) ? { ...agent.value.active_model } : {}
    active.provider_id = PROVIDER
    active.model = model

    let agentText = agent.text
    agentText = editJson(agentText, ['active_model'], active)
    const providerText = `${JSON.stringify(qwenpawProvider(provider.value, v1, key, model), null, 2)}\n`

    try {
      writeConfigText(agentFile, agentText)
      writeConfigText(providerFile, providerText)
    } catch (error) {
      restoreFile(beforeProvider)
      restoreFile(beforeAgent)
      throw error
    }
    return [
      { file: agentFile, format: 'json', before: beforeAgent },
      { file: providerFile, format: 'json', before: beforeProvider },
    ]
  },
}

export default qwenpaw
