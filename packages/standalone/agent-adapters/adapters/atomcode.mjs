/**
 * AtomCode, ported from Magpie's internal/agent/atomcode.go (revision
 * 3bf298e7, MIT).
 *
 * AtomCode (a Rust terminal agent) keeps its settings in
 * ~/.atomcode/config.toml, $ATOMCODE_HOME moving it when that is an absolute
 * path. A model is a [models."<key>"] table naming a
 * [provider_accounts.<account>] table, as AtomCode's own CodingPlan sign-in
 * writes them since 5.0.7: the account holds the protocol, the gateway's
 * /v1 and the key; the model table holds the model string, the context
 * window (AtomCode compacts as it nears it), the output limit, whether it
 * sees images and the reasoning levels its picker offers.
 *
 * Magpie adds the account "magpie" and one model table per catalog model,
 * keyed "magpie/<model>", the model string going to the gateway as it is,
 * and points default_provider and default_model at the one picked
 * (default_model wins when both are set). This port writes the one model
 * this connect selected; without Magpie's catalog it is told Go's fallback
 * context window (128000) and says it takes no images, no output limit and
 * no reasoning levels are written, and a reasoning_effort AtomCode itself
 * saved on that model's table is kept, as Go keeps it. Magpie's own account
 * and model tables are replaced whole, as Go replaces the tables it owns,
 * and every other table is left as it is.
 *
 * Differences: no catalog means no per-model window/image/efforts (Go
 * writes them from catalog.Model), and the key is the runtime's gateway key
 * (Go mints AtomCode's own, agentKey).
 */
import fs from 'node:fs'
import path from 'node:path'
import { editConfig, parseToml } from '../../../local-hub/agents/formats.mjs'
import { readConfig, snapshotFile, writeConfigText } from '../helpers.mjs'

const fail = code => { throw Object.assign(new Error(code), { code }) }

const PROVIDER = 'magpie'
// atomcodeContext: what AtomCode is told of a model whose context Magpie
// does not know; it has to be told one, and compacts as it nears it.
const CONTEXT = 128000
const LEFTOVER = new Set(['logs', 'log', 'debug', 'diagnostics', 'cache'])

function isDirectory(target) {
  try { return fs.statSync(target).isDirectory() } catch { return false }
}

// agentDir (agent.go): a folder an agent itself made. Skill installers make
// <folder>/skills for every agent they know, installed or not; a folder
// holding nothing else is theirs.
function agentDir(dir) {
  let entries
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false
    return isDirectory(dir)
  }
  if (entries.length === 0) return true
  return entries.some(entry => {
    const name = entry.name
    if (name === 'skills' || name === '.DS_Store') return false
    return !(entry.isDirectory() && LEFTOVER.has(name.toLowerCase()))
  })
}

function findOnPath(ctx, bin) {
  const dirs = String(ctx.env?.PATH ?? '').split(path.delimiter).filter(Boolean)
  const extensions = ctx.platform === 'win32'
    ? String(ctx.env?.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
    : ['']
  for (const dir of dirs) {
    for (const extension of extensions) {
      try { if (fs.statSync(path.join(dir, bin + extension)).isFile()) return true } catch {}
    }
  }
  return false
}

// atomcodeDir is AtomCode's folder: $ATOMCODE_HOME when it is an absolute
// path, else ~/.atomcode.
export function atomcodeDir(ctx) {
  const raw = ctx.env?.ATOMCODE_HOME
  if (typeof raw === 'string' && raw !== '' && path.isAbsolute(raw)) return path.normalize(raw)
  return path.join(ctx.home, '.atomcode')
}

export function atomcodeConfigPath(ctx) {
  return path.join(atomcodeDir(ctx), 'config.toml')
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
  if (typeof model !== 'string' || model.trim() === '') fail('ADAPTER_MODEL_INVALID')
  if (/[\0\r\n]/.test(model)) fail('ADAPTER_MODEL_INVALID')
  return model
}

function samePath(left, right) {
  return left.length === right.length && left.every((key, index) => key === right[index])
}

// magpieTables are Magpie's account table and model tables in text, as
// parsed: [provider_accounts."magpie"] (quoted or not) and
// [models."magpie/<model>"].
function magpieTables(text) {
  const parsed = parseToml(text)
  return parsed.tables
    .map(table => table.path)
    .filter(parts => samePath(parts, ['provider_accounts', PROVIDER])
      || (parts.length === 2 && parts[0] === 'models' && parts[1].startsWith(`${PROVIDER}/`)))
}

// savedEffort is the reasoning_effort AtomCode has on the model table this
// connect rewrites; Go keeps it (atomcodeExistingEfforts).
function savedEffort(value, key) {
  const table = value?.models?.[key]
  return table && typeof table === 'object' && typeof table.reasoning_effort === 'string'
    ? table.reasoning_effort
    : ''
}

export const atomcode = {
  id: 'atomcode',
  name: 'AtomCode',
  format: 'toml',
  path: atomcodeConfigPath,
  detect(ctx) {
    try { if (fs.statSync(atomcodeConfigPath(ctx)).isFile()) return true } catch {}
    if (agentDir(atomcodeDir(ctx))) return true
    return findOnPath(ctx, 'atomcode')
  },
  apply(ctx) {
    const file = atomcodeConfigPath(ctx)
    const { v1, key } = gatewayOf(ctx)
    const model = modelId(ctx)
    const tableKey = `${PROVIDER}/${model}`
    const before = snapshotFile(file)
    const current = readConfig(file, 'toml')
    let text = current.exists ? current.text : ''
    const effort = current.exists ? savedEffort(current.value, tableKey) : ''
    // Magpie's tables are replaced whole, as Go's SetTOMLTablesMatching
    // does: an old model table or account key goes rather than staying
    // beside the new ones.
    for (const parts of magpieTables(text)) text = editConfig(text, 'toml', parts, undefined, true)
    const account = { provider: 'openai-compatible', base_url: v1, api_key: key }
    const table = { account: PROVIDER, model, context_window: CONTEXT, supports_vision: false }
    if (effort !== '') table.reasoning_effort = effort
    text = editConfig(text, 'toml', ['provider_accounts', PROVIDER], account)
    text = editConfig(text, 'toml', ['models', tableKey], table)
    text = editConfig(text, 'toml', ['default_provider'], tableKey)
    text = editConfig(text, 'toml', ['default_model'], tableKey)
    writeConfigText(file, text)
    return [{ file, format: 'toml', before }]
  },
}

export default atomcode
