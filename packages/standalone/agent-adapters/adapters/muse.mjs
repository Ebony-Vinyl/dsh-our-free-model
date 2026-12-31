/**
 * Muse Code, ported from Magpie's internal/agent/muse.go (revision 3bf298e7,
 * MIT). Settings live at ${XDG_CONFIG_HOME:-~/.config}/muse/settings.json, a
 * file Muse refuses without "schema_version": 1. The Go constructor replaces
 * endpoint_transport whole ({base_url, auth:"none"}) and writes the catalog id
 * as the top-level model; this port does the same and leaves every other key
 * alone. Restoring the journal snapshot puts the user's endpoint and model
 * back byte for byte.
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

// Magpie's agentDir: a folder the client made itself, never a file in its
// place, and one holding nothing but a skill installer's "skills" is not it.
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

function museFile(ctx) {
  const root = (ctx.env ?? {}).XDG_CONFIG_HOME || path.join(ctx.home, '.config')
  return path.join(root, 'muse', 'settings.json')
}

export const muse = {
  id: 'muse', name: 'Muse Code', format: 'json',
  path(ctx) { return museFile(ctx) },
  detect(ctx) {
    const file = museFile(ctx)
    if (isFile(file)) return true
    if (agentDir(path.dirname(file))) return true
    return onPath('muse', ctx.env ?? {}, ctx.platform)
  },
  apply(ctx) {
    const file = museFile(ctx)
    const current = readConfig(file, 'json')
    const before = snapshotFile(file)
    let text = current.text || '{}\n'
    // Muse reads no settings file without its schema version (muse.go Set).
    if (!Object.hasOwn(current.value, 'schema_version')) text = editConfig(text, 'json', ['schema_version'], 1)
    text = editConfig(text, 'json', ['endpoint_transport'], { base_url: v1(ctx), auth: 'none' })
    text = editConfig(text, 'json', ['model'], model(ctx))
    writeConfigText(file, text)
    return [{ file, format: 'json', before }]
  },
}

export default muse
