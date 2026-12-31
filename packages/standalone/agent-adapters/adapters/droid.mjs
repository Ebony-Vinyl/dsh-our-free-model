/**
 * Factory's Droid CLI, ported from Magpie's internal/agent/droid.go
 * (revision 3bf298e7, MIT).
 *
 * Droid keeps its settings in ~/.factory/settings.json
 * ($FACTORY_HOME_OVERRIDE/.factory when set). Models of the user's own (BYOK)
 * are the customModels array, each {model, displayName, baseUrl, apiKey,
 * provider, …}, provider being "anthropic" (Messages), "openai" (Responses) or
 * "generic-chat-completion-api" (Chat Completions); a custom model is picked as
 * "custom:<id>". The model sessions start on is sessionDefaultSettings.model.
 * The older ~/.factory/config.json custom_models is still read by droid and
 * left alone, as in Go.
 *
 * magpie appends one entry per catalog model, id "custom:magpie/<ref>", on the
 * API its provider speaks natively, and sets sessionDefaultSettings.model. This
 * port writes the selected model that way; the user's entries stay as they were
 * and in front, so their own ids don't move.
 *
 * Droid judges a custom model by its "model" too: one whose name reads as
 * OpenAI's on another provider, or as a Claude off "anthropic", gets a warning
 * at every session start, so droidWants picks the provider for such a name.
 * baseUrl follows the provider (the OpenAI SDKs join their path to /v1,
 * Anthropic's adds the /v1 itself). Droid takes a model on Chat Completions as
 * seeing no images unless told otherwise, so noImageSupport is always written.
 * Context limit, reply cap, reasoningEffort and baseModelId come from Magpie's
 * catalog, which this port does not carry: an entry without them leaves Droid
 * its own defaults instead of a guess.
 */
import fs from 'node:fs'
import path from 'node:path'
import { editConfig } from '../../../local-hub/agents/formats.mjs'
import { readConfig, snapshotFile, writeConfigText } from '../helpers.mjs'

const fail = code => { throw Object.assign(new Error(code), { code }) }

const PROVIDER = 'magpie'
const ID_PREFIX = `custom:${PROVIDER}/`
const CHAT_API = 'generic-chat-completion-api'
const GPT = [/\bgpt[-_.]?\d/i, /codex/i, /\bo[1-9](?:[-_.]|$)/i]
const CLAUDE = /claude|haiku|sonnet|opus/i

export function droidPath(ctx) {
  const override = absoluteEnv(ctx, 'FACTORY_HOME_OVERRIDE')
  const home = override !== '' ? override : ctx.home
  return path.join(home, '.factory', 'settings.json')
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

// droidWants: droid warns at every session start about a model whose name it
// reads as OpenAI's or Claude's on any other provider, so magpie writes such a
// model on the provider droid asks for.
function droidWants(model) {
  if (GPT.some(pattern => pattern.test(model))) return 'openai'
  if (CLAUDE.test(model)) return 'anthropic'
  return ''
}

function providerOf(model) {
  return droidWants(model) || CHAT_API
}

function baseUrlOf(base, provider) {
  return provider === 'anthropic' ? base : `${base}/v1`
}

function customModels(value, entry) {
  const list = Array.isArray(value?.customModels) ? value.customModels : []
  const kept = list.filter(item => !(item && typeof item === 'object' && typeof item.id === 'string' && item.id.startsWith(ID_PREFIX)))
  kept.push(entry)
  return kept
}

export const droid = {
  id: 'droid',
  name: 'Droid',
  format: 'json',
  path: droidPath,
  detect(ctx) {
    try { if (fs.existsSync(droidPath(ctx))) return true } catch {}
    if (absoluteEnv(ctx, 'FACTORY_HOME_OVERRIDE') !== '') return true
    return onPath(ctx, ['droid'])
  },
  apply(ctx) {
    const file = droidPath(ctx)
    const { base, key } = gatewayOf(ctx)
    const model = modelId(ctx)
    const provider = providerOf(model)
    const before = snapshotFile(file)
    const current = readConfig(file, 'json')
    let text = current.exists ? current.text : '{}\n'
    const entry = {
      model,
      id: `${ID_PREFIX}${model}`,
      displayName: model,
      baseUrl: baseUrlOf(base, provider),
      apiKey: key,
      provider,
      noImageSupport: true,
    }
    text = editConfig(text, 'json', ['customModels'], customModels(current.value, entry))
    text = editConfig(text, 'json', ['sessionDefaultSettings', 'model'], entry.id)
    writeConfigText(file, text)
    return [{ file, format: 'json', before }]
  },
}
