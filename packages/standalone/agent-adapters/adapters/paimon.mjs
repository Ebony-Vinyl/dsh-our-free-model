/**
 * Paimon, ported from Magpie's internal/agent/paimon.go (revision 3bf298e7,
 * MIT). $PAIMON_CONFIG_HOME/config.json (a whole path only), else
 * ~/.config/paimon/config.json. Magpie goes through pydantic-ai's litellm
 * provider: model "litellm:<catalog id>", providers.litellm at the gateway
 * with Magpie's key naming paimon, and compaction.context_window when the
 * window is known. This port has no catalog window, so it keeps the user's
 * numeric context_window — paimon.go's path for a model magpie doesn't know —
 * and drops it otherwise. The journal snapshot restores the file.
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

// paimonDir reads $PAIMON_CONFIG_HOME only as a whole path (paimon.go).
export function paimonDir(ctx) {
  const home = (ctx.env ?? {}).PAIMON_CONFIG_HOME
  if (typeof home === 'string' && home !== '' && path.isAbsolute(home)) return home
  return path.join(ctx.home, '.config', 'paimon')
}

function paimonFile(ctx) {
  return path.join(paimonDir(ctx), 'config.json')
}

export const paimon = {
  id: 'paimon', name: 'Paimon', format: 'json',
  path(ctx) { return paimonFile(ctx) },
  detect(ctx) {
    const file = paimonFile(ctx)
    if (isFile(file)) return true
    if (agentDir(path.dirname(file))) return true
    return onPath('paimon', ctx.env ?? {}, ctx.platform)
  },
  apply(ctx) {
    const file = paimonFile(ctx)
    const current = readConfig(file, 'json')
    const before = snapshotFile(file)
    const window = current.value?.compaction?.context_window
    let text = current.text || '{}\n'
    text = editConfig(text, 'json', ['model'], `litellm:${model(ctx)}`)
    text = editConfig(text, 'json', ['providers', 'litellm'], {
      api_base: v1(ctx),
      api_key: ctx.gateway.key,
    })
    if (!(typeof window === 'number' && Number.isInteger(window) && window > 0)) {
      text = editConfig(text, 'json', ['compaction', 'context_window'], undefined, true)
    }
    writeConfigText(file, text)
    return [{ file, format: 'json', before }]
  },
}

export default paimon
