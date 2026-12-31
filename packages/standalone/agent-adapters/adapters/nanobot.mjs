/**
 * nanobot, ported from Magpie's internal/agent/nanobot.go (revision
 * 3bf298e7, MIT). ~/.nanobot/config.json is read with camelCase or snake_case
 * keys alike. The Go constructor removes both spellings of provider, model,
 * contextWindowTokens and modelPreset under agents.defaults, writes its
 * provider (apiKey, apiBase, extraHeaders.User-Agent) and selects
 * "magpie/<catalog id>"; a modelPreset that would go over the model goes too.
 * The journal snapshot restores the file byte for byte on disconnect.
 */
import fs from 'node:fs'
import path from 'node:path'
import { editConfig } from '../../../local-hub/agents/formats.mjs'
import { readConfig, snapshotFile, writeConfigText } from '../helpers.mjs'

const fail = code => { throw Object.assign(new Error(code), { code }) }
const v1 = ctx => `${ctx.gateway.baseUrl.replace(/\/+$/, '')}/v1`
const model = ctx => {
  if (typeof ctx.model !== 'string' || ctx.model === '') fail('ADAPTER_MODEL_REQUIRED')
  return ctx.model
}
const defaults = ['provider', 'model', 'contextWindowTokens', 'context_window_tokens', 'modelPreset', 'model_preset']

function isFile(file) {
  try { return fs.statSync(file).isFile() } catch { return false }
}

function agentDir(dir) {
  let entries
  try { entries = fs.readdirSync(dir) } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false
    try { return fs.statSync(dir).isDirectory() } catch { return false }
  }
  return entries.length === 0 || entries.some(name => name !== 'skills' && name !== '.DS_Store')
}

function nanobotFile(ctx) {
  return path.join(ctx.home, '.nanobot', 'config.json')
}

export const nanobot = {
  id: 'nanobot', name: 'nanobot', format: 'json',
  path(ctx) { return nanobotFile(ctx) },
  detect(ctx) {
    const file = nanobotFile(ctx)
    if (isFile(file)) return true
    // nanobot.go sets no Bin: its command's name is other tools' too.
    return agentDir(path.dirname(file))
  },
  apply(ctx) {
    const file = nanobotFile(ctx)
    const current = readConfig(file, 'json')
    const before = snapshotFile(file)
    let text = current.text || '{}\n'
    for (const key of defaults) text = editConfig(text, 'json', ['agents', 'defaults', key], undefined, true)
    text = editConfig(text, 'json', ['providers', 'magpie'], {
      apiKey: ctx.gateway.key,
      apiBase: v1(ctx),
      extraHeaders: { 'User-Agent': 'nanobot' },
    })
    text = editConfig(text, 'json', ['agents', 'defaults', 'provider'], 'magpie')
    text = editConfig(text, 'json', ['agents', 'defaults', 'model'], `magpie/${model(ctx)}`)
    writeConfigText(file, text)
    return [{ file, format: 'json', before }]
  },
}

export default nanobot
