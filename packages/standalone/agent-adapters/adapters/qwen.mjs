/**
 * Qwen Code (`qwen`, QwenLM/qwen-code, a Gemini CLI fork), ported from
 * Magpie's internal/agent/qwen.go (revision 3bf298e7, MIT).
 *
 * Go keeps Qwen's own models in modelProviders.<protocol> arrays, each
 * {baseUrl, envKey, id, name}: id is the model asked for, name what its /model
 * picker shows, and envKey names a variable in the same file's env object with
 * the key (a shell or ~/.qwen/.env variable of the same name would win over
 * it, which is why the name is qwen-specific). settings.model {name, baseUrl}
 * is the model sessions start on, and security.auth.selectedType "openai"
 * skips the /auth prompt.
 *
 * This port appends one modelProviders.openai entry on envKey
 * MAGPIE_QWEN_API_KEY, points settings.model at it, writes the key into the
 * settings' own env object, and sets the auth type. The user's entries stay as
 * they were and in front, so their own ids don't move; a previous entry of
 * magpie's (same envKey) is replaced rather than repeated. Disconnect restores
 * the file byte for byte, which is Go's stash of the default, the auth type and
 * any key of the user's.
 *
 * Qwen Code reads a session's model at start-up, so an open session keeps the
 * model it has.
 */
import fs from 'node:fs'
import path from 'node:path'
import { editConfig } from '../../../local-hub/agents/formats.mjs'
import { readConfig, snapshotFile, writeConfigText } from '../helpers.mjs'

const fail = code => { throw Object.assign(new Error(code), { code }) }

// qwenEnvKey: qwen-specific so a shell or ~/.qwen/.env value of the name is
// unlikely to shadow the settings'.
const ENV_KEY = 'MAGPIE_QWEN_API_KEY'

export function qwenPath(ctx) {
  const home = absoluteEnv(ctx, 'QWEN_HOME')
  const dir = home !== '' ? home : path.join(ctx.home, '.qwen')
  return path.join(dir, 'settings.json')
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

function modelId(ctx) {
  const model = ctx.model
  if (typeof model !== 'string' || model.trim() === '' || /[\0\r\n]/.test(model)) fail('ADAPTER_MODEL_INVALID')
  return model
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

// qwenCustoms' reading of modelProviders.openai: magpie's entries are the ones
// on its envKey, and the rest go back in front of them unchanged.
function providers(value, model, url) {
  const all = value?.modelProviders?.openai
  const list = Array.isArray(all) ? all : []
  const out = list.filter(entry => !(entry && typeof entry === 'object' && entry.envKey === ENV_KEY))
  out.push({ baseUrl: url, envKey: ENV_KEY, id: model, name: model })
  return out
}

export const qwen = {
  id: 'qwen',
  name: 'Qwen Code',
  format: 'jsonc',
  path: qwenPath,
  detect(ctx) {
    try { if (fs.existsSync(qwenPath(ctx))) return true } catch {}
    if (absoluteEnv(ctx, 'QWEN_HOME') !== '') return true
    return onPath(ctx, ['qwen'])
  },
  apply(ctx) {
    const file = qwenPath(ctx)
    const { base, key } = gatewayOf(ctx)
    const model = modelId(ctx)
    const url = `${base}/v1`
    const before = snapshotFile(file)
    const current = readConfig(file, 'jsonc')
    let text = current.exists ? current.text : '{}\n'
    text = editConfig(text, 'jsonc', ['modelProviders', 'openai'], providers(current.value, model, url))
    text = editConfig(text, 'jsonc', ['env', ENV_KEY], key)
    text = editConfig(text, 'jsonc', ['security', 'auth', 'selectedType'], 'openai')
    text = editConfig(text, 'jsonc', ['model', 'name'], model)
    text = editConfig(text, 'jsonc', ['model', 'baseUrl'], url)
    writeConfigText(file, text)
    return [{ file, format: 'jsonc', before }]
  },
}
