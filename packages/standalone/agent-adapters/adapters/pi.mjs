/**
 * Pi, ported from Magpie's internal/agent/agents.go and pi.go (revision
 * 3bf298e7, MIT): pi(), piIn(), piDir(), piLike(), piProviderOn() and
 * piScopeWith().
 *
 * Pi keeps settings.json and models.json in its agent folder:
 * `$PI_CODING_AGENT_DIR` when absolute ("~" expanded to home), else
 * `~/.pi/agent`. A connect writes magpie's provider into models.json
 * (`providers.magpie`: baseUrl + /v1, api "openai-completions", apiKey, the
 * compat flag Pi sends session affinity headers by, and the selected model)
 * and points settings.json at it (`defaultProvider`/`defaultModel`), adding
 * the model to the user's enabledModels list when such a list exists and
 * none of its patterns takes the model in. Go's catalog carries each
 * model's window, price and thinking levels; this port writes the model
 * alone, so Pi keeps its own defaults for those.
 */
import fs from 'node:fs'
import path from 'node:path'
import { editConfig } from '../../../local-hub/agents/formats.mjs'
import { readConfig, snapshotFile, writeConfigText } from '../helpers.mjs'

const fail = code => { throw Object.assign(new Error(code), { code }) }
const PROVIDER = 'magpie'
const LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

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

/** homeDir: a variable naming a folder, "~" and "~/…" expanded as Pi does. */
function homeDir(home, value, win32) {
  if (typeof value !== 'string' || value === '') return ''
  let dir = value
  if (dir === '~') dir = home
  else if (dir.startsWith('~/') || (win32 && dir.startsWith('~\\'))) dir = path.join(home, dir.slice(2))
  return path.isAbsolute(dir) ? path.normalize(dir) : ''
}

export function piDir(ctx) {
  const custom = homeDir(ctx.home, ctx.env?.PI_CODING_AGENT_DIR, ctx.platform === 'win32')
  if (custom !== '') return custom
  return path.join(ctx.home, '.pi', 'agent')
}

export function piPath(ctx) {
  return path.join(piDir(ctx), 'settings.json')
}

export function piModelsPath(ctx) {
  return path.join(piDir(ctx), 'models.json')
}

/** piTakes: Pi's scope pattern surely takes ref, a provider/model. */
function piTakes(pattern, ref) {
  let value = pattern
  const colon = value.lastIndexOf(':')
  if (colon >= 0 && LEVELS.includes(value.slice(colon + 1))) value = value.slice(0, colon)
  value = value.trim().toLowerCase()
  const normalized = ref.toLowerCase()
  if (value === normalized) return true
  if (!/[*?\[]/.test(value)) return false
  const id = normalized.slice(normalized.indexOf('/') + 1)
  for (const candidate of [normalized, id]) {
    try {
      if (typeof path.matchesGlob === 'function' && path.matchesGlob(candidate, value)) return true
    } catch {}
    if (typeof path.matchesGlob !== 'function') {
      try {
        const source = value.replace(/[.+^${}()|\\]/g, '\\$&')
          .replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]')
        if (new RegExp(`^${source}$`).test(candidate)) return true
      } catch {}
    }
  }
  return false
}

/** piProviderOn: magpie's provider block for Pi's models.json. */
function providerBlock(ctx, model) {
  const { base, key } = gatewayOf(ctx)
  return {
    name: PROVIDER,
    baseUrl: `${base}/v1`,
    api: 'openai-completions',
    apiKey: key,
    compat: { sendSessionAffinityHeaders: true },
    models: [{ id: model, name: model, reasoning: false }],
  }
}

/**
 * piMagpieInstalled: Pi's settings.json lists the pi-magpie extension in
 * "packages" (npm:pi-magpie, a path or git source ending in it). It serves
 * provider "magpie" from magpie's live catalog, so models.json must not
 * carry a frozen block (pimagpie.go).
 */
function piMagpieInstalled(settings) {
  const packages = settings?.packages
  if (!Array.isArray(packages)) return false
  const source = /(^|[:/\\])pi-magpie(@[^/\\]*)?(#.*)?$/
  return packages.some(entry => {
    let value
    if (typeof entry === 'string') value = entry
    else if (entry && typeof entry === 'object' && typeof entry.source === 'string') value = entry.source
    return typeof value === 'string' && source.test(value)
  })
}

export const pi = {
  id: 'pi', name: 'Pi', format: 'json',
  path(ctx) { return piPath(ctx) },
  detect(ctx) {
    if (isFile(piPath(ctx))) return true
    if (agentDir(piDir(ctx))) return true
    return onPath(ctx, ['pi'])
  },
  apply(ctx) {
    const settingsFile = piPath(ctx)
    const modelsFile = piModelsPath(ctx)
    // Both files are read and edited in memory before either is written: a
    // malformed one leaves both byte-identical.
    const settings = readConfig(settingsFile, 'json')
    const models = readConfig(modelsFile, 'json')
    const model = modelOf(ctx)
    const ref = `${PROVIDER}/${model}`
    const { base, key } = gatewayOf(ctx)

    let settingsText = settings.text || '{}\n'
    settingsText = editConfig(settingsText, 'json', ['defaultProvider'], PROVIDER)
    settingsText = editConfig(settingsText, 'json', ['defaultModel'], model)
    const scope = settings.value?.enabledModels
    if (Array.isArray(scope) && scope.length > 0 && scope.every(entry => typeof entry === 'string') &&
        !scope.some(entry => piTakes(entry, ref))) {
      settingsText = editConfig(settingsText, 'json', ['enabledModels'], [...scope, ref])
    }

    // With the pi-magpie extension installed, the live extension serves
    // magpie's provider: Go drops a stale block of magpie's own instead of
    // writing a frozen one.
    const viaExtension = piMagpieInstalled(settings.value)
    const stale = models.value?.providers?.[PROVIDER]
    const staleIsOurs = Boolean(stale) && typeof stale === 'object' && !Array.isArray(stale) &&
      stale.baseUrl === `${base}/v1` && stale.apiKey === key
    let modelsText = null
    if (!viaExtension) {
      modelsText = editConfig(models.text || '{}\n', 'json', ['providers', PROVIDER], providerBlock(ctx, model))
    } else if (staleIsOurs) {
      modelsText = editConfig(models.text, 'json', ['providers', PROVIDER], undefined, true)
    }

    const settingsBefore = snapshotFile(settingsFile)
    const modelsBefore = modelsText === null ? null : snapshotFile(modelsFile)

    if (modelsText !== null) writeConfigText(modelsFile, modelsText)
    writeConfigText(settingsFile, settingsText)
    const touched = [{ file: settingsFile, format: 'json', before: settingsBefore }]
    if (modelsBefore !== null) touched.push({ file: modelsFile, format: 'json', before: modelsBefore })
    return touched
  },
}

export default pi
