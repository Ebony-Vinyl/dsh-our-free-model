/**
 * Copilot CLI, ported from Magpie's internal/agent/agents.go (revision
 * 3bf298e7, MIT): copilot(), and copilot_byok.go's copilotFile, copilotList,
 * copilotOwn, copilotBlock and copilotWrite.
 *
 * Copilot CLI takes its own model providers from providers.json (BYOK,
 * `copilot help providers`):
 *
 *   {"providers": [{"name", "type", "baseUrl", "apiKey"}],
 *    "models":    [{"id", "provider", "name", "maxContextWindowTokens",
 *                   "maxPromptTokens", "maxOutputTokens"}]}
 *
 * and a model is picked as <provider>/<id> in settings.json's "model". It
 * needs no GitHub sign-in. magpie owns the entry named magpie in providers and
 * the model entries that name it; every other entry, and any other key the
 * file has, is the user's and stays. A file that does not parse, or whose
 * providers/models is not a list, is refused rather than written over.
 *
 * COPILOT_HOME moves the whole folder; COPILOT_PROVIDERS_CONFIG points at the
 * provider file itself. The catalog's name and token limits are what Go writes
 * into each model entry; this port carries no catalog, so the model's id is
 * its name and no limit is written (Copilot's own defaults stand, as they do
 * for a model the catalog says nothing of).
 *
 * Detection follows Go's: the settings.json, or the copilot command — not the
 * folder, which GitHub Copilot's JetBrains and VS Code plugins write too — and
 * a launcher an editor ships (VS Code 1.143's bin\copilot-shim) is not the
 * CLI.
 */
import fs from 'node:fs'
import path from 'node:path'
import { editConfig, parseConfig } from '../../../local-hub/agents/formats.mjs'
import { readConfig, restoreFile, snapshotFile, writeConfigText } from '../helpers.mjs'

const fail = code => { throw Object.assign(new Error(code), { code }) }

const PROVIDER = 'magpie'
const MAX_CONFIG = 2 * 1024 * 1024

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
  if (typeof model !== 'string' || model.trim() === '' || /[\0\r\n]/.test(model)) fail('ADAPTER_MODEL_INVALID')
  if (['__proto__', 'prototype', 'constructor'].includes(model)) fail('ADAPTER_MODEL_INVALID')
  return model
}

export function copilotLocations(ctx) {
  const dir = absoluteEnv(ctx, 'COPILOT_HOME') || path.join(ctx.home, '.copilot')
  return {
    dir,
    settings: path.join(dir, 'settings.json'),
    providers: absoluteEnv(ctx, 'COPILOT_PROVIDERS_CONFIG') || path.join(dir, 'providers.json'),
  }
}

function onPathPath(ctx, name) {
  const dirs = String(ctx.env?.PATH ?? '').split(path.delimiter).filter(Boolean)
  const extensions = ctx.platform === 'win32'
    ? String(ctx.env?.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
    : ['']
  for (const dir of dirs) {
    for (const extension of extensions) {
      try { if (fs.statSync(path.join(dir, name + extension)).isFile()) return path.join(dir, name + extension) } catch {}
    }
  }
  return ''
}

function isFile(target) {
  try { return fs.statSync(target).isFile() } catch { return false }
}

function commitHashName(name) {
  return /^[0-9a-f]{10}$/.test(name)
}

// editorLauncher: an editor's install is told by the product.json it keeps
// beside its program (VS Code 1.143's bin\copilot-shim), and only bin's own
// folder and the two above it are looked in, never further up.
function editorLauncher(bin) {
  let real = bin
  try { real = fs.realpathSync(bin) } catch {}
  let dir = path.dirname(path.resolve(real))
  for (let step = 0; step < 3; step++) {
    if (isFile(path.join(dir, 'product.json')) || isFile(path.join(dir, 'resources', 'app', 'product.json'))) return true
    let entries = []
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch {}
    for (const entry of entries) {
      if (entry.isDirectory() && commitHashName(entry.name) &&
          isFile(path.join(dir, entry.name, 'resources', 'app', 'product.json'))) return true
    }
    const up = path.dirname(dir)
    if (up === dir) break
    dir = up
  }
  return false
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

// copilotFile: providers.json as it is, a file that does not parse refused
// rather than taken as empty.
function readProviders(file) {
  let text
  try { text = fs.readFileSync(file, 'utf8') } catch (error) {
    if (error.code === 'ENOENT') return { exists: false, text: '', value: {} }
    throw error
  }
  if (text.length > MAX_CONFIG) fail('ADAPTER_CONFIG_TOO_LARGE')
  if (text.trim() === '') return { exists: true, text, value: {} }
  let value
  try { value = parseConfig(text, 'json') } catch { fail('ADAPTER_CONFIG_MALFORMED') }
  return { exists: true, text, value }
}

function listOf(value, key) {
  const list = value?.[key]
  if (list === undefined || list === null) return []
  if (!Array.isArray(list)) fail('ADAPTER_CONFIG_MALFORMED')
  return list
}

// mergeKept: want with each key of have that want lacks kept, objects in both
// merged alike (mergeTheirs).
function mergeKept(have, want) {
  if (!isObject(have)) return want
  const out = { ...want }
  for (const [key, value] of Object.entries(have)) {
    if (!Object.hasOwn(want, key)) { out[key] = value; continue }
    if (isObject(value) && isObject(want[key])) out[key] = mergeKept(value, want[key])
  }
  return out
}

function providerEntry(base, key) {
  return { name: PROVIDER, type: 'openai', baseUrl: `${base}/v1`, apiKey: key }
}

function modelEntry(model) {
  return { id: model, provider: PROVIDER, name: model }
}

function providersArray(current, entry) {
  const out = []
  let placed = false
  for (const item of current) {
    if (!isObject(item) || item.name !== PROVIDER) { out.push(item); continue }
    if (placed) continue
    placed = true
    out.push(mergeKept(item, entry))
  }
  if (!placed) out.push(entry)
  return out
}

function modelsArray(current, entry) {
  const out = []
  let first = -1
  for (const item of current) {
    if (isObject(item) && item.provider === PROVIDER) {
      if (first < 0) first = out.length
      continue
    }
    out.push(item)
  }
  if (first < 0) first = out.length
  out.splice(first, 0, entry)
  return out
}

export const copilot = {
  id: 'copilot',
  name: 'Copilot CLI',
  aliases: ['gh-copilot'],
  format: 'json',
  path(ctx) {
    return copilotLocations(ctx).settings
  },
  detect(ctx) {
    const files = copilotLocations(ctx)
    if (isFile(files.settings)) return true
    const bin = onPathPath(ctx, 'copilot')
    return bin !== '' && !editorLauncher(bin)
  },
  apply(ctx) {
    const files = copilotLocations(ctx)
    const { base, key } = gatewayOf(ctx)
    const model = modelId(ctx)
    const providers = readProviders(files.providers)
    const settings = readConfig(files.settings, 'jsonc')
    // A providers/models that is not a list is refused before any write.
    const currentProviders = listOf(providers.value, 'providers')
    const currentModels = listOf(providers.value, 'models')
    const snapshots = [snapshotFile(files.providers), snapshotFile(files.settings)]
    try {
      let text = providers.exists ? providers.text : '{}\n'
      if (text.trim() === '') text = '{}\n'
      text = editConfig(text, 'json', ['providers'], providersArray(currentProviders, providerEntry(base, key)))
      text = editConfig(text, 'json', ['models'], modelsArray(currentModels, modelEntry(model)))
      writeConfigText(files.providers, text)
      const settingsValue = settings.exists ? settings.text : '{}\n'
      writeConfigText(files.settings, editConfig(settingsValue, 'jsonc', ['model'], `${PROVIDER}/${model}`))
    } catch (error) {
      for (const before of [...snapshots].reverse()) restoreFile(before)
      throw error
    }
    return [
      { file: files.providers, format: 'json', before: snapshots[0] },
      { file: files.settings, format: 'jsonc', before: snapshots[1] },
    ]
  },
}

export default copilot
