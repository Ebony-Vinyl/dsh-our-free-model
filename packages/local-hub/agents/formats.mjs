// Deliberately bounded editors, not general config serializers. Unknown syntax
// fails closed. Every edit is reparsed; bytes outside the edited spans survive.
export const configError = code => Object.assign(new Error(code), { code })
const fail = code => { throw configError(code) }
const forbidden = key => ['__proto__', 'prototype', 'constructor'].includes(key)
const dict = () => Object.create(null)
const equalPath = (a, b) => JSON.stringify(a) === JSON.stringify(b)
export const sameValue = (a, b) => JSON.stringify(a) === JSON.stringify(b)

export function parseJson(text, comments = false) {
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0, depth = 0
  function skip() {
    for (;;) {
      while (/\s/.test(text[i] ?? '') && i < text.length) i++
      if (comments && text.slice(i, i + 2) === '//') { const end = text.indexOf('\n', i); i = end < 0 ? text.length : end; continue }
      if (comments && text.slice(i, i + 2) === '/*') { const end = text.indexOf('*/', i + 2); if (end < 0) fail('CONFIG_MALFORMED'); i = end + 2; continue }
      return
    }
  }
  function string() {
    const start = i++
    while (i < text.length) {
      if (text[i] === '\\') { i += 2; continue }
      if (text[i++] === '"') { try { return JSON.parse(text.slice(start, i)) } catch { break } }
    }
    fail('CONFIG_MALFORMED')
  }
  function value() {
    skip(); if (++depth > 32) fail('CONFIG_MALFORMED')
    const start = i, ch = text[i]; let result
    if (ch === '{' || ch === '[') {
      const object = ch === '{', close = object ? '}' : ']'; i++; skip()
      const values = object ? dict() : [], members = []
      while (text[i] !== close) {
        const propertyStart = i; let key
        if (object) { if (text[i] !== '"') fail('CONFIG_MALFORMED'); key = string(); skip(); if (text[i++] !== ':' || forbidden(key) || Object.hasOwn(values, key)) fail('CONFIG_MALFORMED') }
        const node = value(); const member = { key, node, start: propertyStart, end: i, comma: null }
        if (object) values[key] = node.value; else values.push(node.value)
        members.push(member); skip()
        if (text[i] === ',') { member.comma = i++; skip(); if (text[i] === close && !comments) fail('CONFIG_MALFORMED') }
        else if (text[i] !== close) fail('CONFIG_MALFORMED')
        if (i >= text.length) fail('CONFIG_MALFORMED')
      }
      i++; result = { start, end: i, value: values, members, object }
    } else if (ch === '"') { result = { start, value: string(), end: i } }
    else {
      const token = /^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(text.slice(i))?.[0]
      if (!token) fail('CONFIG_MALFORMED')
      i += token.length; result = { start, end: i, value: JSON.parse(token) }
    }
    depth--; return result
  }
  const root = value(); skip(); if (i !== text.length || !root.object) fail('CONFIG_MALFORMED')
  return root
}

export function jsonEdit(text, keys, value, remove, comments) {
  const root = parseJson(text, comments)
  let node = root
  for (let index = 0; index < keys.length - 1; index++) {
    const member = node.members.find(row => row.key === keys[index])
    if (!member) {
      if (remove) return text
      let nested = value
      for (let tail = keys.length - 1; tail > index; tail--) nested = { [keys[tail]]: nested }
      return jsonEdit(text, keys.slice(0, index + 1), nested, false, comments)
    }
    node = member.node; if (!node.object) fail('CONFIG_SCHEMA_CONFLICT')
  }
  const index = node.members.findIndex(row => row.key === keys.at(-1)), member = node.members[index]
  if (member) {
    if (!remove) return text.slice(0, member.node.start) + JSON.stringify(value, null, 2) + text.slice(member.node.end)
    const start = member.comma !== null || index === 0 ? member.start : node.members[index - 1].comma
    const end = member.comma !== null ? member.comma + 1 : member.end
    return text.slice(0, start) + text.slice(end)
  }
  if (remove) return text
  const nl = text.includes('\r\n') ? '\r\n' : '\n'
  const serialized = `${JSON.stringify(keys.at(-1))}: ${JSON.stringify(value, null, 2).replaceAll('\n', nl)}`
  const last = node.members.at(-1)
  // Insert before the close, adding a comma at the previous value (before its
  // comment), rather than moving/removing that comment.
  let result = text.slice(0, node.end - 1) + `${nl}  ${serialized}${nl}` + text.slice(node.end - 1)
  if (last && last.comma === null) result = result.slice(0, last.end) + ',' + result.slice(last.end)
  return result
}

function splitTop(text, separator) {
  const parts = []; let quote = null, escaped = false, depth = 0, start = 0
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (quote) { if (quote === '"' && !escaped && ch === '\\') { escaped = true; continue }; if (!escaped && ch === quote) quote = null; escaped = false; continue }
    if (ch === '"' || ch === "'") quote = ch
    else if ('[{'.includes(ch)) depth++
    else if (']}'.includes(ch)) { if (--depth < 0) fail('CONFIG_MALFORMED') }
    else if (ch === separator && depth === 0) { parts.push(text.slice(start, i)); start = i + 1 }
  }
  if (quote || depth) fail('CONFIG_UNSUPPORTED_SYNTAX')
  parts.push(text.slice(start)); return parts
}
function keyParts(input) {
  return splitTop(input.trim(), '.').map(part => {
    const value = part.trim()
    let key
    if (/^[A-Za-z0-9_-]+$/.test(value)) key = value
    else if (/^"(?:[^"\\]|\\.)*"$/.test(value)) { try { key = JSON.parse(value) } catch { fail('CONFIG_MALFORMED') } }
    else if (/^'[^']*'$/.test(value)) key = value.slice(1, -1)
    else fail('CONFIG_UNSUPPORTED_SYNTAX')
    if (forbidden(key)) fail('CONFIG_MALFORMED')
    return key
  })
}
function tomlValue(input) {
  const value = input.trim()
  if (value.startsWith('"')) { try { return JSON.parse(value) } catch { fail('CONFIG_UNSUPPORTED_SYNTAX') } }
  if (/^'[^'\r\n]*'$/.test(value)) return value.slice(1, -1)
  if (value === 'true' || value === 'false') return value === 'true'
  if (/^[+-]?\d+(?:\.\d+)?$/.test(value)) return Number(value)
  if (/^\d{4}-\d\d-\d\d(?:[Tt ][\d:.+-]+[Zz]?)?$/.test(value)) return value // preserved, never serialized unless owned
  if (value.startsWith('[') && value.endsWith(']')) return splitTop(value.slice(1, -1), ',').filter(item => item.trim()).map(tomlValue)
  if (value.startsWith('{') && value.endsWith('}')) {
    const object = dict()
    for (const entry of splitTop(value.slice(1, -1), ',').filter(item => item.trim())) {
      const eq = splitTop(entry, '='); if (eq.length !== 2) fail('CONFIG_MALFORMED')
      const keys = keyParts(eq[0]); if (keys.length !== 1 || Object.hasOwn(object, keys[0])) fail('CONFIG_MALFORMED')
      object[keys[0]] = tomlValue(eq[1])
    }
    return object
  }
  fail('CONFIG_UNSUPPORTED_SYNTAX')
}
function withoutComment(line) {
  let quote = null, escaped = false
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (quote) { if (ch === '\\' && quote === '"' && !escaped) { escaped = true; continue }; if (ch === quote && !escaped) quote = null; escaped = false }
    else if (ch === '"' || ch === "'") quote = ch
    else if (ch === '#') return line.slice(0, i)
  }
  return line
}
export function atPath(view, keys) {
  let value = view
  for (const key of keys) { if (value === null || typeof value !== 'object' || !Object.hasOwn(value, key)) return { exists: false }; value = value[key] }
  return { exists: true, value }
}
export function parseToml(text) {
  const view = dict(), entries = [], tables = [], declared = new Set(); let section = [], offset = text.charCodeAt(0) === 0xfeff ? 1 : 0
  for (const line of text.slice(offset).match(/[^\n]*(?:\n|$)/g) ?? []) {
    if (!line) continue
    const clean = withoutComment(line).trim()
    if (clean.startsWith('[')) {
      if (!clean.endsWith(']') || clean.startsWith('[[')) fail('CONFIG_UNSUPPORTED_SYNTAX')
      section = keyParts(clean.slice(1, -1)); const id = JSON.stringify(section)
      if (declared.has(id)) fail('CONFIG_MALFORMED'); declared.add(id)
      let object = view
      for (const key of section) { if (Object.hasOwn(object, key) && (!object[key] || Array.isArray(object[key]) || typeof object[key] !== 'object')) fail('CONFIG_MALFORMED'); object = object[key] ??= dict() }
      tables.push({ path: [...section], start: offset, end: offset + line.length })
    } else if (clean) {
      const parts = splitTop(clean, '='); if (parts.length !== 2) fail('CONFIG_MALFORMED')
      const keys = [...section, ...keyParts(parts[0])]; let object = view
      for (const key of keys.slice(0, -1)) { if (Object.hasOwn(object, key) && (!object[key] || typeof object[key] !== 'object' || Array.isArray(object[key]))) fail('CONFIG_MALFORMED'); object = object[key] ??= dict() }
      if (Object.hasOwn(object, keys.at(-1))) fail('CONFIG_MALFORMED')
      object[keys.at(-1)] = tomlValue(parts[1])
      const raw = withoutComment(line), eq = raw.indexOf('='); const leading = raw.slice(eq + 1).search(/\S/)
      entries.push({ path: keys, start: offset + eq + 1 + leading, end: offset + raw.trimEnd().length, lineStart: offset, lineEnd: offset + line.length })
    }
    offset += line.length
  }
  return { value: view, entries, tables }
}
const tomlKey = key => /^[A-Za-z0-9_-]+$/.test(key) ? key : JSON.stringify(key)
function renderToml(value) {
  if (typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(renderToml).join(', ')}]`
  if (value && typeof value === 'object') return `{ ${Object.entries(value).map(([key, item]) => `${tomlKey(key)} = ${renderToml(item)}`).join(', ')} }`
  fail('CONFIG_UNSUPPORTED_SYNTAX')
}
export function tomlEdit(text, keys, value, remove) {
  const parsed = parseToml(text), entry = parsed.entries.find(row => equalPath(row.path, keys))
  if (entry) return remove ? text.slice(0, entry.lineStart) + text.slice(entry.lineEnd) : text.slice(0, entry.start) + renderToml(value) + text.slice(entry.end)
  const tableIndex = parsed.tables.findIndex(row => equalPath(row.path, keys))
  const nl = text.includes('\r\n') ? '\r\n' : '\n'
  if (tableIndex >= 0) {
    const table = parsed.tables[tableIndex], end = parsed.tables[tableIndex + 1]?.start ?? text.length
    if (remove) {
      const entries = parsed.entries.filter(row => row.lineStart >= table.end && row.lineStart < end)
      let result = text
      for (const row of entries.reverse()) result = result.slice(0, row.lineStart) + result.slice(row.lineEnd)
      return result.slice(0, table.start) + result.slice(table.end)
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) fail('CONFIG_SCHEMA_CONFLICT')
    let result = text
    const existing = parsed.entries.filter(row => row.path.length === keys.length + 1 && sameValue(row.path.slice(0, -1), keys))
    if (existing.length !== Object.keys(atPath(parsed.value, keys).value).length) fail('CONFIG_UNSUPPORTED_SYNTAX')
    for (const key of Object.keys(value)) result = tomlEdit(result, [...keys, key], value[key], false)
    for (const row of existing) if (!Object.hasOwn(value, row.path.at(-1))) result = tomlEdit(result, row.path, undefined, true)
    return result
  }
  if (remove) return text
  const parent = keys.slice(0, -1)
  if (keys.length === 1) {
    const insert = parsed.tables[0]?.start ?? text.length
    return text.slice(0, insert) + `${tomlKey(keys[0])} = ${renderToml(value)}${nl}` + text.slice(insert)
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return text + `${text.endsWith('\n') || !text ? '' : nl}# OFM local-hub managed table${nl}[${keys.map(tomlKey).join('.')}]${nl}` + Object.entries(value).map(([key, item]) => `${tomlKey(key)} = ${renderToml(item)}${nl}`).join('')
  }
  const parentIndex = parsed.tables.findIndex(row => equalPath(row.path, parent))
  if (parentIndex < 0) return tomlEdit(text, parent, { [keys.at(-1)]: value }, false)
  const insert = parsed.tables[parentIndex + 1]?.start ?? text.length
  return text.slice(0, insert) + `${text[insert - 1] === '\n' ? '' : nl}${tomlKey(keys.at(-1))} = ${renderToml(value)}${nl}` + text.slice(insert)
}

export function parseConfig(text, format) {
  if (format === 'json' || format === 'jsonc') return parseJson(text, format === 'jsonc').value
  if (format === 'toml') return parseToml(text).value
  if (format === 'markdown') return { text }
  fail('CONFIG_UNSUPPORTED_FORMAT') // YAML anchors/aliases/JSON5 are never guessed.
}
export function editConfig(text, format, keys, value, remove = false) {
  const next = format === 'toml' ? tomlEdit(text, keys, value, remove) : jsonEdit(text, keys, value, remove, format === 'jsonc')
  parseConfig(next, format); return next
}
