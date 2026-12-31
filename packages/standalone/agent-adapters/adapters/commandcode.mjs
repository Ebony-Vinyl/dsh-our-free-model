/**
 * Command Code (commandcode.ai), ported from Magpie's internal/agent/
 * commandcode.go (revision 3bf298e7, MIT).
 *
 * Command Code keeps its settings in ~/.commandcode/settings.json, the model
 * as "provider/model", and takes providers of the user's own in
 * ~/.commandcode/providers.json. Magpie adds itself there as the provider
 * "magpie", keyless, with the catalog as its models; a model through magpie is
 * "magpie/<provider>/<model>", which Command Code splits at the first "/".
 *
 * The key is `false` because the gateway takes any and Command Code refuses one
 * written out (ccProviderJSONAt). Command Code still wants its own sign-in for
 * these models, and reads its settings at start-up.
 *
 * Per model the Go adapter writes name, reasoning/reasoningEfforts,
 * contextWindow and maxOutput from Magpie's catalog. This runtime has no
 * catalog, so an entry carries the model's id and name only; Command Code then
 * serves it as its own 200K default until the catalog is available.
 *
 * What the user added beside magpie's fields stays: another provider, another
 * settings key, and extra keys inside the magpie provider (merged as
 * themselves). The models map, the address and the api are magpie's.
 */
import fs from 'node:fs'
import path from 'node:path'
import { editConfig } from '../../../local-hub/agents/formats.mjs'
import { readConfig, snapshotFile, writeConfigText } from '../helpers.mjs'

const fail = code => { throw Object.assign(new Error(code), { code }) }

const PROVIDER = 'magpie'

export function commandCodeDir(ctx) {
  return path.join(ctx.home, '.commandcode')
}

function gatewayOf(ctx) {
  const baseUrl = ctx.gateway?.baseUrl
  if (typeof baseUrl !== 'string' || baseUrl === '' || /[\0\r\n]/.test(baseUrl)) fail('ADAPTER_GATEWAY_UNAVAILABLE')
  return baseUrl.replace(/\/+$/, '')
}

function modelOf(ctx) {
  const model = ctx.model
  if (typeof model !== 'string' || model.trim() === '' || /[\0\r\n]/.test(model)) fail('ADAPTER_MODEL_INVALID')
  return model
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** mergeTheirs: want, with every key of have that want lacks; models is want's own. */
function mergeTheirs(have, want) {
  const out = { ...want }
  for (const [key, value] of Object.entries(have)) {
    if (!(key in want)) { out[key] = value; continue }
    if (key === 'models') continue
    if (isObject(value) && isObject(want[key])) out[key] = mergeTheirs(value, want[key])
  }
  return out
}

function edit(text, keys, value) {
  try {
    return editConfig(text, 'json', keys, value)
  } catch (error) {
    if (typeof error.code === 'string' && error.code.startsWith('CONFIG_')) fail('ADAPTER_CONFIG_SCHEMA')
    throw error
  }
}

export const commandCode = {
  id: 'commandcode',
  name: 'Command Code',
  format: 'json',
  path(ctx) {
    return path.join(commandCodeDir(ctx), 'settings.json')
  },
  detect(ctx) {
    const dir = commandCodeDir(ctx)
    for (const name of ['settings.json', 'providers.json']) {
      try { if (fs.statSync(path.join(dir, name)).isFile()) return true } catch {}
    }
    try { if (fs.readdirSync(dir).length > 0) return true } catch {}
    const dirs = String(ctx.env?.PATH ?? '').split(path.delimiter).filter(Boolean)
    const extensions = ctx.platform === 'win32'
      ? String(ctx.env?.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
      : ['']
    for (const root of dirs) {
      for (const name of ['command-code', 'commandcode', 'cmd', 'cmdc']) {
        for (const extension of extensions) {
          try { if (fs.statSync(path.join(root, name + extension)).isFile()) return true } catch {}
        }
      }
    }
    return false
  },
  apply(ctx) {
    const dir = commandCodeDir(ctx)
    const settingsFile = path.join(dir, 'settings.json')
    const providersFile = path.join(dir, 'providers.json')
    const model = modelOf(ctx)
    const v1 = `${gatewayOf(ctx)}/v1`
    // Both files are read and validated before either is written.
    const settings = readConfig(settingsFile, 'json')
    const providers = readConfig(providersFile, 'json')
    for (const [name, config] of [['settings', settings], ['providers', providers]]) {
      if (!config.exists) continue
      if (!isObject(config.value)) fail('ADAPTER_CONFIG_MALFORMED')
      if (name === 'providers' && config.value.provider !== undefined && !isObject(config.value.provider)) {
        fail('ADAPTER_CONFIG_SCHEMA')
      }
    }
    const previous = isObject(providers.value?.provider?.[PROVIDER]) ? providers.value.provider[PROVIDER] : {}
    const entry = mergeTheirs(previous, {
      name: PROVIDER,
      api: 'openai-completions',
      baseURL: v1,
      apiKey: false,
      models: { [model]: { name: model } },
    })
    let providerText = providers.text || '{}\n'
    providerText = edit(providerText, ['provider', PROVIDER], entry)
    let settingsText = settings.text || '{}\n'
    settingsText = edit(settingsText, ['model'], `${PROVIDER}/${model}`)
    settingsText = edit(settingsText, ['modelProvider'], PROVIDER)
    const entries = []
    const beforeProviders = snapshotFile(providersFile)
    writeConfigText(providersFile, providerText)
    entries.push({ file: providersFile, format: 'json', before: beforeProviders })
    const beforeSettings = snapshotFile(settingsFile)
    writeConfigText(settingsFile, settingsText)
    entries.push({ file: settingsFile, format: 'json', before: beforeSettings })
    return entries
  },
}

export default commandCode
