/**
 * Crush, ported from Magpie's internal/agent/agents.go (revision 3bf298e7,
 * MIT): crush(), crushIn(), crushAt() and magpieProviderJSONAt's "crush"
 * shape.
 *
 * Crush reads providers from `crush.json` ($XDG_CONFIG_HOME/crush on Linux
 * and macOS; %LOCALAPPDATA%\crush on Windows) and keeps the model its own
 * picker chose in a data file read after the config
 * ($XDG_DATA_HOME/crush/crush.json, or ~/.local/share/crush/crush.json;
 * %LOCALAPPDATA%\crush is both on Windows). Magpie writes its provider into
 * the config and its large-model pick into the data file, with the pick's
 * reasoning_effort kept only when the pick already was magpie's own.
 *
 * Crush's provider entry wants a window and an output cap for every model
 * (16384 tokens without one, an over-limit request otherwise). The Go
 * catalog supplies them; without it this port writes the fallbacks Go
 * itself uses for a model it knows none of: a 200000 window, 16384 output,
 * no reasoning levels and no image input.
 */
import fs from 'node:fs'
import path from 'node:path'
import { editConfig } from '../../../local-hub/agents/formats.mjs'
import { readConfig, snapshotFile, writeConfigText } from '../helpers.mjs'

const fail = code => { throw Object.assign(new Error(code), { code }) }
const PROVIDER = 'magpie'
const PICK_KEYS = ['provider', 'model', 'reasoning_effort']

function isFile(file) {
  try { return fs.statSync(file).isFile() } catch { return false }
}

function agentDir(dir) {
  let entries
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false
    try { return fs.statSync(dir).isDirectory() } catch { return false }
  }
  if (entries.length === 0) return true
  return entries.some(entry => {
    if (entry.name === 'skills' || entry.name === '.DS_Store') return false
    return !(entry.isDirectory() && ['logs', 'log', 'debug', 'diagnostics', 'cache'].includes(entry.name.toLowerCase()))
  })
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

function absoluteEnv(ctx, name) {
  const value = ctx.env?.[name]
  return typeof value === 'string' && value !== '' && path.isAbsolute(value) ? value : ''
}

export function crushPaths(ctx) {
  const configHome = absoluteEnv(ctx, 'XDG_CONFIG_HOME') || path.join(ctx.home, '.config')
  const dataHome = absoluteEnv(ctx, 'XDG_DATA_HOME') || path.join(ctx.home, '.local', 'share')
  let config = path.join(configHome, 'crush', 'crush.json')
  let data = path.join(dataHome, 'crush', 'crush.json')
  if (ctx.platform === 'win32') {
    const localAppData = ctx.env?.LOCALAPPDATA
    if (typeof localAppData === 'string' && localAppData !== '' && path.isAbsolute(localAppData)) {
      config = path.join(localAppData, 'crush', 'crush.json')
    }
    data = config
  }
  return { config, data }
}

function gatewayOf(ctx) {
  const baseUrl = ctx.gateway?.baseUrl
  const key = ctx.gateway?.key
  if (typeof baseUrl !== 'string' || baseUrl === '' || /[\0\r\n]/.test(baseUrl)) fail('ADAPTER_GATEWAY_UNAVAILABLE')
  if (typeof key !== 'string' || key === '' || /[\0\r\n]/.test(key)) fail('ADAPTER_GATEWAY_UNAVAILABLE')
  return { base: baseUrl.replace(/\/+$/, ''), key }
}

function modelOf(ctx) {
  const model = ctx.model
  if (typeof model !== 'string' || model.trim() === '' || /[\0\r\n]/.test(model)) fail('ADAPTER_MODEL_REQUIRED')
  return model
}

function providerBlock(ctx, model) {
  const { base, key } = gatewayOf(ctx)
  return {
    type: 'openai',
    name: PROVIDER,
    base_url: `${base}/v1`,
    api_key: key,
    models: [{
      id: model,
      name: model,
      context_window: 200000,
      default_max_tokens: 16384,
      can_reason: false,
      supports_attachments: false,
    }],
  }
}

/** magpieEffort: the effort kept with a large pick that was already magpie's. */
function magpieEffort(pick) {
  if (!pick || typeof pick !== 'object' || Array.isArray(pick)) return ''
  if (Object.keys(pick).some(key => !PICK_KEYS.includes(key))) return ''
  if (pick.provider !== PROVIDER) return ''
  return typeof pick.reasoning_effort === 'string' ? pick.reasoning_effort : ''
}

function pickBlock(ctx, model, current) {
  const pick = { provider: PROVIDER, model }
  const effort = magpieEffort(current)
  if (effort !== '') pick.reasoning_effort = effort
  return pick
}

export const crush = {
  id: 'crush', name: 'Crush', format: 'json',
  path(ctx) { return crushPaths(ctx).config },
  detect(ctx) {
    const { config } = crushPaths(ctx)
    if (isFile(config)) return true
    if (agentDir(path.dirname(config))) return true
    return onPath(ctx, ['crush'])
  },
  apply(ctx) {
    const { config, data } = crushPaths(ctx)
    // Read both before writing either: a malformed file leaves both alone.
    const configCurrent = readConfig(config, 'json')
    const dataCurrent = readConfig(data, 'json')
    const model = modelOf(ctx)
    const sameFile = path.resolve(config) === path.resolve(data)
    const configBefore = snapshotFile(config)
    const dataBefore = sameFile ? configBefore : snapshotFile(data)
    const pick = pickBlock(ctx, model, dataCurrent.value?.models?.large)

    if (sameFile) {
      let text = dataCurrent.text || '{}\n'
      text = editConfig(text, 'json', ['providers', PROVIDER], providerBlock(ctx, model))
      text = editConfig(text, 'json', ['models', 'large'], pick)
      writeConfigText(config, text)
      return [{ file: config, format: 'json', before: configBefore }]
    }

    let configText = configCurrent.text || '{}\n'
    configText = editConfig(configText, 'json', ['providers', PROVIDER], providerBlock(ctx, model))
    let dataText = dataCurrent.text || '{}\n'
    dataText = editConfig(dataText, 'json', ['models', 'large'], pick)
    writeConfigText(config, configText)
    writeConfigText(data, dataText)
    return [
      { file: config, format: 'json', before: configBefore },
      { file: data, format: 'json', before: dataBefore },
    ]
  },
}

export default crush
