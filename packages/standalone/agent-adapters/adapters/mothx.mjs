/**
 * MothX (oschina/mothx, the mothx command; formerly vibecoding), ported from
 * Magpie's internal/agent/mothx.go (revision 3bf298e7, MIT).
 *
 * One settings.json in $MOTHX_DIR, else %APPDATA%\mothx on Windows and
 * ~/.mothx elsewhere holds its providers and the pair a session starts on:
 * defaultProvider and defaultModel. Magpie writes providers.magpie (the
 * gateway's Chat Completions, its key and thinkingFormat "openai") and that
 * pair; keys the user put in the provider block (headers, httpProxy, an own
 * thinkingFormat) stay, as mothxBlockKept keeps them.
 *
 * MothX's model fields beyond id and name (contextWindow, maxTokens, cost,
 * input kinds, reasoning) come from Magpie's catalog, which this port does
 * not carry; the entry names the selected model and omits them rather than
 * claiming a window or thinking support the model may not have.
 */
import fs from 'node:fs'
import path from 'node:path'
import { editConfig, parseConfig } from '../../../local-hub/agents/formats.mjs'
import { snapshotFile, writeConfigText } from '../helpers.mjs'

const fail = code => { throw Object.assign(new Error(code), { code }) }

const PROVIDER = 'magpie'
const MAX_CONFIG = 2 * 1024 * 1024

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

function absoluteEnv(ctx, name) {
  const value = ctx.env?.[name]
  return typeof value === 'string' && value !== '' && path.isAbsolute(value) ? value : ''
}

// mothxDir follows mothx.go: the variable, else %APPDATA%\mothx on Windows,
// else ~/.mothx. A relative MOTHX_DIR is refused rather than resolved
// against whatever directory the gateway happens to run in.
export function mothxDir(ctx) {
  const override = ctx.env?.MOTHX_DIR
  if (typeof override === 'string' && override !== '') {
    if (!path.isAbsolute(override)) fail('ADAPTER_PATH_UNAVAILABLE')
    return override
  }
  if (ctx.platform === 'win32') {
    const app = ctx.env?.APPDATA
    if (typeof app === 'string' && app !== '') {
      if (!path.isAbsolute(app)) fail('ADAPTER_PATH_UNAVAILABLE')
      return path.join(app, 'mothx')
    }
    return path.join(ctx.home, 'AppData', 'Roaming', 'mothx')
  }
  return path.join(ctx.home, '.mothx')
}

export function mothxPath(ctx) {
  return path.join(mothxDir(ctx), 'settings.json')
}

function isFile(file) {
  try { return fs.statSync(file).isFile() } catch { return false }
}

function isDirectory(target) {
  try { return fs.statSync(target).isDirectory() } catch { return false }
}

// agentDir is agent.go's: a folder holding only skills, .DS_Store or the
// leftovers an agent writes as it runs says nothing about it being installed.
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

function onPath(ctx, bin) {
  const dirs = String(ctx.env?.PATH ?? '').split(path.delimiter).filter(Boolean)
  const extensions = ctx.platform === 'win32'
    ? String(ctx.env?.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
    : ['']
  for (const dir of dirs) {
    for (const extension of extensions) {
      try { if (fs.statSync(path.join(dir, bin + extension)).isFile()) return true } catch {}
    }
  }
  return false
}

// readJson reads a settings file Magpie's SetJSON would accept (JSONC) and
// treats an empty file as an empty object, where readConfig refuses ''.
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

// mergeTheirs (sync.go) for JSON: a key of the user's the block we write
// lacks stays, objects in both are merged alike, and a key named whole (the
// model list) is Magpie's alone.
function mergeKept(have, want, whole = []) {
  const out = { ...want }
  for (const [key, value] of Object.entries(have)) {
    if (whole.includes(key)) continue
    if (!Object.hasOwn(want, key)) { out[key] = value; continue }
    if (isObject(value) && isObject(want[key])) out[key] = mergeKept(value, want[key])
  }
  return out
}

function providerBlock(ctx, base, key, model) {
  return {
    baseUrl: `${base}/v1`,
    api: 'openai-chat',
    apiKey: key,
    thinkingFormat: 'openai',
    models: [{ id: model, name: model }],
  }
}

export const mothx = {
  id: 'mothx',
  name: 'MothX',
  format: 'json',
  path: mothxPath,
  detect(ctx) {
    let file
    try { file = mothxPath(ctx) } catch { return false }
    if (isFile(file)) return true
    if (agentDir(path.dirname(file))) return true
    return onPath(ctx, 'mothx')
  },
  apply(ctx) {
    const file = mothxPath(ctx)
    const { base, key } = gatewayOf(ctx)
    const model = modelId(ctx)
    const before = snapshotFile(file)
    const current = readJson(file)
    const root = current.value
    if (!isObject(root)) fail('ADAPTER_CONFIG_MALFORMED')
    if (Object.hasOwn(root, 'providers') && !isObject(root.providers)) fail('ADAPTER_CONFIG_MALFORMED')
    if (isObject(root.providers) && Object.hasOwn(root.providers, PROVIDER) && !isObject(root.providers[PROVIDER])) {
      fail('ADAPTER_CONFIG_MALFORMED')
    }

    const want = providerBlock(ctx, base, key, model)
    let block = want
    const have = root.providers?.[PROVIDER]
    if (isObject(have)) {
      // An own thinkingFormat may be the user's (mothxBlockKept); ours goes
      // in only where the file names none.
      if (Object.hasOwn(have, 'thinkingFormat')) delete want.thinkingFormat
      block = mergeKept(have, want, ['models'])
    }

    let text = current.text || '{}\n'
    text = editConfig(text, 'jsonc', ['providers', PROVIDER], block)
    text = editConfig(text, 'jsonc', ['defaultProvider'], PROVIDER)
    text = editConfig(text, 'jsonc', ['defaultModel'], model)

    const check = parseConfig(text, 'jsonc')
    if (check?.providers?.[PROVIDER]?.baseUrl !== `${base}/v1`
      || check?.providers?.[PROVIDER]?.apiKey !== key
      || check?.defaultProvider !== PROVIDER
      || check?.defaultModel !== model) {
      fail('ADAPTER_CONFIG_MALFORMED')
    }

    writeConfigText(file, text)
    return [{ file, format: 'json', before }]
  },
}

export default mothx
