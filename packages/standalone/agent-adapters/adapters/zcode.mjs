/**
 * ZCode (Zhipu's desktop app), ported from Magpie's internal/agent/zcode.go
 * (revision 3bf298e7, MIT).
 *
 * ZCode keeps providers in `~/.zcode/v2/config.json` (OpenCode's shape with
 * a `kind` of its own), and since 3.14 also in
 * `~/.zcode/v2/provider_config.json` as provider and model rules. An
 * Anthropic provider is asked at baseURL + /v1/messages; the other formats
 * are the gateway's /chat/completions and /responses. The model is picked in
 * ZCode's own picker, so what magpie sets is whether its models are listed.
 *
 * This port writes both files for the selected model, as Go does, so an
 * older ZCode sees it too. It keeps a format the user picked in either file
 * (config.json's kind or provider_config.json's api.type, the newer file
 * winning when they differ) and an `enabled` the user turned off. Rule keys
 * the user set in ZCode (name, logo, visibility, headers, key-management
 * link) survive; the address, key, format and model lists are magpie's. A
 * model the user has a manual rule for keeps it and gets no second rule.
 *
 * Magpie's catalog supplies each model's window, output cap and reasoning
 * levels. This runtime does not carry it: the window is Go's unknownWindow
 * fallback (200000), no output limit and no reasoning levels are written:
 * ZCode then uses its own defaults (32000 tokens out, thinking on/off) as it
 * does for a model it knows nothing of. `dataBaseDir` moves the folder
 * ZCode reads (appdir.ZCodeDataIn), and on Windows ZCode reads $HOME before
 * USERPROFILE (appdir.ZCodeHomeOn); both are followed.
 */
import fs from 'node:fs'
import path from 'node:path'
import { editConfig } from '../../../local-hub/agents/formats.mjs'
import { readConfig, restoreFile, snapshotFile, writeConfigText } from '../helpers.mjs'

const fail = code => { throw Object.assign(new Error(code), { code }) }

const PROVIDER = 'magpie'
const WINDOW = 200000
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)

// zcodeKinds: the api.type in provider_config.json and the kind config.json
// keeps for it (zcodeKinds).
const KINDS = {
  'anthropic-messages': 'anthropic',
  'openai-chat-completions': 'openai-compatible',
  'openai-responses': 'openai',
}
const FORMATS = Object.fromEntries(Object.entries(KINDS).map(([format, kind]) => [kind, format]))

function gatewayOf(ctx) {
  const baseUrl = ctx.gateway?.baseUrl
  const key = ctx.gateway?.key
  if (typeof baseUrl !== 'string' || baseUrl === '' || /[\0\r\n]/.test(baseUrl)) fail('ADAPTER_GATEWAY_UNAVAILABLE')
  if (typeof key !== 'string' || key === '' || /[\0\r\n]/.test(key)) fail('ADAPTER_GATEWAY_UNAVAILABLE')
  return { base: baseUrl.replace(/\/+$/, ''), key }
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

// zcodeHome is the home ZCode reads: on Windows ZCode takes $HOME first, but
// only when it is a rooted path and the home given is the user's own
// USERPROFILE (appdir.ZCodeHomeOn).
export function zcodeHome(ctx) {
  if (ctx.platform !== 'win32') return ctx.home
  const home = String(ctx.env?.HOME ?? '').trim()
  if (home === '' || !path.isAbsolute(home)) return ctx.home
  const profile = String(ctx.env?.USERPROFILE ?? '')
  if (path.resolve(ctx.home).toLowerCase() !== path.resolve(profile || '.').toLowerCase()) return ctx.home
  return home
}

// zcodeDataRoot is the folder whose .zcode ZCode reads: the home, unless
// setting.json's dataBaseDir (数据存储路径) names an absolute folder.
export function zcodeDataRoot(ctx) {
  const home = zcodeHome(ctx)
  const setting = path.join(home, '.zcode', 'v2', 'setting.json')
  try {
    const doc = JSON.parse(fs.readFileSync(setting, 'utf8'))
    const dir = typeof doc?.dataBaseDir === 'string' ? doc.dataBaseDir.trim() : ''
    if (dir !== '' && path.isAbsolute(dir)) return dir
  } catch {}
  return home
}

export function zcodeDir(ctx) {
  return path.join(zcodeDataRoot(ctx), '.zcode')
}

export function zcodePaths(ctx) {
  const dir = zcodeDir(ctx)
  const v2 = path.join(dir, 'v2')
  return { dir, config: path.join(v2, 'config.json'), rules: path.join(v2, 'provider_config.json') }
}

const LEFTOVER = new Set(['logs', 'log', 'debug', 'diagnostics', 'cache'])

function agentDir(dir) {
  let entries
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false
    try { return fs.statSync(dir).isDirectory() } catch { return false }
  }
  if (entries.length === 0) return true
  return entries.some(entry => {
    if (entry.name === 'skills' || entry.name === '.DS_Store') return false
    return !(entry.isDirectory() && LEFTOVER.has(entry.name.toLowerCase()))
  })
}

function shape(value, where) {
  if (!isObject(value)) fail(where ?? 'ADAPTER_CONFIG_SCHEMA')
}

function arrayOf(value, where) {
  if (!Array.isArray(value)) fail(where)
  return value
}

// validate refuses a file magpie cannot read the way ZCode does before
// anything is written.
function validateConfig(value) {
  shape(value, 'ADAPTER_CONFIG_MALFORMED')
  if (Object.hasOwn(value, 'provider')) {
    shape(value.provider)
    if (Object.hasOwn(value.provider, PROVIDER)) {
      shape(value.provider[PROVIDER])
      const provider = value.provider[PROVIDER]
      if (Object.hasOwn(provider, 'options')) shape(provider.options)
      if (Object.hasOwn(provider, 'models')) shape(provider.models)
    }
  }
}

function validateRules(value) {
  shape(value, 'ADAPTER_CONFIG_MALFORMED')
  if (Object.hasOwn(value, 'schemaVersion') && value.schemaVersion !== null && value.schemaVersion !== 1) {
    fail('ADAPTER_CONFIG_UNSUPPORTED')
  }
  if (!Object.hasOwn(value, 'config')) return
  shape(value.config)
  if (Object.hasOwn(value.config, 'providerConfigRules')) {
    shape(value.config.providerConfigRules)
    if (Object.hasOwn(value.config.providerConfigRules, 'providerRules')) {
      arrayOf(value.config.providerConfigRules.providerRules, 'ADAPTER_CONFIG_SCHEMA')
    }
  }
  if (Object.hasOwn(value.config, 'modelConfigRules')) {
    shape(value.config.modelConfigRules)
    for (const name of ['providerModelRules', 'manualProviderModelRules']) {
      if (Object.hasOwn(value.config.modelConfigRules, name)) {
        arrayOf(value.config.modelConfigRules[name], 'ADAPTER_CONFIG_SCHEMA')
      }
    }
  }
}

export function zcodeFormat(config, rules, configFile, rulesFile) {
  const ruleApi = rules?.config?.providerConfigRules?.providerRules
    ?.find(rule => isObject(rule) && rule.providerId === PROVIDER)?.config?.api?.type
  const ruleFormat = typeof ruleApi === 'string' && Object.hasOwn(KINDS, ruleApi) ? ruleApi : ''
  const kind = config?.provider?.[PROVIDER]?.kind
  const kindFormat = typeof kind === 'string' && Object.hasOwn(FORMATS, kind) ? FORMATS[kind] : ''
  if (ruleFormat === '' && kindFormat === '') return 'anthropic-messages'
  if (kindFormat === '') return ruleFormat
  if (ruleFormat === '' || ruleFormat === kindFormat) return kindFormat
  let configTime = 0
  let rulesTime = 0
  try { configTime = fs.statSync(configFile).mtimeMs } catch {}
  try { rulesTime = fs.statSync(rulesFile).mtimeMs } catch {}
  if (configTime !== 0 && rulesTime !== 0 && configTime > rulesTime) return kindFormat
  return ruleFormat
}

function modelEntry(model) {
  return {
    name: model,
    limit: { context: WINDOW },
    modalities: { input: ['text'], output: ['text'] },
  }
}

function providerBlock(config, format, model, base, key) {
  const old = config?.provider?.[PROVIDER]
  const prior = isObject(old) ? old : {}
  return {
    ...prior,
    name: 'magpie',
    kind: KINDS[format],
    enabled: prior.enabled === false ? false : true,
    source: 'custom',
    options: {
      ...(isObject(prior.options) ? prior.options : {}),
      apiKey: key,
      baseURL: base,
    },
    models: { [model]: modelEntry(model) },
  }
}

function providerRule(rules, format, model, base, key) {
  const list = rules?.config?.providerConfigRules?.providerRules ?? []
  const old = list.find(rule => isObject(rule) && rule.providerId === PROVIDER)
  const prior = isObject(old) ? old : {}
  const priorConfig = isObject(prior.config) ? prior.config : {}
  const access = isObject(priorConfig.access) ? priorConfig.access : {}
  const api = isObject(priorConfig.api) ? priorConfig.api : {}
  return {
    ...prior,
    providerId: PROVIDER,
    providerName: typeof prior.providerName === 'string' && prior.providerName.trim() !== ''
      ? prior.providerName
      : 'magpie',
    enabled: typeof prior.enabled === 'boolean' ? prior.enabled : true,
    config: {
      ...priorConfig,
      group: 'standard-personal',
      access: { ...access, type: 'api-key', apiKey: key },
      api: { ...api, type: format, baseUrl: base },
      personalModelIds: [model],
      modelOrder: [model],
    },
  }
}

function rulesText(rules, rule, model) {
  const doc = rules.value
  const configRules = doc.config?.providerConfigRules ?? {}
  const modelRules = doc.config?.modelConfigRules ?? {}
  const providerRules = Array.isArray(configRules.providerRules) ? configRules.providerRules : []
  const providerModelRules = Array.isArray(modelRules.providerModelRules) ? modelRules.providerModelRules : []
  const manualRules = Array.isArray(modelRules.manualProviderModelRules) ? modelRules.manualProviderModelRules : []
  const byHand = manualRules.some(item => isObject(item) && item.providerId === PROVIDER && item.modelId === model)

  let placed = false
  const nextProviders = []
  for (const item of providerRules) {
    if (isObject(item) && item.providerId === PROVIDER) {
      if (!placed) { nextProviders.push(rule); placed = true }
      continue
    }
    nextProviders.push(item)
  }
  if (!placed) nextProviders.push(rule)

  const nextModels = providerModelRules.filter(item => !(isObject(item) && item.providerId === PROVIDER))
  if (!byHand) {
    nextModels.push({
      providerId: PROVIDER,
      modelId: model,
      config: { properties: { inputFormat: { supportsImage: false } } },
    })
  }

  let text = rules.text || '{}\n'
  if (doc.schemaVersion === undefined || doc.schemaVersion === null) text = editConfig(text, 'json', ['schemaVersion'], 1)
  text = editConfig(text, 'json', ['config', 'providerConfigRules', 'providerRules'], nextProviders)
  text = editConfig(text, 'json', ['config', 'modelConfigRules', 'providerModelRules'], nextModels)
  return text
}

export const zcode = {
  id: 'zcode',
  name: 'ZCode',
  aliases: ['z-code'],
  format: 'json',
  path(ctx) { return zcodePaths(ctx).config },
  detect(ctx) {
    const { dir, config } = zcodePaths(ctx)
    try { if (fs.statSync(config).isFile()) return true } catch {}
    return agentDir(dir)
  },
  apply(ctx) {
    const { config: configFile, rules: rulesFile } = zcodePaths(ctx)
    const { base, key } = gatewayOf(ctx)
    const model = modelId(ctx)

    // Both files are read and checked before either is written: a bad one
    // leaves both byte-identical.
    const config = readConfig(configFile, 'json')
    const rules = readConfig(rulesFile, 'json')
    validateConfig(config.value)
    validateRules(rules.value)

    const format = zcodeFormat(config.value, rules.value, configFile, rulesFile)
    const provider = providerBlock(config.value, format, model, base, key)
    const rule = providerRule(rules.value, format, model, base, key)

    let configOut = config.text || '{}\n'
    configOut = editConfig(configOut, 'json', ['provider', PROVIDER], provider)
    const rulesOut = rulesText(rules, rule, model)

    const configBefore = snapshotFile(configFile)
    const rulesBefore = snapshotFile(rulesFile)
    try {
      writeConfigText(configFile, configOut)
      writeConfigText(rulesFile, rulesOut)
    } catch (error) {
      restoreFile(rulesBefore)
      restoreFile(configBefore)
      throw error
    }
    return [
      { file: configFile, format: 'json', before: configBefore },
      { file: rulesFile, format: 'json', before: rulesBefore },
    ]
  },
}

export default zcode
