/**
 * AstrBot (AstrBotDevs/AstrBot), ported from Magpie's internal/agent/
 * astrbot.go (revision 3bf298e7, MIT).
 *
 * Every setting lives in <root>/data/cmd_config.json, where the root is
 * ASTRBOT_ROOT, else the desktop app's ~/.astrbot, else a folder `astrbot
 * init` marked with a .astrbot file (~, ~/astrbot, ~/AstrBot). Since 4.10 a
 * chat provider is two lists: `provider_sources` (an endpoint and its keys)
 * and `provider` (one model of a source). Magpie appends its own source at
 * the gateway's /v1 with a key naming AstrBot, one entry per model, and makes
 * the picked one AstrBot's default chat model — `agent_runner.config.model.
 * provider_id`, or `provider_settings.default_provider_id` in a file from
 * before agent_runner.
 *
 * The user's sources and models are left in place (the shared JSON editor
 * re-serializes the two lists, which is the only byte change outside magpie's
 * entries), and so is what the user changed in magpie's own entries in
 * AstrBot's WebUI: the keys of those entries that are not magpie's to say
 * stay as they are, as astrbotKeep leaves them. AstrBot writes the file with
 * a UTF-8 BOM, which is kept.
 *
 * Two refusals match the Go constructor: a file that is not there yet (start
 * AstrBot once), and one without `provider_sources` (AstrBot before 4.10).
 * AstrBot reads the file at start-up and writes it back whole on a WebUI
 * save, so it needs a restart after connecting.
 */
import fs from 'node:fs'
import path from 'node:path'
import { editConfig } from '../../../local-hub/agents/formats.mjs'
import { readConfig, snapshotFile, writeConfigText } from '../helpers.mjs'

const fail = code => { throw Object.assign(new Error(code), { code }) }

const PROVIDER = 'magpie'
const SOURCES = 'provider_sources'
const MODELS = 'provider'
const RUNNER_PICK = ['agent_runner', 'config', 'model', 'provider_id']
const LEGACY_PICK = ['provider_settings', 'default_provider_id']
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)

// The keys of magpie's entries that are magpie's to say; every other key of
// one is the user's to change in AstrBot's WebUI, and stays (astrbotKeep).
const SOURCE_OWNED = ['id', 'provider', 'type', 'provider_type', 'key', 'api_base']
const MODEL_OWNED = ['id', 'provider_source_id', 'model', 'modalities', 'max_context_tokens']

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

function isFile(target) {
  try { return fs.statSync(target).isFile() } catch { return false }
}

// astrbotRoot is the folder AstrBot keeps data/ in: ASTRBOT_ROOT (trimmed, as
// the Go `getenv` rejects a relative one), else the desktop app's ~/.astrbot
// when it has a config, else the home itself when ~/.astrbot is a file
// (`astrbot init` marked it), else ~/astrbot or ~/AstrBot where its README
// and a clone of its source put it, else the desktop app's.
export function astrbotRoot(ctx) {
  const custom = String(ctx.env?.ASTRBOT_ROOT ?? '').trim()
  if (custom !== '' && path.isAbsolute(custom)) return path.normalize(custom)
  const desktop = path.join(ctx.home, '.astrbot')
  if (isFile(path.join(desktop, 'data', 'cmd_config.json'))) return desktop
  if (isFile(desktop)) return ctx.home
  for (const name of ['astrbot', 'AstrBot']) {
    const root = path.join(ctx.home, name)
    if (isFile(path.join(root, 'data', 'cmd_config.json')) || isFile(path.join(root, '.astrbot'))) return root
  }
  return desktop
}

export function astrbotDir(ctx) {
  return path.join(astrbotRoot(ctx), 'data')
}

export function astrbotPath(ctx) {
  return path.join(astrbotDir(ctx), 'cmd_config.json')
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

// keep is astrbotKeep: want, with the keys of the entry of the same id
// already in the file that are not magpie's to say kept as they are.
function keep(have, want, owned) {
  const out = { ...want }
  if (!isObject(have)) return out
  for (const [key, value] of Object.entries(have)) {
    if (!owned.includes(key)) out[key] = value
  }
  return out
}

// astrbotSource is AstrBot's OpenAI Compatible template at the gateway's /v1,
// with a key naming AstrBot (its requests carry no User-Agent of its own).
function sourceEntry(have, v1, key) {
  return keep(have, {
    id: PROVIDER,
    provider: 'openai',
    type: 'openai_chat_completion',
    provider_type: 'chat_completion',
    enable: true,
    key: [key],
    api_base: v1,
    timeout: 120,
    proxy: '',
    custom_headers: {},
  }, SOURCE_OWNED)
}

// astrbotModel is one of magpie's models as an entry of AstrBot's provider
// list. Every one is said to take tools — AstrBot drops a model's tools when
// tool_use isn't in its modalities — and no model is said to see images,
// which this port's context cannot know. A window magpie doesn't know is 0,
// which has AstrBot look it up itself.
function modelEntry(have, model) {
  return keep(have, {
    id: `${PROVIDER}/${model}`,
    enable: true,
    provider_source_id: PROVIDER,
    model,
    modalities: ['text', 'tool_use'],
    custom_extra_body: {},
    max_context_tokens: 0,
  }, MODEL_OWNED)
}

export const astrbot = {
  id: 'astrbot',
  name: 'AstrBot',
  format: 'json',
  path: astrbotPath,
  detect(ctx) {
    let dir
    try { dir = astrbotDir(ctx) } catch { return false }
    if (isFile(astrbotPath(ctx))) return true
    if (agentDir(dir)) return true
    return onPath(ctx, 'astrbot')
  },
  apply(ctx) {
    const file = astrbotPath(ctx)
    const { v1, key } = gatewayOf(ctx)
    const model = modelId(ctx)

    const before = snapshotFile(file)
    if (!before.existed) fail('ADAPTER_CONFIG_UNSUPPORTED')
    const current = readConfig(file, 'json')
    const root = current.value
    if (!isObject(root)) fail('ADAPTER_CONFIG_MALFORMED')
    if (!Object.hasOwn(root, SOURCES)) fail('ADAPTER_CONFIG_UNSUPPORTED')
    if (!Array.isArray(root[SOURCES]) || !Array.isArray(root[MODELS])) fail('ADAPTER_CONFIG_SCHEMA')

    const priorSource = root[SOURCES].find(entry => isObject(entry) && entry.id === PROVIDER)
    const priorModel = root[MODELS].find(entry => isObject(entry) && entry.provider_source_id === PROVIDER && entry.id === `${PROVIDER}/${model}`)

    const sources = root[SOURCES].filter(entry => !(isObject(entry) && entry.id === PROVIDER))
    sources.push(sourceEntry(priorSource, v1, key))
    const models = root[MODELS].filter(entry => !(isObject(entry) && entry.provider_source_id === PROVIDER))
    models.push(modelEntry(priorModel, model))

    let text = current.text
    text = editJson(text, [SOURCES], sources)
    text = editJson(text, [MODELS], models)
    text = editJson(text, Object.hasOwn(root, 'agent_runner') ? RUNNER_PICK : LEGACY_PICK, `${PROVIDER}/${model}`)
    writeConfigText(file, text)
    return [{ file, format: 'json', before }]
  },
}

export default astrbot
