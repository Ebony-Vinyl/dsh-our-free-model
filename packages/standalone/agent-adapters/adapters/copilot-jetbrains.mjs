/**
 * GitHub Copilot in JetBrains IDEs, ported from Magpie's
 * internal/agent/copilotjetbrains.go (revision 3bf298e7, MIT).
 *
 * The github-copilot-intellij plugin keeps no provider of its own: it asks
 * the copilot-language-server it bundles, which keeps every Bring Your Own Key
 * provider in one JSON object — byok.json under $XDG_CONFIG_HOME/github-copilot
 * when that is set and absolute, %APPDATA%-less ~/AppData/Local/github-copilot
 * on Windows, ~/.config/github-copilot elsewhere — read again at every use.
 *
 * A custom endpoint provider is three keys there, as the server's own
 * saveCustomProviderConfig and saveModel write them:
 *   "magpie-provider-config": {"groupName": "magpie", "apiType": "chatCompletions"}
 *   "magpie-api-key": "<the key, in plain text>"
 *   "magpie-models-config": {"<model id>": {"deploymentUrl": …, "isRegistered": true,
 *     "isCustomModel": true, "modelCapabilities": {…}}}
 *
 * Copilot's agent mode lists only models that call tools, so toolCalling is
 * always on. A model the user hid in the IDE's Manage Models (isRegistered
 * false) stays hidden, as Go keeps it hidden. The window and the reply cap are
 * the server's own defaults for a custom endpoint: Magpie's catalog, which
 * this port does not carry, is what fills them at home.
 */
import fs from 'node:fs'
import path from 'node:path'
import { editConfig } from '../../../local-hub/agents/formats.mjs'
import { readConfig, snapshotFile, writeConfigText } from '../helpers.mjs'

const fail = code => { throw Object.assign(new Error(code), { code }) }

const PROVIDER = 'magpie'
const PLUGIN = 'github-copilot-intellij'
const CONFIG_KEY = `${PROVIDER}-provider-config`
const API_KEY_KEY = `${PROVIDER}-api-key`
const MODELS_KEY = `${PROVIDER}-models-config`
const WINDOW = 128000
const OUTPUT = 16000

export function copilotJetBrainsPath(ctx) {
  const xdg = absoluteEnv(ctx, 'XDG_CONFIG_HOME')
  if (xdg !== '') return path.join(xdg, 'github-copilot', 'byok.json')
  if (ctx.platform === 'win32') return path.join(ctx.home, 'AppData', 'Local', 'github-copilot', 'byok.json')
  return path.join(ctx.home, '.config', 'github-copilot', 'byok.json')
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
  if (typeof model !== 'string' || model.trim() === '' || /[\0\r\n]/.test(model)) fail('ADAPTER_MODEL_INVALID')
  if (['__proto__', 'prototype', 'constructor'].includes(model)) fail('ADAPTER_MODEL_INVALID')
  return model
}

function onPath(ctx, names) {
  const dirs = String(ctx.env?.PATH ?? '').split(path.delimiter).filter(Boolean)
  const extensions = ctx.platform === 'win32'
    ? String(ctx.env?.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
    : ['']
  for (const dir of dirs) {
    for (const name of names) {
      for (const extension of extensions) {
        try { if (fs.statSync(path.join(dir, name + extension)).isFile()) return true } catch {}
      }
    }
  }
  return false
}

function isDirectory(target) {
  try { return fs.statSync(target).isDirectory() } catch { return false }
}

function directories(target) {
  try {
    return fs.readdirSync(target, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => path.join(target, entry.name))
  } catch {
    return []
  }
}

// Go reads the plugins folder of an IDE's config folder on macOS and Windows,
// and the IDE's data folder itself on Linux.
function pluginRoot(ctx) {
  if (ctx.platform === 'darwin') return { base: path.join(ctx.home, 'Library', 'Application Support'), sub: 'plugins' }
  if (ctx.platform === 'win32') {
    return { base: absoluteEnv(ctx, 'APPDATA') || path.join(ctx.home, 'AppData', 'Roaming'), sub: 'plugins' }
  }
  return { base: absoluteEnv(ctx, 'XDG_DATA_HOME') || path.join(ctx.home, '.local', 'share'), sub: '' }
}

function pluginInstalled(ctx) {
  const { base, sub } = pluginRoot(ctx)
  for (const vendor of ['JetBrains', 'Google']) {
    for (const ide of directories(path.join(base, vendor))) {
      if (isDirectory(sub === '' ? path.join(ide, PLUGIN) : path.join(ide, sub, PLUGIN))) return true
    }
  }
  return false
}

function wired(ctx) {
  try { return readConfig(copilotJetBrainsPath(ctx), 'json').value[CONFIG_KEY] !== undefined } catch { return false }
}

function modelsConfig(value, model, url) {
  const existing = value?.[MODELS_KEY]
  const out = Object.create(null)
  if (existing && typeof existing === 'object' && !Array.isArray(existing)) {
    for (const [id, entry] of Object.entries(existing)) out[id] = entry
  }
  const prior = out[model]
  out[model] = {
    deploymentUrl: url,
    isRegistered: !(prior && typeof prior === 'object' && prior.isRegistered === false),
    isCustomModel: true,
    modelCapabilities: {
      name: model,
      maxInputTokens: WINDOW,
      maxOutputTokens: OUTPUT,
      toolCalling: true,
      vision: false,
    },
  }
  return out
}

export const copilotJetBrains = {
  id: 'copilot-jetbrains',
  name: 'Copilot (JetBrains)',
  format: 'json',
  path: copilotJetBrainsPath,
  detect(ctx) {
    if (pluginInstalled(ctx)) return true
    if (wired(ctx)) return true
    return onPath(ctx, ['idea', 'pycharm', 'goland'])
  },
  apply(ctx) {
    const file = copilotJetBrainsPath(ctx)
    const { base, key } = gatewayOf(ctx)
    const model = modelId(ctx)
    const before = snapshotFile(file)
    const current = readConfig(file, 'json')
    let text = current.exists ? current.text : '{}\n'
    text = editConfig(text, 'json', [CONFIG_KEY], { groupName: PROVIDER, apiType: 'chatCompletions' })
    text = editConfig(text, 'json', [API_KEY_KEY], key)
    text = editConfig(text, 'json', [MODELS_KEY], modelsConfig(current.value, model, `${base}/v1/chat/completions`))
    writeConfigText(file, text)
    return [{ file, format: 'json', before }]
  },
}
