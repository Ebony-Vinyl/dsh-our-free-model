/**
 * jcode, ported from Magpie's internal/agent/jcode.go (revision 3bf298e7, MIT).
 *
 * jcode reads config.toml in $JCODE_HOME, else ~/.jcode. Magpie adds the
 * provider profile [providers.magpie] (type openai-compatible, base_url the
 * gateway's /v1, api_key, requires_api_key) with its models as an inline
 * array under `models`, then starts jcode on it through [provider]
 * default_provider/default_model. jcode writes its own model lists as
 * [[providers.<name>.models]] array tables, which the shared bounded TOML
 * editor refuses, so this port carries a small shape-only TOML scanner: it
 * validates the file before any write, splices the profile keys in place,
 * drops magpie's old array tables and leaves every other byte alone. The
 * journal's whole-file snapshot puts the exact bytes back on disconnect.
 */
import fs from 'node:fs'
import path from 'node:path'
import { snapshotFile, writeConfigText } from '../helpers.mjs'

const fail = code => { throw Object.assign(new Error(code), { code }) }
const MAX_CONFIG = 2 * 1024 * 1024
const PROVIDER = 'magpie'
const WINDOW = 128000

const equalPath = (a, b) => a.length === b.length && a.every((key, index) => key === b[index])
const quote = value => JSON.stringify(String(value))

function skipString(text, index) {
  const quoteChar = text[index]
  if (text.startsWith(quoteChar.repeat(3), index)) {
    const delimiter = quoteChar.repeat(3)
    let i = index + 3
    while (i < text.length) {
      if (quoteChar === '"' && text[i] === '\\') { i += 2; continue }
      if (text.startsWith(delimiter, i)) return i + 3
      i++
    }
    fail('ADAPTER_CONFIG_MALFORMED')
  }
  let i = index + 1
  while (i < text.length) {
    const ch = text[i]
    if (ch === '\n' || ch === '\r') fail('ADAPTER_CONFIG_MALFORMED')
    if (quoteChar === '"' && ch === '\\') { i += 2; continue }
    if (ch === quoteChar) return i + 1
    i++
  }
  fail('ADAPTER_CONFIG_MALFORMED')
}

function splitTopLevel(text, separator) {
  const parts = []
  let depth = 0
  let start = 0
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (ch === '"' || ch === "'") { i = skipString(text, i) - 1; continue }
    else if ('[{'.includes(ch)) depth++
    else if (']}'.includes(ch)) depth--
    else if (ch === separator && depth === 0) { parts.push(text.slice(start, i)); start = i + 1 }
  }
  if (depth !== 0) fail('ADAPTER_CONFIG_MALFORMED')
  parts.push(text.slice(start))
  return parts
}

function keyPath(input) {
  const parts = splitTopLevel(input.trim(), '.')
  if (parts.length === 0) fail('ADAPTER_CONFIG_MALFORMED')
  return parts.map(part => {
    const value = part.trim()
    if (/^[A-Za-z0-9_-]+$/.test(value)) return value
    if (/^"(?:[^"\\]|\\.)*"$/.test(value)) { try { return JSON.parse(value) } catch { fail('ADAPTER_CONFIG_MALFORMED') } }
    if (/^'[^']*'$/.test(value)) return value.slice(1, -1)
    fail('ADAPTER_CONFIG_MALFORMED')
  })
}

function findTopLevel(text, target) {
  let depth = 0
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (ch === '"' || ch === "'") { i = skipString(text, i) - 1; continue }
    else if ('[{'.includes(ch)) depth++
    else if (']}'.includes(ch)) depth--
    else if (ch === target && depth === 0) return i
  }
  return -1
}

function validScalar(value) {
  const ch = value[0]
  if (ch === '"' || ch === "'" || ch === '[' || ch === '{') return true
  if (/^[+-]?(?:inf|nan)$/.test(value) || value === 'true' || value === 'false') return true
  if (/^\d{4}-\d{2}-\d{2}(?:[Tt ].*)?$/.test(value) || /^\d{2}:\d{2}/.test(value)) return true
  if (/^[+-]?(?:0|[1-9](?:_?\d)*)(?:\.\d(?:_?\d)*)?(?:[eE][+-]?\d+)?$/.test(value)) return true
  return /^[+-]?0[xob][0-9A-Fa-f_]+$/.test(value)
}

function withoutComment(text) {
  const hash = findTopLevel(text, '#')
  return (hash < 0 ? text : text.slice(0, hash)).trim()
}

// scanToml is a shape check, not a full parser: it knows comments, strings,
// arrays and inline tables well enough to refuse a broken file, and records
// the spans this adapter edits.
function scanToml(text) {
  const length = text.length
  const rows = []
  let start = text.charCodeAt(0) === 0xfeff ? 1 : 0
  let i = start
  let depth = 0
  const push = end => {
    const chunk = text.slice(start, end)
    const trimmed = chunk.trim()
    if (trimmed === '') return
    const lead = chunk.length - chunk.trimStart().length
    rows.push({ start: start + lead, end: start + lead + trimmed.length, lineEnd: end < length && text[end] === '\n' ? end + 1 : end, text: trimmed })
  }
  while (i < length) {
    const ch = text[i]
    if (ch === '#') {
      const commentOnly = text.slice(start, i).trim() === ''
      while (i < length && text[i] !== '\n') i++
      if (commentOnly) start = i
      continue
    }
    if (ch === '"' || ch === "'") { i = skipString(text, i); continue }
    if (ch === '[' || ch === '{') { depth++; i++; continue }
    if (ch === ']' || ch === '}') { depth--; if (depth < 0) fail('ADAPTER_CONFIG_MALFORMED'); i++; continue }
    if (ch === '\n') { if (depth === 0) { push(i); start = i + 1 } i++; continue }
    i++
  }
  if (depth !== 0) fail('ADAPTER_CONFIG_MALFORMED')
  push(length)

  const seenTables = new Set()
  const statements = rows.map(row => {
    const body = withoutComment(row.text)
    if (body.startsWith('[[')) {
      if (!body.endsWith(']]')) fail('ADAPTER_CONFIG_MALFORMED')
      return { ...row, kind: 'arrayTable', path: keyPath(body.slice(2, -2)) }
    }
    if (body.startsWith('[')) {
      if (!body.endsWith(']')) fail('ADAPTER_CONFIG_MALFORMED')
      const parsed = keyPath(body.slice(1, -1))
      const id = JSON.stringify(parsed)
      if (seenTables.has(id)) fail('ADAPTER_CONFIG_MALFORMED')
      seenTables.add(id)
      return { ...row, kind: 'table', path: parsed }
    }
    const equals = findTopLevel(body, '=')
    if (equals < 0) fail('ADAPTER_CONFIG_MALFORMED')
    const key = body.slice(0, equals).trim()
    if (key === '') fail('ADAPTER_CONFIG_MALFORMED')
    let rawValue = body.slice(equals + 1)
    const hash = findTopLevel(rawValue, '#')
    if (hash >= 0) rawValue = rawValue.slice(0, hash)
    const value = rawValue.trim()
    if (value === '' || !validScalar(value)) fail('ADAPTER_CONFIG_MALFORMED')
    const lead = rawValue.length - rawValue.trimStart().length
    return {
      ...row,
      kind: 'entry',
      path: keyPath(key),
      valueStart: row.start + equals + 1 + lead,
      valueEnd: row.start + equals + 1 + lead + value.length,
    }
  })
  return statements
}

const isHeader = row => row.kind === 'table' || row.kind === 'arrayTable'

function nextHeaderStart(rows, header, length) {
  let best = length
  for (const row of rows) if (isHeader(row) && row.start > header.end && row.start < best) best = row.start
  return best
}

function renderPath(parts) {
  return parts.map(part => /^[A-Za-z0-9_-]+$/.test(part) ? part : quote(part)).join('.')
}

function removeBlocks(text, match) {
  for (;;) {
    const rows = scanToml(text)
    const header = rows.find(row => isHeader(row) && match(row))
    if (!header) return text
    text = text.slice(0, header.start) + text.slice(nextHeaderStart(rows, header, text.length))
  }
}

function appendBlock(text, block) {
  if (text === '') return block
  return `${text}${text.endsWith('\n') ? '\n' : '\n\n'}${block}`
}

function setTableKey(text, tablePath, key, value) {
  const rows = scanToml(text)
  const header = rows.find(row => row.kind === 'table' && equalPath(row.path, tablePath))
  if (!header) return appendBlock(text, `[${renderPath(tablePath)}]\n${key} = ${value}\n`)
  const end = nextHeaderStart(rows, header, text.length)
  const entry = rows.find(row => row.kind === 'entry' && row.start > header.end && row.start < end && equalPath(row.path, [key]))
  if (entry) return text.slice(0, entry.valueStart) + value + text.slice(entry.valueEnd)
  const last = rows.filter(row => row.kind === 'entry' && row.start > header.end && row.start < end).at(-1)
  const at = last ? last.lineEnd : header.lineEnd
  const newline = at === text.length && text[at - 1] !== '\n' ? '\n' : ''
  return text.slice(0, at) + `${newline}${key} = ${value}\n` + text.slice(at)
}

function readToml(file) {
  let text
  try { text = fs.readFileSync(file, 'utf8') } catch (error) {
    if (error.code === 'ENOENT') return { exists: false, text: '' }
    throw error
  }
  if (text.length > MAX_CONFIG) fail('ADAPTER_CONFIG_TOO_LARGE')
  scanToml(text)
  return { exists: true, text }
}

function gatewayOf(ctx) {
  const baseUrl = ctx.gateway?.baseUrl
  const key = ctx.gateway?.key
  if (typeof baseUrl !== 'string' || baseUrl === '' || /[\0\r\n]/.test(baseUrl)) fail('ADAPTER_GATEWAY_UNAVAILABLE')
  if (typeof key !== 'string' || key === '' || /[\0\r\n]/.test(key)) fail('ADAPTER_GATEWAY_UNAVAILABLE')
  return { base: baseUrl.replace(/\/+$/, ''), key }
}

function modelId(ctx) {
  const model = ctx.model
  if (typeof model !== 'string' || model.trim() === '' || /[\0\r\n]/.test(model)) fail('ADAPTER_MODEL_INVALID')
  return model
}

function isFile(target) {
  try { return fs.statSync(target).isFile() } catch { return false }
}

const LEFTOVER = new Set(['logs', 'log', 'debug', 'diagnostics', 'cache'])

function agentDir(dir) {
  let entries
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false
    try { return fs.statSync(dir).isDirectory() } catch { return false }
  }
  if (entries.length === 0) return true
  return entries.some(entry => entry.name !== 'skills' && entry.name !== '.DS_Store' && !(entry.isDirectory() && LEFTOVER.has(entry.name.toLowerCase())))
}

// taken: something that isn't a folder is where the agent's folder, or one
// it is in, would be: nothing can be written under it (Go's Taken).
function taken(target) {
  let current = path.resolve(target)
  for (;;) {
    try { return !fs.statSync(current).isDirectory() } catch {}
    const parent = path.dirname(current)
    if (parent === current) return false
    current = parent
  }
}

function onPath(ctx, name) {
  const dirs = String(ctx.env?.PATH ?? '').split(path.delimiter).filter(Boolean)
  const extensions = ctx.platform === 'win32'
    ? String(ctx.env?.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
    : ['']
  for (const dir of dirs) {
    for (const extension of extensions) {
      try { if (fs.statSync(path.join(dir, name + extension)).isFile()) return true } catch {}
    }
  }
  return false
}

export function jcodeDir(ctx) {
  const override = String(ctx.env?.JCODE_HOME ?? '').trim()
  if (override !== '') return path.isAbsolute(override) ? path.normalize(override) : path.resolve(ctx.home, override)
  return path.join(ctx.home, '.jcode')
}

export function jcodePath(ctx) {
  return path.join(jcodeDir(ctx), 'config.toml')
}

function modelsValue(model) {
  return `[\n  { id = ${quote(model)}, context_window = ${WINDOW}, input = ["text"] },\n]`
}

function assertShape(text) {
  for (const row of scanToml(text)) {
    if (row.kind === 'entry' && (equalPath(row.path, ['provider']) || equalPath(row.path, ['providers']))) fail('ADAPTER_UNSUPPORTED')
    if (row.kind === 'table' && equalPath(row.path, ['providers'])) fail('ADAPTER_UNSUPPORTED')
  }
}

export const jcode = {
  id: 'jcode',
  name: 'jcode',
  format: 'toml',
  path: jcodePath,
  detect(ctx) {
    if (taken(jcodeDir(ctx))) return false
    const file = jcodePath(ctx)
    if (isFile(file)) return true
    if (agentDir(path.dirname(file))) return true
    return onPath(ctx, 'jcode')
  },
  apply(ctx) {
    const file = jcodePath(ctx)
    const { base, key } = gatewayOf(ctx)
    const model = modelId(ctx)
    const url = `${base}/v1`
    const current = readToml(file)
    assertShape(current.text)
    const before = snapshotFile(file)
    let text = removeBlocks(current.text, row =>
      (row.kind === 'arrayTable' || row.kind === 'table') &&
      row.path.length >= 3 && equalPath(row.path.slice(0, 3), ['providers', PROVIDER, 'models']))
    text = setTableKey(text, ['provider'], 'default_provider', quote(PROVIDER))
    text = setTableKey(text, ['provider'], 'default_model', quote(model))
    text = setTableKey(text, ['providers', PROVIDER], 'type', quote('openai-compatible'))
    text = setTableKey(text, ['providers', PROVIDER], 'base_url', quote(url))
    text = setTableKey(text, ['providers', PROVIDER], 'api_key', quote(key))
    text = setTableKey(text, ['providers', PROVIDER], 'requires_api_key', 'true')
    text = setTableKey(text, ['providers', PROVIDER], 'default_model', quote(model))
    text = setTableKey(text, ['providers', PROVIDER], 'models', modelsValue(model))
    scanToml(text)
    writeConfigText(file, text)
    return [{ file, format: 'toml', before }]
  },
}

export default jcode
