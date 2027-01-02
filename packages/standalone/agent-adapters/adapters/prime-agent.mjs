/**
 * Prime Agent (PrimeIntellect-ai/prime-agent, the prime-agent command),
 * ported from Magpie's internal/agent/primeagent.go and the piLikeKeyed
 * wiring in agents.go (revision 3bf298e7, MIT).
 *
 * Prime Agent is a Rust agent that keeps Pi's settings.json and models.json
 * in an agent folder of its own: $PRIME_AGENT_CODING_AGENT_DIR ("~" standing
 * for home, a relative value is its working directory's and is not taken),
 * else ~/.prime/agent. It reads both files with Pi's fields and types, so a
 * connect is Pi's: defaultProvider/defaultModel in settings.json, the provider
 * "magpie" in models.json (baseUrl + /v1, api "openai-completions", apiKey,
 * the compat flag Pi sends session affinity headers by, and the selected
 * model), and the model added to the user's enabledModels list when such a
 * list exists and none of its patterns takes the model in.
 *
 * Its requests carry no User-Agent, so Go gives it a key that names the agent
 * (gateway.TokenFor, "magpie-prime-agent"). This runtime hands every adapter
 * one shared ctx.gateway.key, which is what is written here; the gateway then
 * counts the requests as unnamed.
 *
 * Its project .prime/agent/settings.json, allowedModels and
 * subagentDefaultModel are the user's and are not written, as in Go.
 */
import fs from 'node:fs'
import path from 'node:path'
import { editConfig } from '../../../local-hub/agents/formats.mjs'
import { readConfig, restoreFile, snapshotFile, writeConfigText } from '../helpers.mjs'

const fail = code => { throw Object.assign(new Error(code), { code }) }
const PROVIDER = 'magpie'
const LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
const LEFTOVER = new Set(['logs', 'log', 'debug', 'diagnostics', 'cache'])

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
    return !(entry.isDirectory() && LEFTOVER.has(entry.name.toLowerCase()))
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

export function primeAgentDir(ctx) {
  const custom = homeDir(ctx.home, ctx.env?.PRIME_AGENT_CODING_AGENT_DIR, ctx.platform === 'win32')
  if (custom !== '') return custom
  return path.join(ctx.home, '.prime', 'agent')
}

export function primeAgentPath(ctx) {
  return path.join(primeAgentDir(ctx), 'settings.json')
}

export function primeAgentModelsPath(ctx) {
  return path.join(primeAgentDir(ctx), 'models.json')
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

export const primeAgent = {
  id: 'prime-agent',
  name: 'Prime Agent',
  format: 'json',
  path: primeAgentPath,
  detect(ctx) {
    if (isFile(primeAgentPath(ctx))) return true
    if (agentDir(primeAgentDir(ctx))) return true
    return onPath(ctx, ['prime-agent'])
  },
  apply(ctx) {
    const settingsFile = primeAgentPath(ctx)
    const modelsFile = primeAgentModelsPath(ctx)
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

export default primeAgent
