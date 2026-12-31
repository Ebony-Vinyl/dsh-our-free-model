/**
 * Ante (antigma.ai), ported from Magpie's internal/agent/ante.go (revision
 * 3bf298e7, MIT).
 *
 * A provider of the user's own is an entry of ~/.ante/catalog.json's
 * `providers` map (ANTE_HOME moves the folder), laid over the providers Ante
 * ships. Magpie adds the entry "magpie" at the gateway's /v1 on
 * `wire_style: OpenAiCompatible`, with its models in `preferred_models`
 * (Ante's model picker), and starts sessions on it through settings.json's
 * `provider` and `model` — the catalog alone is not enough, because Ante
 * falls back to the first authenticated provider it ships.
 *
 * No auth block is written: the gateway listens on loopback and takes any
 * token from this machine, and Ante counts a provider with no `auth` as
 * authenticated. What the user put inside magpie's entry (auth,
 * http_headers, extra_body, a display_name) stays, as `theirsKept` keeps it;
 * only `preferred_models` is magpie's list. The per-model fields Ante can
 * take (display name, window, reply limit, effort ladder) come from Magpie's
 * catalog, which this port does not carry: a model is written with its id
 * alone rather than with invented limits.
 */
import fs from 'node:fs'
import path from 'node:path'
import { editConfig } from '../../../local-hub/agents/formats.mjs'
import { readConfig, restoreFile, snapshotFile, writeConfigText } from '../helpers.mjs'

const fail = code => { throw Object.assign(new Error(code), { code }) }

const PROVIDER = 'magpie'
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)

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
  return { v1: `${baseUrl.replace(/\/+$/, '')}/v1` }
}

function modelId(ctx) {
  const model = ctx.model
  if (typeof model !== 'string' || model.trim() === '') fail('ADAPTER_MODEL_REQUIRED')
  if (/[\0\r\n]/.test(model)) fail('ADAPTER_MODEL_INVALID')
  return model
}

// anteDir is the folder Ante keeps catalog.json and settings.json in:
// ANTE_HOME (trimmed, as ante.go reads it; a relative one is no folder the
// agent's config could be in), else ~/.ante.
export function anteDir(ctx) {
  const custom = String(ctx.env?.ANTE_HOME ?? '').trim()
  if (custom !== '' && path.isAbsolute(custom)) return path.normalize(custom)
  return path.join(ctx.home, '.ante')
}

export function antePath(ctx) {
  return path.join(anteDir(ctx), 'catalog.json')
}

export function anteSettingsPath(ctx) {
  return path.join(anteDir(ctx), 'settings.json')
}

function isFile(target) {
  try { return fs.statSync(target).isFile() } catch { return false }
}

// agent.go's agentDir: skills, .DS_Store and run-leftovers alone are no sign
// the agent is installed.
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

// anteProviderJSON is magpie's entry in Ante's catalog: the gateway's /v1 on
// OpenAiCompatible, the selected model in preferred_models. A routing group's
// efforts are the group's own to decide per turn, which is why no effort is
// written; here no effort is written for any model, since this port carries
// no catalog to say which levels a model takes.
function anteProvider(have, v1, model) {
  const entry = isObject(have) ? { ...have } : {}
  // display_name, base_url and wire_style are magpie's to say (theirsKept
  // keeps only the keys magpie writes none of); preferred_models is its list
  entry.display_name = 'magpie'
  entry.base_url = v1
  entry.wire_style = 'OpenAiCompatible'
  entry.preferred_models = [{ id: model }]
  return entry
}

export const ante = {
  id: 'ante',
  name: 'Ante',
  format: 'json',
  path: antePath,
  detect(ctx) {
    let dir
    try { dir = anteDir(ctx) } catch { return false }
    if (isFile(antePath(ctx))) return true
    if (agentDir(dir)) return true
    return onPath(ctx, 'ante')
  },
  apply(ctx) {
    const catalogFile = antePath(ctx)
    const settingsFile = anteSettingsPath(ctx)
    const { v1 } = gatewayOf(ctx)
    const model = modelId(ctx)

    const beforeCatalog = snapshotFile(catalogFile)
    const beforeSettings = snapshotFile(settingsFile)

    const catalog = readConfig(catalogFile, 'json')
    const root = catalog.value
    if (!isObject(root)) fail('ADAPTER_CONFIG_MALFORMED')
    if (Object.hasOwn(root, 'providers') && !isObject(root.providers)) fail('ADAPTER_CONFIG_MALFORMED')
    if (isObject(root.providers) && Object.hasOwn(root.providers, PROVIDER) && !isObject(root.providers[PROVIDER])) {
      fail('ADAPTER_CONFIG_MALFORMED')
    }

    const settings = readConfig(settingsFile, 'json')
    if (!isObject(settings.value)) fail('ADAPTER_CONFIG_MALFORMED')

    const entry = anteProvider(root.providers?.[PROVIDER], v1, model)
    let catalogText = catalog.text || '{}\n'
    catalogText = editJson(catalogText, ['providers', PROVIDER], entry)

    let settingsText = settings.text || '{}\n'
    settingsText = editJson(settingsText, ['provider'], PROVIDER)
    settingsText = editJson(settingsText, ['model'], model)

    try {
      writeConfigText(catalogFile, catalogText)
      writeConfigText(settingsFile, settingsText)
    } catch (error) {
      restoreFile(beforeSettings)
      restoreFile(beforeCatalog)
      throw error
    }
    return [
      { file: catalogFile, format: 'json', before: beforeCatalog },
      { file: settingsFile, format: 'json', before: beforeSettings },
    ]
  },
}

export default ante
