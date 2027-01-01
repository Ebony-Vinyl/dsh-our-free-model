/**
 * Pencil (pen.dev), ported from Magpie's internal/agent/pencil.go (revision
 * 3bf298e7, MIT).
 *
 * Pencil's design canvas takes custom providers of the user's own in
 * ~/.pencil/models.json, in Pi's format. A provider names one of Pencil's
 * three APIs for the whole provider (openai-completions, openai-responses,
 * anthropic-messages); magpie's entry is "magpie" on openai-completions at
 * the gateway's /v1, with every model as one of Pi's entries carrying the
 * fields Pencil writes for a model (id, name, reasoning, input, cost,
 * contextWindow, maxTokens, compat). The user's other providers and Pencil's
 * top-level keys stay as they are.
 *
 * The catalog would give a model its window, output and image input; this
 * runtime has none, so a model is written with Pencil's own defaults for a
 * model it knows nothing of (a 128K window, 16K out, text input, no cost)
 * and reasoning false. Pencil's picker is what the file feeds; the model
 * itself is chosen in Pencil's composer.
 */
import fs from 'node:fs'
import path from 'node:path'
import { editConfig } from '../../../local-hub/agents/formats.mjs'
import { readConfig, snapshotFile, writeConfigText } from '../helpers.mjs'

const fail = code => { throw Object.assign(new Error(code), { code }) }

const PROVIDER = 'magpie'
const WINDOW = 128000
const OUTPUT = 16384
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)

function gatewayOf(ctx) {
  const baseUrl = ctx.gateway?.baseUrl
  const key = ctx.gateway?.key
  if (typeof baseUrl !== 'string' || baseUrl === '' || /[\0\r\n]/.test(baseUrl)) fail('ADAPTER_GATEWAY_UNAVAILABLE')
  if (typeof key !== 'string' || key === '' || /[\0\r\n]/.test(key)) fail('ADAPTER_GATEWAY_UNAVAILABLE')
  return { v1: `${baseUrl.replace(/\/+$/, '')}/v1`, key }
}

function modelId(ctx) {
  const model = ctx.model
  if (typeof model !== 'string' || model.trim() === '') fail('ADAPTER_MODEL_REQUIRED')
  if (/[\0\r\n]/.test(model)) fail('ADAPTER_MODEL_INVALID')
  return model
}

function isDir(target) {
  try { return fs.statSync(target).isDirectory() } catch { return false }
}

export function pencilDir(ctx) {
  return path.join(ctx.home, '.pencil')
}

export function pencilPath(ctx) {
  return path.join(pencilDir(ctx), 'models.json')
}

// pencilApp: Pencil's bundle where a Mac keeps apps, under its name before
// and after the pen.dev rename. The app's folder (~/.pencil) is made once it
// has run; an app installed and never opened has only its bundle.
export function pencilApp(ctx) {
  if (ctx.platform !== 'darwin') return false
  const folders = ['/Applications', '/System/Applications', path.join(ctx.home, 'Applications')]
  for (const folder of folders) {
    for (const name of ['Pencil.app', 'pen.dev.app']) {
      try { if (fs.statSync(path.join(folder, name)).isDirectory()) return true } catch {}
    }
  }
  return false
}

// pencilModel is piModelOn's entry with no catalog row behind it: the id and
// name, no reasoning, no api/baseUrl of its own, and Pencil's defaults for
// the rest (pencilProviderJSON).
function pencilModel(model) {
  return {
    id: model,
    name: model,
    reasoning: false,
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: WINDOW,
    maxTokens: OUTPUT,
    compat: {},
  }
}

function pencilProvider(model, v1, key) {
  return {
    name: 'magpie',
    baseUrl: v1,
    api: 'openai-completions',
    apiKey: key,
    models: [pencilModel(model)],
  }
}

export const pencil = {
  id: 'pencil',
  name: 'Pencil',
  aliases: ['pen.dev', 'pen-dev', 'pendev'],
  format: 'json',
  path: pencilPath,
  detect(ctx) {
    try { if (isDir(pencilDir(ctx))) return true } catch {}
    return pencilApp(ctx)
  },
  apply(ctx) {
    const file = pencilPath(ctx)
    const { v1, key } = gatewayOf(ctx)
    const model = modelId(ctx)

    const before = snapshotFile(file)
    const current = readConfig(file, 'json')
    const root = current.value
    if (!isObject(root)) fail('ADAPTER_CONFIG_MALFORMED')
    if (Object.hasOwn(root, 'providers') && !isObject(root.providers)) fail('ADAPTER_CONFIG_SCHEMA')

    const text = editConfig(current.text || '{}\n', 'json',
      ['providers', PROVIDER], pencilProvider(model, v1, key))
    writeConfigText(file, text)
    return [{ file, format: 'json', before }]
  },
}

export default pencil
