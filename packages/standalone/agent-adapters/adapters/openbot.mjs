/**
 * OpenBot (nightly-labs/openbot), ported from Magpie's
 * internal/agent/openbot.go (revision 3bf298e7, MIT).
 *
 * OpenBot is an Electron workspace whose model picker lists the user's own
 * OpenAI-compatible endpoints in `openbot-custom-providers-v1.json` in
 * Electron's userData folder. An entry has id, name, baseUrl, models and a
 * `secret` (key and headers sealed with Electron's safeStorage, which magpie
 * does not open). magpie's entry is keyless: OpenBot hands it to OpenCode
 * without a key and the gateway accepts a keyless request from this
 * computer, naming the agent in the path (/agent/openbot/v1) so the request
 * is counted as OpenBot's.
 *
 * `version` must be 1: a file OpenBot cannot parse leaves it with no
 * endpoints and refuses every save, so a file magpie cannot read the same
 * way is left byte-identical. Its list decoders fail closed, so a model id
 * or a window OpenBot would not take empties the whole list: this port
 * writes the selected model only when its id fits OpenBot's isAgentModel
 * pattern and the composed `magpie/<id>` length, with no contextWindow (the
 * catalog's window is not carried); otherwise the entry lists no models.
 * The user's other entries stay, and so do the name, harness and key they
 * gave magpie's entry.
 */
import fs from 'node:fs'
import path from 'node:path'
import { editConfig } from '../../../local-hub/agents/formats.mjs'
import { readConfig, snapshotFile, writeConfigText } from '../helpers.mjs'

const fail = code => { throw Object.assign(new Error(code), { code }) }

const PROVIDER = 'magpie'
const FILE = 'openbot-custom-providers-v1.json'
const MODEL_ID = /^[A-Za-z0-9._:/\[\],=-]+$/
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)

function gatewayOf(ctx) {
  const baseUrl = ctx.gateway?.baseUrl
  const key = ctx.gateway?.key
  if (typeof baseUrl !== 'string' || baseUrl === '' || /[\0\r\n]/.test(baseUrl)) fail('ADAPTER_GATEWAY_UNAVAILABLE')
  if (typeof key !== 'string' || key === '' || /[\0\r\n]/.test(key)) fail('ADAPTER_GATEWAY_UNAVAILABLE')
  return { base: baseUrl.replace(/\/+$/, '') }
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

function isFile(target) {
  try { return fs.statSync(target).isFile() } catch { return false }
}

// openBotDir is Electron's userData folder: app data joined with the
// product name (openBotDirOn).
export function openBotDir(ctx) {
  if (ctx.platform === 'darwin') {
    return path.join(ctx.home, 'Library', 'Application Support', 'OpenBot')
  }
  if (ctx.platform === 'win32') {
    const appData = String(ctx.env?.APPDATA ?? '') || path.join(ctx.home, 'AppData', 'Roaming')
    return path.join(appData, 'OpenBot')
  }
  const config = String(ctx.env?.XDG_CONFIG_HOME ?? '') || path.join(ctx.home, '.config')
  return path.join(config, 'OpenBot')
}

export function openBotPath(ctx) {
  return path.join(openBotDir(ctx), FILE)
}

function macBundle(ctx) {
  if (ctx.platform !== 'darwin') return false
  for (const folder of ['/Applications', '/System/Applications', path.join(ctx.home, 'Applications')]) {
    if (isDir(path.join(folder, 'OpenBot.app'))) return true
  }
  return false
}

// openBotWindowsApp checks where its installer puts it for one user
// (%LOCALAPPDATA%\Programs) or for all of them, under either spelling.
function windowsApp(ctx) {
  if (ctx.platform !== 'win32') return false
  const dirs = []
  const local = String(ctx.env?.LOCALAPPDATA ?? '')
  if (local !== '') dirs.push(path.join(local, 'Programs'))
  for (const name of ['ProgramW6432', 'ProgramFiles']) {
    const dir = String(ctx.env?.[name] ?? '')
    if (dir !== '') dirs.push(dir)
  }
  for (const dir of dirs) {
    for (const name of ['OpenBot', 'openbot']) {
      if (isFile(path.join(dir, name, 'OpenBot.exe'))) return true
    }
  }
  return false
}

function openBotProviders(value) {
  if (!isObject(value)) fail('ADAPTER_CONFIG_MALFORMED')
  if (value.version !== 1) fail('ADAPTER_CONFIG_UNSUPPORTED')
  if (!Array.isArray(value.providers)) fail('ADAPTER_CONFIG_MALFORMED')
  return value.providers
}

function openBotEntry(providers, model, base) {
  const prior = providers.find(entry => isObject(entry) && entry.id === PROVIDER)
  const ids = []
  if (model.length <= 128 && PROVIDER.length + 1 + model.length <= 160 && MODEL_ID.test(model)) ids.push(model)
  const entry = {
    id: PROVIDER,
    name: typeof prior?.name === 'string' && prior.name !== '' ? prior.name : 'magpie',
    baseUrl: `${base}/agent/openbot/v1`,
    models: ids.map(id => ({ id, name: id })),
    secret: typeof prior?.secret === 'string' ? prior.secret : null,
  }
  if (typeof prior?.harness === 'string') entry.harness = prior.harness
  return entry
}

export const openbot = {
  id: 'openbot',
  name: 'OpenBot',
  aliases: ['open-bot'],
  format: 'json',
  path: openBotPath,
  detect(ctx) {
    try { if (isDir(openBotDir(ctx))) return true } catch {}
    return macBundle(ctx) || windowsApp(ctx)
  },
  apply(ctx) {
    const file = openBotPath(ctx)
    const { base } = gatewayOf(ctx)
    const model = modelId(ctx)

    const before = snapshotFile(file)
    const current = readConfig(file, 'json')
    const exists = current.exists && current.text.trim() !== ''
    const providers = exists ? openBotProviders(current.value) : []
    const entry = openBotEntry(providers, model, base)

    const list = []
    let placed = false
    for (const item of providers) {
      if (isObject(item) && item.id === PROVIDER) {
        if (!placed) { list.push(entry); placed = true }
        continue
      }
      list.push(item)
    }
    if (!placed) list.push(entry)

    let text = exists ? current.text : '{}\n'
    if (!exists) text = editConfig(text, 'json', ['version'], 1)
    text = editConfig(text, 'json', ['providers'], list)
    if (text !== current.text) writeConfigText(file, text)
    return [{ file, format: 'json', before }]
  },
}

export default openbot
