/**
 * Mistral Vibe, ported from Magpie's internal/agent/vibe.go (revision
 * 3bf298e7, MIT).
 *
 * Vibe keeps config.toml in $VIBE_HOME (a leading ~ is the home), else
 * ~/.vibe. A provider is one [[providers]] entry (name, api_base,
 * api_style "openai", backend "generic", extra_headers), a model one
 * [[models]] entry (name, provider, alias, thinking_levels,
 * max_context_length), and the model in use is the top-level active_model,
 * an alias.
 *
 * Magpie writes its provider with the gateway key as an Authorization header
 * (Vibe reads keys from the environment or the keyring only, never from
 * config.toml) and its model as an alias "magpie/<catalog id>". This port
 * writes the selected model, keeps the user's other [[providers]]/[[models]]
 * entries and top-level keys untouched, and refuses a file the shared bounded
 * TOML editor cannot read: array tables are handled by a small shape-only
 * scanner that also tells ours (name/provider "magpie") from the user's. The
 * journal's whole-file snapshot restores the exact bytes on disconnect.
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

// scanToml validates the shape and records header/entry spans. It is
// deliberately conservative: anything it cannot place fails before a write.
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
  return rows.map(row => {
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
}

const isHeader = row => row.kind === 'table' || row.kind === 'arrayTable'

function nextHeaderStart(rows, header, length) {
  let best = length
  for (const row of rows) if (isHeader(row) && row.start > header.end && row.start < best) best = row.start
  return best
}

function blockEntries(rows, header, length) {
  const end = nextHeaderStart(rows, header, length)
  return rows.filter(row => row.kind === 'entry' && row.start > header.end && row.start < end)
}

function scalarOf(entry, text) {
  const value = text.slice(entry.valueStart, entry.valueEnd)
  if (/^"(?:[^"\\]|\\.)*"$/.test(value)) { try { return JSON.parse(value) } catch { return value } }
  if (/^'[^']*'$/.test(value)) return value.slice(1, -1)
  return value
}

function removeBlocks(text, match) {
  for (;;) {
    const rows = scanToml(text)
    const header = rows.find(row => isHeader(row) && match(row, rows, text))
    if (!header) return text
    text = text.slice(0, header.start) + text.slice(nextHeaderStart(rows, header, text.length))
  }
}

function appendBlock(text, block) {
  const trimmed = text.replace(/[ \t\r\n]+$/, '')
  if (trimmed === '') return block
  return `${trimmed}\n\n${block}`
}

function setTopLevelKey(text, key, value) {
  const rows = scanToml(text)
  const firstHeader = rows.find(isHeader)
  const limit = firstHeader ? firstHeader.start : text.length
  const entry = rows.find(row => row.kind === 'entry' && row.path.length === 1 && row.path[0] === key && row.start < limit)
  if (entry) return text.slice(0, entry.valueStart) + value + text.slice(entry.valueEnd)
  if (firstHeader) {
    const prefix = firstHeader.start > 0 && text[firstHeader.start - 1] !== '\n' ? '\n' : ''
    return text.slice(0, firstHeader.start) + `${prefix}${key} = ${value}\n` + text.slice(firstHeader.start)
  }
  return `${text}${text !== '' && !text.endsWith('\n') ? '\n' : ''}${key} = ${value}\n`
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
      const candidate = path.join(dir, name + extension)
      try { if (fs.statSync(candidate).isFile()) return candidate } catch {}
    }
  }
  return ''
}

function realPath(target) {
  try { return fs.realpathSync(target) } catch { return target }
}

function vibeNotAvibe(bin) {
  return [bin, realPath(bin)].some(candidate => String(candidate).replaceAll('\\', '/').toLowerCase().includes('avibe'))
}

export function vibeDir(ctx) {
  const override = String(ctx.env?.VIBE_HOME ?? '').trim()
  if (override !== '') {
    if (override === '~') return ctx.home
    if (override.startsWith('~/') || override.startsWith('~\\')) return path.join(ctx.home, override.slice(2))
    return path.isAbsolute(override) ? path.normalize(override) : path.resolve(ctx.home, override)
  }
  return path.join(ctx.home, '.vibe')
}

export function vibePath(ctx) {
  return path.join(vibeDir(ctx), 'config.toml')
}

function providerBlock(url, key) {
  return [
    '[[providers]]',
    `name = ${quote(PROVIDER)}`,
    `api_base = ${quote(url)}`,
    'api_style = "openai"',
    'backend = "generic"',
    `extra_headers = { Authorization = ${quote(`Bearer ${key}`)} }`,
    '',
  ].join('\n')
}

function modelBlock(model) {
  return [
    '[[models]]',
    `name = ${quote(model)}`,
    `provider = ${quote(PROVIDER)}`,
    `alias = ${quote(`${PROVIDER}/${model}`)}`,
    'thinking_levels = ["off"]',
    `max_context_length = ${WINDOW}`,
    '',
  ].join('\n')
}

function assertShape(text) {
  for (const row of scanToml(text)) {
    const top = row.path.length === 1 && (row.path[0] === 'providers' || row.path[0] === 'models')
    if (top && (row.kind === 'entry' || row.kind === 'table')) fail('ADAPTER_UNSUPPORTED')
  }
}

export const vibe = {
  id: 'vibe',
  name: 'Mistral Vibe',
  format: 'toml',
  path: vibePath,
  detect(ctx) {
    if (taken(vibeDir(ctx))) return false
    if (isFile(vibePath(ctx))) return true
    if (agentDir(vibeDir(ctx))) return true
    const bin = onPath(ctx, 'vibe')
    return bin !== '' && !vibeNotAvibe(bin)
  },
  apply(ctx) {
    const file = vibePath(ctx)
    const { base, key } = gatewayOf(ctx)
    const model = modelId(ctx)
    const url = `${base}/v1`
    const current = readToml(file)
    assertShape(current.text)
    const before = snapshotFile(file)
    let text = current.text
    text = removeBlocks(text, (row, rows, currentText) => row.kind === 'arrayTable' && equalPath(row.path, ['providers']) &&
      blockEntries(rows, row, currentText.length).some(entry => equalPath(entry.path, ['name']) && scalarOf(entry, currentText) === PROVIDER))
    text = removeBlocks(text, (row, rows, currentText) => row.kind === 'arrayTable' && equalPath(row.path, ['models']) &&
      blockEntries(rows, row, currentText.length).some(entry => equalPath(entry.path, ['provider']) && scalarOf(entry, currentText) === PROVIDER))
    text = setTopLevelKey(text, 'active_model', quote(`${PROVIDER}/${model}`))
    text = appendBlock(text, providerBlock(url, key))
    text = appendBlock(text, modelBlock(model))
    scanToml(text)
    writeConfigText(file, text)
    return [{ file, format: 'toml', before }]
  },
}

export default vibe
