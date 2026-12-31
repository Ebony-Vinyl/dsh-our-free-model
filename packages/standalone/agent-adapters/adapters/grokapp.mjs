/**
 * Grok App, ported from Magpie's internal/agent/grokapp.go (revision
 * 3bf298e7, MIT). Grok App (Tauri) starts the grok CLI over ACP; its custom
 * "provider channels" live in
 * `$GROK_APP_HOME/agent-home/config.toml` (else the App's data folder) as
 * `[model.<id>]` tables, and a channel is used when `[models] default`
 * names it.
 *
 * grokApp adds magpie as the channel "magpie" only: base_url, its own key,
 * chat completions, app_provider_mode, app_models (a JSON string of the
 * model list) and app_efforts, which is what the App's Providers page
 * writes. It deliberately does not set `[models] default`: that key is the
 * App's route, and making it "magpie" from outside takes the App over
 * (the user presses Use on the provider in Settings › Account instead).
 * This port writes the selected model as the channel's model and the one
 * entry of app_models; the catalog's context window, vision flag and effort
 * levels are not carried, so `supports_reasoning_effort` is false and no
 * `context_window` (or an old one) is written, as Grok App's reader takes
 * those two bare.
 */
import fs from 'node:fs'
import path from 'node:path'
import { editConfig, parseConfig } from '../../../local-hub/agents/formats.mjs'
import { readConfig, snapshotFile, writeConfigText } from '../helpers.mjs'

const fail = code => { throw Object.assign(new Error(code), { code }) }

const PROVIDER = 'magpie'
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)

function editToml(text, keys, value) {
  try { return editConfig(text, 'toml', keys, value) } catch (error) {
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

function isDir(target) {
  try { return fs.statSync(target).isDirectory() } catch { return false }
}

// grokAppDir is the App's data folder: $GROK_APP_HOME, else where its
// directories crate puts it per system, else the App's own fallbacks when
// one of them is the folder that exists (grokAppDir).
export function grokAppDir(ctx) {
  const custom = String(ctx.env?.GROK_APP_HOME ?? '').trim()
  if (custom !== '') return path.resolve(custom)
  let dirs
  if (ctx.platform === 'darwin') {
    dirs = [
      path.join(ctx.home, 'Library', 'Application Support', 'com.grokapp.grok-app'),
      path.join(ctx.home, '.grok-app'),
    ]
  } else if (ctx.platform === 'win32') {
    const app = String(ctx.env?.APPDATA ?? '') || path.join(ctx.home, 'AppData', 'Roaming')
    dirs = [
      path.join(app, 'grokapp', 'grok-app', 'data'),
      path.join(app, 'grokapp', 'grok-app'),
      path.join(app, 'grok-app'),
    ]
  } else {
    const data = String(ctx.env?.XDG_DATA_HOME ?? '') || path.join(ctx.home, '.local', 'share')
    dirs = [path.join(data, 'grok-app'), path.join(ctx.home, '.grok-app')]
  }
  return dirs.find(dir => isDir(dir)) ?? dirs[0]
}

export function grokAppPath(ctx) {
  return path.join(grokAppDir(ctx), 'agent-home', 'config.toml')
}

// grokAppTable is the channel as grokApp's wire() writes it: the App's own
// keys, with the selected model as both the channel's model and app_models'
// one entry. A channel the user already has keeps every key magpie does not
// own; context_window and app_supports_vision are taken out because this
// port has no catalog to say the selected model has them.
function grokAppTable(have, model, v1, key) {
  const entry = isObject(have) ? { ...have } : {}
  entry.model = model
  entry.base_url = v1
  entry.name = 'magpie'
  entry.api_key = key
  entry.api_backend = 'chat_completions'
  entry.app_provider_mode = 'generic'
  entry.app_models = JSON.stringify([{ id: model, name: model }])
  entry.app_efforts = '[]'
  entry.supports_reasoning_effort = false
  delete entry.context_window
  delete entry.app_supports_vision
  return entry
}

export const grokApp = {
  id: 'grok-app',
  name: 'Grok App',
  aliases: ['grokapp'],
  format: 'toml',
  path: grokAppPath,
  detect(ctx) {
    try { return isDir(grokAppDir(ctx)) } catch { return false }
  },
  apply(ctx) {
    const file = grokAppPath(ctx)
    const { v1, key } = gatewayOf(ctx)
    const model = modelId(ctx)

    const before = snapshotFile(file)
    const current = readConfig(file, 'toml')
    const root = current.value
    if (!isObject(root)) fail('ADAPTER_CONFIG_MALFORMED')
    if (Object.hasOwn(root, 'models') && !isObject(root.models)) fail('ADAPTER_CONFIG_MALFORMED')
    if (Object.hasOwn(root, 'model') && !isObject(root.model)) fail('ADAPTER_CONFIG_MALFORMED')
    if (isObject(root.model) && Object.hasOwn(root.model, PROVIDER) && !isObject(root.model[PROVIDER])) {
      fail('ADAPTER_CONFIG_MALFORMED')
    }

    const table = grokAppTable(root.model?.[PROVIDER], model, v1, key)
    let text = current.text || ''
    text = editToml(text, ['model', PROVIDER], table)

    const check = parseConfig(text, 'toml')
    if (check?.model?.[PROVIDER]?.base_url !== v1 || check?.model?.[PROVIDER]?.api_key !== key
      || check?.model?.[PROVIDER]?.model !== model) {
      fail('ADAPTER_CONFIG_MALFORMED')
    }
    writeConfigText(file, text)
    return [{ file, format: 'toml', before }]
  },
}

export default grokApp
