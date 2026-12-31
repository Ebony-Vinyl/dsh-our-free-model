/**
 * Reasonix Studio 2.x and its CLI, ported from Magpie's internal/agent/
 * reasonix.go (revision 3bf298e7, MIT).
 *
 * Studio and the native CLI share config.toml and .env under REASONIX_HOME,
 * ~/.reasonix, or %APPDATA%/reasonix on Windows. Magpie owns one
 * `[[providers]]` entry named magpie: the gateway's /v1 as an openai kind, the
 * key found through MAGPIE_REASONIX_API_KEY in .env, the model as its default,
 * and the selected model at the top-level default_model as `magpie/<model>`.
 * When the file has a desktop provider_access list, magpie joins it so Studio
 * shows the provider.
 *
 * Ownership is checked before anything is written, as the Go adapter does: a
 * provider named magpie that is not magpie's own, another provider naming
 * MAGPIE_REASONIX_API_KEY, a repeated assignment of that key in .env, or a key
 * there that magpie did not write all refuse the connect (ADAPTER_CONFIG_CONFLICT)
 * rather than taking over the user's entry. Every other provider, every other
 * key and every comment stay byte for byte; only the magpie block, the
 * default_model line, the provider_access array and the .env line are edited.
 *
 * Magpie writes model_overrides per model from its catalog (vision, window,
 * output, supported efforts, a reasoning protocol) and carries the chosen
 * effort there. This runtime has no catalog, so the entry is written without
 * overrides and without an effort: Reasonix keeps its own defaults for the
 * model instead of being told it has no thinking levels.
 */
import fs from 'node:fs'
import path from 'node:path'
import { snapshotFile, writeConfigText } from '../helpers.mjs'

const fail = code => { throw Object.assign(new Error(code), { code }) }

const PROVIDER = 'magpie'
const KEY = 'MAGPIE_REASONIX_API_KEY'
const MAX_CONFIG = 2 * 1024 * 1024

export function reasonixHome(ctx) {
  const custom = ctx.env?.REASONIX_HOME
  if (typeof custom === 'string' && custom.trim() !== '') return path.resolve(custom)
  if (ctx.platform === 'win32') {
    const appData = ctx.env?.APPDATA
    if (typeof appData === 'string' && appData.trim() !== '') return path.join(path.resolve(appData), 'reasonix')
  }
  return path.join(ctx.home, '.reasonix')
}

/* ------------------------------------------------------------------ *
 * A bounded TOML reader: top-level keys, [tables], [[array tables]], and
 * single-line values (strings, numbers, booleans, inline arrays/tables).
 * Multi-line values, dotted table headers and anything else is refused.
 * ------------------------------------------------------------------ */

function stripComment(text) {
  let quote = null
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (quote) {
      if (quote === '"' && ch === '\\') { i++; continue }
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") { quote = ch; continue }
    if (ch === '#') return text.slice(0, i)
  }
  return text
}

function splitTop(text, separator) {
  const parts = []
  let quote = null
  let depth = 0
  let start = 0
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (quote) {
      if (quote === '"' && ch === '\\') { i++; continue }
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") { quote = ch; continue }
    if (ch === '[' || ch === '{') depth++
    else if (ch === ']' || ch === '}') depth--
    else if (ch === separator && depth === 0) { parts.push(text.slice(start, i)); start = i + 1 }
  }
  if (quote !== null || depth !== 0) fail('ADAPTER_CONFIG_UNSUPPORTED')
  parts.push(text.slice(start))
  return parts
}

function tomlValue(text) {
  const value = text.trim()
  if (value.startsWith("'")) {
    if (!/^'[^'\r\n]*'$/.test(value)) fail('ADAPTER_CONFIG_UNSUPPORTED')
    return value.slice(1, -1)
  }
  if (value.startsWith('"')) {
    try { return JSON.parse(value) } catch { fail('ADAPTER_CONFIG_UNSUPPORTED') }
  }
  if (value === 'true' || value === 'false') return value === 'true'
  if (/^[+-]?\d+(?:\.\d+)?$/.test(value)) return Number(value)
  if (value.startsWith('[') && value.endsWith(']')) {
    return splitTop(value.slice(1, -1), ',').map(item => item.trim()).filter(Boolean).map(tomlValue)
  }
  fail('ADAPTER_CONFIG_UNSUPPORTED')
}

function tomlString(value) {
  const text = String(value)
  if (!/['\\\0-\x1f\x7f]/.test(text)) return `'${text}'`
  return JSON.stringify(text)
}

export function parseToml(text) {
  if (text.length > MAX_CONFIG) fail('ADAPTER_CONFIG_TOO_LARGE')
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const trailing = text === '' || text.endsWith('\n')
  const lines = text === '' ? [] : text.replaceAll('\r\n', '\n').split('\n')
  if (lines.at(-1) === '') lines.pop()
  const root = { kind: 'root', name: '', start: -1, end: lines.length, entries: [] }
  const tables = []
  let current = root
  const seen = new Set()
  for (let i = 0; i < lines.length; i++) {
    const trimmed = stripComment(lines[i]).trim()
    if (trimmed === '') continue
    if (trimmed.startsWith('[[')) {
      if (!trimmed.endsWith(']]')) fail('ADAPTER_CONFIG_MALFORMED')
      const name = trimmed.slice(2, -2).trim()
      if (!/^[A-Za-z0-9_./'"-]+$/.test(name)) fail('ADAPTER_CONFIG_UNSUPPORTED')
      current = { kind: 'array', name, start: i, end: lines.length, entries: [] }
      tables.push(current)
      continue
    }
    if (trimmed.startsWith('[')) {
      if (!trimmed.endsWith(']')) fail('ADAPTER_CONFIG_MALFORMED')
      const name = trimmed.slice(1, -1).trim()
      if (!/^[A-Za-z0-9_./'"-]+$/.test(name)) fail('ADAPTER_CONFIG_UNSUPPORTED')
      if (seen.has(name)) fail('ADAPTER_CONFIG_MALFORMED')
      seen.add(name)
      current = { kind: 'table', name, start: i, end: lines.length, entries: [] }
      tables.push(current)
      continue
    }
    const eq = stripComment(lines[i]).indexOf('=')
    if (eq < 0) fail('ADAPTER_CONFIG_MALFORMED')
    const key = stripComment(lines[i]).slice(0, eq).trim()
    if (!/^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*$/.test(key)) fail('ADAPTER_CONFIG_UNSUPPORTED')
    const raw = stripComment(lines[i]).slice(eq + 1).trim()
    if (raw === '') fail('ADAPTER_CONFIG_MALFORMED')
    if (/^['"]{3}/.test(raw) || (raw.startsWith('[') && !raw.endsWith(']'))
      || (raw.startsWith('{') && !raw.endsWith('}'))) fail('ADAPTER_CONFIG_UNSUPPORTED')
    current.entries.push({ key, line: i, raw })
  }
  for (let i = 0; i < tables.length; i++) tables[i].end = tables[i + 1]?.start ?? lines.length
  return { eol, trailing, lines, root, tables }
}

function entryOf(block, key) {
  return block.entries.find(entry => entry.key === key) ?? null
}

function scalarEntry(block, key) {
  const entry = entryOf(block, key)
  return entry ? tomlValue(entry.raw) : null
}

function providerBlocks(doc) {
  return doc.tables.filter(table => table.kind === 'array' && table.name === 'providers')
}

function providerBlock({ model, v1 }) {
  return [
    '[[providers]]',
    `name = ${tomlString(PROVIDER)}`,
    `kind = ${tomlString('openai')}`,
    `base_url = ${tomlString(v1)}`,
    `api_key_env = ${tomlString(KEY)}`,
    `models = [${tomlString(model)}]`,
    `default = ${tomlString(model)}`,
    `reasoning_protocol = ${tomlString('openai')}`,
    'no_proxy = true',
  ]
}

function checkOwnership(doc, env) {
  if (entryOf(doc.root, 'providers')) fail('ADAPTER_CONFIG_UNSUPPORTED')
  const names = new Set()
  for (const block of providerBlocks(doc)) {
    const name = scalarEntry(block, 'name') ?? ''
    if (typeof name !== 'string') fail('ADAPTER_CONFIG_MALFORMED')
    if (names.has(name)) fail('ADAPTER_CONFIG_MALFORMED')
    names.add(name)
    const keyEnv = scalarEntry(block, 'api_key_env')
    if (name === PROVIDER && keyEnv !== KEY) fail('ADAPTER_CONFIG_CONFLICT')
    if (name !== PROVIDER && keyEnv === KEY) fail('ADAPTER_CONFIG_CONFLICT')
  }
  if (env === null) return
  const pattern = new RegExp(`^\\s*(?:export\\s+)?${KEY}\\s*=`)
  const hits = env.split(/\r?\n/).filter(line => pattern.test(line))
  if (hits.length > 1) fail('ADAPTER_CONFIG_CONFLICT')
  if (hits.length === 1) fail('ADAPTER_CONFIG_CONFLICT')
}

function setDefaultModel(doc, ref) {
  const entry = entryOf(doc.root, 'default_model')
  const line = `default_model = ${tomlString(ref)}`
  if (entry) {
    doc.lines[entry.line] = line
    return
  }
  let at = 0
  while (at < doc.lines.length) {
    const trimmed = doc.lines[at].trim()
    if (trimmed !== '' && !trimmed.startsWith('#')) break
    at++
  }
  doc.lines.splice(at, 0, line)
}

function addProviderAccess(doc) {
  const table = doc.tables.find(entry => entry.kind === 'table' && entry.name === 'desktop')
  if (!table) return
  const entry = entryOf(table, 'provider_access')
  if (!entry) return
  const access = tomlValue(entry.raw)
  if (!Array.isArray(access)) fail('ADAPTER_CONFIG_MALFORMED')
  if (access.includes(PROVIDER)) return
  const next = [...access.map(tomlString), tomlString(PROVIDER)].join(', ')
  doc.lines[entry.line] = `provider_access = [${next}]`
}

function writeProvider(doc, block) {
  const blocks = providerBlocks(doc).filter(table => scalarEntry(table, 'name') === PROVIDER)
  if (blocks.length === 0) {
    while (doc.lines.length > 0 && doc.lines.at(-1).trim() === '') doc.lines.pop()
    if (doc.lines.length > 0) doc.lines.push('')
    doc.lines.push(...block)
    doc.lines.push('')
    doc.trailing = true
    return
  }
  const target = blocks[0]
  doc.lines.splice(target.start, target.end - target.start, ...block)
}

function refresh(doc) {
  const next = parseToml(doc.lines.join('\n'))
  next.eol = doc.eol
  next.trailing = doc.trailing
  return next
}

function readEnv(file) {
  try { return fs.readFileSync(file, 'utf8') } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

function setEnvKey(text, key, value) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const lines = text === '' ? [] : text.replaceAll('\r\n', '\n').split('\n')
  if (lines.at(-1) === '') lines.pop()
  const encoded = /[ #"'$\r\n]/.test(value)
    ? (/['\r\n]/.test(value) ? `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"` : `'${value}'`)
    : value
  const pattern = new RegExp(`^\\s*(?:export\\s+)?${key}\\s*=`)
  let replaced = false
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!pattern.test(lines[i])) continue
    if (!replaced) { lines[i] = `${key}=${encoded}`; replaced = true } else lines.splice(i, 1)
  }
  if (!replaced) lines.push(`${key}=${encoded}`)
  return `${lines.join(eol)}${eol}`
}

export const reasonix = {
  id: 'reasonix',
  name: 'Reasonix Studio',
  format: 'toml',
  path(ctx) {
    return path.join(reasonixHome(ctx), 'config.toml')
  },
  detect(ctx) {
    const home = reasonixHome(ctx)
    for (const file of [path.join(home, 'config.toml'), path.join(home, '.env')]) {
      try { if (fs.statSync(file).isFile()) return true } catch {}
    }
    try { if (fs.readdirSync(home).length > 0) return true } catch {}
    const dirs = String(ctx.env?.PATH ?? '').split(path.delimiter).filter(Boolean)
    const extensions = ctx.platform === 'win32'
      ? String(ctx.env?.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
      : ['']
    for (const dir of dirs) {
      for (const name of ['reasonix', 'reasonix-studio']) {
        for (const extension of extensions) {
          try { if (fs.statSync(path.join(dir, name + extension)).isFile()) return true } catch {}
        }
      }
    }
    return false
  },
  apply(ctx) {
    const baseUrl = ctx.gateway?.baseUrl
    const key = ctx.gateway?.key
    if (typeof baseUrl !== 'string' || baseUrl === '' || /[\0\r\n]/.test(baseUrl)) fail('ADAPTER_GATEWAY_UNAVAILABLE')
    if (typeof key !== 'string' || key === '' || /[\0\r\n]/.test(key)) fail('ADAPTER_GATEWAY_UNAVAILABLE')
    const model = ctx.model
    if (typeof model !== 'string' || model.trim() === '' || /[\0\r\n]/.test(model)) fail('ADAPTER_MODEL_INVALID')
    const home = reasonixHome(ctx)
    const configFile = path.join(home, 'config.toml')
    const envFile = path.join(home, '.env')
    let text
    try { text = fs.readFileSync(configFile, 'utf8') } catch (error) {
      if (error.code !== 'ENOENT') throw error
      text = ''
    }
    let doc = parseToml(text)
    const envText = readEnv(envFile)
    checkOwnership(doc, envText)
    const v1 = `${baseUrl.replace(/\/+$/, '')}/v1`
    addProviderAccess(doc)
    doc = refresh(doc)
    setDefaultModel(doc, `${PROVIDER}/${model}`)
    doc = refresh(doc)
    writeProvider(doc, providerBlock({ model, v1 }))
    const nextEnv = setEnvKey(envText ?? '', KEY, key)
    const entries = []
    const beforeConfig = snapshotFile(configFile)
    writeConfigText(configFile, doc.lines.length === 0 ? '' : `${doc.lines.join(doc.eol)}${doc.eol}`)
    entries.push({ file: configFile, format: 'toml', before: beforeConfig })
    if (nextEnv !== (envText ?? '')) {
      const beforeEnv = snapshotFile(envFile)
      writeConfigText(envFile, nextEnv)
      entries.push({ file: envFile, format: 'env', before: beforeEnv })
    }
    return entries
  },
}

export default reasonix
