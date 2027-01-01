/**
 * omp (oh-my-pi), ported from Magpie's internal/agent/omp.go (revision
 * 3bf298e7, MIT).
 *
 * omp keeps its agent folder at ~/.omp/agent (a profile's at
 * ~/.omp/profiles/<name>/agent; PI_CONFIG_DIR, OMP_PROFILE/PI_PROFILE and
 * PI_CODING_AGENT_DIR move it as omp's own dirs.ts does). Magpie's provider
 * lives in models.yml, `providers.magpie`: an OpenAI-compatible baseUrl at the
 * gateway's /v1, the key, a User-Agent that names omp, and the model list.
 * The model a session starts on is the `default` role of config.yml
 * (modelRoles.default), which is set to `magpie/<model>`.
 *
 * What the file already holds beside magpie's fields is the user's and stays:
 * modelOverrides, discovery, disableStrictTools, remoteCompaction, their own
 * headers, any other provider. A User-Agent is magpie's only while it is one
 * magpie writes (plain `omp`, or `omp/<version>`); any other is kept. The
 * address, api, key and model list are magpie's and are rewritten, and an
 * `auth` magpie no longer writes goes with them.
 *
 * enabledModels is the user's list: magpie adds the default role's model to it
 * only when the list already has plain entries that leave it out, so a new
 * session can start on it (omp holds the default role to that list). For one
 * of magpie's models the whole `magpie/**` glob joins the end, in place of the
 * single magpie models an earlier magpie added, unless the user picked magpie
 * models there themselves (a glob or a thinking level).
 *
 * The catalog fields omp reads per model (contextWindow, maxTokens, input,
 * reasoning/thinking, cost, per-API routing) come from Magpie's catalog, which
 * this runtime does not carry: a model is written with its id and name only,
 * on Chat Completions, and omp takes its own defaults for the rest.
 */
import fs from 'node:fs'
import path from 'node:path'
import { snapshotFile, writeConfigText } from '../helpers.mjs'
import { getIn, loadYaml, renderYaml, yamlGet, yamlRawLines, yamlScalar, yamlSet } from './dsh.mjs'

const fail = code => { throw Object.assign(new Error(code), { code }) }

const PROVIDER = 'magpie'
const EVERY = `${PROVIDER}/**`
const OWN_FIELDS = new Set(['baseUrl', 'api', 'auth', 'apiKey', 'models', 'headers'])
const EFFORTS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max']
const PROFILE_NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/
const RESERVED = /^(?:CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])(?:\..*)?$/i

const scalarOf = node => {
  if (!node || node.kind !== 'scalar') return null
  const value = node.value
  if (value.startsWith('"')) { try { return JSON.parse(value) } catch { return value } }
  return value.replace(/^['"]|['"]$/g, '')
}

function profileOK(name) {
  return name !== '' && name !== 'default' && PROFILE_NAME.test(name)
    && !name.endsWith('.') && !RESERVED.test(name)
}

function env(ctx, name) {
  const value = ctx.env?.[name]
  return typeof value === 'string' ? value : ''
}

export function ompRoot(ctx) {
  const custom = env(ctx, 'PI_CONFIG_DIR')
  return custom !== '' ? path.join(ctx.home, custom) : path.join(ctx.home, '.omp')
}

/** omp's agent folder, as omp's pi-utils (dirs.ts) finds it. */
export function ompDir(ctx) {
  const root = ompRoot(ctx)
  const profile = env(ctx, 'OMP_PROFILE') !== '' ? env(ctx, 'OMP_PROFILE') : env(ctx, 'PI_PROFILE')
  const trimmed = profile.trim()
  if (profileOK(trimmed)) return { dir: path.join(root, 'profiles', trimmed, 'agent'), shared: false }
  const coding = env(ctx, 'PI_CODING_AGENT_DIR')
  if (coding !== '' && path.isAbsolute(coding)) return { dir: path.resolve(coding), shared: true }
  return { dir: path.join(root, 'agent'), shared: false }
}

function pick(dir, name) {
  const yml = path.join(dir, `${name}.yml`)
  const yaml = path.join(dir, `${name}.yaml`)
  const has = file => { try { return fs.statSync(file).isFile() } catch { return false } }
  if (!has(yml) && has(yaml)) return yaml
  return yml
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

function dedent(lines) {
  if (lines.length === 0) return []
  const base = /^ */.exec(lines[0])[0].length
  return lines.map(line => line.slice(Math.min(base, /^ */.exec(line)[0].length)))
}

function ownUserAgent(value) {
  if (value === 'omp') return true
  if (!value.startsWith('omp/')) return false
  return /^v?[0-9]+(\.[0-9]+)*([-+][0-9A-Za-z.+-]*)?$/.test(value.slice(4))
}

function providerBlock(doc, model, url, key) {
  const lines = [
    `baseUrl: ${yamlScalar(`${url}/v1`)}`,
    'api: openai-completions',
    `apiKey: ${yamlScalar(key)}`,
  ]
  const headerLines = yamlRawLines(doc, ['providers', PROVIDER, 'headers'])
  const keptHeaders = []
  let userAgent = ''
  if (headerLines && headerLines.length > 1) {
    for (const line of dedent(headerLines.slice(1))) {
      const colon = line.indexOf(':')
      if (colon < 0) continue
      const name = line.slice(0, colon).trim()
      if (name.toLowerCase() === 'user-agent') {
        const raw = line.slice(colon + 1).trim().replace(/^['"]|['"]$/g, '')
        if (!ownUserAgent(raw)) userAgent = raw
        continue
      }
      keptHeaders.push(line)
    }
  }
  lines.push('headers:')
  for (const line of keptHeaders) lines.push(`  ${line}`)
  lines.push(`  User-Agent: ${yamlScalar(userAgent || 'omp')}`)
  lines.push('models:')
  lines.push(`  - id: ${yamlScalar(model)}`)
  lines.push(`    name: ${yamlScalar(model)}`)
  const existing = getIn(doc.root, ['providers', PROVIDER])
  if (existing && existing.kind === 'map') {
    for (const entry of existing.entries) {
      if (OWN_FIELDS.has(entry.key)) continue
      const raw = yamlRawLines(doc, ['providers', PROVIDER, entry.key])
      if (raw) for (const line of dedent(raw)) lines.push(line)
    }
  }
  return lines
}

function levelSplit(value) {
  const text = value.trim()
  const at = text.lastIndexOf(':')
  if (at > 0 && !text.includes(',')) {
    const level = text.slice(at + 1)
    if (level === 'off' || level === 'auto' || EFFORTS.includes(level)) return { model: text.slice(0, at), level: `:${level}` }
  }
  return { model: text, level: '' }
}

function globTakes(pattern, model) {
  const target = model.toLowerCase()
  let source = ''
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]
    if (ch === '*' && pattern[i + 1] === '*') { source += '.*'; i++; continue }
    if (ch === '*') { source += '[^/]*'; continue }
    if (ch === '?') { source += '[^/]'; continue }
    source += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  }
  try { return new RegExp(`^${source}$`).test(target) } catch { return false }
}

function takes(pattern, model) {
  const { model: base } = levelSplit(pattern)
  if (base.endsWith('**') && !/[*?[]/.test(base.slice(0, -2))) {
    return model.toLowerCase().startsWith(base.slice(0, -2).toLowerCase())
  }
  if (!/[*?[]/.test(base)) return base.toLowerCase() === model.toLowerCase()
  return globTakes(base, model)
}

function scopeWith(doc, model) {
  const seq = yamlGet(doc, ['enabledModels'])
  if (!seq || seq.kind !== 'seq') return
  const plain = seq.items
    .filter(item => item.node && item.node.kind === 'scalar')
    .map(item => scalarOf(item.node))
  if (plain.length === 0) return
  const onMagpie = model.toLowerCase().startsWith(`${PROVIDER}/`)
  const own = plain.some(value => {
    const { model: base, level } = levelSplit(value)
    const glob = /[*?[]/.test(base)
    return (glob && takes(base, model))
      || (base.toLowerCase().startsWith(`${PROVIDER}/`) && (glob || level !== ''))
  })
  if (!onMagpie || own) {
    if (plain.some(value => takes(value, model))) return
    appendScope(doc, model)
    return
  }
  const current = yamlGet(doc, ['enabledModels'])
  for (let i = current.items.length - 1; i >= 0; i--) {
    const item = current.items[i]
    const value = item.node && item.node.kind === 'scalar' ? scalarOf(item.node) : null
    if (value === null || /[*?[]/.test(value) || !value.toLowerCase().startsWith(`${PROVIDER}/`)) continue
    doc.lines.splice(item.start, item.end - item.start)
  }
  appendScope(doc, EVERY)
}

function appendScope(doc, value) {
  const seq = yamlGet(doc, ['enabledModels'])
  doc.lines.splice(seq.end, 0, `${' '.repeat(seq.indent)}- ${yamlScalar(value)}`)
  doc.trailing = true
}

export const omp = {
  id: 'omp',
  name: 'omp',
  format: 'yaml',
  path(ctx) {
    return pick(ompDir(ctx).dir, 'config')
  },
  detect(ctx) {
    const { dir } = ompDir(ctx)
    try { if (fs.statSync(pick(dir, 'config')).isFile()) return true } catch {}
    try { return fs.readdirSync(dir).some(name => name !== 'skills' && name !== '.DS_Store') } catch {}
    return false
  },
  apply(ctx) {
    const { dir } = ompDir(ctx)
    const { url, key } = gatewayOf(ctx)
    const model = modelOf(ctx)
    const modelsFile = pick(dir, 'models')
    const configFile = pick(dir, 'config')
    const models = loadYaml(modelsFile)
    if (models.root !== null && models.root.kind !== 'map') fail('ADAPTER_CONFIG_MALFORMED')
    const modelsBlock = providerBlock(models, model, url, key)
    yamlSet(models, ['providers', PROVIDER], modelsBlock)
    const config = loadYaml(configFile)
    if (config.root !== null && config.root.kind !== 'map') fail('ADAPTER_CONFIG_MALFORMED')
    yamlSet(config, ['modelRoles', 'default'], yamlScalar(`${PROVIDER}/${model}`))
    scopeWith(config, `${PROVIDER}/${model}`)
    const entries = []
    for (const [doc, file] of [[models, modelsFile], [config, configFile]]) {
      const before = snapshotFile(file)
      writeConfigText(file, renderYaml(doc))
      entries.push({ file, format: 'yaml', before })
    }
    return entries
  },
}

export default omp
