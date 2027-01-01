/**
 * Craft Agents (lukilabs/craft-agents-oss), ported from Magpie's
 * internal/agent/craftagents.go (revision 3bf298e7, MIT).
 *
 * Craft keeps its model connections in config.json's `llmConnections`, in
 * its config folder ($CRAFT_CONFIG_DIR, else ~/.craft-agent), and starts new
 * sessions on the one `defaultLlmConnection` names. Magpie adds a keyless
 * connection of providerType pi_compat at the gateway's
 * /agent/craft-agents/v1 — the path names Craft, whose Pi sends no
 * User-Agent of its own, and authType "none" is what Craft itself saves for
 * an endpoint on this computer with no key (its Pi then sends the
 * placeholder "not-needed", which the gateway takes from loopback) — and
 * makes it the default, its picked model in the connection's list.
 *
 * Craft will not load a config.json without its `workspaces`, so a missing
 * or empty file is refused instead of made (open Craft once first), and one
 * without `workspaces` is left alone. An existing connection named magpie
 * keeps the name and the fields it was given in Craft, and a connection the
 * user already had stays as written; the journal snapshot puts the file back
 * byte for byte on disconnect.
 *
 * The model list is the picked model alone: Magpie's catalog, whose other
 * models Go lists too, is not part of this runtime.
 */
import fs from 'node:fs'
import path from 'node:path'
import { editConfig, parseConfig } from '../../../local-hub/agents/formats.mjs'
import { snapshotFile, writeConfigText } from '../helpers.mjs'

const fail = code => { throw Object.assign(new Error(code), { code }) }

const CONNECTIONS = 'llmConnections'
const DEFAULT = 'defaultLlmConnection'
const PROVIDER = 'magpie'

function isDir(target) {
  try { return fs.statSync(target).isDirectory() } catch { return false }
}

function isFile(target) {
  try { return fs.statSync(target).isFile() } catch { return false }
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function gatewayOf(ctx) {
  const baseUrl = ctx.gateway?.baseUrl
  const key = ctx.gateway?.key
  if (typeof baseUrl !== 'string' || baseUrl === '' || /[\0\r\n]/.test(baseUrl)) fail('ADAPTER_GATEWAY_UNAVAILABLE')
  if (typeof key !== 'string' || key === '' || /[\0\r\n]/.test(key)) fail('ADAPTER_GATEWAY_UNAVAILABLE')
  return baseUrl.replace(/\/+$/, '')
}

function modelId(ctx) {
  const model = ctx.model
  if (typeof model !== 'string' || model.trim() === '' || /[\0\r\n]/.test(model)) fail('ADAPTER_MODEL_REQUIRED')
  return model
}

// craftDir is Craft's config folder: $CRAFT_CONFIG_DIR, else ~/.craft-agent
// (paths.ts). The variable is taken whole, as Go takes it (`at.getenv`).
export function craftDir(ctx) {
  const custom = ctx.env?.CRAFT_CONFIG_DIR
  if (typeof custom === 'string' && custom !== '') return path.resolve(custom)
  return path.join(ctx.home, '.craft-agent')
}

export function craftPath(ctx) {
  return path.join(craftDir(ctx), 'config.json')
}

function plistId(bundle) {
  let text
  try { text = fs.readFileSync(path.join(bundle, 'Contents', 'Info.plist'), 'utf8') } catch { return null }
  const match = /<key>CFBundleIdentifier<\/key>\s*<string>([^<]+)<\/string>/.exec(text)
  return match ? match[1].trim() : ''
}

// craftApp is Craft's desktop app (electron-builder 0.15.8: appId
// com.lukilabs.craft-agent, productName Craft Agents). Its one-click NSIS
// installer puts the Windows build under %LOCALAPPDATA%\Programs, in the
// folder electron-builder names after the package with its "/" taken out
// (@craft-agentelectron). The installer's own registry key is not read.
function craftApp(ctx) {
  if (ctx.platform === 'darwin') {
    for (const root of ['/Applications', path.join(ctx.home, 'Applications')]) {
      const bundle = path.join(root, 'Craft Agents.app')
      if (!isDir(bundle)) continue
      const id = plistId(bundle)
      if (id === null || id === '' || id === 'com.lukilabs.craft-agent') return true
    }
    return false
  }
  if (ctx.platform === 'win32') {
    const local = absoluteEnv(ctx, 'LOCALAPPDATA') || path.join(ctx.home, 'AppData', 'Local')
    return isFile(path.join(local, 'Programs', '@craft-agentelectron', 'Craft Agents.exe'))
  }
  return false
}

function absoluteEnv(ctx, name) {
  const value = ctx.env?.[name]
  return typeof value === 'string' && value !== '' && path.isAbsolute(value) ? value : ''
}

function profileOf(value) {
  const list = value?.[CONNECTIONS]
  if (list === undefined || list === null) return []
  if (!Array.isArray(list)) fail('ADAPTER_CONFIG_SCHEMA')
  return list
}

// readCraft is config.json read through: a file that isn't there or holds
// nothing is no config Craft would load (it makes one on its first run), and
// one that doesn't parse is refused.
function readCraft(file) {
  let text
  try { text = fs.readFileSync(file, 'utf8') } catch (error) {
    if (error.code === 'ENOENT') return { exists: false, text: '', value: null }
    throw error
  }
  if (text.trim() === '') return { exists: true, text, value: null }
  try {
    return { exists: true, text, value: parseConfig(text, 'json') }
  } catch {
    fail('ADAPTER_CONFIG_MALFORMED')
  }
}

export const craftAgents = {
  id: 'craft-agents', name: 'Craft Agents', format: 'json',
  path: craftPath,
  detect(ctx) {
    return isDir(craftDir(ctx)) || craftApp(ctx)
  },
  apply(ctx) {
    const file = craftPath(ctx)
    const base = gatewayOf(ctx)
    const model = modelId(ctx)
    const current = readCraft(file)
    // Craft makes its config on its first run; one magpie made wouldn't load
    if (current.value === null) {
      fail('ADAPTER_CONFIG_MISSING')
    }
    const value = current.value
    if (!isObject(value) || !Array.isArray(value.workspaces)) fail('ADAPTER_CONFIG_SCHEMA')
    const connections = profileOf(value)
    const before = snapshotFile(file)
    const kept = []
    let existing = null
    for (const connection of connections) {
      if (!isObject(connection)) { kept.push(connection); continue }
      if (connection.slug === PROVIDER && connection.providerType === 'pi_compat') {
        if (existing === null) existing = connection
        continue
      }
      kept.push(connection)
    }
    const entry = { ...(existing ?? {}) }
    if (typeof entry.name !== 'string' || entry.name === '') entry.name = PROVIDER
    if (typeof entry.createdAt !== 'number') entry.createdAt = Date.now()
    const endpoint = isObject(entry.customEndpoint) ? { ...entry.customEndpoint } : {}
    endpoint.api = 'openai-completions'
    entry.customEndpoint = endpoint
    entry.slug = PROVIDER
    entry.providerType = 'pi_compat'
    entry.authType = 'none'
    entry.baseUrl = `${base}/agent/craft-agents/v1`
    entry.models = [{ id: model, name: model, shortName: model, description: '', provider: 'pi' }]
    entry.defaultModel = model
    entry.modelSelectionMode = 'userDefined3Tier'
    delete entry.piAuthProvider
    kept.push(entry)
    let text = current.text
    text = editConfig(text, 'json', [CONNECTIONS], kept)
    text = editConfig(text, 'json', [DEFAULT], PROVIDER)
    writeConfigText(file, text)
    return [{ file, format: 'json', before }]
  },
}

export default craftAgents
