/**
 * Goose (Block's goose, CLI and desktop alike), ported from Magpie's
 * internal/agent/agents.go + goose.go (revision 3bf298e7, MIT).
 *
 * Goose reaches Magpie as a custom provider: custom_providers/magpie.json
 * beside config.yaml, whose DeclarativeProviderConfig names the gateway's
 * /v1, its key in an Authorization header and the selected model. The model
 * a session starts on lives in config.yaml in one of Goose's two layouts:
 * the flat GOOSE_PROVIDER / GOOSE_MODEL keys, or active_provider plus a
 * providers.<name>.model entry (goose.go: setGooseModel).
 *
 * This port writes both files. The YAML edit is a bounded block-mapping
 * editor, not a serializer: it splices only the lines it owns, keeps every
 * other byte (comments, extensions, other providers), and refuses anchors,
 * aliases, tags, flow collections, block scalars in the keys it edits,
 * multiple documents and tab indentation with ADAPTER_UNSUPPORTED before
 * writing anything. config.yaml's result is re-read and checked before the
 * first write.
 *
 * The provider JSON keeps the keys Goose's own editor carries that Magpie
 * does not write (timeout_seconds, toolshim, ...), an own display_name and
 * an own headers, as gooseProviderKept does. Per-model windows come from
 * Magpie's catalog, which this port does not carry; only reasoning, which
 * goose.go derives from the model id itself, is written.
 */
import fs from 'node:fs'
import path from 'node:path'
import { restoreFile, snapshotFile, writeConfigText } from '../helpers.mjs'

const fail = code => { throw Object.assign(new Error(code), { code }) }

const PROVIDER = 'magpie'
const MAX_CONFIG = 2 * 1024 * 1024
const GO_MAGIC = Buffer.from([0xff, 0x20, 0x47, 0x6f, 0x20, 0x62, 0x75, 0x69, 0x6c, 0x64, 0x69, 0x6e, 0x66, 0x3a])

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)

function malformed(detail) {
  const error = new Error(`goose: ${detail}`)
  error.code = 'ADAPTER_CONFIG_MALFORMED'
  throw error
}

function unsupported(detail) {
  const error = new Error(`goose: ${detail}`)
  error.code = 'ADAPTER_UNSUPPORTED'
  throw error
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
  if (typeof model !== 'string' || model.trim() === '') fail('ADAPTER_MODEL_REQUIRED')
  if (/[\0\r\n]/.test(model)) fail('ADAPTER_MODEL_INVALID')
  return model
}

function absoluteEnv(ctx, name) {
  const value = ctx.env?.[name]
  return typeof value === 'string' && value !== '' && path.isAbsolute(value) ? value : ''
}

// Goose's config folder as agents.go/gooseIn computes it: %APPDATA%\Block\
// goose\config on Windows when APPDATA is absolute, else <XDG_CONFIG_HOME or
// ~/.config>/goose. An unexpanded "~/.config" is ignored, as Go ignores it.
export function gooseConfigPath(ctx) {
  if (ctx.platform === 'win32') {
    const app = absoluteEnv(ctx, 'APPDATA')
    if (app !== '') return path.join(app, 'Block', 'goose', 'config', 'config.yaml')
  }
  const config = absoluteEnv(ctx, 'XDG_CONFIG_HOME') || path.join(ctx.home, '.config')
  return path.join(config, 'goose', 'config.yaml')
}

export function gooseProviderPathFor(configPath) {
  return path.join(path.dirname(configPath), 'custom_providers', `${PROVIDER}.json`)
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

function isDirectory(target) {
  try { return fs.statSync(target).isDirectory() } catch { return false }
}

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

function findOnPath(ctx, bin) {
  const dirs = String(ctx.env?.PATH ?? '').split(path.delimiter).filter(Boolean)
  const extensions = ctx.platform === 'win32'
    ? String(ctx.env?.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
    : ['']
  for (const dir of dirs) {
    for (const extension of extensions) {
      const candidate = path.join(dir, bin + extension)
      try { if (fs.statSync(candidate).isFile()) return candidate } catch {}
    }
  }
  return ''
}

// goProgram (agent.go): pressly's migration tool is also called goose, and
// it is a Go program; Block's goose is Rust.
function isGoProgram(file) {
  let fd
  try { fd = fs.openSync(file, 'r') } catch { return false }
  try {
    const chunk = Buffer.alloc(256 * 1024)
    let overlap = Buffer.alloc(0)
    for (;;) {
      const read = fs.readSync(fd, chunk, 0, chunk.length, null)
      if (read <= 0) return false
      const window = Buffer.concat([overlap, chunk.subarray(0, read)])
      if (window.includes(GO_MAGIC)) return true
      overlap = Buffer.from(window.subarray(Math.max(0, window.length - (GO_MAGIC.length - 1))))
    }
  } catch {
    return false
  } finally {
    try { fs.closeSync(fd) } catch {}
  }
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
    let i = 1
    while (i < text.length) {
      if (text[i] === '\\') { i += 2; continue }
      if (text[i] === '"') {
        try { return { value: JSON.parse(text.slice(0, i + 1)), end: i + 1 } } catch { return null }
      }
      i++
    }
    return null
  }
  let i = 1
  let value = ''
  while (i < text.length) {
    if (text[i] === "'") {
      if (text[i + 1] === "'") { value += "'"; i += 2; continue }
      return { value, end: i + 1 }
    }
    value += text[i]
    i++
  }
  return null
}

function mappingColon(text) {
  for (let i = 0; i < text.length; i++) {
    const char = text[i]
    if (char === '#' && (i === 0 || text[i - 1] === ' ' || text[i - 1] === '\t')) return -1
    if (char === ':' && (i + 1 === text.length || text[i + 1] === ' ' || text[i + 1] === '\t')) return i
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
    let i = quoted.end
    while (content[i] === ' ' || content[i] === '\t') i++
    if (content[i] !== ':') return null
    key = quoted.value
    rest = content.slice(i + 1)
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
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '#' && (i === 0 || text[i - 1] === ' ' || text[i - 1] === '\t')) return i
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

function parseYaml(text) {
  const lines = splitLines(text)
  const eol = detectEol(lines)
  const classified = lines.map((line, index) => {
    let raw = line.raw
    if (index === 0 && raw.startsWith('\uFEFF')) raw = raw.slice(1)
    let indent = 0
    while (raw[indent] === ' ') indent++
    const content = raw.slice(indent)
    return {
      index,
      indent,
      content,
      blank: content.trim() === '',
      comment: content.startsWith('#'),
      tabbed: content.startsWith('\t'),
    }
  })
  const meaningful = classified.filter(line => !line.blank && !line.comment)
  const rootIndent = meaningful.length > 0 ? meaningful[0].indent : 0
  const entries = []
  let last = null
  for (const line of meaningful) {
    if (line.tabbed) unsupported('YAML indented with a tab is not edited')
    if (line.indent === rootIndent) {
      if (line.content === '---' || line.content === '...' || line.content.startsWith('%')) {
        unsupported('multi-document YAML or a directive is not edited')
      }
      const parsed = parseMappingHeader(line.content)
      if (!parsed) malformed(`line ${line.index + 1}: expected a block mapping key`)
      if (entries.some(entry => entry.key === parsed.key)) malformed(`line ${line.index + 1}: duplicate key ${parsed.key}`)
      last = { key: parsed.key, rest: parsed.rest, start: line.index, indent: line.indent, end: lines.length }
      entries.push(last)
    } else if (line.indent > rootIndent) {
      if (!last) malformed(`line ${line.index + 1}: an indented line starts the mapping`)
    } else {
      malformed(`line ${line.index + 1}: dedented past the top level`)
    }
  }
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]
    entry.end = i + 1 < entries.length ? entries[i + 1].start : lines.length
    while (entry.end > entry.start + 1) {
      const line = classified[entry.end - 1]
      if (line.blank || (line.comment && line.indent <= entry.indent)) entry.end--
      else break
    }
    entry.value = classifyValue(entry.rest)
  }
  const insertIndex = entries.length > 0 ? entries[entries.length - 1].end : lines.length
  return { lines, classified, eol, rootIndent, entries, insertIndex }
}

function parseProviders(doc) {
  const entry = doc.entries.find(item => item.key === 'providers')
  if (!entry) return null
  if (entry.value.kind !== 'block') unsupported('providers is not a block mapping')
  const children = []
  for (let i = entry.start + 1; i < entry.end; i++) {
    const line = doc.classified[i]
    if (line.blank || line.comment) continue
    if (line.tabbed) unsupported('YAML indented with a tab is not edited')
    children.push(line)
  }
  if (children.length === 0) return { indent: entry.indent + 2, entries: [], end: entry.end }
  const indent = children[0].indent
  if (indent <= entry.indent) malformed(`line ${children[0].index + 1}: a provider is not indented`)
  const names = new Map()
  for (const line of children) {
    if (line.indent === indent) {
      const parsed = parseMappingHeader(line.content)
      if (!parsed) malformed(`line ${line.index + 1}: expected a provider name`)
      if (names.has(parsed.key)) malformed(`line ${line.index + 1}: duplicate provider ${parsed.key}`)
      names.set(parsed.key, {
        key: parsed.key, rest: parsed.rest, start: line.index, end: entry.end, indent,
        value: classifyValue(parsed.rest),
      })
    } else if (line.indent < indent) {
      malformed(`line ${line.index + 1}: unexpected dedent under providers`)
    }
  }
  const list = [...names.values()]
  for (let i = 0; i < list.length; i++) {
    const provider = list[i]
    provider.end = i + 1 < list.length ? list[i + 1].start : entry.end
    while (provider.end > provider.start + 1) {
      const line = doc.classified[provider.end - 1]
      if (line.blank || (line.comment && line.indent <= provider.indent)) provider.end--
      else break
    }
  }
  return { indent, entries: list, end: entry.end }
}

function providerFields(doc, provider) {
  const lines = []
  for (let i = provider.start + 1; i < provider.end; i++) {
    const line = doc.classified[i]
    if (line.blank || line.comment) continue
    lines.push(line)
  }
  if (lines.length === 0) return { indent: provider.indent + 2, fields: new Map() }
  const indent = lines[0].indent
  if (indent <= provider.indent) malformed(`line ${lines[0].index + 1}: a provider field is not indented`)
  const fields = new Map()
  let last = null
  for (const line of lines) {
    if (line.indent === indent) {
      const parsed = parseMappingHeader(line.content)
      if (!parsed) malformed(`line ${line.index + 1}: expected a provider field`)
      if (fields.has(parsed.key)) malformed(`line ${line.index + 1}: duplicate provider field ${parsed.key}`)
      last = {
        key: parsed.key, rest: parsed.rest, start: line.index, end: provider.end, indent,
        value: classifyValue(parsed.rest),
      }
      fields.set(parsed.key, last)
    } else if (line.indent < indent) {
      malformed(`line ${line.index + 1}: unexpected dedent in a provider`)
    } else if (!last) {
      malformed(`line ${line.index + 1}: an indented line starts a provider`)
    }
  }
  const ordered = [...fields.values()]
  for (let i = 0; i < ordered.length; i++) {
    const field = ordered[i]
    field.end = i + 1 < ordered.length ? ordered[i + 1].start : provider.end
    while (field.end > field.start + 1) {
      const line = doc.classified[field.end - 1]
      if (line.blank || (line.comment && line.indent <= field.indent)) field.end--
      else break
    }
  }
  return { indent, fields }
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

function setTop(text, key, literal) {
  const doc = parseYaml(text)
  const entry = doc.entries.find(item => item.key === key)
  const line = `${' '.repeat(entry ? entry.indent : doc.rootIndent)}${key}: ${literal}`
  if (entry) return spliceLines(doc, entry.start, entry.end, [line])
  return spliceLines(doc, doc.insertIndex, doc.insertIndex, [line])
}

function deleteTop(text, key) {
  const doc = parseYaml(text)
  const entry = doc.entries.find(item => item.key === key)
  if (!entry) return text
  return spliceLines(doc, entry.start, entry.end, [])
}

function ensureProviders(text) {
  const doc = parseYaml(text)
  const entry = doc.entries.find(item => item.key === 'providers')
  if (entry) {
    if (entry.value.kind !== 'block') unsupported('providers is not a block mapping')
    return text
  }
  return spliceLines(doc, doc.insertIndex, doc.insertIndex, [`${' '.repeat(doc.rootIndent)}providers:`])
}

function ensureProvider(text, name) {
  const doc = parseYaml(text)
  const providers = parseProviders(doc)
  if (!providers) malformed('providers is missing')
  const entry = providers.entries.find(item => item.key === name)
  if (entry) {
    if (entry.value.kind === 'block') return text
    if (entry.value.kind === 'scalar') {
      return spliceLines(doc, entry.start, entry.end, [`${' '.repeat(entry.indent)}${name}:`])
    }
    unsupported(`providers.${name} is written in a form this adapter cannot edit`)
  }
  return spliceLines(doc, providers.end, providers.end, [`${' '.repeat(providers.indent)}${name}:`])
}

function setProviderField(text, name, key, literal) {
  const doc = parseYaml(text)
  const providers = parseProviders(doc)
  if (!providers) malformed('providers is missing')
  const provider = providers.entries.find(item => item.key === name)
  if (!provider || provider.value.kind !== 'block') malformed(`providers.${name} is missing`)
  const fields = providerFields(doc, provider)
  const field = fields.fields.get(key)
  const line = `${' '.repeat(field ? field.indent : fields.indent)}${key}: ${literal}`
  if (field) return spliceLines(doc, field.start, field.end, [line])
  return spliceLines(doc, provider.end, provider.end, [line])
}

function scalarTop(doc, key) {
  const entry = doc.entries.find(item => item.key === key)
  return entry && entry.value.kind === 'scalar' ? entry.value.value : null
}

function scalarProvider(doc, field) {
  const providers = parseProviders(doc)
  if (!providers) return null
  const provider = providers.entries.find(item => item.key === PROVIDER)
  if (!provider || provider.value.kind !== 'block') return null
  const entry = providerFields(doc, provider).fields.get(field)
  return entry && entry.value.kind === 'scalar' ? entry.value.value : null
}

function assertYaml(text, model, newLayout) {
  const doc = parseYaml(text)
  if (newLayout) {
    if (scalarTop(doc, 'active_provider') !== PROVIDER) malformed('active_provider was not written')
    if (scalarProvider(doc, 'enabled') !== 'true') malformed('providers.magpie.enabled was not written')
    if (scalarProvider(doc, 'model') !== model) malformed('providers.magpie.model was not written')
    if (scalarProvider(doc, 'configured') !== 'true') malformed('providers.magpie.configured was not written')
    if (doc.entries.some(entry => entry.key === 'GOOSE_PROVIDER' || entry.key === 'GOOSE_MODEL')) {
      malformed('legacy provider keys were left behind')
    }
  } else {
    if (scalarTop(doc, 'GOOSE_PROVIDER') !== PROVIDER) malformed('GOOSE_PROVIDER was not written')
    if (scalarTop(doc, 'GOOSE_MODEL') !== model) malformed('GOOSE_MODEL was not written')
  }
}

function gooseYaml(text, model) {
  const doc = parseYaml(text)
  const newLayout = doc.entries.some(entry => entry.key === 'providers' || entry.key === 'active_provider')
  let next = text
  if (newLayout) {
    next = ensureProviders(next)
    next = ensureProvider(next, PROVIDER)
    next = setTop(next, 'active_provider', yamlLiteral(PROVIDER))
    next = setProviderField(next, PROVIDER, 'enabled', 'true')
    next = setProviderField(next, PROVIDER, 'model', yamlLiteral(model))
    next = setProviderField(next, PROVIDER, 'configured', 'true')
    next = deleteTop(next, 'GOOSE_PROVIDER')
    next = deleteTop(next, 'GOOSE_MODEL')
  } else {
    next = setTop(next, 'GOOSE_PROVIDER', yamlLiteral(PROVIDER))
    next = setTop(next, 'GOOSE_MODEL', yamlLiteral(model))
  }
  assertYaml(next, model, newLayout)
  return next
}

// ---- provider JSON --------------------------------------------------------

function mergeKept(have, want, whole = []) {
  const out = { ...want }
  for (const [key, value] of Object.entries(have)) {
    if (whole.includes(key)) continue
    if (!Object.hasOwn(want, key)) { out[key] = value; continue }
    if (isObject(value) && isObject(want[key])) out[key] = mergeKept(value, want[key])
  }
  return out
}

// mergeKept (sync.go) with the keys Magpie owns forced to its value.
function mergeKeptOwn(have, want, own) {
  const out = { ...want }
  for (const [key, value] of Object.entries(have)) {
    if (own.includes(key)) continue
    if (!Object.hasOwn(want, key)) { out[key] = value; continue }
    if (isObject(value) && isObject(want[key])) out[key] = mergeKeptOwn(value, want[key], [])
  }
  return out
}

// gooseThinks (goose.go): the models goose sends a thinking level for on an
// OpenAI-compatible provider.
function gooseThinks(model) {
  return /(?:^|[-/])(?:o\d+(?:$|-)|gpt-(?:5|6)(?:$|[-.]))/i.test(model)
}

function gooseProviderJson(have, base, key, model) {
  const want = {
    name: PROVIDER,
    engine: 'openai',
    display_name: 'magpie',
    description: 'Every model magpie has, through its local gateway',
    api_key_env: '',
    base_url: `${base}/v1`,
    headers: { Authorization: `Bearer ${key}` },
    requires_auth: false,
    skip_canonical_filtering: true,
    dynamic_models: false,
    models: [{ name: model, reasoning: gooseThinks(model) }],
  }
  if (!isObject(have)) return want
  if (typeof have.display_name === 'string' && have.display_name.trim() !== '') want.display_name = have.display_name
  if (isObject(have.headers)) want.headers = mergeKept(have.headers, want.headers)
  return mergeKeptOwn(have, want, [
    'name', 'engine', 'api_key_env', 'base_url', 'requires_auth',
    'dynamic_models', 'models', 'headers',
  ])
}

export const goose = {
  id: 'goose',
  name: 'Goose',
  format: 'yaml',
  path: gooseConfigPath,
  detect(ctx) {
    let config
    try { config = gooseConfigPath(ctx) } catch { return false }
    if (agentDir(path.dirname(config))) return true
    const bin = findOnPath(ctx, 'goose')
    return bin !== '' && !isGoProgram(bin)
  },
  apply(ctx) {
    const config = gooseConfigPath(ctx)
    const provider = gooseProviderPathFor(config)
    const { base, key } = gatewayOf(ctx)
    const model = modelId(ctx)

    const beforeConfig = snapshotFile(config)
    const beforeProvider = snapshotFile(provider)

    const yamlText = readText(config)
    const providerText = readText(provider)
    let have = null
    if (providerText.trim() !== '') {
      try { have = JSON.parse(providerText) } catch { fail('ADAPTER_CONFIG_MALFORMED') }
      if (!isObject(have)) fail('ADAPTER_CONFIG_MALFORMED')
    }

    const nextYaml = gooseYaml(yamlText, model)
    const nextProvider = `${JSON.stringify(gooseProviderJson(have, base, key, model), null, 2)}\n`

    try {
      writeConfigText(provider, nextProvider)
      writeConfigText(config, nextYaml)
    } catch (error) {
      restoreFile(beforeProvider)
      restoreFile(beforeConfig)
      throw error
    }
    return [
      { file: provider, format: 'json', before: beforeProvider },
      { file: config, format: 'yaml', before: beforeConfig },
    ]
  },
}

export default goose
