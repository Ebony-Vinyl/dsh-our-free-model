/**
 * Gemini CLI, ported from Magpie's internal/agent/gemini.go (revision
 * 3bf298e7, MIT).
 *
 * The CLI speaks Google's own API, so its "provider" is how it signs in
 * (settings.json's security.auth.selectedType: oauth-personal,
 * gemini-api-key or vertex-ai) and a gateway is a base URL plus a key it
 * takes from ~/.gemini/.env. Magpie routes it by writing, as
 * geminiIn's setModel does for a model of magpie's:
 *
 *   ~/.gemini/.env          GOOGLE_GEMINI_BASE_URL=<gateway>
 *                           GEMINI_API_KEY=<key>
 *   ~/.gemini/settings.json security.auth.selectedType = "gemini-api-key"
 *                           model.name = <model>
 *
 * The base URL is the gateway's origin, not /v1 (the CLI appends Google's
 * own paths), and the model is the catalog ref as it is (the gateway takes
 * "provider/model"; the CLI does not prefix it).
 *
 * The .env is a dotenv file, and is edited as one: keys are matched with
 * Gemini CLI's own line grammar (whitespace, an optional "export"), a value
 * is replaced in place and appended after the last key otherwise, and every
 * other line — comments, the user's own variables — stays byte for byte.
 * Disconnect restores both files from their snapshots.
 *
 * Detection is Gemini CLI's own: its binary on PATH, and not a ~/.gemini
 * that something else made or that a Gemini CLI left behind (antigravity,
 * antigravity-cli, config, GEMINI.md say nothing, gemini_detect_test).
 */
import fs from 'node:fs'
import path from 'node:path'
import { editConfig } from '../../../local-hub/agents/formats.mjs'
import { readConfig, restoreFile, snapshotFile, writeConfigText } from '../helpers.mjs'

const fail = code => { throw Object.assign(new Error(code), { code }) }

const ENV_LINE = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/

export function geminiDir(ctx) {
  return path.join(ctx.home, '.gemini')
}

export function geminiPath(ctx) {
  return path.join(geminiDir(ctx), 'settings.json')
}

export function geminiEnvPath(ctx) {
  return path.join(geminiDir(ctx), '.env')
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
  if (typeof model !== 'string' || model.trim() === '' || /[\0\r\n]/.test(model)) fail('ADAPTER_MODEL_INVALID')
  return model
}

function statTaken(target) {
  let current = path.resolve(target)
  for (;;) {
    try { return !fs.statSync(current).isDirectory() } catch {}
    const parent = path.dirname(current)
    if (parent === current) return false
    current = parent
  }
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

function readDocument(file) {
  const current = readConfig(file, 'jsonc')
  if (current.exists && current.text.trim() === '') return { exists: true, text: '{}\n', value: {} }
  return current
}

function readEnv(file) {
  try { return { exists: true, text: fs.readFileSync(file, 'utf8') } } catch (error) {
    if (error.code === 'ENOENT') return { exists: false, text: '' }
    fail('ADAPTER_CONFIG_MALFORMED')
  }
}

function splitLines(text) {
  return text === '' ? [''] : text.split('\n')
}

function joinLike(lines, original) {
  let text = lines.join('\n')
  if (!text.endsWith('\n')) text += '\n'
  const breaks = (original.match(/\n/g) ?? []).length
  const crlf = (original.match(/\r\n/g) ?? []).length
  if (breaks > 0 && crlf === breaks) text = text.replaceAll('\r\n', '\n').replaceAll('\n', '\r\n')
  return text
}

/** envValue: a dotenv value quoted the way Gemini CLI's reader wants it. */
function envValue(value) {
  if (!/[ #"'$\r\n]/.test(value)) return value
  // Gemini CLI keeps backslashes literal inside single quotes
  if (!/['\r\n]/.test(value)) return `'${value}'`
  return `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`
}

/** setEnvLine: replace the line a reader takes, else add one after the last key. */
function envRead(raw) {
  if (raw === '' || (raw[0] !== '"' && raw[0] !== "'")) {
    const hash = raw.indexOf('#')
    return (hash >= 0 ? raw.slice(0, hash) : raw).trim()
  }
  const quote = raw[0]
  for (let index = 1; index < raw.length; index++) {
    if (quote === '"' && raw[index] === '\\') { index++; continue }
    if (raw[index] === quote) {
      const inner = raw.slice(1, index)
      if (quote === '"') { try { return JSON.parse(raw.slice(0, index + 1)) } catch { return inner } }
      return inner
    }
  }
  return raw.slice(1)
}

function setEnvLine(lines, name, value) {
  let lastKey = -1
  let same = -1
  for (let index = 0; index < lines.length; index++) {
    const match = ENV_LINE.exec(lines[index])
    if (!match) continue
    if (match[1] === name) same = index
    lastKey = index
  }
  const line = `${name}=${envValue(value)}`
  if (same >= 0) {
    if (envRead(ENV_LINE.exec(lines[same])[2]) === value) return lines
    const next = [...lines]
    next[same] = line
    return next
  }
  const next = [...lines]
  next.splice(lastKey + 1, 0, line)
  return next
}

function envText(current, base, key) {
  let lines = splitLines(current.text)
  lines = setEnvLine(lines, 'GOOGLE_GEMINI_BASE_URL', base)
  lines = setEnvLine(lines, 'GEMINI_API_KEY', key)
  return joinLike(lines, current.text)
}

function settingsText(current, model) {
  let text = current.exists ? current.text : '{}\n'
  text = editConfig(text, 'jsonc', ['security', 'auth', 'selectedType'], 'gemini-api-key')
  text = editConfig(text, 'jsonc', ['model', 'name'], model)
  return text
}

export const gemini = {
  id: 'gemini',
  name: 'Gemini CLI',
  format: 'jsonc',
  path: geminiPath,
  detect(ctx) {
    // ~/.gemini is also Antigravity's, and a Gemini CLI's leftovers are no
    // sign of it: only its binary says it is here (gemini.go's detect)
    if (statTaken(geminiDir(ctx))) return false
    return onPath(ctx, ['gemini'])
  },
  apply(ctx) {
    const { base, key } = gatewayOf(ctx)
    const model = modelOf(ctx)
    const file = geminiPath(ctx)
    const env = geminiEnvPath(ctx)
    const settings = readDocument(file)
    const current = readEnv(env)
    const touched = [snapshotFile(env), snapshotFile(file)]
    try {
      writeConfigText(env, envText(current, base, key))
      writeConfigText(file, settingsText(settings, model))
    } catch (error) {
      for (const snapshot of [...touched].reverse()) restoreFile(snapshot)
      throw error
    }
    return [
      { file: env, format: 'env', before: touched[0] },
      { file, format: 'jsonc', before: touched[1] },
    ]
  },
}

export default gemini
