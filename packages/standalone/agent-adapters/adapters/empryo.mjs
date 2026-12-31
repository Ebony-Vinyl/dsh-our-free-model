/**
 * Empryo, ported from Magpie's internal/agent/empryo.go (revision 3bf298e7,
 * MIT). ~/.empryo/config.json keeps providers as an array of OpenAI-compatible
 * endpoints and defaultModel as "<provider id>/<model id>". The Go constructor
 * takes its own entry out of the array (id "magpie"), appends a fresh one at
 * the gateway and points defaultModel at it; the user's providers and the rest
 * of the file stay as they are. The journal snapshot restores both on
 * disconnect.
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

function onPath(bin, env, platform) {
  const names = platform === 'win32'
    ? [bin, ...(env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean).map(ext => bin + ext.toLowerCase())]
    : [bin]
  return (env.PATH ?? '').split(path.delimiter).some(root => {
    if (root === '') return false
    return names.some(name => {
      try { return fs.existsSync(path.join(root, name)) } catch { return false }
    })
  })
}

export function empryoPath(ctx) {
  return path.join(ctx.home, '.empryo', 'config.json')
}

export const empryo = {
  id: 'empryo', name: 'Empryo', format: 'json',
  path(ctx) { return empryoPath(ctx) },
  detect(ctx) {
    const file = empryoPath(ctx)
    if (isFile(file)) return true
    if (agentDir(path.dirname(file))) return true
    return onPath('empryo', ctx.env ?? {}, ctx.platform)
  },
  apply(ctx) {
    const file = empryoPath(ctx)
    const current = readConfig(file, 'json')
    const before = snapshotFile(file)
    const existing = current.value?.providers
    // empryo.go replaces the array wholesale; a value that is not an array
    // would lose whatever the user meant by it, so refuse instead.
    if (existing !== undefined && !Array.isArray(existing)) fail('CONFIG_SCHEMA_CONFLICT')
    const providers = (existing ?? []).filter(entry => !(entry && typeof entry === 'object' && !Array.isArray(entry) && entry.id === 'magpie'))
    providers.push({ id: 'magpie', name: 'Magpie', baseURL: v1(ctx), modelsAPI: `${v1(ctx)}/models` })
    let text = current.text || '{}\n'
    text = editConfig(text, 'json', ['providers'], providers)
    text = editConfig(text, 'json', ['defaultModel'], model(ctx))
    writeConfigText(file, text)
    return [{ file, format: 'json', before }]
  },
}

export default empryo
