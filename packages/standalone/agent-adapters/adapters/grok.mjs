/**
 * Grok Build (xAI's grok CLI), ported from Magpie's internal/agent/grok.go
 * (revision 3bf298e7, MIT).
 *
 * Grok keeps ~/.grok/config.toml ($GROK_HOME moves the folder): the model a
 * session starts with under `[models] default`, and models of the user's own
 * as `[model."<id>"]` tables. Magpie adds one such table per catalog model,
 * named "magpie/<provider>/<model>", pointing at the gateway's /v1 with
 * magpie's own key — a table without a key of its own would be sent the
 * user's xAI sign-in. A default picked in magpie also turns remote launch
 * campaigns off (`[features] campaigns = false`), which otherwise overwrite
 * models.default from above config.toml.
 *
 * Written here: the selected model's table with model, name, base_url,
 * api_key and api_backend, `[models] default` and `[features] campaigns`.
 * The window, the auto-compaction threshold and the reasoning ladder come
 * from Magpie's catalog, which this port does not carry, so they are omitted
 * rather than invented (Grok then uses its own defaults); `api_backend` is
 * chat_completions because no model's native API is known here. Keys the user
 * added to the table (context_window, a percent, their own name) stay.
 */
import fs from 'node:fs'
import path from 'node:path'
import { editConfig, parseConfig } from '../../../local-hub/agents/formats.mjs'
import { readConfig, snapshotFile, writeConfigText } from '../helpers.mjs'

const fail = code => { throw Object.assign(new Error(code), { code }) }

const PROVIDER = 'magpie'
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)

// The shared TOML editor refuses what it cannot splice (an inline table where
// a table is edited, say): its errors come back as the adapter's own codes.
function editToml(text, keys, value) {
  try { return editConfig(text, 'toml', keys, value) } catch (error) {
    if (error?.code === 'CONFIG_UNSUPPORTED_SYNTAX') fail('ADAPTER_CONFIG_UNSUPPORTED')
    if (error?.code === 'CONFIG_SCHEMA_CONFLICT') fail('ADAPTER_CONFIG_SCHEMA')
    if (error?.code === 'CONFIG_MALFORMED') fail('ADAPTER_CONFIG_MALFORMED')
    throw error
  }
}

// ensureTable writes an empty [name] table when the file has none, so the
// keys go in as a table the way grok.go writes them (and a second edit finds
// it). A `name = {…}` line is an inline table this editor does not splice
// into: it is refused rather than shadowed by a second definition.
function ensureTable(text, name) {
  const table = new RegExp(`^\\[\\s*"?${name}"?\\s*\\]\\s*$`, 'm')
  if (table.test(text)) return text
  const inline = new RegExp(`^\\s*"?${name}"?\\s*=`, 'm')
  if (inline.test(text)) fail('ADAPTER_CONFIG_UNSUPPORTED')
  return `${text === '' || text.endsWith('\n') ? text : `${text}\n`}[${name}]\n`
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

// grokDir is $GROK_HOME (absolute, as the Go `getenv` reads a folder
// variable), else ~/.grok.
export function grokDir(ctx) {
  const custom = String(ctx.env?.GROK_HOME ?? '').trim()
  if (custom !== '' && path.isAbsolute(custom)) return path.normalize(custom)
  return path.join(ctx.home, '.grok')
}

export function grokPath(ctx) {
  return path.join(grokDir(ctx), 'config.toml')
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

// grokTable is the table of magpie's model: what grok.go writes, over what
// the table already holds (an own name, a window, a percent stay).
function grokTable(have, model, v1, key) {
  const entry = isObject(have) ? { ...have } : {}
  entry.model = model
  entry.name = typeof entry.name === 'string' && entry.name.trim() !== '' ? entry.name : model
  entry.base_url = v1
  entry.api_key = key
  entry.api_backend = 'chat_completions'
  return entry
}

export const grok = {
  id: 'grok',
  name: 'Grok Build',
  format: 'toml',
  path: grokPath,
  detect(ctx) {
    let dir
    try { dir = grokDir(ctx) } catch { return false }
    if (isFile(grokPath(ctx))) return true
    // grok.go has no Bin: the command's name is other tools' too, and it
    // checks the binary's build info; here the folder is the evidence.
    return agentDir(dir)
  },
  apply(ctx) {
    const file = grokPath(ctx)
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

    const table = grokTable(root.model?.[ref], model, v1, key)
    let text = current.text
    text = editToml(text, ['model', ref], table)
    text = ensureTable(text, 'models')
    text = editToml(text, ['models', 'default'], ref)
    text = ensureTable(text, 'features')
    text = editToml(text, ['features', 'campaigns'], false)

    // the result is re-read before the first write: a table or key that is
    // not there is not written
    const check = parseConfig(text, 'toml')
    if (check?.model?.[ref]?.base_url !== v1 || check?.model?.[ref]?.api_key !== key
      || check?.models?.default !== ref || check?.features?.campaigns !== false) {
      fail('ADAPTER_CONFIG_MALFORMED')
    }
    writeConfigText(file, text)
    return [{ file, format: 'toml', before }]
  },
}

export default grok
