/**
 * OpenHanako, ported from Magpie's internal/agent/hanako.go (revision
 * 3bf298e7, MIT).
 *
 * OpenHanako keeps what it knows under $HANA_HOME ("~" resolved against the
 * home folder, else ~/.hanako): provider-catalog.json holds the providers it
 * reaches, agents/<id>/config.yaml an agent's settings, and
 * user/preferences.json the agent it opens on (primaryAgent, else the first
 * agent with a config, by name).
 *
 * Magpie is one provider there, "magpie", spoken to as chat completions at
 * the gateway's /v1, its models the catalog's; choosing one makes it the
 * primary agent's chat model (models.chat {id, provider}). This port writes
 * the files OpenHanako reads at start-up and keeps every byte it does not
 * own: the catalog's other providers, version, capabilities and meta, and
 * the agent config's comments and other keys. The agent config is edited by
 * a bounded block-mapping editor that refuses tabs, anchors, aliases, tags,
 * flow collections and multi-document files rather than guessing, and its
 * result is read back before the first write.
 *
 * Since 1.0 OpenHanako seals the catalog under a key its desktop app keeps
 * in the system keychain ("HANA-SECRET-1.AES-256-GCM.…"), so only it can
 * read or write it. A sealed catalog is never written: Magpie's definition
 * then lives in provider-plugins/magpie/providers/magpie.json, all but the
 * key, which stays sealed; with no such plugin only OpenHanako running can
 * add the provider, so the connect is refused with ADAPTER_UNSUPPORTED.
 * OpenHanako's local API (PUT /api/config, PUT /api/agents/:id/config) is
 * not spoken here: the adapter contract has no asynchronous client, and its
 * model reload cannot be awaited from apply.
 *
 * Differences from Go: models are written with the id, the name, image:false
 * and reasoning:false and no window, output limit or levels, which is Go's
 * entry for a model whose catalog row it has none of; and the key is the
 * runtime's gateway key (Go mints OpenHanako's own, agentKey).
 */
import fs from 'node:fs'
import path from 'node:path'
import { editConfig } from '../../../local-hub/agents/formats.mjs'
import { restoreFile, snapshotFile, writeConfigText } from '../helpers.mjs'

const fail = code => { throw Object.assign(new Error(code), { code }) }
const unsupported = detail => {
  throw Object.assign(new Error(`hanako: ${detail}`), { code: 'ADAPTER_UNSUPPORTED' })
}
const malformed = detail => {
  throw Object.assign(new Error(`hanako: ${detail}`), { code: 'ADAPTER_CONFIG_MALFORMED' })
}

const PROVIDER = 'magpie'
const SEALED = 'HANA-SECRET-'
const MAX_CONFIG = 2 * 1024 * 1024
const LEFTOVER = new Set(['logs', 'log', 'debug', 'diagnostics', 'cache'])
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)

function isDirectory(target) {
  try { return fs.statSync(target).isDirectory() } catch { return false }
}

// agentDir (agent.go): a folder an agent itself made. Skill installers make
// <folder>/skills for every agent they know, installed or not; a folder
// holding nothing else is theirs.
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

// hanakoHome is $HANA_HOME ("~" and "~/..." resolved against the home
// folder, else an absolute path) or ~/.hanako.
export function hanakoHome(ctx) {
  const raw = ctx.env?.HANA_HOME
  if (typeof raw === 'string' && raw !== '') {
    if (raw === '~') return path.resolve(ctx.home)
    if (raw.startsWith('~/') || raw.startsWith('~\\')) return path.resolve(ctx.home, raw.slice(2))
    if (path.isAbsolute(raw)) return path.resolve(raw)
  }
  return path.join(ctx.home, '.hanako')
}

export function hanakoCatalogPath(ctx) {
  return path.join(hanakoHome(ctx), 'provider-catalog.json')
}

export function hanakoPluginDir(home) {
  return path.join(home, 'provider-plugins', PROVIDER)
}

function readText(file) {
  let text
  try { text = fs.readFileSync(file, 'utf8') } catch (error) {
    if (error.code === 'ENOENT') return ''
    throw error
  }
  if (text.length > MAX_CONFIG) fail('ADAPTER_CONFIG_TOO_LARGE')
  return text
}

// hanakoSealed reports whether OpenHanako has sealed its catalog under its
// keychain's key, so that only it can read or write it.
function sealed(text) {
  return text.replace(/^\uFEFF/, '').trim().startsWith(SEALED)
}

function at(value, keys) {
  let node = value
  for (const key of keys) {
    if (!isObject(node) || !Object.hasOwn(node, key)) return undefined
    node = node[key]
  }
  return node
}

// hanakoAgent is the agent OpenHanako opens on: primaryAgent, if it has a
// config, else the first agent that does, as its engine picks at start-up.
function hanakoAgent(dir) {
  const agents = path.join(dir, 'agents')
  const has = id => {
    if (typeof id !== 'string' || id === '' || /[\\/]/.test(id)) return false
    try { return fs.statSync(path.join(agents, id, 'config.yaml')).isFile() } catch { return false }
  }
  let primary
  try {
    const prefs = JSON.parse(fs.readFileSync(path.join(dir, 'user', 'preferences.json'), 'utf8'))
    primary = isObject(prefs) ? prefs.primaryAgent : undefined
  } catch {}
  if (has(primary)) return primary
  let names
  try { names = fs.readdirSync(agents).sort() } catch { return '' }
  for (const name of names) {
    if (has(name)) return name
  }
  return ''
}

// ---- bounded YAML block-mapping editor ------------------------------------

function splitLines(text) {
  const lines = []
  const pattern = /[^\n]*\n|[^\n]+$/g
  let match
  while ((match = pattern.exec(text)) !== null) {
    const raw = match[0]
    const ending = raw.endsWith('\r\n') ? '\r\n' : raw.endsWith('\n') ? '\n' : ''
    lines.push({ raw: ending === '' ? raw : raw.slice(0, -ending.length), ending })
    if (match.index === pattern.lastIndex) break
  }
  return lines
}

function detectEol(lines) {
  const endings = lines.map(line => line.ending).filter(Boolean)
  return endings.length > 0 && endings.every(ending => ending === '\r\n') ? '\r\n' : '\n'
}

function parseQuoted(text) {
  const quote = text[0]
  if (quote === '"') {
    let index = 1
    while (index < text.length) {
      if (text[index] === '\\') { index += 2; continue }
      if (text[index] === '"') {
        try { return { value: JSON.parse(text.slice(0, index + 1)), end: index + 1 } } catch { return null }
      }
      index++
    }
    return null
  }
  let index = 1
  let value = ''
  while (index < text.length) {
    if (text[index] === "'") {
      if (text[index + 1] === "'") { value += "'"; index += 2; continue }
      return { value, end: index + 1 }
    }
    value += text[index]
    index++
  }
  return null
}

function mappingColon(text) {
  for (let index = 0; index < text.length; index++) {
    const char = text[index]
    if (char === '#' && (index === 0 || text[index - 1] === ' ' || text[index - 1] === '\t')) return -1
    if (char === ':' && (index + 1 === text.length || text[index + 1] === ' ' || text[index + 1] === '\t')) return index
  }
  return -1
}

function parseMappingHeader(content) {
  if (content === '') return null
  const first = content[0]
  if ('[]{},&*!|>%@`'.includes(first)) return null
  if (first === '-' && (content.length === 1 || /\s/.test(content[1]))) return null
  let key
  let rest
  if (first === '"' || first === "'") {
    const quoted = parseQuoted(content)
    if (!quoted) return null
    let index = quoted.end
    while (content[index] === ' ' || content[index] === '\t') index++
    if (content[index] !== ':') return null
    key = quoted.value
    rest = content.slice(index + 1)
  } else {
    const colon = mappingColon(content)
    if (colon <= 0) return null
    key = content.slice(0, colon).trimEnd()
    rest = content.slice(colon + 1)
  }
  if (key === '' || key.startsWith('? ') || key.includes('#')) return null
  return { key, rest }
}

function findComment(text) {
  for (let index = 0; index < text.length; index++) {
    if (text[index] === '#' && (index === 0 || text[index - 1] === ' ' || text[index - 1] === '\t')) return index
  }
  return -1
}

function classifyValue(rest) {
  const value = rest.replace(/^[ \t]+/, '')
  if (value === '' || value.startsWith('#')) return { kind: 'block' }
  const first = value[0]
  if (first === '|' || first === '>') return { kind: 'opaque' }
  if (first === '{' || first === '[') return { kind: 'flow' }
  if (first === '&' || first === '*' || first === '!') return { kind: 'complex' }
  if (first === '-' && (value.length === 1 || /\s/.test(value[1]))) return { kind: 'complex' }
  if (first === '"' || first === "'") {
    const quoted = parseQuoted(value)
    if (!quoted) return { kind: 'complex' }
    const tail = value.slice(quoted.end).replace(/^[ \t]+/, '')
    if (tail !== '' && !tail.startsWith('#')) return { kind: 'complex' }
    return { kind: 'scalar', value: quoted.value }
  }
  const comment = findComment(value)
  const plain = (comment >= 0 ? value.slice(0, comment) : value).trimEnd()
  if (plain === '') return { kind: 'block' }
  return { kind: 'scalar', value: plain }
}

function parseDoc(text) {
  const lines = splitLines(text)
  const eol = detectEol(lines)
  const rows = lines.map((line, index) => {
    let raw = line.raw
    if (index === 0 && raw.startsWith('\uFEFF')) raw = raw.slice(1)
    let indent = 0
    while (raw[indent] === ' ') indent++
    const content = raw.slice(indent)
    return {
      index, indent, content,
      blank: content.trim() === '',
      comment: content.startsWith('#'),
      tabbed: content.startsWith('\t'),
    }
  })
  const meaningful = rows.filter(row => !row.blank && !row.comment)
  const rootIndent = meaningful.length > 0 ? meaningful[0].indent : 0
  const entries = []
  let last = null
  for (const row of meaningful) {
    if (row.tabbed) unsupported('YAML indented with a tab is not edited')
    if (row.indent === rootIndent) {
      if (row.content === '---' || row.content === '...' || row.content.startsWith('%')) {
        unsupported('multi-document YAML or a directive is not edited')
      }
      const header = parseMappingHeader(row.content)
      if (!header) malformed(`line ${row.index + 1}: expected a block mapping key`)
      if (entries.some(entry => entry.key === header.key)) malformed(`line ${row.index + 1}: duplicate key ${header.key}`)
      last = { key: header.key, rest: header.rest, start: row.index, indent: row.indent, end: lines.length }
      entries.push(last)
    } else if (row.indent > rootIndent) {
      if (!last) malformed(`line ${row.index + 1}: an indented line starts the mapping`)
    } else {
      malformed(`line ${row.index + 1}: dedented past the top level`)
    }
  }
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index]
    entry.end = index + 1 < entries.length ? entries[index + 1].start : lines.length
    trimEnd(rows, entry)
    entry.value = classifyValue(entry.rest)
  }
  const insertIndex = entries.length > 0 ? entries[entries.length - 1].end : lines.length
  return { lines, rows, eol, rootIndent, entries, insertIndex }
}

// trimEnd drops trailing blank lines and comments that belong to the level
// above, as goose's editor does.
function trimEnd(rows, entry) {
  while (entry.end > entry.start + 1) {
    const row = rows[entry.end - 1]
    if (row.blank || (row.comment && row.indent <= entry.indent)) entry.end--
    else break
  }
}

// blockEntries are the block mapping entries between start and end at
// indent, each ending where the next one starts.
function blockEntries(doc, start, end, indent, label) {
  const entries = []
  for (let index = start + 1; index < end; index++) {
    const row = doc.rows[index]
    if (row.blank || row.comment) continue
    if (row.tabbed) unsupported('YAML indented with a tab is not edited')
    if (row.indent < indent) malformed(`line ${row.index + 1}: unexpected dedent under ${label}`)
    if (row.indent > indent) continue
    const header = parseMappingHeader(row.content)
    if (!header) malformed(`line ${row.index + 1}: expected a field of ${label}`)
    if (entries.some(entry => entry.key === header.key)) malformed(`line ${row.index + 1}: duplicate ${label}.${header.key}`)
    entries.push({ key: header.key, rest: header.rest, start: row.index, indent, end, value: classifyValue(header.rest) })
  }
  for (let index = 0; index < entries.length; index++) {
    entries[index].end = index + 1 < entries.length ? entries[index + 1].start : end
    trimEnd(doc.rows, entries[index])
  }
  return entries
}

// childIndent is the indent of the first line inside entry, or indent + 2.
function childIndent(doc, entry) {
  for (let index = entry.start + 1; index < entry.end; index++) {
    const row = doc.rows[index]
    if (row.blank || row.comment) continue
    if (row.tabbed) unsupported('YAML indented with a tab is not edited')
    if (row.indent <= entry.indent) malformed(`line ${row.index + 1}: ${entry.key} is not indented`)
    return row.indent
  }
  return entry.indent + 2
}

function spliceLines(doc, from, to, added) {
  const lines = doc.lines.map(line => ({ raw: line.raw, ending: line.ending }))
  if (added.length > 0 && from > 0 && lines[from - 1].ending === '') lines[from - 1].ending = doc.eol
  const inserted = added.map(raw => ({ raw, ending: doc.eol }))
  if (inserted.length > 0 && from === 0 && lines[0]?.raw.startsWith('\uFEFF')) inserted[0].raw = `\uFEFF${inserted[0].raw}`
  lines.splice(from, to - from, ...inserted)
  return lines.map(line => line.raw + line.ending).join('')
}

function yamlLiteral(value) {
  const text = String(value)
  if (/^[A-Za-z0-9._/-]+$/.test(text)
    && !/^(?:true|false|null|yes|no|on|off|~)$/i.test(text)
    && !/^\d+(?:\.\d+)?$/.test(text)) {
    return text
  }
  return JSON.stringify(text)
}

// chatEdit sets models.chat to {id: model, provider: magpie}, replacing the
// block it was in and leaving every other key where it was.
function chatEdit(text, model) {
  const doc = parseDoc(text)
  const models = doc.entries.find(entry => entry.key === 'models')
  const idLiteral = yamlLiteral(model)
  const linesAt = indent => [
    `${' '.repeat(indent)}chat:`,
    `${' '.repeat(indent + 2)}id: ${idLiteral}`,
    `${' '.repeat(indent + 2)}provider: ${PROVIDER}`,
  ]
  if (!models) {
    return spliceLines(doc, doc.insertIndex, doc.insertIndex, [
      `${' '.repeat(doc.rootIndent)}models:`,
      ...linesAt(doc.rootIndent + 2),
    ])
  }
  if (models.value.kind !== 'block') unsupported('models is not a block mapping')
  const indent = childIndent(doc, models)
  const entries = blockEntries(doc, models.start, models.end, indent, 'models')
  const chat = entries.find(entry => entry.key === 'chat')
  if (!chat) return spliceLines(doc, models.end, models.end, linesAt(indent))
  return spliceLines(doc, chat.start, chat.end, linesAt(chat.indent))
}

// chatOf reads models.chat {id, provider} back for the check before a
// write; null when the mapping is not there.
function chatOf(text) {
  const doc = parseDoc(text)
  const models = doc.entries.find(entry => entry.key === 'models')
  if (!models || models.value.kind !== 'block') return null
  const indent = childIndent(doc, models)
  const entries = blockEntries(doc, models.start, models.end, indent, 'models')
  const chat = entries.find(entry => entry.key === 'chat')
  if (!chat || chat.value.kind !== 'block') return null
  const fields = blockEntries(doc, chat.start, chat.end, childIndent(doc, chat), 'models.chat')
  const read = name => {
    const field = fields.find(entry => entry.key === name)
    return field && field.value.kind === 'scalar' ? field.value.value : undefined
  }
  return { id: read('id'), provider: read('provider') }
}

// ---- files ----------------------------------------------------------------

function providerEntry(base, key, model) {
  return {
    display_name: PROVIDER,
    base_url: `${base}/v1`,
    api: 'openai-completions',
    api_key: key,
    // image and reasoning are always said: an entry saved over an older one
    // keeps what the new one leaves out (hanakoProvider)
    models: [{ id: model, name: model, image: false, reasoning: false }],
  }
}

function pluginFile(home) {
  return path.join(hanakoPluginDir(home), 'providers', `${PROVIDER}.json`)
}

// pluginFiles lists what removing Magpie's plugin folder would take away,
// so the journal can put every file back on disconnect.
function pluginFiles(home) {
  const root = hanakoPluginDir(home)
  const files = []
  const walk = current => {
    let entries
    try { entries = fs.readdirSync(current, { withFileTypes: true }) } catch (error) {
      if (error.code === 'ENOENT') return
      throw error
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile()) files.push(full)
      else unsupported("a link in OpenHanako's magpie plugin is not removed")
    }
  }
  walk(root)
  return files
}

function catalogText(current, entry) {
  let text = current
  if (text.trim() === '') text = '{\n  "catalogVersion": 2,\n  "providers": {}\n}\n'
  text = editConfig(text, 'json', ['providers', PROVIDER], entry)
  let value
  try { value = JSON.parse(text) } catch { malformed('the catalog was not JSON after the edit') }
  const deleted = at(value, ['meta', 'deletedProviders'])
  if (Array.isArray(deleted) && deleted.includes(PROVIDER)) {
    text = editConfig(text, 'json', ['meta', 'deletedProviders'], deleted.filter(id => id !== PROVIDER))
  }
  return text
}

export const hanako = {
  id: 'hanako',
  name: 'OpenHanako',
  format: 'json',
  path: hanakoCatalogPath,
  detect(ctx) {
    try { if (fs.statSync(hanakoCatalogPath(ctx)).isFile()) return true } catch {}
    return agentDir(hanakoHome(ctx))
  },
  apply(ctx) {
    const baseUrl = ctx.gateway?.baseUrl
    const key = ctx.gateway?.key
    if (typeof baseUrl !== 'string' || baseUrl === '' || /[\0\r\n]/.test(baseUrl)) fail('ADAPTER_GATEWAY_UNAVAILABLE')
    if (typeof key !== 'string' || key === '' || /[\0\r\n]/.test(key)) fail('ADAPTER_GATEWAY_UNAVAILABLE')
    const model = ctx.model
    if (typeof model !== 'string' || model.trim() === '' || /[\0\r\n]/.test(model)) fail('ADAPTER_MODEL_INVALID')
    const base = baseUrl.replace(/\/+$/, '')

    const home = hanakoHome(ctx)
    const catalog = path.join(home, 'provider-catalog.json')
    const catalogBefore = readText(catalog)
    const isSealed = sealed(catalogBefore)
    if (!isSealed && catalogBefore.trim() !== '') {
      let value
      try { value = JSON.parse(catalogBefore) } catch { fail('ADAPTER_CONFIG_MALFORMED') }
      if (!isObject(value)) fail('ADAPTER_CONFIG_MALFORMED')
      if (value.providers !== undefined && !isObject(value.providers)) fail('ADAPTER_CONFIG_MALFORMED')
    }

    // an agent is needed for the model to be set on: with none, Go refuses
    // rather than write a provider no agent can use
    const agent = hanakoAgent(home)
    if (agent === '') {
      throw Object.assign(new Error('hanako: OpenHanako has no agent yet — open it once to make one'), {
        code: 'ADAPTER_TARGET_MISSING',
      })
    }
    const config = path.join(home, 'agents', agent, 'config.yaml')
    const configBefore = readText(config)
    const nextConfig = chatEdit(configBefore, model)
    const chat = chatOf(nextConfig)
    if (!chat || chat.id !== model || chat.provider !== PROVIDER) malformed('models.chat was not written')

    const entry = providerEntry(base, key, model)
    const touched = []
    let nextCatalog = null
    let nextPlugin = null
    if (isSealed) {
      const file = pluginFile(home)
      let text
      try { text = fs.readFileSync(file, 'utf8') } catch {
        unsupported('OpenHanako keeps its providers encrypted, so Magpie can only be added to it while OpenHanako runs: open OpenHanako and try again')
      }
      nextPlugin = editConfig(text, 'json', ['displayName'], entry.display_name)
      nextPlugin = editConfig(nextPlugin, 'json', ['defaultBaseUrl'], entry.base_url)
      nextPlugin = editConfig(nextPlugin, 'json', ['defaultApi'], entry.api)
      nextPlugin = editConfig(nextPlugin, 'json', ['models'], entry.models)
    } else {
      nextCatalog = catalogText(catalogBefore, entry)
    }

    // every touched file is snapshotted before the first write; a stale
    // plugin (an older Magpie's, or one OpenHanako moved the definition
    // into) goes, or its models would be kept beside the new ones
    const stale = isSealed ? [] : pluginFiles(home)
    const snapshots = []
    const snap = file => { const before = snapshotFile(file); snapshots.push(before); return before }
    const configBeforeBytes = snap(config)
    const catalogBeforeBytes = isSealed ? null : snap(catalog)
    const pluginBeforeBytes = isSealed ? snap(pluginFile(home)) : null
    const staleBytes = stale.map(file => snap(file))

    try {
      writeConfigText(config, nextConfig)
      if (isSealed) writeConfigText(pluginFile(home), nextPlugin)
      else writeConfigText(catalog, nextCatalog)
      if (stale.length > 0) fs.rmSync(hanakoPluginDir(home), { recursive: true, force: true })
    } catch (error) {
      for (const before of [...snapshots].reverse()) restoreFile(before)
      throw error
    }

    touched.push({ file: config, format: 'yaml', before: configBeforeBytes })
    if (isSealed) touched.push({ file: pluginFile(home), format: 'json', before: pluginBeforeBytes })
    else touched.push({ file: catalog, format: 'json', before: catalogBeforeBytes })
    // the files the plugin folder lost come back on disconnect
    for (let index = 0; index < stale.length; index++) {
      touched.push({ file: stale[index], format: 'json', before: staleBytes[index] })
    }
    return touched
  },
}

export default hanako
