/**
 * Hermes Agent (Nous Research), ported from Magpie's internal/agent/hermes.go
 * (revision 3bf298e7, MIT).
 *
 * Hermes keeps its settings in <home>/config.yaml ($HERMES_HOME, else
 * %LOCALAPPDATA%\hermes on Windows and ~/.hermes elsewhere): the model under
 * `model.default`, served by `model.provider`, which names an entry of
 * `providers`. Magpie adds itself there as the provider "magpie" (the
 * gateway's /v1, spoken to as chat completions, with a key and the model
 * list) and points `model.provider` at it; the model is "<provider>/<model>".
 *
 * Hermes's bots are profiles with a config.yaml each, which the connected
 * one's settings don't reach, so magpie's provider is put into every profile
 * that already has a config.yaml (hermesOthers) — a bot's own model and
 * provider are left as its user set them. The config magpie connects is the
 * one the `hermes` command starts in (hermesActive: HERMES_HOME naming a
 * profile, else <root>/active_profile, else the home itself).
 *
 * The YAML edit is bounded, not a serializer: only the lines of the keys
 * magpie owns are spliced, and every other byte — comments, other providers,
 * other keys of magpie's own entry (`default_model`, `key_env`, `key_cmd`,
 * `request_timeout_seconds`, `extra_body`, `context_length`, `enabled`) —
 * stays as it is. Anchors, aliases, tags, flow collections, block scalars,
 * tab indentation, multiple documents and repeated keys are refused before
 * anything is written, and every touched file is re-read and checked before
 * the first write.
 *
 * Two things Hermes does that this port does not: the `magpie-anthropic`
 * entry (which models are served best on Anthropic's Messages comes from
 * Magpie's catalog), so every model goes under "magpie" on chat completions;
 * and a local proxy prefix in magpie's base_url, which is written back to the
 * gateway's own address. An api_key the user keeps as a ${VAR} reference is
 * kept as written, as Go keeps a reference it cannot resolve.
 */
import fs from 'node:fs'
import path from 'node:path'
import { snapshotFile, restoreFile, writeConfigText } from '../helpers.mjs'

const fail = code => { throw Object.assign(new Error(code), { code }) }

const PROVIDER = 'magpie'
const MAX_CONFIG = 2 * 1024 * 1024
const PROFILE_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/
const ENV_REF = /^\$\{[^}]+\}$/

/* ------------------------------------------------------------------ *
 * A bounded YAML block editor: mappings and sequences of plain block
 * style, scalars kept as text. Anything else is refused.
 * ------------------------------------------------------------------ */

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
    const key = quote === '"' ? JSON.parse(`"${raw}"`) : raw
    if (line[i] !== ':') fail('ADAPTER_CONFIG_MALFORMED')
    return { key, keyText: line.slice(indent, i).trimEnd(), valueStart: i + 1 }
  }
  const colon = findColon(line, i)
  if (colon < 0) fail('ADAPTER_CONFIG_MALFORMED')
  const key = line.slice(i, colon).trim()
  if (key === '' || /^[&*!\[\]{},]/.test(key)) fail('ADAPTER_CONFIG_UNSUPPORTED')
  return { key, keyText: key, valueStart: colon + 1 }
}

// flowEnd is where a flow collection opened at text[0] closes on this line,
// and whether only a comment follows; -1 when it runs past the line.
function flowEnd(text) {
  const open = text[0]
  const close = open === '{' ? '}' : ']'
  let depth = 0
  let quote = null
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (quote) {
      if (quote === '"' && ch === '\\') { i++; continue }
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") { quote = ch; continue }
    if (ch === open) depth++
    else if (ch === close) {
      depth--
      if (depth === 0) {
        const tail = text.slice(i + 1).trim()
        return tail === '' || tail.startsWith('#') ? i + 1 : -1
      }
    }
  }
  return -1
}

// blockEnd is where a block scalar opened at index ends: the first line that
// is not blank and not indented past its key.
function blockEnd(lines, index, end, indent) {
  let next = index + 1
  while (next < end) {
    const raw = lines[next]
    if (isBlank(raw)) { next++; continue }
    if (indentOf(raw) > indent) { next++; continue }
    break
  }
  return next
}

function lineAt(lines, index, override) {
  return override && override.index === index ? override.text : lines[index]
}

function parseEntry(lines, index, end, indent, override) {
  const raw = lineAt(lines, index, override)
  const { key, keyText, valueStart } = splitKey(raw, indent)
  const { value, comment } = splitComment(raw.slice(valueStart))
  const trimmed = value.trim()
  let node = null
  let lineTo = index + 1
  if (trimmed === '') {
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
  } else if (trimmed.startsWith('|') || trimmed.startsWith('>')) {
    // a block scalar is kept as it is: its lines are not edited
    lineTo = blockEnd(lines, index, end, indent)
    node = { kind: 'opaque', value: trimmed, start: index, end: lineTo, indent: valueStart }
  } else if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    // a flow collection on one line is kept as it is too; one that runs on
    // is not a form this editor can keep
    if (flowEnd(trimmed) < 0) fail('ADAPTER_CONFIG_UNSUPPORTED')
    node = { kind: 'scalar', value: trimmed, start: index, end: index + 1, indent: valueStart }
  } else {
    if (/^[&*!]/.test(trimmed)) fail('ADAPTER_CONFIG_UNSUPPORTED')
    node = { kind: 'scalar', value: trimmed, start: index, end: index + 1, indent: valueStart }
  }
  return { key, keyText, start: index, lineTo, node, comment, inline: trimmed !== '' }
}

function parseMap(lines, index, end, indent, override) {
  const node = { kind: 'map', indent, start: index, end: index, entries: [] }
  let i = index
  let first = override
  while (i < end) {
    const raw = lineAt(lines, i, first)
    if (isGap(raw)) { i++; first = null; continue }
    const lineIndent = indentOf(raw)
    if (lineIndent < indent) break
    if (lineIndent > indent) fail('ADAPTER_CONFIG_UNSUPPORTED')
    const entry = parseEntry(lines, i, end, indent, first)
    node.entries.push(entry)
    node.end = entry.lineTo
    i = entry.lineTo
    first = null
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
    } else if (rest.startsWith('|') || rest.startsWith('>')) {
      item = { kind: 'item', start: i, end: blockEnd(lines, i, end, indent), node: { kind: 'opaque', value: rest } }
    } else if (findColon(rest, 0) >= 0 && !rest.startsWith('{') && !rest.startsWith('[')) {
      // an item that is a mapping: its first entry starts on the dash line
      const childIndent = indent + 1 + space.length
      const child = parseMap(lines, i, end, childIndent, { index: i, text: `${pad(childIndent)}${rest}` })
      item = { kind: 'item', start: i, end: child.end, node: child }
    } else if (rest.startsWith('{') || rest.startsWith('[')) {
      if (flowEnd(rest) < 0) fail('ADAPTER_CONFIG_UNSUPPORTED')
      item = { kind: 'item', start: i, end: i + 1, node: { kind: 'scalar', value: rest } }
    } else {
      if (/^[&*!]/.test(rest)) fail('ADAPTER_CONFIG_UNSUPPORTED')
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

function parseYamlLines(lines) {
  const end = lines.length
  let i = 0
  while (i < end && isGap(lines[i])) i++
  if (i >= end) return null
  if (/^---\s*$/.test(lines[i])) {
    i++
    while (i < end && isGap(lines[i])) i++
    if (i >= end) return null
  }
  const node = parseNode(lines, i, end, indentOf(lines[i]))
  let rest = node.end
  while (rest < end) {
    if (!isGap(lines[rest]) || /^---\s*$/.test(lines[rest])) fail('ADAPTER_CONFIG_UNSUPPORTED')
    rest++
  }
  return node
}

export function loadYaml(file) {
  let text
  try { text = fs.readFileSync(file, 'utf8') } catch (error) {
    if (error.code === 'ENOENT') return { file, exists: false, eol: '\n', trailing: true, lines: [], root: null }
    throw error
  }
  if (text.length > MAX_CONFIG) fail('ADAPTER_CONFIG_TOO_LARGE')
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const trailing = text === '' || text.endsWith('\n')
  const lines = text === '' ? [] : text.replaceAll('\r\n', '\n').split('\n')
  if (lines.at(-1) === '') lines.pop()
  const doc = { file, exists: true, eol, trailing, lines }
  doc.root = parseYamlLines(lines)
  return doc
}

function renderYaml(doc) {
  if (doc.lines.length === 0) return ''
  return doc.lines.join(doc.eol) + (doc.trailing ? doc.eol : '')
}

function yamlScalar(value) {
  const text = String(value)
  const plain = text !== ''
    && !/^[\s\-?:,[\]{}#&*!|>'"%@`]/.test(text)
    && !/[\u0000-\u001f]/.test(text)
    && !/:\s/.test(text)
    && !/\s#/.test(text)
    && !/\s$/.test(text)
    && !/^(?:true|false|null|yes|no|on|off|~)$/i.test(text)
  if (plain) return text
  return JSON.stringify(text)
}

function findEntry(node, key) {
  if (!node || node.kind !== 'map') return null
  return node.entries.find(entry => entry.key === key) ?? null
}

function getIn(node, keys) {
  for (const key of keys) {
    const entry = findEntry(node, key)
    if (!entry) return null
    node = entry.node
  }
  return node
}

function scalarOf(node) {
  if (!node || node.kind !== 'scalar') return null
  const value = node.value
  if (value.startsWith('"')) { try { return JSON.parse(value) } catch { return value } }
  return value.replace(/^['"]|['"]$/g, '')
}

function emitPath(keys, block, baseIndent) {
  const out = [`${pad(baseIndent)}${yamlScalar(keys[0])}:`]
  if (keys.length > 1) return out.concat(emitPath(keys.slice(1), block, baseIndent + 2))
  for (const line of block) out.push(`${pad(baseIndent + 2)}${line}`)
  return out
}

function emitScalarPath(keys, value, baseIndent) {
  const out = []
  for (let i = 0; i < keys.length - 1; i++) out.push(`${pad(baseIndent + i * 2)}${yamlScalar(keys[i])}:`)
  out.push(`${pad(baseIndent + (keys.length - 1) * 2)}${yamlScalar(keys.at(-1))}: ${value}`)
  return out
}

function reparse(doc) {
  doc.root = parseYamlLines(doc.lines)
  return doc.root
}

// yamlSetIn sets keys under node to a block (unindented lines) or a scalar.
function yamlSetIn(doc, node, keys, value) {
  const block = Array.isArray(value) ? value : null
  const scalar = block === null ? String(value) : null
  if (!node) {
    const insert = block === null ? emitScalarPath(keys, scalar, 0) : emitPath(keys, block, 0)
    doc.lines.splice(doc.lines.length, 0, ...insert)
    doc.trailing = true
    return
  }
  for (let k = 0; k < keys.length; k++) {
    if (!node || node.kind !== 'map') fail('ADAPTER_CONFIG_SCHEMA')
    const entry = findEntry(node, keys[k])
    const last = k === keys.length - 1
    if (!entry || (!last && (!entry.node || entry.node.kind !== 'map'))) {
      const insert = block === null
        ? emitScalarPath(keys.slice(k), scalar, node.indent)
        : emitPath(keys.slice(k), block, node.indent)
      if (entry) doc.lines.splice(entry.start, entry.lineTo - entry.start, ...insert)
      else doc.lines.splice(node.end, 0, ...insert)
      doc.trailing = true
      return
    }
    if (last) {
      const head = `${pad(node.indent)}${entry.keyText}:`
      const tail = entry.comment ? ` ${entry.comment}` : ''
      if (block === null) {
        doc.lines.splice(entry.start, entry.lineTo - entry.start, `${head} ${scalar}${tail}`)
      } else {
        doc.lines.splice(entry.start, entry.lineTo - entry.start, head + tail, ...block.map(line => `${pad(node.indent + 2)}${line}`))
      }
      return
    }
    node = entry.node
  }
}

function yamlSet(doc, keys, value) {
  yamlSetIn(doc, reparse(doc), keys, value)
}

function yamlGet(doc, keys) {
  return getIn(reparse(doc), keys)
}

// The paths magpie writes that have to be block mappings, and the ones that
// have to be values: a config where one of them is something else is refused
// rather than replaced.
const MUST_MAP = [['providers'], ['model'], ['providers', PROVIDER], ['providers', PROVIDER, 'extra_headers']]
const VALUES = [
  ['providers', PROVIDER, 'name'],
  ['providers', PROVIDER, 'base_url'],
  ['providers', PROVIDER, 'api_key'],
  ['providers', PROVIDER, 'api_mode'],
  ['providers', PROVIDER, 'models'],
  ['model', 'provider'],
  ['model', 'default'],
]

function checkShape(doc) {
  for (const keys of MUST_MAP) {
    const node = getIn(doc.root, keys)
    if (!node || node.kind === 'map') continue
    // a flow collection is a mapping the editor cannot splice into; anything
    // else there is not what Hermes reads
    fail(node.kind === 'scalar' && /^[{[]/.test(node.value) ? 'ADAPTER_CONFIG_UNSUPPORTED' : 'ADAPTER_CONFIG_MALFORMED')
  }
  for (const keys of VALUES) {
    const node = getIn(doc.root, keys)
    if (!node) continue
    if (node.kind === 'map' || node.kind === 'opaque') fail('ADAPTER_CONFIG_MALFORMED')
    if (node.kind === 'seq' && keys.at(-1) !== 'models') fail('ADAPTER_CONFIG_MALFORMED')
  }
}

/* ------------------------------------------------------------------ *
 * Hermes wiring
 * ------------------------------------------------------------------ */

function exists(target) {
  try { fs.statSync(target); return true } catch { return false }
}

function isFile(target) {
  try { return fs.statSync(target).isFile() } catch { return false }
}

// hermesDefault is Hermes's own default folder, whatever HERMES_HOME says
// (appdir.hermesDefault): %LOCALAPPDATA%\hermes on Windows, ~/.hermes
// everywhere else.
export function hermesDefault(ctx) {
  if (ctx.platform === 'win32') {
    const local = String(ctx.env?.LOCALAPPDATA ?? '')
    const base = local !== '' && path.isAbsolute(local) ? path.normalize(local) : path.join(ctx.home, 'AppData', 'Local')
    return path.join(base, 'hermes')
  }
  return path.join(ctx.home, '.hermes')
}

// hermesHome is HERMES_HOME when it names a folder on its own, else the
// default one.
function hermesHome(ctx) {
  const custom = String(ctx.env?.HERMES_HOME ?? '')
  return custom !== '' && path.isAbsolute(custom) ? path.normalize(custom) : hermesDefault(ctx)
}

// hermesRoot is the folder Hermes's profiles are under: the default folder, a
// HERMES_HOME under it, or a HERMES_HOME elsewhere (itself, or the root of a
// <root>/profiles/<name>).
function hermesRoot(ctx) {
  let root = hermesDefault(ctx)
  const custom = String(ctx.env?.HERMES_HOME ?? '')
  if (custom !== '' && path.isAbsolute(custom)) {
    const relative = path.relative(root, custom)
    if (path.isAbsolute(relative) || relative === '..' || relative.startsWith(`..${path.sep}`)) {
      root = path.normalize(custom)
      if (path.basename(path.dirname(custom)) === 'profiles') root = path.dirname(path.dirname(custom))
    }
  }
  return root
}

function hermesLive(root, name) {
  if (name === 'default' || !PROFILE_ID.test(name)) return false
  return !exists(path.join(root, 'profiles', '.deleted', name))
}

// hermesActive is the folder of the profile `hermes` starts in, whose
// config.yaml magpie connects.
export function hermesDir(ctx) {
  const home = hermesHome(ctx)
  const custom = String(ctx.env?.HERMES_HOME ?? '')
  if (custom !== '' && path.isAbsolute(custom) && path.basename(path.dirname(custom)) === 'profiles') return home
  const root = hermesRoot(ctx)
  let text
  try { text = fs.readFileSync(path.join(root, 'active_profile'), 'utf8') } catch { return home }
  const name = text.replace(/^\uFEFF/, '').trim()
  if (!hermesLive(root, name)) return home
  const dir = path.join(root, 'profiles', name)
  try { if (!fs.statSync(dir).isDirectory()) return home } catch { return home }
  return dir
}

export function hermesPath(ctx) {
  return path.join(hermesDir(ctx), 'config.yaml')
}

// hermesProfiles is the config.yaml of each of Hermes's profiles: the root's
// own, and <root>/profiles/<name>'s for each live name that has one.
function hermesProfiles(ctx) {
  const root = hermesRoot(ctx)
  const paths = [path.join(root, 'config.yaml')]
  const dir = path.join(root, 'profiles')
  let entries
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return paths }
  for (const entry of entries) {
    if (!entry.isDirectory() || !hermesLive(root, entry.name)) continue
    const file = path.join(dir, entry.name, 'config.yaml')
    if (isFile(file)) paths.push(file)
  }
  return paths
}

// hermesOthers is every profile's config but the one at dir, which magpie
// connects.
function hermesOthers(ctx, dir) {
  return hermesProfiles(ctx).filter(file => path.dirname(file) !== path.resolve(dir) && isFile(file))
}

const LEFTOVER = new Set(['logs', 'log', 'debug', 'diagnostics', 'cache'])

function agentDir(dir) {
  let entries
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false
    try { return fs.statSync(dir).isDirectory() } catch { return false }
  }
  if (entries.length === 0) return true
  return entries.some(entry => {
    const name = entry.name
    if (name === 'skills' || name === '.DS_Store') return false
    return !(entry.isDirectory() && LEFTOVER.has(name.toLowerCase()))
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
  return { url: baseUrl.replace(/\/+$/, ''), key }
}

function modelId(ctx) {
  const model = ctx.model
  if (typeof model !== 'string' || model.trim() === '') fail('ADAPTER_MODEL_REQUIRED')
  if (/[\0\r\n]/.test(model)) fail('ADAPTER_MODEL_INVALID')
  return model
}

// Spelled api_modes Hermes takes for its canonical ones
// (hermes_cli/config_providers.py _API_MODE_ALIASES).
const MODE_ALIASES = {
  openai: 'chat_completions',
  openai_chat: 'chat_completions',
  'openai-chat': 'chat_completions',
  'chat-completions': 'chat_completions',
  chatcompletions: 'chat_completions',
  responses: 'codex_responses',
  openai_responses: 'codex_responses',
  'openai-responses': 'codex_responses',
  anthropic: 'anthropic_messages',
  'anthropic-messages': 'anthropic_messages',
  messages: 'anthropic_messages',
  bedrock: 'bedrock_converse',
  'bedrock-converse': 'bedrock_converse',
}

// hermesMode is the api_mode of magpie's entry as Hermes reads it: api_mode,
// else transport; a value that isn't the one magpie writes is the user's, and
// its address follows it (hermesModeIn).
function hermesMode(doc) {
  let value = scalarOf(yamlGet(doc, ['providers', PROVIDER, 'api_mode']))
  if (value === null || value.trim() === '') value = scalarOf(yamlGet(doc, ['providers', PROVIDER, 'transport']))
  const raw = (value ?? '').trim()
  const canonical = MODE_ALIASES[raw.toLowerCase()] ?? raw
  if (canonical === '' || canonical === 'chat_completions') return 'chat_completions'
  return canonical
}

// hermesBase is the gateway's address at gw for an entry on mode: the root for
// Messages, as Anthropic's SDK puts /v1/messages after it, else /v1.
function hermesBase(url, mode) {
  return mode === 'anthropic_messages' ? url : `${url}/v1`
}

// edit inserts magpie's provider into one config: its address, key, API mode,
// the model list, and — when pick is given — Hermes started on the model.
function edit(doc, { url, key, model, pick }) {
  const mode = hermesMode(doc)
  const base = hermesBase(url, mode)
  const priorName = scalarOf(yamlGet(doc, ['providers', PROVIDER, 'name']))
  const priorKey = scalarOf(yamlGet(doc, ['providers', PROVIDER, 'api_key']))
  const keepKey = priorKey !== null && ENV_REF.test(priorKey.trim())

  yamlSet(doc, ['providers', PROVIDER, 'name'], yamlScalar(priorName && priorName.trim() !== '' ? priorName : 'magpie'))
  yamlSet(doc, ['providers', PROVIDER, 'base_url'], yamlScalar(base))
  yamlSet(doc, ['providers', PROVIDER, 'api_key'], keepKey ? priorKey : yamlScalar(key))
  yamlSet(doc, ['providers', PROVIDER, 'api_mode'], yamlScalar(mode))
  yamlSet(doc, ['providers', PROVIDER, 'extra_headers', 'User-Agent'], 'hermes-agent')
  yamlSet(doc, ['providers', PROVIDER, 'models'], [`- ${yamlScalar(model)}`])
  if (pick) {
    yamlSet(doc, ['model', 'provider'], PROVIDER)
    yamlSet(doc, ['model', 'default'], yamlScalar(model))
  }
  return { base, mode, key: keepKey ? priorKey : key }
}

function verify(doc, want, model, pick) {
  if (scalarOf(yamlGet(doc, ['providers', PROVIDER, 'base_url'])) !== want.base) fail('ADAPTER_CONFIG_MALFORMED')
  if (scalarOf(yamlGet(doc, ['providers', PROVIDER, 'api_key'])) !== want.key) fail('ADAPTER_CONFIG_MALFORMED')
  if (scalarOf(yamlGet(doc, ['providers', PROVIDER, 'api_mode'])) !== want.mode) fail('ADAPTER_CONFIG_MALFORMED')
  if (scalarOf(yamlGet(doc, ['providers', PROVIDER, 'extra_headers', 'User-Agent'])) !== 'hermes-agent') {
    fail('ADAPTER_CONFIG_MALFORMED')
  }
  const models = yamlGet(doc, ['providers', PROVIDER, 'models'])
  if (!models || models.kind !== 'seq' || models.items.length !== 1) fail('ADAPTER_CONFIG_MALFORMED')
  if (scalarOf(models.items[0].node) !== model) fail('ADAPTER_CONFIG_MALFORMED')
  if (!pick) return
  if (scalarOf(yamlGet(doc, ['model', 'provider'])) !== PROVIDER) fail('ADAPTER_CONFIG_MALFORMED')
  if (scalarOf(yamlGet(doc, ['model', 'default'])) !== model) fail('ADAPTER_CONFIG_MALFORMED')
}

export const hermes = {
  id: 'hermes',
  name: 'Hermes Agent',
  format: 'yaml',
  path: hermesPath,
  detect(ctx) {
    let dir
    try { dir = hermesDir(ctx) } catch { return false }
    if (isFile(hermesPath(ctx))) return true
    if (agentDir(dir)) return true
    return onPath(ctx, ['hermes', 'hermes-agent'])
  },
  apply(ctx) {
    const file = hermesPath(ctx)
    const { url, key } = gatewayOf(ctx)
    const model = modelId(ctx)
    const others = hermesOthers(ctx, path.dirname(file))

    // every file is read and checked before the first write, so a profile
    // magpie cannot edit refuses the whole connect
    const docs = [file, ...others].map(target => loadYaml(target))
    for (const doc of docs) {
      if (doc.root && doc.root.kind !== 'map') fail('ADAPTER_CONFIG_SCHEMA')
      checkShape(doc)
    }

    const wants = docs.map((doc, index) => edit(doc, { url, key, model, pick: index === 0 }))
    docs.forEach((doc, index) => verify(doc, wants[index], model, index === 0))

    const entries = docs.map(doc => ({ file: doc.file, format: 'yaml', before: snapshotFile(doc.file) }))
    try {
      for (const doc of docs) writeConfigText(doc.file, renderYaml(doc))
    } catch (error) {
      for (const entry of [...entries].reverse()) restoreFile(entry.before)
      throw error
    }
    return entries
  },
}

export default hermes
