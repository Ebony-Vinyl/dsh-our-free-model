/**
 * DeepSeek Harness, ported from Magpie's internal/agent/dsh.go (revision
 * 3bf298e7, MIT), with the DS Bot app's own dsh home (dsbot.go) on the same
 * wiring.
 *
 * dsh reads a YAML patch list per profile ($DSH_HOME/profiles/<name>/
 * cordis.patch.yml). Magpie puts its route among the custom providers of the
 * `llm-pi-ai` entry, starts new sessions on that route through
 * `agent-default-model`, and keeps the gateway key where dsh resolves it:
 * $DSH_HOME/.env and dsh's own key store, .credentials.yaml (refs). Since
 * dsh 0.2 the CLI imports settings.yaml into a profile once and renames it,
 * but deepseek-acp reads settings.yaml and nothing else, so the route is
 * written there too while the profiles have it.
 *
 * The patch list is edited as text, entry by entry: only the `llm-pi-ai` and
 * `agent-default-model` entries magpie owns are rewritten; every other entry,
 * every other provider under `providers`, and every comment outside the
 * rewritten block keeps its bytes. YAML this editor cannot read safely
 * (anchors, aliases, flow collections, block scalars, tabs in indentation,
 * multi-document files, an entry that is not a mapping) is refused before
 * anything is written. dsh before 0.1.5 wrote the same patch list into
 * config.yaml with its own llm-deepseek row taken over; that layout is not
 * ported and such a home is refused.
 *
 * The catalog fields dsh can use per model (contextWindow, maxTokens, input,
 * reasoningEfforts, per-model compat) come from Magpie's catalog, which this
 * runtime does not carry: a model is written with its id and name only, so
 * dsh takes its own defaults for the window and offers no thinking levels
 * until the catalog is available. Per-model compat switches a user added in
 * dsh's Models page are carried over on the same protocol, as dshKeepCompat
 * does, and so is a streamIdleTimeoutMs already on the route.
 */
import fs from 'node:fs'
import path from 'node:path'
import { adapterPath, snapshotFile, writeConfigText } from '../helpers.mjs'

const fail = code => { throw Object.assign(new Error(code), { code }) }
const MAX_CONFIG = 2 * 1024 * 1024

const MARK = '# magpie'
const KEY_REF = 'MAGPIE_GATEWAY_KEY'
const OLD_KEY_REF = 'MAGPIE_API_KEY'
const PI_ROW = 'llm-pi-ai'
const PI_PLUGIN = '@deepseek-ai/dsh-llm-pi-ai'
const PROVIDER = 'magpie'
const IDLE_KEY = 'streamIdleTimeoutMs'
const IDLE_WAIT = 600000
// dshKinds: magpie's route per wire protocol. This runtime knows no model's
// native API, so a model always lands on the first and the other two are
// cleared, as dshPutProviders does for a route left with no models.
const ROUTE_KEYS = ['magpie', 'magpie-responses', 'magpie-anthropic']
const APIS = ['openai-completions', 'openai-responses', 'anthropic-messages']
const PROFILE_TEMPLATE = '# Your patch layer for this dsh profile, applied after every bundle layer:\n'
  + '# a top-level YAML array of loader patch entries (id-targeted config\n'
  + '# overrides, disables, and insert lists; `!!js` expressions allowed).\n'
  + '[]\n'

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
        node = parseNode(lines, next, end, nextIndent, null)
        lineTo = node.end
      } else if (nextIndent === indent && /^-(\s|$)/.test(lines[next].slice(indent))) {
        node = parseSeq(lines, next, end, indent, null)
        lineTo = node.end
      }
    }
  } else {
    if (/^[|>&*!]/.test(trimmed) || (/^[[{]/.test(trimmed) && !/^\[\s*\]$|^\{\s*\}$/.test(trimmed))) {
      fail('ADAPTER_CONFIG_UNSUPPORTED')
    }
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

function parseSeq(lines, index, end, indent, override) {
  const node = { kind: 'seq', indent, start: index, end: index, items: [] }
  let i = index
  while (i < end) {
    const raw = lineAt(lines, i, override)
    if (isGap(raw)) { i++; override = null; continue }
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
      let child = null
      if (next < end && indentOf(lines[next]) > indent) {
        child = parseNode(lines, next, end, indentOf(lines[next]), null)
      }
      item = { kind: 'item', start: i, end: child ? child.end : i + 1, node: child }
    } else if (findColon(rest, 0) >= 0) {
      const childIndent = indent + 1 + space.length
      const text = `${pad(childIndent)}${rest}`
      const child = parseMap(lines, i, end, childIndent, { index: i, text })
      item = { kind: 'item', start: i, end: child.end, node: child }
    } else {
      if (/^[|>&*!]/.test(rest) || (/^[[{]/.test(rest) && !/^\[\s*\]$|^\{\s*\}$/.test(rest))) fail('ADAPTER_CONFIG_UNSUPPORTED')
      item = { kind: 'item', start: i, end: i + 1, node: { kind: 'scalar', value: rest, start: i, end: i + 1, indent } }
    }
    node.items.push(item)
    node.end = item.end
    i = item.end
    override = null
  }
  return node
}

function parseNode(lines, index, end, indent, override) {
  const raw = lineAt(lines, index, override)
  if (/^-(\s|$)/.test(raw.slice(indentOf(raw)))) return parseSeq(lines, index, end, indent, override)
  return parseMap(lines, index, end, indent, override)
}

export function parseYamlLines(lines) {
  const end = lines.length
  let i = 0
  while (i < end && isGap(lines[i])) i++
  if (i >= end) return null
  if (/^---\s*$/.test(lines[i])) {
    i++
    while (i < end && isGap(lines[i])) i++
    if (i >= end) return null
  }
  if (/^\[\s*\]\s*$/.test(lines[i])) {
    return { kind: 'seq', indent: 0, start: i, end: i + 1, items: [], empty: true }
  }
  const node = parseNode(lines, i, end, indentOf(lines[i]), null)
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
    if (error.code === 'ENOENT') return { file, exists: false, text: '', eol: '\n', trailing: true, lines: [], root: null }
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

export function renderYaml(doc) {
  if (doc.lines.length === 0) return ''
  return doc.lines.join(doc.eol) + (doc.trailing ? doc.eol : '')
}

export function yamlScalar(value) {
  const text = String(value)
  if (/^[A-Za-z_][A-Za-z0-9_.\/@+-]*$/.test(text) && !/^(true|false|null|yes|no|on|off|~)$/i.test(text)) return text
  return JSON.stringify(text)
}

function findEntry(node, key) {
  if (!node || node.kind !== 'map') return null
  return node.entries.find(entry => entry.key === key) ?? null
}

function emitPath(keys, block, baseIndent) {
  const out = [`${pad(baseIndent)}${yamlScalar(keys[0])}:`]
  if (keys.length > 1) return out.concat(emitPath(keys.slice(1), block, baseIndent + 2))
  if (!Array.isArray(block)) return [`${pad(baseIndent)}${yamlScalar(keys[0])}: ${block}`]
  for (const line of block) out.push(`${pad(baseIndent + 2)}${line}`)
  return out
}

function reparse(doc) {
  doc.root = parseYamlLines(doc.lines)
  return doc.root
}

/** Sets keys under node to a block (unindented lines) or a scalar. */
export function yamlSetIn(doc, node, keys, value) {
  const block = Array.isArray(value) ? value : String(value)
  if (!node) {
    doc.lines.splice(doc.lines.length, 0, ...emitPath(keys, block, 0))
    doc.trailing = true
    return
  }
  for (let k = 0; k < keys.length; k++) {
    if (!node || node.kind !== 'map') fail('ADAPTER_CONFIG_SCHEMA')
    const entry = findEntry(node, keys[k])
    const last = k === keys.length - 1
    if (!entry || (!last && (!entry.node || entry.node.kind !== 'map'))) {
      const insert = emitPath(keys.slice(k), block, node.indent)
      if (entry) doc.lines.splice(entry.start, entry.lineTo - entry.start, ...insert)
      else doc.lines.splice(node.end, 0, ...insert)
      doc.trailing = true
      return
    }
    if (last) {
      const head = `${pad(node.indent)}${entry.keyText}:`
      const tail = entry.comment ? ` ${entry.comment}` : ''
      const replacement = Array.isArray(block)
        ? [head + tail, ...block.map(line => `${pad(node.indent + 2)}${line}`)]
        : [`${head} ${block}${tail}`]
      doc.lines.splice(entry.start, entry.lineTo - entry.start, ...replacement)
      return
    }
    node = entry.node
  }
}

/** Sets keys from the document root. */
export function yamlSet(doc, keys, value) {
  const root = reparse(doc)
  if (!root) {
    doc.lines = emitPath(keys, Array.isArray(value) ? value : String(value), 0)
    doc.trailing = true
    return
  }
  yamlSetIn(doc, root, keys, value)
}

/** Removes keys, and the block under them, when present. */
export function yamlDelIn(doc, node, keys) {
  let current = node
  for (let k = 0; k < keys.length; k++) {
    const entry = findEntry(current, keys[k])
    if (!entry) return false
    if (k === keys.length - 1) {
      doc.lines.splice(entry.start, entry.lineTo - entry.start)
      return true
    }
    current = entry.node
  }
  return false
}

export function yamlDel(doc, keys) {
  return yamlDelIn(doc, reparse(doc), keys)
}

/** The parsed node at keys, reparsing first so it reflects every edit. */
export function yamlGet(doc, keys) {
  return getIn(reparse(doc), keys)
}

export function getIn(node, keys) {
  for (const key of keys) {
    const entry = findEntry(node, key)
    if (!entry) return null
    node = entry.node
  }
  return node
}

/** The raw lines of the entry at keys, as the file has them. */
export function yamlRawLines(doc, keys) {
  let node = reparse(doc)
  for (let k = 0; k < keys.length; k++) {
    const entry = findEntry(node, keys[k])
    if (!entry) return null
    if (k === keys.length - 1) return doc.lines.slice(entry.start, entry.lineTo)
    node = entry.node
  }
  return null
}

/** dshParse: the entries of a patch list, by their first id line. */
export function patchItems(doc) {
  const root = reparse(doc)
  if (!root) return []
  if (root.kind !== 'seq') fail('ADAPTER_CONFIG_MALFORMED')
  return root.items.map(item => {
    let id = ''
    let magpie = false
    if (item.node && item.node.kind === 'map') {
      const entry = findEntry(item.node, 'id')
      if (entry && entry.node && entry.node.kind === 'scalar') {
        id = entry.node.value.replace(/^['"]|['"]$/g, '')
        magpie = /#\s*magpie\s*$/.test(doc.lines[entry.start])
      }
    }
    return { id, magpie, start: item.start, end: item.end, node: item.node }
  })
}

export function findPatchItem(doc, id) {
  const items = patchItems(doc)
  for (let i = items.length - 1; i >= 0; i--) if (items[i].id === id) return items[i]
  return null
}

export function appendPatchItem(doc, lines) {
  const root = reparse(doc)
  if (!root) {
    doc.lines = [...lines]
    doc.trailing = true
    return
  }
  if (root.kind !== 'seq') fail('ADAPTER_CONFIG_MALFORMED')
  if (root.empty) {
    doc.lines.splice(root.start, 1, ...lines)
    doc.trailing = true
    return
  }
  doc.lines.splice(root.end, 0, ...lines)
  doc.trailing = true
}

/* ------------------------------------------------------------------ *
 * dsh wiring
 * ------------------------------------------------------------------ */

export function dshDir(ctx) {
  const custom = ctx.env?.DSH_HOME
  if (typeof custom === 'string' && custom.trim() !== '') return path.resolve(custom)
  return path.join(ctx.home, '.dsh')
}

export function dshProfiles(dir) {
  let names
  try { names = fs.readdirSync(path.join(dir, 'profiles'), { withFileTypes: true }) } catch { return [] }
  const files = []
  for (const entry of names) {
    if (!entry.isDirectory()) continue
    const file = path.join(dir, 'profiles', entry.name, 'cordis.patch.yml')
    try { if (fs.statSync(file).isFile()) files.push(file) } catch {}
  }
  files.sort((a, b) => {
    const nameA = path.basename(path.dirname(a))
    const nameB = path.basename(path.dirname(b))
    if (nameA === nameB) return 0
    if (nameA === 'web') return -1
    if (nameB === 'web') return 1
    return nameA < nameB ? -1 : 1
  })
  return files
}

function webFile(dir) {
  return path.join(dir, 'profiles', 'web', 'cordis.patch.yml')
}

function homePatch(dir) {
  return path.join(dir, 'cordis.patch.yml')
}

function gatewayOf(ctx) {
  const baseUrl = ctx.gateway?.baseUrl
  const key = ctx.gateway?.key
  if (typeof baseUrl !== 'string' || baseUrl === '' || /[\0\r\n]/.test(baseUrl)) fail('ADAPTER_GATEWAY_UNAVAILABLE')
  if (typeof key !== 'string' || key === '' || /[\0\r\n]/.test(key)) fail('ADAPTER_GATEWAY_UNAVAILABLE')
  return { url: baseUrl.replace(/\/+$/, ''), key }
}

function modelOf(ctx) {
  const model = ctx.model
  if (typeof model !== 'string' || model.trim() === '' || /[\0\r\n]/.test(model)) fail('ADAPTER_MODEL_INVALID')
  return model
}

function routeBlock({ model, v1, api, idle, compat }) {
  const lines = [
    `displayName: ${yamlScalar('Magpie')}`,
    `apiKeyEnv: ${KEY_REF}`,
    `api: ${api}`,
    `baseURL: ${yamlScalar(v1)}`,
    'models:',
    `  - id: ${yamlScalar(model)}`,
    `    name: ${yamlScalar(model)}`,
  ]
  if (compat && compat.length > 0) {
    lines.push('    compat:')
    for (const line of compat) lines.push(`      ${line.trim()}`)
  }
  lines.push(`${IDLE_KEY}: ${idle}`)
  return lines
}

function defaultBlock(model) {
  return [
    `- id: agent-default-model ${MARK}`,
    '  config:',
    `    provider: ${PROVIDER}`,
    `    model: ${yamlScalar(model)}`,
  ]
}

function scalarOf(node) {
  if (!node || node.kind !== 'scalar') return null
  const value = node.value
  if (value.startsWith('"')) { try { return JSON.parse(value) } catch { return value } }
  return value.replace(/^['"]|['"]$/g, '')
}

function routeApi(node) {
  const api = scalarOf(getIn(node, ['config', 'providers', PROVIDER, 'api']))
  return APIS.includes(api) ? api : 'openai-completions'
}

function routeIdle(node) {
  const value = scalarOf(getIn(node, ['config', 'providers', PROVIDER, IDLE_KEY]))
  return /^[0-9]+$/.test(value ?? '') ? Number(value) : IDLE_WAIT
}

function modelCompat(doc, node, model) {
  const models = getIn(node, ['config', 'providers', PROVIDER, 'models'])
  if (!models || models.kind !== 'seq') return null
  const current = getIn(node, ['config', 'providers', PROVIDER, 'api'])
  if (!APIS.includes(scalarOf(current))) return null
  for (const item of models.items) {
    if (!item.node || item.node.kind !== 'map') continue
    const id = findEntry(item.node, 'id')
    if (!id || !id.node || id.node.kind !== 'scalar' || scalarOf(id.node) !== model) continue
    const compat = findEntry(item.node, 'compat')
    if (!compat || !compat.node || compat.node.kind !== 'map') return null
    return doc.lines.slice(compat.start + 1, compat.lineTo)
  }
  return null
}

function editPatchList(doc, { model, v1 }) {
  const items = patchItems(doc)
  const route = items.filter(item => item.id === PI_ROW)
  const legacy = route.length === 0 ? items.find(item => item.id === 'llm-deepseek' && item.magpie) : null
  if (legacy) doc.lines.splice(legacy.start, legacy.end - legacy.start)
  if (route.length === 0) {
    appendPatchItem(doc, [
      `- id: ${PI_ROW} ${MARK}`,
      `  name: ${yamlScalar(PI_PLUGIN)}`,
      '  config:',
      '    providers:',
    ])
  }
  let target = findPatchItem(doc, PI_ROW)
  const existing = route.length > 0
  const api = existing ? routeApi(target.node) : 'openai-completions'
  const idle = existing ? routeIdle(target.node) : IDLE_WAIT
  const compat = existing ? modelCompat(doc, target.node, model) : null
  yamlSetIn(doc, target.node, ['config', 'providers', PROVIDER], routeBlock({ model, v1, api, idle, compat }))
  for (const key of ROUTE_KEYS.slice(1)) {
    target = findPatchItem(doc, PI_ROW)
    yamlDelIn(doc, target.node, ['config', 'providers', key])
  }
  const start = findPatchItem(doc, 'agent-default-model')
  if (start) doc.lines.splice(start.start, start.end - start.start, ...defaultBlock(model))
  else appendPatchItem(doc, defaultBlock(model))
}

function mirrorHome(doc, { model, profile }) {
  let route = findPatchItem(doc, PI_ROW)
  if (!route || !route.node || route.node.kind !== 'map' || !findEntry(route.node, 'config')) return false
  const api = routeApi(route.node)
  const idle = routeIdle(route.node)
  const compat = modelCompat(doc, route.node, model)
  yamlSetIn(doc, route.node, ['config', 'providers', PROVIDER], routeBlock({ model, v1: profile.v1, api, idle, compat }))
  for (const key of ROUTE_KEYS.slice(1)) {
    route = findPatchItem(doc, PI_ROW)
    yamlDelIn(doc, route.node, ['config', 'providers', key])
  }
  if (findPatchItem(doc, 'agent-default-model')) {
    const start = findPatchItem(doc, 'agent-default-model')
    doc.lines.splice(start.start, start.end - start.start, ...defaultBlock(model))
  }
  return true
}

function setEnvKey(text, key, value) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const lines = text === '' ? [] : text.replaceAll('\r\n', '\n').split('\n')
  if (lines.at(-1) === '') lines.pop()
  const pattern = new RegExp(`^\\s*(?:export\\s+)?${key}\\s*=`)
  const encoded = /[ #"'$\r\n]/.test(value)
    ? (/['\r\n]/.test(value) ? `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"` : `'${value}'`)
    : value
  let replaced = false
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!pattern.test(lines[i])) continue
    if (!replaced) { lines[i] = `${key}=${encoded}`; replaced = true } else lines.splice(i, 1)
  }
  if (!replaced) lines.push(`${key}=${encoded}`)
  return { text: `${lines.join(eol)}${eol}`, changed: true }
}

function readText(file) {
  try { return fs.readFileSync(file, 'utf8') } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

/**
 * Wires a dsh home: every profile's patch list, the home patch layer when it
 * already carries magpie's entries, settings.yaml, .env and .credentials.yaml.
 * Everything is parsed first: one unreadable patch list refuses the whole
 * connect, before any file is written.
 */
export function wireDsh(ctx, { dir, lead = '', fresh = null }) {
  const { url, key } = gatewayOf(ctx)
  const model = modelOf(ctx)
  const v1 = `${url}/v1`
  let files = dshProfiles(dir)
  if (files.length === 0) {
    const legacy = path.join(dir, 'config.yaml')
    if (readText(legacy) !== null) fail('ADAPTER_UNSUPPORTED')
    files = [fresh ?? webFile(dir)]
  }
  const patchDocs = files.map(file => {
    const doc = loadYaml(file)
    patchItems(doc) // refuse a list magpie cannot read before any write
    return doc
  })
  for (const doc of patchDocs) {
    if (!doc.exists) doc.lines = PROFILE_TEMPLATE.replace(/\r\n/g, '\n').split('\n').slice(0, -1)
    editPatchList(doc, { model, v1 })
  }

  const touched = new Map()
  const record = (file, doc) => touched.set(file, doc)
  for (const doc of patchDocs) record(doc.file, doc)

  const home = loadYaml(homePatch(dir))
  if (home.exists && home.root && mirrorHome(home, { model, profile: { v1 } })) record(home.file, home)

  const settingsFile = path.join(dir, 'settings.yaml')
  const settings = loadYaml(settingsFile)
  let writeSettings = false
  if (settings.root === null || settings.root.kind === 'map') {
    // a model picked in dsh 0.1.x is saved in settings.yaml and goes over the
    // patch list: picking one here takes over from it (dshSetLocked)
    const legacyStart = yamlGet(settings, ['agent-default-model'])
    if (legacyStart && legacyStart.kind === 'map') {
      yamlDel(settings, ['agent-default-model'])
      writeSettings = true
    }
    const pi = yamlGet(settings, [PI_ROW])
    if (!pi || pi.kind === 'map') {
      yamlSet(settings, [PI_ROW, 'providers', PROVIDER], routeBlock({
        model,
        v1,
        api: 'openai-completions',
        idle: IDLE_WAIT,
        compat: null,
      }))
      for (const other of ROUTE_KEYS.slice(1)) yamlDel(settings, [PI_ROW, 'providers', other])
      writeSettings = true
    }
  }

  const envFile = path.join(dir, '.env')
  const envText = readText(envFile) ?? ''
  const nextEnv = setEnvKey(envText, KEY_REF, key).text

  const credsFile = path.join(dir, '.credentials.yaml')
  const credsText = readText(credsFile)
  let credsDoc = null
  if (credsText === null || credsText.trim() === '') {
    credsDoc = loadYaml(credsFile)
    if (!credsDoc.exists) {
      credsDoc.lines = ['version: 1']
      credsDoc.trailing = true
      credsDoc.root = parseYamlLines(credsDoc.lines)
    }
    yamlSet(credsDoc, ['refs', KEY_REF], yamlScalar(key))
  } else {
    const doc = loadYaml(credsFile)
    if (scalarOf(yamlGet(doc, ['version'])) === '1') {
      yamlSet(doc, ['refs', KEY_REF], yamlScalar(key))
      credsDoc = doc
    }
  }

  const entries = []
  for (const doc of touched.values()) {
    const before = snapshotFile(doc.file)
    writeConfigText(doc.file, renderYaml(doc))
    entries.push({ file: doc.file, format: 'yaml', before })
  }
  if (writeSettings) {
    const before = snapshotFile(settings.file)
    writeConfigText(settings.file, renderYaml(settings))
    entries.push({ file: settings.file, format: 'yaml', before })
  }
  if (nextEnv !== envText) {
    const before = snapshotFile(envFile)
    writeConfigText(envFile, nextEnv)
    entries.push({ file: envFile, format: 'env', before })
  }
  if (credsDoc) {
    const before = snapshotFile(credsDoc.file)
    writeConfigText(credsDoc.file, renderYaml(credsDoc))
    entries.push({ file: credsDoc.file, format: 'yaml', before })
  }
  return entries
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

export const dsh = {
  id: 'dsh',
  name: 'DeepSeek Harness',
  format: 'yaml',
  path(ctx) {
    const dir = dshDir(ctx)
    const files = dshProfiles(dir)
    return files[0] ?? webFile(dir)
  },
  detect(ctx) {
    const dir = dshDir(ctx)
    try { if (fs.statSync(dir).isFile()) return false } catch {}
    try { if (fs.statSync(adapterPath(dsh, ctx)).isFile()) return true } catch {}
    try {
      return fs.readdirSync(dir).some(name => name !== 'skills' && name !== '.DS_Store')
    } catch {}
    return onPath(ctx, ['dsh', 'deepseek-harness'])
  },
  apply(ctx) {
    return wireDsh(ctx, { dir: dshDir(ctx) })
  },
}

export default dsh
