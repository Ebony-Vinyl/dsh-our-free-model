/**
 * JetBrains Air, ported from Magpie's internal/agent/air.go (revision
 * 3bf298e7, MIT): air(), airDir() and airAt().
 *
 * Air runs its own agents on the accounts signed in under Settings | Account |
 * AI Providers, with no base URL of its own to point at magpie. What it does
 * take is any agent that speaks the Agent Client Protocol, listed in acp.json
 * in its config folder:
 *
 *   {"agent_servers": {"<name>": {"command": ..., "args": [...], "env": {...}}}}
 *
 * and the models such an agent reports at session/new are its model menu. So
 * magpie adds an agent of its own there, "Magpie": OpenCode's ACP server
 * (`opencode acp`), handed with OPENCODE_CONFIG a config file magpie keeps
 * beside acp.json (magpie-opencode.json) that has magpie's provider, the model
 * a task starts on, and enabled_providers narrowed to magpie, so Air's menu
 * lists magpie's models alone. Air's own agents and their accounts are not
 * touched.
 *
 * The command is the OpenCode on PATH, else the one OpenCode's installer puts
 * in ~/.opencode/bin, else the newest an OpenCode a JetBrains IDE or Zed
 * installed from the ACP registry left in its own folder, given as a full path
 * since Air, an app, may not have the shell's PATH; with none found the entry
 * names `opencode` and the user is told to install it.
 *
 * The OpenCode config is magpie's own file: its provider block is rewritten
 * from the gateway each connect, with the file's other keys and any custom key
 * inside provider.magpie kept. A disconnect restores both files' bytes and
 * removes the one it created. air-ide (~/.jetbrains/acp.json) and WSL projects
 * (air_wsl.go) are other agents, not this one.
 */
import fs from 'node:fs'
import path from 'node:path'
import { editConfig } from '../../../local-hub/agents/formats.mjs'
import { readConfig, restoreFile, snapshotFile, writeConfigText } from '../helpers.mjs'

const fail = code => { throw Object.assign(new Error(code), { code }) }

const AGENT = 'Magpie'
const PROVIDER = 'magpie'
const SCHEMA = 'https://opencode.ai/config.json'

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

function isFile(target) {
  try { return fs.statSync(target).isFile() } catch { return false }
}

function isDir(target) {
  try { return fs.statSync(target).isDirectory() } catch { return false }
}

export function airDir(ctx) {
  if (ctx.platform === 'darwin') return path.join(ctx.home, 'Library', 'Application Support', 'JetBrains', 'Air')
  if (ctx.platform === 'win32') {
    return path.join(absoluteEnv(ctx, 'APPDATA') || path.join(ctx.home, 'AppData', 'Roaming'), 'JetBrains', 'Air')
  }
  return path.join(absoluteEnv(ctx, 'XDG_CONFIG_HOME') || path.join(ctx.home, '.config'), 'JetBrains', 'Air')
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

// agentDir: a folder an agent itself made. Skill installers make <folder>/skills
// for every agent they know; a folder holding nothing else is theirs.
function agentDir(target) {
  let entries
  try { entries = fs.readdirSync(target, { withFileTypes: true }) } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false
    return isDir(target)
  }
  if (entries.length === 0) return true
  return entries.some(entry => {
    if (entry.name === 'skills' || entry.name === '.DS_Store') return false
    return !(entry.isDirectory() && ['logs', 'log', 'debug', 'diagnostics', 'cache'].includes(entry.name.toLowerCase()))
  })
}

// acpOpenCode is an OpenCode a JetBrains IDE or Zed installed from the ACP
// registry, unpacked into the editor's own folder and on no PATH; the newest
// when there are several, "" when none.
function acpOpenCode(ctx, name) {
  const local = absoluteEnv(ctx, 'LOCALAPPDATA') || path.join(ctx.home, 'AppData', 'Local')
  const cache = absoluteEnv(ctx, 'XDG_CACHE_HOME') || path.join(ctx.home, '.cache')
  const data = absoluteEnv(ctx, 'XDG_DATA_HOME') || path.join(ctx.home, '.local', 'share')
  const patterns = ctx.platform === 'darwin'
    ? [
        path.join(ctx.home, 'Library', 'Caches', 'JetBrains'),
        path.join(ctx.home, 'Library', 'Application Support', 'Zed', 'external_agents', 'registry', 'opencode'),
      ]
    : ctx.platform === 'win32'
      ? [
          path.join(local, 'JetBrains'),
          path.join(local, 'Zed', 'external_agents', 'registry', 'opencode'),
        ]
      : [
          path.join(cache, 'JetBrains'),
          path.join(data, 'zed', 'external_agents', 'registry', 'opencode'),
        ]
  const [ideRoot, zedRoot] = patterns
  const candidates = []
  let idEntries = []
  try { idEntries = fs.readdirSync(ideRoot, { withFileTypes: true }) } catch {}
  for (const entry of idEntries) {
    if (!entry.isDirectory()) continue
    const base = path.join(ideRoot, entry.name, 'acp-agents', 'opencode')
    let versions = []
    try { versions = fs.readdirSync(base, { withFileTypes: true }) } catch {}
    for (const version of versions) if (version.isDirectory()) candidates.push(path.join(base, version.name, name))
  }
  let zedVersions = []
  try { zedVersions = fs.readdirSync(zedRoot, { withFileTypes: true }) } catch {}
  for (const version of zedVersions) if (version.isDirectory()) candidates.push(path.join(zedRoot, version.name, name))
  let best = ''
  let at = 0
  for (const candidate of candidates) {
    let stat
    try { stat = fs.statSync(candidate) } catch { continue }
    if (!stat.isFile()) continue
    if (best === '' || stat.mtimeMs > at) { best = candidate; at = stat.mtimeMs }
  }
  return best
}

// airOpenCode is the OpenCode Air is to start, as a full path, "" when there
// is none.
export function airOpenCode(ctx) {
  const found = onPathPath(ctx, 'opencode')
  if (found !== '') return path.resolve(found)
  const name = ctx.platform === 'win32' ? 'opencode.exe' : 'opencode'
  const installed = path.join(ctx.home, '.opencode', 'bin', name)
  if (isFile(installed)) return installed
  return acpOpenCode(ctx, name)
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

// mergeKept: want with each key of have that want lacks kept, objects in both
// merged alike; models is magpie's own.
function mergeKept(have, want) {
  if (!isObject(have)) return want
  const out = { ...want }
  for (const [key, value] of Object.entries(have)) {
    if (key === 'models') continue
    if (!Object.hasOwn(want, key)) { out[key] = value; continue }
    if (isObject(value) && isObject(want[key])) out[key] = mergeKept(value, want[key])
  }
  return out
}

function providerBlock(base, key, model) {
  return {
    npm: '@ai-sdk/openai-compatible',
    name: PROVIDER,
    options: { baseURL: `${base}/v1`, apiKey: key, setCacheKey: true },
    models: { [model]: { name: model, variants: {} } },
  }
}

function applyAir(ctx, dir) {
    const acp = path.join(dir, 'acp.json')
    const config = path.join(dir, 'magpie-opencode.json')
    const { base, key } = gatewayOf(ctx)
    const model = modelId(ctx)
    const ref = `${PROVIDER}/${model}`
    const acpCurrent = readConfig(acp, 'jsonc')
    const configCurrent = readConfig(config, 'jsonc')
    const snapshots = [snapshotFile(acp), snapshotFile(config)]
    try {
      const block = { ...providerBlock(base, key, model) }
      let configText = configCurrent.exists ? configCurrent.text : '{}\n'
      const kept = mergeKept(configCurrent.value?.provider?.[PROVIDER], block)
      // Go adds these keys at the file's top, last first; here each new key
      // goes in below the ones already written, which JSON reads the same.
      configText = editConfig(configText, 'jsonc', ['provider', PROVIDER], kept)
      configText = editConfig(configText, 'jsonc', ['enabled_providers'], [PROVIDER])
      configText = editConfig(configText, 'jsonc', ['small_model'], ref)
      configText = editConfig(configText, 'jsonc', ['model'], ref)
      configText = editConfig(configText, 'jsonc', ['$schema'], SCHEMA)
      writeConfigText(config, configText)
      const bin = airOpenCode(ctx) || 'opencode'
      const acpText = editConfig(acpCurrent.exists ? acpCurrent.text : '{}\n', 'jsonc', ['agent_servers', AGENT], {
        command: bin,
        args: ['acp'],
        env: { OPENCODE_CONFIG: config },
      })
      writeConfigText(acp, acpText)
    } catch (error) {
      for (const before of [...snapshots].reverse()) restoreFile(before)
      throw error
    }
    return [
      { file: config, format: 'jsonc', before: snapshots[1] },
      { file: acp, format: 'jsonc', before: snapshots[0] },
    ]
}

function jetBrainsSince(ctx, year, minor) {
  const base = ctx.platform === 'darwin' ? path.join(ctx.home, 'Library', 'Application Support', 'JetBrains')
    : ctx.platform === 'win32' ? path.join(ctx.env.APPDATA || path.join(ctx.home, 'AppData', 'Roaming'), 'JetBrains')
      : path.join(ctx.env.XDG_CONFIG_HOME || path.join(ctx.home, '.config'), 'JetBrains')
  try {
    return fs.readdirSync(base, { withFileTypes: true }).some(entry => {
      if (!entry.isDirectory()) return false
      const match = /^[A-Za-z]+(\d{4})\.(\d+)$/.exec(entry.name)
      if (!match) return false
      const y = Number(match[1]), n = Number(match[2])
      return y > year || (y === year && n >= minor)
    })
  } catch { return false }
}

export const air = {
  id: 'air',
  name: 'JetBrains Air',
  aliases: ['jetbrains-air'],
  format: 'json',
  path(ctx) {
    return path.join(airDir(ctx), 'acp.json')
  },
  detect(ctx) {
    const dir = airDir(ctx)
    if (fs.existsSync(path.join(dir, 'acp.json'))) return true
    return agentDir(dir)
  },
  apply(ctx) { return applyAir(ctx, airDir(ctx)) },
}

export const airIDE = {
  id: 'air-ide',
  name: 'Air (JetBrains IDEs)',
  aliases: ['air-in-ides', 'air-plugin', 'jetbrains-acp'],
  format: 'json',
  path(ctx) { return path.join(ctx.home, '.jetbrains', 'acp.json') },
  detect(ctx) {
    if (jetBrainsSince(ctx, 2026, 2)) return true
    try {
      const acp = JSON.parse(fs.readFileSync(path.join(ctx.home, '.jetbrains', 'acp.json'), 'utf8'))
      return acp?.agent_servers?.[AGENT]?.env?.OPENCODE_CONFIG === path.join(ctx.home, '.jetbrains', 'magpie-opencode.json')
    } catch { return false }
  },
  apply(ctx) { return applyAir(ctx, path.join(ctx.home, '.jetbrains')) },
}

export default air
