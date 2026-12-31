/**
 * Paseo (getpaseo/paseo), ported from Magpie's internal/agent/paseo.go
 * (revision 3bf298e7, MIT).
 *
 * Paseo runs Claude Code for the user and lists Claude models from its own
 * config, ~/.paseo/config.json: `agents.providers.claude.additionalModels`,
 * entries `{id, label, description}` appended to what it finds, each id
 * passed to Claude Code as written. Its picker never reads Claude's
 * modelPicker, so magpie's extra models have to be listed here. Claude Code
 * itself must be connected to magpie for the ids to be served.
 *
 * The port writes the selected model as one additionalModels entry marked
 * "via magpie", keeps the user's own entries and every other key of the
 * file, and replaces only entries carrying magpie's mark (so a reconnect is
 * idempotent). The catalog's labels and its 1M-window `[1m]` mark are not
 * carried: the label is the model id, spelled the way Claude Code reads a
 * dotted Claude version.
 */
import fs from 'node:fs'
import path from 'node:path'
import { editConfig } from '../../../local-hub/agents/formats.mjs'
import { readConfig, snapshotFile, writeConfigText } from '../helpers.mjs'

const fail = code => { throw Object.assign(new Error(code), { code }) }

const MARK = 'via magpie'
const KEY = ['agents', 'providers', 'claude', 'additionalModels']
const DOTTED = /claude-(?:opus|sonnet|haiku|fable|mythos)-\d+(?:\.\d+)+/gi
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)

function modelId(ctx) {
  const model = ctx.model
  if (typeof model !== 'string' || model.trim() === '') fail('ADAPTER_MODEL_REQUIRED')
  if (/[\0\r\n]/.test(model)) fail('ADAPTER_MODEL_INVALID')
  return model
}

function isDir(target) {
  try { return fs.statSync(target).isDirectory() } catch { return false }
}

/** claudeSpelled: a dotted Claude version dashed, as Claude Code reads it. */
export function claudeSpelled(model) {
  if (!model.includes('.')) return model
  return model.replace(DOTTED, match => match.replaceAll('.', '-'))
}

export function paseoDir(ctx) {
  const custom = String(ctx.env?.PASEO_HOME ?? '')
  if (custom !== '') return path.resolve(custom)
  return path.join(ctx.home, '.paseo')
}

export function paseoPath(ctx) {
  return path.join(paseoDir(ctx), 'config.json')
}

/** paseoOurs says an entry of additionalModels is magpie's. */
function paseoOurs(entry) {
  const description = entry?.description
  return typeof description === 'string' && (description === MARK || description.endsWith(` · ${MARK}`))
}

function paseoModels(model) {
  return [{ id: claudeSpelled(model), label: model, description: MARK }]
}

export const paseo = {
  id: 'paseo',
  name: 'Paseo',
  aliases: ['getpaseo'],
  format: 'json',
  path: paseoPath,
  detect(ctx) {
    try { return isDir(paseoDir(ctx)) } catch { return false }
  },
  apply(ctx) {
    const model = modelId(ctx)
    const file = paseoPath(ctx)

    const before = snapshotFile(file)
    const current = readConfig(file, 'json')
    const root = current.value
    if (!isObject(root)) fail('ADAPTER_CONFIG_MALFORMED')
    for (const name of ['agents', 'providers', 'claude']) {
      if (Object.hasOwn(root, name) && !isObject(root[name])) fail('ADAPTER_CONFIG_SCHEMA')
    }
    const claude = root.agents?.providers?.claude
    if (isObject(claude) && Object.hasOwn(claude, 'additionalModels') && !Array.isArray(claude.additionalModels)) {
      // Go leaves a list it cannot read as it is; refusing tells the caller
      // nothing was written instead of claiming a connect that did nothing.
      fail('ADAPTER_CONFIG_SCHEMA')
    }

    const currentList = Array.isArray(claude?.additionalModels) ? claude.additionalModels : []
    const mine = new Set()
    const out = []
    for (const entry of currentList) {
      if (!isObject(entry) || !paseoOurs(entry)) {
        out.push(entry)
        if (isObject(entry) && typeof entry.id === 'string' && entry.id !== '') mine.add(entry.id)
      }
    }
    for (const entry of paseoModels(model)) {
      // an id the user listed themselves stays theirs
      if (!mine.has(entry.id)) out.push(entry)
    }

    const text = editConfig(current.text || '{}\n', 'json', KEY, out)
    writeConfigText(file, text)
    return [{ file, format: 'json', before }]
  },
}

export default paseo
