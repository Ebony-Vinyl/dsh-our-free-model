/**
 * Cline, ported from Magpie's internal/agent/cline.go (revision 3bf298e7, MIT).
 *
 * Cline's CLI (3.x) keeps its providers in $CLINE_DIR/data/settings/
 * providers.json, ~/.cline by default: lastUsedProvider names the provider a
 * session runs, and providers.<id>.settings carries apiKey, model, baseUrl and
 * headers. A provider of one's own added to models.json is refused when a
 * session starts, so magpie takes Cline's built-in openai-compatible provider
 * and makes it the one in use, and puts its models in models.json beside it as
 * the entry Cline's own migration writes:
 *   {"provider": {"name", "baseUrl", "defaultModelId"}, "models": {"<id>": {…}}}
 *
 * Cline's VS Code extension (4.x) runs on the same files but takes the
 * provider, model, base URL and key from its own state beside them first —
 * globalState.json's act/planModeApiProvider ("openai" for openai-compatible),
 * act/planModeOpenAiModelId and openAiBaseUrl, secrets.json's openAiApiKey —
 * and providers.json's lastUsedProvider only when no mode has one. Where that
 * state is, magpie sets those too; this port writes them only when
 * globalState.json exists, as Go's wireState does.
 *
 * What the user set on magpie's provider entry in models.json stays (protocol,
 * client, capabilities, modelsSourceUrl, and per-model overrides from the
 * extension's model editor); a model magpie no longer writes goes with what was
 * set on it. reasoning is {"enabled": false} for no thinking and
 * {"enabled": true, "effort": …} for an effort; the effort the provider in use
 * asks for is carried over into magpie's entry, as Go does.
 *
 * Four files are written, so all four are snapshotted before the first write,
 * and a write that fails puts every one of them back: a half-written set of
 * Cline's files would be worse than no connect at all.
 */
import fs from 'node:fs'
import path from 'node:path'
import { editConfig } from '../../../local-hub/agents/formats.mjs'
import { readConfig, restoreFile, snapshotFile, writeConfigText } from '../helpers.mjs'

const fail = code => { throw Object.assign(new Error(code), { code }) }

const PROVIDER = 'magpie'
const SLOT = 'openai-compatible'
const RESERVED = ['__proto__', 'prototype', 'constructor']
const EMPTY_PROVIDERS = { version: 1, modes: {}, providers: {} }
const EMPTY_MODELS = { version: 1, providers: {} }

export function clineLocations(ctx) {
  const dir = absoluteEnv(ctx, 'CLINE_DIR') || path.join(ctx.home, '.cline')
  const data = absoluteEnv(ctx, 'CLINE_DATA_DIR') || path.join(dir, 'data')
  return {
    providers: path.join(data, 'settings', 'providers.json'),
    models: path.join(data, 'settings', 'models.json'),
    state: path.join(data, 'globalState.json'),
    secrets: path.join(data, 'secrets.json'),
  }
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
  if (RESERVED.includes(model)) fail('ADAPTER_MODEL_INVALID')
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

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

// mergeKept: what the user set on magpie's entry stays; models magpie writes
// take their fields from magpie, and models it no longer lists go.
function clineKept(existing, want) {
  if (!isObject(existing)) return want
  const out = { ...existing, ...want }
  const have = isObject(existing.models) ? existing.models : {}
  out.models = Object.create(null)
  for (const [id, entry] of Object.entries(want.models)) {
    out.models[id] = isObject(have[id]) ? { ...have[id], ...entry } : entry
  }
  return out
}

function clineReasoning(effort) {
  return effort === 'none' ? { enabled: false } : { enabled: true, effort }
}

function clineEffort(reasoning) {
  if (!isObject(reasoning)) return ''
  if (reasoning.enabled === false) return 'none'
  return typeof reasoning.effort === 'string' ? reasoning.effort : ''
}

function modelsText(current, model, url) {
  const text = current.exists ? current.text : `${JSON.stringify(EMPTY_MODELS)}\n`
  const want = {
    provider: { name: PROVIDER, baseUrl: url, defaultModelId: model },
    models: { [model]: { id: model, name: model, capabilities: ['streaming', 'tools'] } },
  }
  return editConfig(text, 'json', ['providers', SLOT], clineKept(current.value?.providers?.[SLOT], want))
}

function providersText(current, model, url, key) {
  const text = current.exists ? current.text : `${JSON.stringify(EMPTY_PROVIDERS)}\n`
  const inUse = typeof current.value?.lastUsedProvider === 'string' ? current.value.lastUsedProvider : ''
  const effort = clineEffort(current.value?.providers?.[inUse || 'cline']?.settings?.reasoning)
  const settings = { provider: SLOT, apiKey: key, model, baseUrl: url, headers: { 'User-Agent': 'cline' } }
  if (effort !== '') settings.reasoning = clineReasoning(effort)
  let next = editConfig(text, 'json', ['providers', SLOT], {
    settings, updatedAt: new Date().toISOString(), tokenSource: 'manual',
  })
  next = editConfig(next, 'json', ['lastUsedProvider'], SLOT)
  return next
}

function stateText(current, model, url) {
  let text = current.exists ? current.text : '{}\n'
  // the model info a pick leaves is the old model's; magpie's is in models.json
  text = editConfig(text, 'json', ['actModeOpenAiModelInfo'], undefined, true)
  text = editConfig(text, 'json', ['planModeOpenAiModelInfo'], undefined, true)
  text = editConfig(text, 'json', ['actModeApiProvider'], 'openai')
  text = editConfig(text, 'json', ['planModeApiProvider'], 'openai')
  text = editConfig(text, 'json', ['actModeOpenAiModelId'], model)
  text = editConfig(text, 'json', ['planModeOpenAiModelId'], model)
  text = editConfig(text, 'json', ['openAiBaseUrl'], url)
  text = editConfig(text, 'json', ['openAiHeaders'], { 'User-Agent': 'cline' })
  return text
}

function secretsText(current, key) {
  const text = current.exists ? current.text : '{}\n'
  return editConfig(text, 'json', ['openAiApiKey'], key)
}

export const cline = {
  id: 'cline',
  name: 'Cline',
  format: 'json',
  path: ctx => clineLocations(ctx).providers,
  detect(ctx) {
    try { if (fs.existsSync(clineLocations(ctx).providers)) return true } catch {}
    if (absoluteEnv(ctx, 'CLINE_DIR') !== '' || absoluteEnv(ctx, 'CLINE_DATA_DIR') !== '') return true
    return onPath(ctx, ['cline'])
  },
  apply(ctx) {
    const files = clineLocations(ctx)
    const { base, key } = gatewayOf(ctx)
    const model = modelId(ctx)
    const url = `${base}/v1`
    const extension = fs.existsSync(files.state)
    // Read every file before the first write: a malformed one refuses the
    // connect with all of Cline's files untouched.
    const models = readConfig(files.models, 'json')
    const providers = readConfig(files.providers, 'json')
    const state = extension ? readConfig(files.state, 'json') : null
    const secrets = extension ? readConfig(files.secrets, 'json') : null
    const touched = [snapshotFile(files.models), snapshotFile(files.providers)]
    if (extension) touched.push(snapshotFile(files.state), snapshotFile(files.secrets))
    try {
      writeConfigText(files.models, modelsText(models, model, url))
      if (extension) {
        writeConfigText(files.secrets, secretsText(secrets, key))
        writeConfigText(files.state, stateText(state, model, url))
      }
      writeConfigText(files.providers, providersText(providers, model, url, key))
    } catch (error) {
      for (const snapshot of [...touched].reverse()) restoreFile(snapshot)
      throw error
    }
    return touched.map(before => ({ file: before.path, format: 'json', before }))
  },
}
