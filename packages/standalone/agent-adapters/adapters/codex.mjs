/**
 * Codex, ported from Magpie's internal/agent/codex.go and codex_profile.go
 * (revision 3bf298e7, MIT).
 *
 * Magpie makes Codex a provider of its own by writing one table, the model
 * it starts on and the provider it uses (codexIn's putProvider and set):
 *
 *   model_provider = "magpie"; model = <model>
 *
 *   [model_providers.magpie]
 *   name = "magpie"; base_url = <gateway>/v1; wire_api = "responses"
 *   experimental_bearer_token = <key>
 *   http_headers = { x-openai-actor-authorization = "magpie" }
 *
 * The actor header is what makes Codex offer its built-in tools (image_gen)
 * to the provider. Go writes the table's headers inline and moves them into
 * an existing [model_providers.magpie.http_headers] table when the config
 * has one; this port writes each key of the table on its own, so a table
 * the user added keys to keeps them, and adds the header object only where
 * the table has no http_headers at all (a table's header file is left as it
 * is: the one functional gap is that model may lose Codex's image tool).
 *
 * Codex never loads a config that names a model_provider without its table
 * ("Model provider `magpie` not found"), so both are written together, and
 * model_catalog_json naming magpie's list file is taken out (Go's dropList
 * and unnameGoneList): a missing list keeps Codex from loading its config at
 * all, and one this port cannot refresh would offer stale models. This port
 * does not write magpie-models.json — the list needs
 * Magpie's catalog (codexcat.CatalogUsed: windows, efforts, tiers) — so
 * Codex's /model keeps its own list and the selected model still runs;
 * openai_base_url is pointed at the gateway only where it is unset, as Go
 * does, so a thread started on Codex's built-in provider reaches magpie.
 *
 * Not ported: the beside-the-sign-in wiring (openai_base_url with Codex
 * still on "openai"), which Go chooses by reading auth.json and the Codex
 * app's account state, and requires_openai_auth, its counterpart for the
 * app's ChatGPT identity. This port always writes magpie as the provider:
 * the Codex app then shows magpie as the account where Go would have kept
 * the ChatGPT one. codex -p magpie (codexProfileIn, a Magpie setting),
 * subagent/memories/compaction settings and Codex's thread database are
 * outside a file-only connect too.
 */
import fs from 'node:fs'
import path from 'node:path'
import { editConfig } from '../../../local-hub/agents/formats.mjs'
import { readConfig, snapshotFile, writeConfigText } from '../helpers.mjs'

const fail = code => { throw Object.assign(new Error(code), { code }) }

const PROVIDER = 'magpie'
const CATALOGS = ['magpie-models.json', 'magpie-desktop-models.json']

export function codexDir(ctx) {
  const custom = absoluteEnv(ctx, 'CODEX_HOME')
  return custom !== '' ? custom : path.join(ctx.home, '.codex')
}

export function codexPath(ctx) {
  return path.join(codexDir(ctx), 'config.toml')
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

function modelOf(ctx) {
  const model = ctx.model
  if (typeof model !== 'string' || model.trim() === '' || /[\0\r\n]/.test(model)) fail('ADAPTER_MODEL_INVALID')
  return model
}

const LEFTOVER = new Set(['logs', 'log', 'debug', 'diagnostics', 'cache'])

function agentDir(dir, own) {
  let entries
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch {
    try { return fs.statSync(dir).isDirectory() } catch { return false }
  }
  if (entries.length === 0) return true
  return entries.some(entry => {
    const name = entry.name
    if (name === 'skills' || name === '.DS_Store') return false
    if (entry.isDirectory() && LEFTOVER.has(name.toLowerCase())) return false
    return !(!entry.isDirectory() && own.includes(name))
  })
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

function statTaken(target) {
  let current = path.resolve(target)
  for (;;) {
    try { return !fs.statSync(current).isDirectory() } catch {}
    const parent = path.dirname(current)
    if (parent === current) return false
    current = parent
  }
}

/** magpieCatalog: a model_catalog_json that names a list magpie writes. */
function magpieCatalog(value) {
  if (typeof value !== 'string' || value === '') return false
  return CATALOGS.includes(path.basename(value))
}

export const codex = {
  id: 'codex',
  name: 'Codex',
  format: 'toml',
  path: codexPath,
  detect(ctx) {
    const dir = codexDir(ctx)
    if (statTaken(dir)) return false
    try { if (fs.existsSync(codexPath(ctx))) return true } catch {}
    if (agentDir(dir, ['auth.json'])) return true
    return onPath(ctx, ['codex'])
  },
  apply(ctx) {
    const { base, key } = gatewayOf(ctx)
    const model = modelOf(ctx)
    const file = codexPath(ctx)
    const current = readConfig(file, 'toml')
    let text = current.exists ? current.text : ''
    // A top-level key has to end its own line; the editor inserts before the
    // first table, so a file without a trailing newline gets one first.
    if (text !== '' && !text.endsWith('\n')) text += text.includes('\r\n') ? '\r\n' : '\n'
    // magpie's own list is neither written nor kept: a stale one would offer
    // models this gateway may not serve, and a missing one keeps Codex from
    // loading its config at all (Go's dropList and unnameGoneList)
    if (magpieCatalog(current.value.model_catalog_json)) {
      text = editConfig(text, 'toml', ['model_catalog_json'], undefined, true)
    }
    // the top-level keys first: the shared editor inserts them before the
    // first table, and the table magpie adds goes after them
    text = editConfig(text, 'toml', ['model_provider'], PROVIDER)
    text = editConfig(text, 'toml', ['model'], model)
    const baseUrl = current.value.openai_base_url
    if (baseUrl === undefined || baseUrl === '' || baseUrl === `${base}/v1`) {
      text = editConfig(text, 'toml', ['openai_base_url'], `${base}/v1`)
    }
    const table = {
      name: PROVIDER,
      base_url: `${base}/v1`,
      wire_api: 'responses',
      experimental_bearer_token: key,
    }
    const existing = current.value.model_providers?.magpie
    if (!existing || typeof existing !== 'object' || !Object.hasOwn(existing, 'http_headers')) {
      table.http_headers = { 'x-openai-actor-authorization': PROVIDER }
    }
    // each key on its own: an unknown key the user added to the table stays,
    // and a [model_providers.magpie.http_headers] table is never rewritten
    for (const [name, value] of Object.entries(table)) {
      text = editConfig(text, 'toml', ['model_providers', PROVIDER, name], value)
    }
    const before = snapshotFile(file)
    writeConfigText(file, text)
    return [{ file, format: 'toml', before }]
  },
}

export default codex
