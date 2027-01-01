/**
 * mu (qybaihe/mu, npm's mu-agent, the mu command and the mu desktop app),
 * ported from Magpie's internal/agent/mu.go and the piLikeKeyed wiring in
 * agents.go (revision 3bf298e7, MIT).
 *
 * mu is Pi with a judgment kernel added as an extension: its kyrn/bin/mu.mjs
 * starts Pi with the package named mu (piConfig {name: mu, configDir: .mu}),
 * so Pi's settings.json and models.json live in mu's own agent folder. The
 * folder is $MU_AGENT_DIR, $KYRN_AGENT_DIR, $MU_CODING_AGENT_DIR or
 * $KYRN_CODING_AGENT_DIR ("~" standing for home), else agent/ in ~/.mu — or
 * in ~/.kyrn, its old name, while that is a folder and ~/.mu isn't (muDir).
 *
 * A connect is Pi's: defaultProvider/defaultModel in settings.json, the
 * provider "magpie" in models.json (baseUrl + /v1, api "openai-completions",
 * apiKey, the compat flag Pi sends session affinity headers by, and the
 * selected model), and the model added to the user's enabledModels list when
 * such a list exists and none of its patterns takes the model in. mu's judge
 * (mu.json, MU_JUDGE) is mu's own and is left alone.
 *
 * Go gives mu a key that names it (gateway.TokenFor, "magpie-mu") because its
 * requests say pi/<version> as Pi's do; this runtime hands every adapter one
 * shared ctx.gateway.key, which is what is written here.
 *
 * A `mu` on PATH may be maildir-utils' mu (djcb/mu), a compiled program, so
 * detection takes the command only when it resolves to mu-agent's own
 * kyrn/bin/mu.mjs, or when its first 8 KB name mu.mjs/mu-agent (notMuAgent).
 */
import fs from 'node:fs'
import path from 'node:path'
import { editConfig } from '../../../local-hub/agents/formats.mjs'
import { readConfig, restoreFile, snapshotFile, writeConfigText } from '../helpers.mjs'

const fail = code => { throw Object.assign(new Error(code), { code }) }
const PROVIDER = 'magpie'
const LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
const LEFTOVER = new Set(['logs', 'log', 'debug', 'diagnostics', 'cache'])
const HEAD = 8 * 1024

function isFile(file) {
  try { return fs.statSync(file).isFile() } catch { return false }
}

function isDirectory(dir) {
  try { return fs.statSync(dir).isDirectory() } catch { return false }
}

function agentDir(dir) {
  let entries
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false
    return isDirectory(dir)
  }
  if (entries.length === 0) return true
  return entries.some(entry => {
    if (entry.name === 'skills' || entry.name === '.DS_Store') return false
    return !(entry.isDirectory() && LEFTOVER.has(entry.name.toLowerCase()))
  })
}

/** pathsOnPath: every candidate PATH names for bin, first match first. */
function pathsOnPath(ctx, bin) {
  const dirs = String(ctx.env?.PATH ?? '').split(path.delimiter).filter(Boolean)
  const extensions = ctx.platform === 'win32'
    ? String(ctx.env?.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
    : ['']
  const found = []
  for (const dir of dirs) {
    for (const extension of extensions) {
      for (const suffix of new Set([extension, extension.toLowerCase(), extension.toUpperCase()])) {
        const candidate = path.join(dir, bin + suffix)
        try { if (fs.statSync(candidate).isFile()) found.push(candidate) } catch {}
      }
    }
  }
  return found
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

export function muDir(ctx) {
  for (const name of ['MU_AGENT_DIR', 'KYRN_AGENT_DIR', 'MU_CODING_AGENT_DIR', 'KYRN_CODING_AGENT_DIR']) {
    const dir = homeDir(ctx.home, ctx.env?.[name], ctx.platform === 'win32')
    if (dir !== '') return dir
  }
  if (!isDirectory(path.join(ctx.home, '.mu')) && isDirectory(path.join(ctx.home, '.kyrn'))) {
    return path.join(ctx.home, '.kyrn', 'agent')
  }
  return path.join(ctx.home, '.mu', 'agent')
}

export function muPath(ctx) {
  return path.join(muDir(ctx), 'settings.json')
}

export function muModelsPath(ctx) {
  return path.join(muDir(ctx), 'models.json')
}

/**
 * notMuAgent: a mu found on PATH is another program's (maildir-utils' mu is
 * a compiled program; mu-agent's is its kyrn/bin/mu.mjs, reached through a
 * link or a shim naming it). Mirrors mu.go's notMuAgent over EvalSymlinks.
 */
export function notMuAgent(bin) {
  let real = bin
  try { real = fs.realpathSync(bin) } catch {}
  const slashed = real.replace(/\\/g, '/')
  if (slashed.endsWith('/mu.mjs') || slashed.includes('/mu-agent/')) return false
  let head
  try {
    const fd = fs.openSync(real, 'r')
    try {
      const buffer = Buffer.alloc(HEAD)
      const read = fs.readSync(fd, buffer, 0, HEAD, 0)
      head = buffer.subarray(0, read)
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    return true
  }
  return !head.includes('mu.mjs') && !head.includes('mu-agent')
}

/** muOnPath: the first mu PATH finds (as LookPath does), when it is mu-agent's. */
function muOnPath(ctx) {
  const [first] = pathsOnPath(ctx, 'mu')
  return first !== undefined && !notMuAgent(first)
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
    if (typeof path.matchesGlob === 'function') {
      try { if (path.matchesGlob(candidate, value)) return true } catch {}
      continue
    }
    try {
      const source = value.replace(/[.+^${}()|\\]/g, '\\$&')
        .replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]')
      if (new RegExp(`^${source}$`).test(candidate)) return true
    } catch {}
  }
  return false
}

function providerBlock(base, key, model) {
  return {
    name: PROVIDER,
    baseUrl: `${base}/v1`,
    api: 'openai-completions',
    apiKey: key,
    compat: { sendSessionAffinityHeaders: true },
    models: [{ id: model, name: model, reasoning: false }],
  }
}

export const mu = {
  id: 'mu',
  name: 'mu',
  format: 'json',
  path: muPath,
  detect(ctx) {
    if (isFile(muPath(ctx))) return true
    if (agentDir(muDir(ctx))) return true
    return muOnPath(ctx)
  },
  apply(ctx) {
    const settingsFile = muPath(ctx)
    const modelsFile = muModelsPath(ctx)
    const { base, key } = gatewayOf(ctx)
    const model = modelOf(ctx)
    const ref = `${PROVIDER}/${model}`
    const settings = readConfig(settingsFile, 'json')
    const models = readConfig(modelsFile, 'json')

    let settingsText = settings.text || '{}\n'
    settingsText = editConfig(settingsText, 'json', ['defaultProvider'], PROVIDER)
    settingsText = editConfig(settingsText, 'json', ['defaultModel'], model)
    const scope = settings.value?.enabledModels
    if (Array.isArray(scope) && scope.length > 0 && scope.every(entry => typeof entry === 'string') &&
        !scope.some(entry => piTakes(entry, ref))) {
      settingsText = editConfig(settingsText, 'json', ['enabledModels'], [...scope, ref])
    }
    const modelsText = editConfig(models.text || '{}\n', 'json', ['providers', PROVIDER],
      providerBlock(base, key, model))

    const settingsBefore = snapshotFile(settingsFile)
    const modelsBefore = snapshotFile(modelsFile)
    try {
      writeConfigText(modelsFile, modelsText)
      writeConfigText(settingsFile, settingsText)
    } catch (error) {
      restoreFile(modelsBefore)
      restoreFile(settingsBefore)
      throw error
    }
    return [
      { file: settingsFile, format: 'json', before: settingsBefore },
      { file: modelsFile, format: 'json', before: modelsBefore },
    ]
  },
}

export default mu
