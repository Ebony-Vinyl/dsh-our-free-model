/**
 * Kimi Code (Moonshot's kimi CLI), ported from Magpie's
 * internal/agent/kimi.go (revision 3bf298e7, MIT).
 *
 * Kimi keeps config.toml — the new Kimi Code (2.x) in ~/.kimi-code
 * ($KIMI_CODE_HOME), the old Python kimi-cli's in ~/.kimi ($KIMI_SHARE_DIR) in
 * the same shape — with the model sessions start on as default_model, a key of
 * its [models."<key>"] tables, each naming a [providers.<name>] table and the
 * model to ask it for. Kimi refuses a config whose default_model or a model's
 * provider is missing; Go writes the provider first and the default last for
 * that reason, which one atomic write makes unnecessary here.
 *
 * magpie adds itself as the provider "magpie" (the gateway, spoken to as Kimi's
 * own chat completions, so thinking goes both ways as reasoning_content) and
 * one model table per catalog model, keyed "magpie/<model>". This port writes
 * the selected model, the provider and default_model.
 *
 * ~/.kimi is kimi-cli's only where the new Kimi Code isn't: no ~/.kimi-code,
 * nor $KIMI_CODE_HOME. kimi-cli has no word for tool calling and refuses a
 * capabilities entry that names it, so tool_use is written for Kimi Code 2.x
 * only. A model whose window this port does not know gets the 128000 Kimi has
 * to be told (kimiContext); capabilities beyond tool_use (thinking, image_in,
 * dynamically_loaded_tools) are left out rather than claimed, since this port
 * carries none of Magpie's catalog.
 */
import fs from 'node:fs'
import path from 'node:path'
import { editConfig } from '../../../local-hub/agents/formats.mjs'
import { readConfig, snapshotFile, writeConfigText } from '../helpers.mjs'

const fail = code => { throw Object.assign(new Error(code), { code }) }

const PROVIDER = 'magpie'
const WINDOW = 128000

export function kimiDir(ctx) {
  const code = absoluteEnv(ctx, 'KIMI_CODE_HOME')
  if (code !== '') return { dir: code, legacy: false }
  const codeDefault = path.join(ctx.home, '.kimi-code')
  if (isDirectory(codeDefault)) return { dir: codeDefault, legacy: false }
  const share = absoluteEnv(ctx, 'KIMI_SHARE_DIR')
  if (share !== '') return { dir: share, legacy: true }
  const legacyDefault = path.join(ctx.home, '.kimi')
  if (isDirectory(legacyDefault)) return { dir: legacyDefault, legacy: true }
  return { dir: codeDefault, legacy: false }
}

export function kimiPath(ctx) {
  return path.join(kimiDir(ctx).dir, 'config.toml')
}

function absoluteEnv(ctx, name) {
  const value = ctx.env?.[name]
  return typeof value === 'string' && value !== '' && path.isAbsolute(value) ? value : ''
}

function isDirectory(target) {
  try { return fs.statSync(target).isDirectory() } catch { return false }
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

function modelTable(model, legacy) {
  const table = { provider: PROVIDER, model, max_context_size: WINDOW }
  if (!legacy) table.capabilities = ['tool_use']
  return table
}

export const kimi = {
  id: 'kimi',
  name: 'Kimi Code',
  format: 'toml',
  path: kimiPath,
  detect(ctx) {
    try { if (fs.existsSync(kimiPath(ctx))) return true } catch {}
    if (absoluteEnv(ctx, 'KIMI_CODE_HOME') !== '' || absoluteEnv(ctx, 'KIMI_SHARE_DIR') !== '') return true
    return onPath(ctx, ['kimi'])
  },
  apply(ctx) {
    const file = kimiPath(ctx)
    const { legacy } = kimiDir(ctx)
    const { base, key } = gatewayOf(ctx)
    const model = modelId(ctx)
    const url = `${base}/v1`
    const reference = `${PROVIDER}/${model}`
    const before = snapshotFile(file)
    const current = readConfig(file, 'toml')
    let text = current.exists ? current.text : ''
    // A top-level key has to end its own line; the editor inserts before the
    // first table, so a file without a trailing newline is given one first.
    if (text !== '' && !text.endsWith('\n')) text += text.includes('\r\n') ? '\r\n' : '\n'
    // Go writes the provider before the models and the default after them,
    // since Kimi refuses a config whose default_model names a missing provider.
    // One atomic write leaves no half-written document, so the default goes in
    // first where it belongs: above the first table.
    text = editConfig(text, 'toml', ['default_model'], reference)
    text = editConfig(text, 'toml', ['providers', PROVIDER], { type: 'kimi', base_url: url, api_key: key })
    text = editConfig(text, 'toml', ['models', reference], modelTable(model, legacy))
    writeConfigText(file, text)
    return [{ file, format: 'toml', before }]
  },
}
