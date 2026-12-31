/**
 * Kigi, ported from Magpie's internal/agent/kigi.go (revision 3bf298e7,
 * MIT). Kigi is a community fork of Grok Build and keeps the same
 * config.toml in $KIGI_SHARE_DIR (else ~/.kigi): `[models] default`,
 * `[features] campaigns`, and one `[model."<id>"]` table per model.
 *
 * grokLikeIn() wires Kigi exactly as Grok Build (grok.go): a table named
 * "magpie/<model>" pointing at the gateway's /v1 with magpie's own key, the
 * default selected here, and remote campaign patches off so they cannot
 * overwrite that default. The catalog fields Grok Build also writes
 * (context_window, auto_compact_threshold_percent, reasoning_efforts) come
 * from Magpie's catalog, which this runtime does not carry: they are left as
 * the table has them rather than invented, and Kigi then uses its own
 * defaults. Keys the user added to the table stay.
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

function isFile(target) {
  try { return fs.statSync(target).isFile() } catch { return false }
}

// kigiDir is $KIGI_SHARE_DIR when it is an absolute folder (Go's place
// getenv ignores a relative one), else ~/.kigi.
export function kigiDir(ctx) {
  const custom = String(ctx.env?.KIGI_SHARE_DIR ?? '').trim()
  if (custom !== '' && path.isAbsolute(custom)) return path.normalize(custom)
  return path.join(ctx.home, '.kigi')
}

export function kigiPath(ctx) {
  return path.join(kigiDir(ctx), 'config.toml')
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

// kigiTable is the table of magpie's model: what grokLikeIn writes, over
// what the table already holds (an own name, window or percent stay).
function kigiTable(have, model, v1, key) {
  const entry = isObject(have) ? { ...have } : {}
  entry.model = model
  entry.name = typeof entry.name === 'string' && entry.name.trim() !== '' ? entry.name : model
  entry.base_url = v1
  entry.api_key = key
  entry.api_backend = 'chat_completions'
  return entry
}

export const kigi = {
  id: 'kigi',
  name: 'Kigi',
  aliases: ['kigi-cli'],
  format: 'toml',
  path: kigiPath,
  detect(ctx) {
    let dir
    try { dir = kigiDir(ctx) } catch { return false }
    if (isFile(kigiPath(ctx))) return true
    // grokLikeIn has no Bin: Kigi's folder is the evidence.
    return agentDir(dir)
  },
  apply(ctx) {
    const file = kigiPath(ctx)
    const { v1, key } = gatewayOf(ctx)
    const model = modelId(ctx)
    const ref = `${PROVIDER}/${model}`

    const before = snapshotFile(file)
    const current = readConfig(file, 'toml')
    const root = current.value
    if (!isObject(root)) fail('ADAPTER_CONFIG_MALFORMED')
    for (const name of ['model', 'models', 'features']) {
      if (Object.hasOwn(root, name) && !isObject(root[name])) fail('ADAPTER_CONFIG_MALFORMED')
    }
    if (isObject(root.model) && Object.hasOwn(root.model, ref) && !isObject(root.model[ref])) {
      fail('ADAPTER_CONFIG_MALFORMED')
    }

    const table = kigiTable(root.model?.[ref], model, v1, key)
    let text = current.text
    text = editToml(text, ['model', ref], table)
    text = editToml(text, ['models', 'default'], ref)
    text = editToml(text, ['features', 'campaigns'], false)

    const check = parseConfig(text, 'toml')
    if (check?.model?.[ref]?.base_url !== v1 || check?.model?.[ref]?.api_key !== key
      || check?.models?.default !== ref || check?.features?.campaigns !== false) {
      fail('ADAPTER_CONFIG_MALFORMED')
    }
    writeConfigText(file, text)
    return [{ file, format: 'toml', before }]
  },
}

export default kigi
