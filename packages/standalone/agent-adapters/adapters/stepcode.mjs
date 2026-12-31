/**
 * StepCode, ported from Magpie's internal/agent/stepcode.go (revision
 * 3bf298e7, MIT). Its config.toml (in ~/.stepcode, $STEPCODE_CONFIG_DIR
 * under home, or the parent of an absolute $STEP_CODING_AGENT_DIR) names the
 * model a session starts on, and models.json beside it keeps Pi's provider
 * shape. Magpie writes providers.magpie in models.json (the gateway's Chat
 * Completions, its key, the selected model) and defaultProvider /
 * defaultModel in config.toml; a non-empty enabledModels list also takes the
 * model in, as Pi's own picker adds one, so a session does not silently
 * start on the list's first entry.
 *
 * The provider block keeps unknown keys the user put there (theirsKept);
 * models.json may be JSONC, as stepcode.go validates it through jsonc. Model
 * fields beyond id and name (reasoning, window, cost) need Magpie's catalog
 * and are omitted rather than invented.
 */
import fs from 'node:fs'
import path from 'node:path'
import { editConfig, parseConfig } from '../../../local-hub/agents/formats.mjs'
import { readConfig, restoreFile, snapshotFile, writeConfigText } from '../helpers.mjs'

const fail = code => { throw Object.assign(new Error(code), { code }) }

const PROVIDER = 'magpie'
const MAX_CONFIG = 2 * 1024 * 1024
const PI_LEVELS = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)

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

// stepcodeDir follows stepcode.go: the parent of an absolute
// STEP_CODING_AGENT_DIR, else STEPCODE_CONFIG_DIR joined under home, else
// ~/.stepcode. A name with .. would leave home, so it is refused.
export function stepcodeDir(ctx) {
  const agent = (ctx.env?.STEP_CODING_AGENT_DIR ?? '').trim()
  if (agent !== '' && path.isAbsolute(agent)) return path.dirname(path.normalize(agent))
  const custom = (ctx.env?.STEPCODE_CONFIG_DIR ?? '').trim()
  if (custom !== '') {
    if (/[\0\r\n]/.test(custom) || custom.split(/[\\/]/).some(piece => piece === '..')) fail('ADAPTER_PATH_UNAVAILABLE')
    return path.join(ctx.home, custom)
  }
  return path.join(ctx.home, '.stepcode')
}

export function stepcodePath(ctx) {
  return path.join(stepcodeDir(ctx), 'config.toml')
}

export function stepcodeModelsPath(ctx) {
  return path.join(stepcodeDir(ctx), 'models.json')
}

function isDirectory(target) {
  try { return fs.statSync(target).isDirectory() } catch { return false }
}

// agent.go's agentDir: skills, .DS_Store and run-leftovers alone are no sign
// the agent is installed.
const LEFTOVER = new Set(['logs', 'log', 'debug', 'diagnostics', 'cache'])

function agentDir(dir) {
  let entries
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false
    return isDirectory(dir)
  }
  if (entries.length === 0) return true
  return entries.some(entry => {
    const name = entry.name
    if (name === 'skills' || name === '.DS_Store') return false
    return !(entry.isDirectory() && LEFTOVER.has(name.toLowerCase()))
  })
}

// readJson reads models.json as JSONC (stepcode.go normalizes it with
// jsonc), treating an empty file as an empty object.
function readJson(file) {
  let text
  try { text = fs.readFileSync(file, 'utf8') } catch (error) {
    if (error.code === 'ENOENT') return { exists: false, text: '', value: {} }
    throw error
  }
  if (text.trim() === '') return { exists: true, text: '', value: {} }
  if (text.length > MAX_CONFIG) fail('ADAPTER_CONFIG_TOO_LARGE')
  try { return { exists: true, text, value: parseConfig(text, 'jsonc') } } catch { fail('ADAPTER_CONFIG_MALFORMED') }
}

// mergeTheirs (sync.go): keys of the user's stay, objects in both merge,
// and the model list is Magpie's alone.
function mergeKept(have, want, whole = []) {
  const out = { ...want }
  for (const [key, value] of Object.entries(have)) {
    if (whole.includes(key)) continue
    if (!Object.hasOwn(want, key)) { out[key] = value; continue }
    if (isObject(value) && isObject(want[key])) out[key] = mergeKept(value, want[key])
  }
  return out
}

// path.Match's subset: '*' and '?' never cross '/', classes do not either
// unless they name it. Malformed classes match nothing, as path.Match fails.
function matchOne(pattern, index, char) {
  const chunk = pattern[index]
  if (chunk === '?') return char === '/' ? 0 : index + 1
  if (chunk === '\\') return pattern[index + 1] === char ? index + 2 : 0
  if (chunk === '[') {
    let i = index + 1
    let negate = false
    if (pattern[i] === '^') { negate = true; i++ }
    let matched = false
    let first = true
    while (i < pattern.length && (pattern[i] !== ']' || first)) {
      first = false
      let low = pattern[i]
      if (low === '\\') { i++; low = pattern[i] }
      let high = low
      if (pattern[i + 1] === '-' && i + 2 < pattern.length && pattern[i + 2] !== ']') {
        high = pattern[i + 2]
        i += 2
        if (high === '\\') { i++; high = pattern[i] }
      }
      if (low <= char && char <= high) matched = true
      i++
    }
    if (i >= pattern.length) return 0
    return matched !== negate ? i + 1 : 0
  }
  return chunk === char ? index + 1 : 0
}

function globFrom(pattern, name, pi, ni) {
  while (pi < pattern.length) {
    if (pattern[pi] === '*') {
      while (pattern[pi] === '*') pi++
      if (pi === pattern.length) return !name.slice(ni).includes('/')
      for (let skip = ni; skip <= name.length; skip++) {
        if (globFrom(pattern, name, pi, skip)) return true
        if (name[skip] === '/') return false
      }
      return false
    }
    if (ni >= name.length) return false
    const next = matchOne(pattern, pi, name[ni])
    if (next === 0) return false
    pi = next
    ni++
  }
  return ni === name.length
}

function matchGlob(pattern, name) {
  return globFrom([...pattern], [...name], 0, 0)
}

// piTakes (pi.go): whether a scope pattern surely takes ref in — the same
// reference with or without a :level suffix, or a glob that ref or its model
// id fits. A bare model id is not counted.
function piTakes(pattern, ref) {
  if (typeof pattern !== 'string') return false
  let pat = pattern.trim()
  const colon = pat.lastIndexOf(':')
  if (colon >= 0 && PI_LEVELS.has(pat.slice(colon + 1))) pat = pat.slice(0, colon)
  const glob = /[*?[]/.test(pat)
  const loweredPat = pat.toLowerCase()
  const loweredRef = ref.toLowerCase()
  if (loweredPat === loweredRef) return true
  if (!glob) return false
  const slash = loweredRef.indexOf('/')
  const id = slash >= 0 ? loweredRef.slice(slash + 1) : loweredRef
  return matchGlob(loweredPat, loweredRef) || matchGlob(loweredPat, id)
}

function providerBlock(base, key, model) {
  return {
    name: PROVIDER,
    baseUrl: `${base}/v1`,
    api: 'openai-completions',
    apiKey: key,
    models: [{ id: model, name: model }],
  }
}

export const stepcode = {
  id: 'stepcode',
  name: 'StepCode',
  format: 'toml',
  path: stepcodePath,
  detect(ctx) {
    let dir
    try { dir = stepcodeDir(ctx) } catch { return false }
    return agentDir(dir)
  },
  apply(ctx) {
    const file = stepcodePath(ctx)
    const modelsFile = stepcodeModelsPath(ctx)
    const { base, key } = gatewayOf(ctx)
    const model = modelId(ctx)
    const reference = `${PROVIDER}/${model}`

    const beforeConfig = snapshotFile(file)
    const beforeModels = snapshotFile(modelsFile)

    const config = readConfig(file, 'toml')
    const models = readJson(modelsFile)
    const modelsRoot = models.value
    if (!isObject(modelsRoot)) fail('ADAPTER_CONFIG_MALFORMED')
    if (Object.hasOwn(modelsRoot, 'providers') && !isObject(modelsRoot.providers)) fail('ADAPTER_CONFIG_MALFORMED')
    if (isObject(modelsRoot.providers) && Object.hasOwn(modelsRoot.providers, PROVIDER) && !isObject(modelsRoot.providers[PROVIDER])) {
      fail('ADAPTER_CONFIG_MALFORMED')
    }

    const scope = config.value?.enabledModels
    let enabled = null
    if (scope !== undefined) {
      if (!Array.isArray(scope) || scope.some(pattern => typeof pattern !== 'string')) fail('ADAPTER_CONFIG_MALFORMED')
      if (scope.length > 0) enabled = scope
    }

    const want = providerBlock(base, key, model)
    let block = want
    const have = modelsRoot.providers?.[PROVIDER]
    if (isObject(have)) block = mergeKept(have, want, ['models'])

    let modelsText = models.text || '{}\n'
    modelsText = editConfig(modelsText, 'jsonc', ['providers', PROVIDER], block)

    let text = config.exists ? config.text : ''
    text = editConfig(text, 'toml', ['defaultProvider'], PROVIDER)
    text = editConfig(text, 'toml', ['defaultModel'], model)
    if (enabled !== null && !enabled.some(pattern => piTakes(pattern, reference))) {
      text = editConfig(text, 'toml', ['enabledModels'], [...enabled, reference])
    }

    const check = parseConfig(text, 'toml')
    const checkModels = parseConfig(modelsText, 'jsonc')
    if (check.defaultProvider !== PROVIDER || check.defaultModel !== model
      || checkModels?.providers?.[PROVIDER]?.baseUrl !== `${base}/v1`
      || checkModels?.providers?.[PROVIDER]?.apiKey !== key) {
      fail('ADAPTER_CONFIG_MALFORMED')
    }

    try {
      writeConfigText(modelsFile, modelsText)
      writeConfigText(file, text)
    } catch (error) {
      restoreFile(beforeModels)
      restoreFile(beforeConfig)
      throw error
    }
    return [
      { file: modelsFile, format: 'jsonc', before: beforeModels },
      { file, format: 'toml', before: beforeConfig },
    ]
  },
}

export default stepcode
