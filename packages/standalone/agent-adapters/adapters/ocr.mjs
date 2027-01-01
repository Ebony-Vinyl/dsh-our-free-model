/**
 * Open Code Review, ported from Magpie's internal/agent/ocr.go (revision
 * 3bf298e7, MIT).
 *
 * `ocr` reads ~/.opencodereview/config.json on every run: `provider` names
 * an entry of `providers` (its presets) or `custom_providers` (any other
 * name), and the entry's own `model` wins over the top-level one. Magpie
 * adds the custom provider "magpie" — protocol "openai", url the gateway's
 * /v1, its own api_key, the model picked — and points `provider` at it. The
 * journal's whole-file snapshot brings the user's provider and model back on
 * disconnect, and takes a custom_providers object made for magpie's alone
 * with it.
 */
import fs from 'node:fs'
import path from 'node:path'
import { editConfig } from '../../../local-hub/agents/formats.mjs'
import { readConfig, snapshotFile, writeConfigText } from '../helpers.mjs'

const fail = code => { throw Object.assign(new Error(code), { code }) }
const PROVIDER = 'magpie'

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function isFile(target) {
  try { return fs.statSync(target).isFile() } catch { return false }
}

const LEFTOVER = new Set(['logs', 'log', 'debug', 'diagnostics', 'cache'])

function agentDir(dir) {
  let entries
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false
    try { return fs.statSync(dir).isDirectory() } catch { return false }
  }
  if (entries.length === 0) return true
  return entries.some(entry => entry.name !== 'skills' && entry.name !== '.DS_Store' && !(entry.isDirectory() && LEFTOVER.has(entry.name.toLowerCase())))
}

function taken(target) {
  let current = path.resolve(target)
  for (;;) {
    try { return !fs.statSync(current).isDirectory() } catch {}
    const parent = path.dirname(current)
    if (parent === current) return false
    current = parent
  }
}

function onPath(ctx, name) {
  const dirs = String(ctx.env?.PATH ?? '').split(path.delimiter).filter(Boolean)
  const extensions = ctx.platform === 'win32'
    ? String(ctx.env?.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
    : ['']
  for (const dir of dirs) {
    for (const extension of extensions) {
      const candidate = path.join(dir, name + extension)
      try { if (fs.statSync(candidate).isFile()) return candidate } catch {}
    }
  }
  return ''
}

function realPath(target) {
  try { return fs.realpathSync(target) } catch { return target }
}

// `ocr` is other programs' name too: only one under a folder named for Open
// Code Review is taken for it (ocr.go's ocrNotOurs).
function ocrNotOurs(bin) {
  return ![bin, realPath(bin)].some(candidate => {
    const value = String(candidate).replaceAll('\\', '/').toLowerCase()
    return value.includes('open-code-review') || value.includes('opencodereview')
  })
}

export function ocrDir(ctx) {
  return path.join(ctx.home, '.opencodereview')
}

export function ocrPath(ctx) {
  return path.join(ocrDir(ctx), 'config.json')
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

export const ocr = {
  id: 'ocr',
  name: 'Open Code Review',
  format: 'json',
  path: ocrPath,
  detect(ctx) {
    if (taken(ocrDir(ctx))) return false
    if (isFile(ocrPath(ctx))) return true
    if (agentDir(ocrDir(ctx))) return true
    const bin = onPath(ctx, 'ocr')
    return bin !== '' && !ocrNotOurs(bin)
  },
  apply(ctx) {
    const file = ocrPath(ctx)
    const { base, key } = gatewayOf(ctx)
    const model = modelId(ctx)
    const current = readConfig(file, 'json')
    const before = snapshotFile(file)
    let text = current.text || '{}\n'
    const existing = current.value?.custom_providers?.[PROVIDER]
    const entry = isObject(existing) ? { ...existing } : {}
    entry.protocol = 'openai'
    entry.url = `${base}/v1`
    entry.api_key = key
    entry.model = model
    text = editConfig(text, 'json', ['custom_providers', PROVIDER], entry)
    text = editConfig(text, 'json', ['provider'], PROVIDER)
    writeConfigText(file, text)
    return [{ file, format: 'json', before }]
  },
}

export default ocr
