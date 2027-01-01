/**
 * OpenPencil (ZSeven-W/openpencil), ported from Magpie's
 * internal/agent/openpencil.go (revision 3bf298e7, MIT).
 *
 * OpenPencil's chat runs models through "builtin agents" of the user's own:
 * an Anthropic or OpenAI-compatible endpoint, a key and a model list, kept
 * in one settings.json in the platform config folder under openpencil.
 * magpie adds itself as the entry id "magpie", preset custom, kind
 * openai-compat, on the gateway's /v1 with its key. OpenPencil numbers its
 * own entries builtin-N and reads a picker value up to its second colon, so
 * the id matters.
 *
 * `version` is required (a file without it is set aside as corrupt and
 * OpenPencil then refuses to save; a version other than 1 has the whole file
 * ignored), so a file whose version magpie does not know is left byte-
 * identical. A file magpie makes carries version 1 and the entry. One model
 * is written as `model` alone: OpenPencil writes `models` only for two or
 * more, and v0.8.4 reads past it. The user's other entries and settings stay,
 * and so do the display name and on/off they gave magpie's entry.
 *
 * The catalog's model list is not carried, so `models` is not written for
 * the single selected model. OpenPencil rewrites the whole file when it
 * quits; Go refuses a change while it runs (where it can tell). A Node
 * adapter has no process listing here, so that guard is not ported and the
 * notice's advice still applies.
 */
import fs from 'node:fs'
import path from 'node:path'
import { editConfig } from '../../../local-hub/agents/formats.mjs'
import { readConfig, snapshotFile, writeConfigText } from '../helpers.mjs'

const fail = code => { throw Object.assign(new Error(code), { code }) }

const PROVIDER = 'magpie'
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)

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

function isFile(target) {
  try { return fs.statSync(target).isFile() } catch { return false }
}

// openPencilDir is Rust's dirs::config_dir() joined with openpencil
// (openPencilDirOn).
export function openPencilDir(ctx) {
  if (ctx.platform === 'darwin') {
    return path.join(ctx.home, 'Library', 'Application Support', 'openpencil')
  }
  if (ctx.platform === 'win32') {
    const appData = String(ctx.env?.APPDATA ?? '') || path.join(ctx.home, 'AppData', 'Roaming')
    return path.join(appData, 'openpencil')
  }
  const config = String(ctx.env?.XDG_CONFIG_HOME ?? '') || path.join(ctx.home, '.config')
  return path.join(config, 'openpencil')
}

export function openPencilPath(ctx) {
  return path.join(openPencilDir(ctx), 'settings.json')
}

function macBundle(ctx) {
  if (ctx.platform !== 'darwin') return false
  for (const folder of ['/Applications', '/System/Applications', path.join(ctx.home, 'Applications')]) {
    if (isDir(path.join(folder, 'OpenPencil.app'))) return true
  }
  return false
}

// openPencilWindowsApp is where its NSIS installer puts it
// (scripts/package-windows.nsi).
function windowsApp(ctx) {
  if (ctx.platform !== 'win32') return false
  for (const name of ['ProgramW6432', 'ProgramFiles']) {
    const dir = String(ctx.env?.[name] ?? '')
    if (dir !== '' && isFile(path.join(dir, 'OpenPencil', 'openpencil-desktop.exe'))) return true
  }
  return false
}

function openPencilAgents(value) {
  if (!isObject(value)) fail('ADAPTER_CONFIG_MALFORMED')
  if (value.version !== 1) fail('ADAPTER_CONFIG_UNSUPPORTED')
  if (!Object.hasOwn(value, 'builtin_agents') || value.builtin_agents === null) return []
  if (!Array.isArray(value.builtin_agents)) fail('ADAPTER_CONFIG_SCHEMA')
  return value.builtin_agents
}

function openPencilEntry(agents, model, v1, key) {
  const prior = agents.find(entry => isObject(entry) && entry.id === PROVIDER)
  const entry = {
    id: PROVIDER,
    preset: 'custom',
    display_name: typeof prior?.display_name === 'string' ? prior.display_name : 'magpie',
    kind: 'openai-compat',
    api_key: key,
    model,
    base_url: v1,
    enabled: typeof prior?.enabled === 'boolean' ? prior.enabled : true,
  }
  return entry
}

export const openpencil = {
  id: 'openpencil',
  name: 'OpenPencil',
  aliases: ['open-pencil', 'openpencil-desktop'],
  format: 'json',
  path: openPencilPath,
  detect(ctx) {
    try {
      if (isDir(openPencilDir(ctx))) return true
    } catch {}
    if (isDir(path.join(ctx.home, '.openpencil'))) return true
    return macBundle(ctx) || windowsApp(ctx)
  },
  apply(ctx) {
    const file = openPencilPath(ctx)
    const { v1, key } = gatewayOf(ctx)
    const model = modelId(ctx)

    const before = snapshotFile(file)
    const current = readConfig(file, 'json')
    const exists = current.exists && current.text.trim() !== ''
    const agents = exists ? openPencilAgents(current.value) : []
    const entry = openPencilEntry(agents, model, v1, key)

    const list = []
    let placed = false
    for (const item of agents) {
      if (isObject(item) && item.id === PROVIDER) {
        if (!placed) { list.push(entry); placed = true }
        continue
      }
      list.push(item)
    }
    if (!placed) list.push(entry)

    let text = exists ? current.text : '{}\n'
    if (!exists) text = editConfig(text, 'json', ['version'], 1)
    text = editConfig(text, 'json', ['builtin_agents'], list)
    if (text !== current.text) writeConfigText(file, text)
    return [{ file, format: 'json', before }]
  },
}

export default openpencil
