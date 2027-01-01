/**
 * LiveAgent (Stack-Cairn/LiveAgent), ported from Magpie's
 * internal/agent/liveagent.go (revision 3bf298e7, MIT).
 *
 * LiveAgent's v2 runs its model calls through K-brain, which keeps every
 * provider in one JSONC config.json: $LIVEAGENT_HOME, else $K_BRAIN_HOME
 * (each an absolute path), else the folder ~/.liveagent/data-dir.json points
 * to, else ~/.liveagent. Magpie adds its provider "magpie" there — type
 * codex with a requestFormat, the gateway's /v1, the gateway key, the model
 * picked, activeModels null (every model active) — and points an unset or
 * still-K-brain's-own default pick at it.
 *
 * An entry the user has already keeps its name, the request format they
 * picked, each model's other fields (K-brain's metadata), the models they
 * turned off and their order; a sync with nothing to change writes nothing.
 * A file K-brain wouldn't read as its providers (not an object, a top-level
 * models, one provider written bare) is left alone, as Go leaves it.
 *
 * Go also runs magpie-responses and magpie-anthropic, one per API a model is
 * served on natively (catalog.Model.APIs). This runtime has no catalog, so
 * every model goes on "magpie" on chat completions — Go's own fallback — and
 * a magpie-responses/magpie-anthropic entry magpie wrote there before is
 * taken out, as Go takes out a provider it has no model for. Go's "kept"
 * memory (a model the user deleted in LiveAgent staying out across syncs) is
 * not ported: this runtime only connects and disconnects, and disconnect
 * restores the file's bytes.
 */
import fs from 'node:fs'
import path from 'node:path'
import { editConfig, parseConfig } from '../../../local-hub/agents/formats.mjs'
import { snapshotFile, writeConfigText } from '../helpers.mjs'

const fail = code => { throw Object.assign(new Error(code), { code }) }

const PROVIDER = 'magpie'
const KINDS = [
  { key: 'magpie', api: 'openai-completions', type: 'codex', name: 'magpie' },
  { key: 'magpie-responses', api: 'openai-responses', type: 'codex', name: 'magpie · Responses' },
  { key: 'magpie-anthropic', api: 'anthropic-messages', type: 'claude_code', name: 'magpie · Anthropic' },
]
const OPENAI_FORMATS = ['openai-completions', 'openai-responses']
const DEMO = 'demo'
const DEMO_MODEL = 'model1'
const PICKS = [['defaultModel', 'defaultProvider'], ['compactModel', 'compactProvider'], ['taskModel', 'taskProvider']]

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
  return { base: baseUrl.replace(/\/+$/, ''), key }
}

function modelId(ctx) {
  const model = ctx.model
  if (typeof model !== 'string' || model.trim() === '' || /[\0\r\n]/.test(model)) fail('ADAPTER_MODEL_REQUIRED')
  return model
}

// liveAgentDir is $LIVEAGENT_HOME, else $K_BRAIN_HOME (each an absolute
// path, trimmed), else ~/.liveagent/data-dir.json's absolute folder (never
// ~/.liveagent itself), else ~/.liveagent (sessions.LiveAgentDirIn).
export function liveAgentDir(ctx) {
  for (const name of ['LIVEAGENT_HOME', 'K_BRAIN_HOME']) {
    const value = ctx.env?.[name]
    if (typeof value !== 'string') continue
    const trimmed = value.trim()
    if (trimmed !== '' && path.isAbsolute(trimmed)) return trimmed
  }
  const fallback = path.join(ctx.home, '.liveagent')
  let text
  try { text = fs.readFileSync(path.join(fallback, 'data-dir.json'), 'utf8') } catch { return fallback }
  let parsed
  try { parsed = JSON.parse(text) } catch { return fallback }
  const moved = parsed?.path
  if (typeof moved === 'string' && path.isAbsolute(moved) && path.resolve(moved) !== path.resolve(fallback)) return moved
  return fallback
}

export function liveAgentPath(ctx) {
  return path.join(liveAgentDir(ctx), 'config.json')
}

function liveAgentApp(ctx) {
  if (ctx.platform === 'darwin') {
    for (const root of ['/Applications', path.join(ctx.home, 'Applications')]) {
      if (isDir(path.join(root, 'LiveAgent.app'))) return true
    }
    return false
  }
  if (ctx.platform === 'win32') {
    for (const name of ['LOCALAPPDATA', 'ProgramW6432', 'ProgramFiles']) {
      const dir = absoluteEnv(ctx, name)
      if (dir !== '' && isFile(path.join(dir, 'LiveAgent', 'liveagent.exe'))) return true
    }
  }
  return false
}

// checkShape is liveAgentRead's refusal of a file K-brain wouldn't read as
// its providers: not an object, a top-level models, or one provider written
// bare.
function checkShape(value) {
  if (!isObject(value)) fail('ADAPTER_CONFIG_SCHEMA')
  if (Object.hasOwn(value, 'models')) fail('ADAPTER_CONFIG_SCHEMA')
  if (!Object.hasOwn(value, 'providers')) {
    for (const key of ['name', 'api', 'baseUrl', 'apiKey']) {
      if (Object.hasOwn(value, key)) fail('ADAPTER_CONFIG_SCHEMA')
    }
    return
  }
  const providers = value.providers
  if (providers !== null && !isObject(providers)) fail('ADAPTER_CONFIG_SCHEMA')
}

// readDocument is config.json with JSONC read through: a file that isn't
// there or holds nothing is no document, one that doesn't parse is
// ADAPTER_CONFIG_MALFORMED (readConfig would refuse an empty file, which
// K-brain writes as {} itself).
function readDocument(file) {
  let text
  try { text = fs.readFileSync(file, 'utf8') } catch (error) {
    if (error.code === 'ENOENT') return { exists: false, text: '', value: null }
    throw error
  }
  if (text.trim() === '') return { exists: true, text: '', value: null }
  try {
    return { exists: true, text, value: parseConfig(text, 'jsonc') }
  } catch {
    fail('ADAPTER_CONFIG_MALFORMED')
  }
}

function modelsOf(entry) {
  return isObject(entry) && Array.isArray(entry.models) ? entry.models.filter(isObject) : []
}

function priorOf(value) {
  const record = new Map()
  const off = new Set()
  const providers = isObject(value?.providers) ? value.providers : {}
  for (const kind of KINDS) {
    const entry = providers[kind.key]
    if (!isObject(entry)) continue
    const active = entry.activeModels
    for (const item of modelsOf(entry)) {
      if (typeof item.id !== 'string' || item.id === '') continue
      if (!record.has(item.id)) record.set(item.id, item)
      if (Array.isArray(active) && !active.includes(item.id)) off.add(item.id)
    }
  }
  return { record, off }
}

function mergeEntry(existing, model, base, key, prior) {
  const fresh = !isObject(existing)
  const old = fresh ? {} : existing
  const want = {
    name: 'magpie', type: 'codex', baseUrl: `${base}/v1`, api: 'openai-completions', apiKey: key,
    activeModels: null, models: [],
  }
  // the request format the user picked on an OpenAI provider stays
  let api = want.api
  if (!fresh && old.type === 'codex') {
    const current = typeof old.requestFormat === 'string' && old.requestFormat !== '' ? old.requestFormat : old.api
    if (OPENAI_FORMATS.includes(current)) api = current
  }
  want.api = api
  want.requestFormat = api
  const own = new Map()
  if (!fresh) for (const item of modelsOf(old)) if (typeof item.id === 'string' && item.id !== '') own.set(item.id, item)
  const record = own.get(model) ?? prior.record.get(model)
  want.models = [record ?? { id: model }]
  const off = prior.off.has(model)
  const active = []
  if (!fresh && Array.isArray(old.activeModels)) {
    for (const id of old.activeModels) {
      if (id === model && !off && !active.includes(id)) active.push(id)
    }
    if (!off && !active.includes(model)) active.push(model)
    want.activeModels = active
  } else if (off) {
    want.activeModels = []
  }
  const order = []
  if (!fresh && Array.isArray(old.modelOrder)) {
    for (const id of old.modelOrder) if (id === model && !order.includes(id)) order.push(id)
    if (!order.includes(model)) order.push(model)
    want.modelOrder = order
  } else {
    want.modelOrder = [model]
  }
  if (!fresh && old.name !== undefined) want.name = old.name
  return want
}

function defaultUnset(value, model, prov) {
  if (!isObject(value)) return true
  const picked = typeof value[model] === 'string' ? value[model] : ''
  const provider = typeof value[prov] === 'string' ? value[prov] : ''
  if (provider !== '' && provider !== DEMO) return false
  if (picked === '') return provider === ''
  if (picked !== DEMO_MODEL) return false
  const providers = isObject(value.providers) ? value.providers : {}
  for (const [key, entry] of Object.entries(providers)) {
    if (key === DEMO) {
      if (isObject(entry) && typeof entry.baseUrl === 'string' && entry.baseUrl.trim() !== '') return false
      continue
    }
    for (const item of modelsOf(entry)) if (item.id === DEMO_MODEL) return false
  }
  return true
}

export const liveAgent = {
  id: 'liveagent', name: 'LiveAgent', format: 'jsonc',
  path: liveAgentPath,
  detect(ctx) {
    return isDir(liveAgentDir(ctx)) || isDir(path.join(ctx.home, '.liveagent')) || liveAgentApp(ctx)
  },
  apply(ctx) {
    const file = liveAgentPath(ctx)
    const { base, key } = gatewayOf(ctx)
    const model = modelId(ctx)
    const current = readDocument(file)
    const value = current.value
    if (value !== null) checkShape(value)
    const before = snapshotFile(file)
    const providers = isObject(value?.providers) ? value.providers : {}
    const prior = priorOf(value)
    const entry = mergeEntry(providers[PROVIDER], model, base, key, prior)
    let text = current.text === '' ? '{}\n' : current.text
    text = editConfig(text, 'jsonc', ['providers', PROVIDER], entry)
    for (const kind of KINDS.slice(1)) {
      if (isObject(providers[kind.key])) text = editConfig(text, 'jsonc', ['providers', kind.key], undefined, true)
    }
    for (const [modelKey, providerKey] of PICKS) {
      const picked = isObject(value) ? value[providerKey] : ''
      if (typeof picked === 'string' && KINDS.some(kind => kind.key === picked) &&
        isObject(value) && value[modelKey] === model && picked !== PROVIDER) {
        text = editConfig(text, 'jsonc', [providerKey], PROVIDER)
      }
    }
    if (defaultUnset(value, 'defaultModel', 'defaultProvider')) {
      text = editConfig(text, 'jsonc', ['defaultModel'], model)
      text = editConfig(text, 'jsonc', ['defaultProvider'], PROVIDER)
    }
    if (isObject(value) && value.compactModel !== undefined &&
      defaultUnset(value, 'compactModel', 'compactProvider')) {
      text = editConfig(text, 'jsonc', ['compactModel'], model)
      text = editConfig(text, 'jsonc', ['compactProvider'], PROVIDER)
    }
    writeConfigText(file, text)
    return [{ file, format: 'jsonc', before }]
  },
}

export default liveAgent
