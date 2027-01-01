/**
 * Raycast AI, ported from Magpie's internal/agent/raycast.go (revision
 * 3bf298e7, MIT).
 *
 * Raycast takes models of one's own as Custom Providers, from
 * ~/.config/raycast/ai/providers.yaml — ~/.config in the user's folder on
 * every system, whatever XDG_CONFIG_HOME says. Magpie adds one entry of
 * `providers`, id "magpie": the gateway's /v1, the gateway key under
 * `api_keys.magpie`, and the models picked for it with every ability said
 * (Raycast assumes tools and vision off and temperature on when one is not).
 * Raycast watches the file, and its own model picker lists the entries.
 *
 * The edit is bounded, not a serializer: only the lines of the keys magpie
 * writes in its entry are spliced, and every other byte — the user's own
 * providers, the top-level tools block, comments, and a key magpie doesn't
 * write in its entry or on a model (include_user_email,
 * additional_parameters, a model's description) — stays as it is. The models
 * already in magpie's entry stay too, each merged by id: this runtime has no
 * catalog to replace the list with, and Go drops only a model gone from the
 * catalog.
 *
 * Anchors, aliases, tags, block scalars, flow collections, tab indentation,
 * repeated keys and multiple documents are refused before anything is
 * written (ADAPTER_CONFIG_UNSUPPORTED); a `providers` that isn't a list is
 * the user's to fix (ADAPTER_CONFIG_SCHEMA). A malformed file is refused
 * untouched. The journal snapshot restores the file, and deletes one the
 * connect made.
 */
import fs from 'node:fs'
import path from 'node:path'
import { snapshotFile, writeConfigText } from '../helpers.mjs'

const fail = code => { throw Object.assign(new Error(code), { code }) }

const PROVIDER = 'magpie'
const MAX_CONFIG = 2 * 1024 * 1024

const isBlank = line => /^\s*$/.test(line)
const isComment = line => /^\s*#/.test(line)
const isGap = line => isBlank(line) || isComment(line)
const pad = indent => ' '.repeat(indent)

function indentOf(line) {
  const lead = /^[ \t]*/.exec(line)[0]
  if (lead.includes('\t')) fail('ADAPTER_CONFIG_UNSUPPORTED')
  return lead.length
}

function splitComment(text) {
  let quote = null
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (quote) {
      if (quote === '"' && ch === '\\') { i++; continue }
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") { quote = ch; continue }
    if (ch === '#' && (i === 0 || /\s/.test(text[i - 1]))) {
      return { value: text.slice(0, i), comment: text.slice(i).trimEnd() }
    }
  }
  return { value: text, comment: '' }
}

function findColon(line, from) {
  let quote = null
  for (let i = from; i < line.length; i++) {
    const ch = line[i]
    if (quote) {
      if (quote === '"' && ch === '\\') { i++; continue }
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") { quote = ch; continue }
    if (ch === ':' && (i + 1 === line.length || /\s/.test(line[i + 1]))) return i
  }
  return -1
}

function splitKey(line, indent) {
  let i = indent
  if (line[i] === '"' || line[i] === "'") {
    const quote = line[i]
    let raw = ''
    i++
    while (i < line.length) {
      const ch = line[i]
      if (quote === '"' && ch === '\\') { raw += ch + (line[i + 1] ?? ''); i += 2; continue }
      if (ch === quote) {
        if (quote === "'" && line[i + 1] === "'") { raw += "'"; i += 2; continue }
        i++
        break
      }
      raw += ch
      i++
    }
    if (line[i] !== ':') fail('ADAPTER_CONFIG_MALFORMED')
    const key = quote === '"' ? JSON.parse(`"${raw}"`) : raw
    return { key, keyText: line.slice(indent, i).trimEnd(), colon: i }
  }
  const colon = findColon(line, i)
  if (colon < 0) fail('ADAPTER_CONFIG_MALFORMED')
  const key = line.slice(i, colon).trim()
  if (key === '' || /^[&*![\]{},]/.test(key)) fail('ADAPTER_CONFIG_UNSUPPORTED')
  return { key, keyText: key, colon }
}

// opaque is a value this editor leaves as it found it: a scalar, an anchor
// or alias, an empty flow collection. A block scalar or a flow collection
// spanning lines is refused, as the line editor can't keep it whole.
function opaque(trimmed) {
  if (trimmed === '') return true
  if (trimmed.startsWith('|') || trimmed.startsWith('>')) fail('ADAPTER_CONFIG_UNSUPPORTED')
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    if (/^\{\s*\}$|^\[\s*\]$/.test(trimmed)) return true
    fail('ADAPTER_CONFIG_UNSUPPORTED')
  }
  return true
}

function parseEntry(lines, index, end, indent) {
  const raw = lines[index]
  const { key, keyText, colon } = splitKey(raw, indent)
  const valueStart = colon + 1
  const { value, comment } = splitComment(raw.slice(valueStart))
  const trimmed = value.trim()
  const valueEnd = valueStart + value.length
  let node = null
  let lineTo = index + 1
  // `key: &name` (or `!tag`) with a block under it is an anchored mapping:
  // the lines under it are the value, the anchor is kept as it was
  const nested = trimmed === '' || /^[&!]\S*$/.test(trimmed)
  if (nested) {
    let next = index + 1
    while (next < end && isGap(lines[next])) next++
    if (next < end) {
      const nextIndent = indentOf(lines[next])
      if (nextIndent > indent) {
        node = parseNode(lines, next, end, nextIndent)
        lineTo = node.end
      } else if (nextIndent === indent && /^-(\s|$)/.test(lines[next].slice(indent))) {
        node = parseSeq(lines, next, end, indent)
        lineTo = node.end
      }
    }
  } else {
    opaque(trimmed)
    node = { kind: 'scalar', value: trimmed, start: index, end: index + 1, indent }
  }
  return { key, keyText, start: index, lineTo, node, comment, valueStart, valueEnd }
}

// parseMap reads a mapping whose first line may be the "- " line of a
// sequence item (dash), where the keys start one space past the dash.
function parseMap(lines, index, end, indent, dash = false) {
  const node = { kind: 'map', indent, start: index, end: index, entries: [], keys: new Set() }
  let i = index
  while (i < end) {
    const raw = lines[i]
    if (isGap(raw)) { i++; continue }
    if (!(dash && i === index)) {
      const lineIndent = indentOf(raw)
      if (lineIndent < indent) break
      if (lineIndent > indent) fail('ADAPTER_CONFIG_UNSUPPORTED')
    }
    const entry = parseEntry(lines, i, end, indent)
    if (node.keys.has(entry.key)) fail('ADAPTER_CONFIG_UNSUPPORTED')
    node.keys.add(entry.key)
    node.entries.push(entry)
    node.end = entry.lineTo
    i = entry.lineTo
  }
  return node
}

function parseSeq(lines, index, end, indent) {
  const node = { kind: 'seq', indent, start: index, end: index, items: [] }
  let i = index
  while (i < end) {
    const raw = lines[i]
    if (isGap(raw)) { i++; continue }
    const lineIndent = indentOf(raw)
    if (lineIndent !== indent || !/^-(\s|$)/.test(raw.slice(indent))) {
      if (lineIndent > indent) fail('ADAPTER_CONFIG_UNSUPPORTED')
      break
    }
    const afterDash = raw.slice(indent + 1)
    const space = /^[ \t]*/.exec(afterDash)[0]
    if (space.includes('\t')) fail('ADAPTER_CONFIG_UNSUPPORTED')
    const rest = afterDash.slice(space.length)
    let item
    if (rest === '' || rest.startsWith('#')) {
      let next = i + 1
      while (next < end && isGap(lines[next])) next++
      const child = next < end && indentOf(lines[next]) > indent
        ? parseNode(lines, next, end, indentOf(lines[next]))
        : null
      item = { kind: 'item', start: i, end: child ? child.end : i + 1, node: child }
    } else if (findColon(rest, 0) >= 0) {
      const childIndent = indent + 1 + space.length
      const child = parseMap(lines, i, end, childIndent, true)
      item = { kind: 'item', start: i, end: child.end, node: child }
    } else {
      opaque(rest)
      item = { kind: 'item', start: i, end: i + 1, node: { kind: 'scalar', value: rest, start: i, end: i + 1, indent } }
    }
    node.items.push(item)
    node.end = item.end
    i = item.end
  }
  return node
}

function parseNode(lines, index, end, indent) {
  if (/^-(\s|$)/.test(lines[index].slice(indentOf(lines[index])))) return parseSeq(lines, index, end, indent)
  return parseMap(lines, index, end, indent)
}

function parseDocument(lines) {
  const end = lines.length
  let i = 0
  while (i < end && isGap(lines[i])) i++
  if (i >= end) return null
  if (/^---\s*$/.test(lines[i])) {
    i++
    while (i < end && isGap(lines[i])) i++
    if (i >= end) return null
  }
  if (/^\[\s*\]\s*$/.test(lines[i])) return { kind: 'seq', indent: 0, start: i, end: i + 1, items: [] }
  const node = parseNode(lines, i, end, indentOf(lines[i]))
  let rest = node.end
  while (rest < end) {
    if (!isGap(lines[rest]) || /^---\s*$/.test(lines[rest])) fail('ADAPTER_CONFIG_UNSUPPORTED')
    rest++
  }
  return node
}

function loadYaml(file) {
  let text
  try { text = fs.readFileSync(file, 'utf8') } catch (error) {
    if (error.code === 'ENOENT') return { file, exists: false, text: '', eol: '\n', trailing: true, lines: [] }
    throw error
  }
  if (text.length > MAX_CONFIG) fail('ADAPTER_CONFIG_TOO_LARGE')
  // a byte order mark is not part of the lines, and goes back on the way out
  const bom = text.charCodeAt(0) === 0xfeff
  if (bom) text = text.slice(1)
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const trailing = text === '' || text.endsWith('\n')
  const lines = text === '' ? [] : text.replaceAll('\r\n', '\n').split('\n')
  if (lines.at(-1) === '') lines.pop()
  return { file, exists: true, text, eol, trailing, lines, bom }
}

function renderYaml(doc) {
  if (doc.lines.length === 0) return ''
  return doc.lines.join(doc.eol) + (doc.trailing ? doc.eol : '')
}

export function yamlScalar(value) {
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  const text = String(value)
  const safe = /^[A-Za-z0-9_][A-Za-z0-9_./:@+-]*$/.test(text) &&
    !/^(true|false|null|yes|no|on|off|~)$/i.test(text) &&
    !text.includes(': ') && !/ #/.test(text)
  return safe ? text : JSON.stringify(text)
}

function renderValue(value, indent) {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const lines = []
    for (const [key, item] of Object.entries(value)) {
      if (item !== null && typeof item === 'object' && !Array.isArray(item)) {
        lines.push(`${pad(indent)}${yamlScalar(key)}:`)
        lines.push(...renderValue(item, indent + 2))
      } else if (Array.isArray(item)) {
        lines.push(`${pad(indent)}${yamlScalar(key)}:`)
        lines.push(...renderList(item, indent + 2))
      } else {
        lines.push(`${pad(indent)}${yamlScalar(key)}: ${yamlScalar(item)}`)
      }
    }
    return lines
  }
  return [`${pad(indent)}${yamlScalar(value)}`]
}

function renderList(items, indent) {
  const lines = []
  for (const item of items) {
    if (item !== null && typeof item === 'object' && !Array.isArray(item)) {
      lines.push(...renderItem(item, indent))
    } else {
      lines.push(`${pad(indent)}- ${yamlScalar(item)}`)
    }
  }
  return lines
}

function renderEntry(key, value, indent) {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    return [`${pad(indent)}${yamlScalar(key)}:`, ...renderValue(value, indent + 2)]
  }
  if (Array.isArray(value)) return [`${pad(indent)}${yamlScalar(key)}:`, ...renderList(value, indent + 2)]
  return [`${pad(indent)}${yamlScalar(key)}: ${yamlScalar(value)}`]
}

function renderItem(value, indent) {
  const entries = Object.entries(value)
  if (entries.length === 0) return [`${pad(indent)}- {}`]
  const lines = []
  let first = true
  for (const [key, item] of entries) {
    const prefix = first ? `${pad(indent)}- ` : pad(indent + 2)
    first = false
    if (item !== null && typeof item === 'object' && !Array.isArray(item)) {
      lines.push(`${prefix}${yamlScalar(key)}:`)
      lines.push(...renderValue(item, indent + 4))
      continue
    }
    if (Array.isArray(item)) {
      lines.push(`${prefix}${yamlScalar(key)}:`)
      lines.push(...renderList(item, indent + 4))
      continue
    }
    lines.push(`${prefix}${yamlScalar(key)}: ${yamlScalar(item)}`)
  }
  return lines
}

function reparse(doc) {
  doc.root = parseDocument(doc.lines)
  return doc.root
}

function findEntry(node, key) {
  if (!node || node.kind !== 'map') return null
  return node.entries.find(entry => entry.key === key) ?? null
}

function itemId(item) {
  const entry = findEntry(item.node, 'id')
  if (!entry || !entry.node || entry.node.kind !== 'scalar') return ''
  const text = entry.node.value
  return /^(['"]).*\1$/.test(text) ? text.slice(1, -1) : text
}

// sameScalar is a written scalar's text against the value magpie wants:
// quotes and the spelling of a boolean don't make it another value.
function sameScalar(text, value) {
  const plain = /^(['"]).*\1$/.test(text) ? text.slice(1, -1) : text
  return plain === String(value)
}

function setScalar(doc, entry, text) {
  const raw = doc.lines[entry.start]
  const head = raw.slice(0, entry.valueStart)
  const tail = raw.slice(entry.valueEnd)
  doc.lines[entry.start] = `${head} ${text}${tail}`
}

function replaceEntry(doc, entry, lines) {
  doc.lines.splice(entry.start, entry.lineTo - entry.start, ...lines)
}

// Scalar wants of raycast's entry, everything else nested.
const scalarValue = value => typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number'

/**
 * mergeMap makes want's keys of node say what they should, one edit at a
 * time; true when it wrote. Keys the user has and want lacks are left.
 */
function mergeMap(doc, node, want) {
  for (const [key, value] of Object.entries(want)) {
    const found = findEntry(node, key)
    if (!found) {
      doc.lines.splice(node.end, 0, ...renderEntry(key, value, node.indent))
      doc.trailing = true
      return true
    }
    if (scalarValue(value)) {
      const text = yamlScalar(value)
      if (!found.node || found.node.kind !== 'scalar') {
        replaceEntry(doc, found, renderEntry(key, value, node.indent))
        return true
      }
      if (!sameScalar(found.node.value, value)) {
        setScalar(doc, found, text)
        return true
      }
      continue
    }
    if (!found.node || found.node.kind !== 'map') {
      replaceEntry(doc, found, renderEntry(key, value, node.indent))
      return true
    }
    if (mergeMap(doc, found.node, value)) return true
  }
  return false
}

/** mergeModels makes magpie's model list hold want's models, merged by id. */
function mergeModels(doc, seq, want) {
  for (const model of want) {
    const item = seq.items.find(candidate => itemId(candidate) === model.id)
    if (!item) {
      doc.lines.splice(seq.end, 0, ...renderItem(model, seq.indent))
      doc.trailing = true
      return true
    }
    if (!item.node || item.node.kind !== 'map') {
      doc.lines.splice(item.start, item.end - item.start, ...renderItem(model, seq.indent))
      return true
    }
    const withoutId = { ...model }
    delete withoutId.id
    if (mergeMap(doc, item.node, withoutId)) return true
  }
  return false
}

function mergeEntry(doc, entry, want) {
  const withoutId = { ...want }
  delete withoutId.id
  for (const [key, value] of Object.entries(withoutId)) {
    const found = findEntry(entry, key)
    if (!found) {
      doc.lines.splice(entry.end, 0, ...renderEntry(key, value, entry.indent))
      doc.trailing = true
      return true
    }
    if (key === 'models' && Array.isArray(value)) {
      if (!found.node || found.node.kind !== 'seq') {
        replaceEntry(doc, found, renderEntry(key, value, entry.indent))
        return true
      }
      if (mergeModels(doc, found.node, value)) return true
      continue
    }
    if (scalarValue(value)) {
      const text = yamlScalar(value)
      if (!found.node || found.node.kind !== 'scalar') {
        replaceEntry(doc, found, renderEntry(key, value, entry.indent))
        return true
      }
      if (!sameScalar(found.node.value, value)) {
        setScalar(doc, found, text)
        return true
      }
      continue
    }
    if (!found.node || found.node.kind !== 'map') {
      replaceEntry(doc, found, renderEntry(key, value, entry.indent))
      return true
    }
    if (mergeMap(doc, found.node, value)) return true
  }
  return false
}

/**
 * wire puts want into providers, one edit at a time, until it says so
 * already.
 */
function wire(doc, want) {
  for (let round = 0; round < 64; round++) {
    const root = reparse(doc)
    if (root === null) {
      doc.lines = renderEntry('providers', [want], 0)
      doc.trailing = true
      return
    }
    if (root.kind !== 'map') fail('ADAPTER_CONFIG_SCHEMA')
    const providers = findEntry(root, 'providers')
    if (!providers) {
      doc.lines.splice(root.end, 0, ...renderEntry('providers', [want], 0))
      doc.trailing = true
      continue
    }
    if (!providers.node) {
      // `providers:` with nothing under it
      doc.lines.splice(providers.start, providers.lineTo - providers.start, ...renderEntry('providers', [want], 0))
      continue
    }
    if (providers.node.kind === 'scalar') {
      const text = providers.node.value
      if (/^\[\s*\]$/.test(text) || /^(null|~)$/i.test(text) || text === '') {
        doc.lines.splice(providers.start, providers.lineTo - providers.start, ...renderEntry('providers', [want], 0))
        continue
      }
      fail('ADAPTER_CONFIG_SCHEMA')
    }
    if (providers.node.kind !== 'seq') fail('ADAPTER_CONFIG_SCHEMA')
    const ours = providers.node.items.find(item => itemId(item) === PROVIDER)
    if (!ours) {
      doc.lines.splice(providers.node.end, 0, ...renderItem(want, providers.node.indent))
      doc.trailing = true
      continue
    }
    if (!ours.node || ours.node.kind !== 'map') fail('ADAPTER_CONFIG_SCHEMA')
    if (!mergeEntry(doc, ours.node, want)) return
  }
  fail('ADAPTER_CONFIG_UNSUPPORTED')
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
  if (typeof model !== 'string' || model.trim() === '' || /[\0\r\n]/.test(model)) fail('ADAPTER_MODEL_REQUIRED')
  return model
}

export function raycastDir(ctx) {
  return path.join(ctx.home, '.config', 'raycast')
}

export function raycastPath(ctx) {
  return path.join(raycastDir(ctx), 'ai', 'providers.yaml')
}

function raycastApp(ctx) {
  if (ctx.platform !== 'darwin') return false
  for (const root of ['/Applications', path.join(ctx.home, 'Applications')]) {
    const bundle = path.join(root, 'Raycast.app')
    try { if (!fs.statSync(bundle).isDirectory()) continue } catch { continue }
    let text
    try { text = fs.readFileSync(path.join(bundle, 'Contents', 'Info.plist'), 'utf8') } catch { return true }
    const match = /<key>CFBundleIdentifier<\/key>\s*<string>([^<]+)<\/string>/.exec(text)
    if (!match || match[1].trim() === 'com.raycast.macos') return true
  }
  return false
}

/** providerFor is magpie's entry: the gateway's /v1 and the model picked. */
export function providerFor(ctx) {
  const { base, key } = gatewayOf(ctx)
  const model = modelId(ctx)
  return {
    id: PROVIDER,
    name: PROVIDER,
    base_url: `${base}/v1`,
    api_keys: { [PROVIDER]: key },
    models: [{
      id: model,
      name: model,
      abilities: {
        temperature: { supported: true },
        vision: { supported: false },
        system_message: { supported: true },
        tools: { supported: true },
        reasoning_effort: { supported: false },
      },
    }],
  }
}

export const raycast = {
  id: 'raycast', name: 'Raycast', format: 'yaml',
  path: raycastPath,
  // the app on a Mac; its config folder elsewhere, which Raycast for
  // Windows makes at Reveal Providers Config. No command: it has none
  detect(ctx) {
    if (raycastApp(ctx)) return true
    try { return fs.statSync(raycastDir(ctx)).isDirectory() } catch { return false }
  },
  apply(ctx) {
    const file = raycastPath(ctx)
    const want = providerFor(ctx)
    const doc = loadYaml(file)
    const before = snapshotFile(file)
    wire(doc, want)
    const body = renderYaml(doc)
    writeConfigText(file, doc.bom ? `\ufeff${body}` : body)
    return [{ file, format: 'yaml', before }]
  },
}

export default raycast
