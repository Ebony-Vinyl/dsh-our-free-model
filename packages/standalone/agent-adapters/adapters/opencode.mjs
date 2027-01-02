/**
 * OpenCode, ported from Magpie's internal/agent/agents.go (revision
 * 3bf298e7, MIT): opencode(), openCodeLike(), openCodeDir(), openCodeKeyAt()
 * and openCodeFileAt()/syncListed().
 *
 * Go writes its own OpenAI-compatible provider named "magpie" into
 * OpenCode's config — `provider.magpie` in OpenCode 1's spelling, which
 * every OpenCode reads; `providers.magpie` as well where the file already
 * keeps that OpenCode 2 spelling — and selects it as `magpie/<model>`.
 * OpenCode 1 reads `$OPENCODE_CONFIG_DIR`, else `$XDG_CONFIG_HOME/opencode`;
 * the config is the first of opencode.jsonc, opencode.json and config.json
 * there. The port writes the selected model alone (the Go catalog's full
 * model list is not carried), and the journal restores every touched file.
 */
import fs from 'node:fs'
import path from 'node:path'
import { editConfig } from '../../../local-hub/agents/formats.mjs'
import { readConfig, snapshotFile, writeConfigText } from '../helpers.mjs'

const fail = code => { throw Object.assign(new Error(code), { code }) }
const PROVIDER = 'magpie'
const configNames = id => [`${id}.jsonc`, `${id}.json`, 'config.json']

function absoluteEnv(ctx, name) {
  const value = ctx.env?.[name]
  return typeof value === 'string' && value !== '' && path.isAbsolute(value) ? value : ''
}

export function configRoot(ctx) {
  return absoluteEnv(ctx, 'XDG_CONFIG_HOME') || path.join(ctx.home, '.config')
}

export function openCodeDir(ctx) {
  const custom = ctx.env?.OPENCODE_CONFIG_DIR
  if (typeof custom === 'string' && custom.trim() !== '') return path.resolve(custom.trim())
  return path.join(configRoot(ctx), 'opencode')
}

function isFile(file) {
  try { return fs.statSync(file).isFile() } catch { return false }
}

function agentDir(dir) {
  let entries
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false
    try { return fs.statSync(dir).isDirectory() } catch { return false }
  }
  if (entries.length === 0) return true
  return entries.some(entry => {
    if (entry.name === 'skills' || entry.name === '.DS_Store') return false
    return !(entry.isDirectory() && ['logs', 'log', 'debug', 'diagnostics', 'cache'].includes(entry.name.toLowerCase()))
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

export function gatewayOf(ctx) {
  const baseUrl = ctx.gateway?.baseUrl
  const key = ctx.gateway?.key
  if (typeof baseUrl !== 'string' || baseUrl === '' || /[\0\r\n]/.test(baseUrl)) fail('ADAPTER_GATEWAY_UNAVAILABLE')
  if (typeof key !== 'string' || key === '' || /[\0\r\n]/.test(key)) fail('ADAPTER_GATEWAY_UNAVAILABLE')
  return { base: baseUrl.replace(/\/+$/, ''), key }
}

export function modelOf(ctx) {
  const model = ctx.model
  if (typeof model !== 'string' || model.trim() === '' || /[\0\r\n]/.test(model)) fail('ADAPTER_MODEL_REQUIRED')
  return model
}

export function openCodeFormat(file) {
  return file.endsWith('.jsonc') ? 'jsonc' : 'json'
}

export function openCodeConfigIn(dir, id = 'opencode') {
  for (const name of configNames(id)) {
    const candidate = path.join(dir, name)
    if (isFile(candidate)) return candidate
  }
  return path.join(dir, `${id}.json`)
}

/**
 * magpieProviderJSONAt("opencode", catalog, gw) in OpenCode 1's words: the
 * catalog's model list is not carried, so the selected model is written
 * with the name OpenCode needs and an empty variant set.
 */
function providerBlock(ctx, model) {
  const { base, key } = gatewayOf(ctx)
  return {
    npm: '@ai-sdk/openai-compatible',
    name: PROVIDER,
    options: { baseURL: `${base}/v1`, apiKey: key, setCacheKey: true },
    models: { [model]: { name: model, variants: {} } },
  }
}

/** openCodeNative(block): OpenCode 2's spelling, where the file keeps one. */
function nativeBlock(ctx, model) {
  const { base, key } = gatewayOf(ctx)
  return {
    name: PROVIDER,
    package: 'aisdk:@ai-sdk/openai-compatible',
    settings: { baseURL: `${base}/v1`, apiKey: key },
    compatibility: { supportsPromptCacheKey: true },
    models: { [model]: { name: model, variants: [] } },
  }
}

/**
 * The OpenCode config text Go's sync writes: magpie's provider under
 * provider (and under providers where that spelling is already there), and
 * for a connect the model field naming it.
 */
export function openCodeText(ctx, text, format, current, model, { selectModel = true } = {}) {
  let next = editConfig(text, format, ['provider', PROVIDER], providerBlock(ctx, model))
  if (current && typeof current === 'object' && current.providers && typeof current.providers === 'object' &&
      current.providers[PROVIDER] !== undefined) {
    next = editConfig(next, format, ['providers', PROVIDER], nativeBlock(ctx, model))
  }
  if (selectModel) next = editConfig(next, format, ['model'], `${PROVIDER}/${model}`)
  return next
}

export function buildOpenCodeAdapter({ id, name, bin, dir, aliases = [] }) {
  return {
    id, name, format: 'json',
    path(ctx) { return openCodeConfigIn(dir(ctx), id) },
    detect(ctx) {
      const root = dir(ctx)
      for (const file of configNames(id)) if (isFile(path.join(root, file))) return true
      if (agentDir(root)) return true
      return onPath(ctx, [bin])
    },
    apply(ctx) {
      const file = openCodeConfigIn(dir(ctx), id)
      const format = openCodeFormat(file)
      const current = readConfig(file, format)
      const model = modelOf(ctx)
      const before = snapshotFile(file)
      const text = openCodeText(ctx, current.text || '{}\n', format, current.value, model)
      writeConfigText(file, text)
      return [{ file, format, before }]
    },
    aliases,
  }
}

export const opencode = buildOpenCodeAdapter({
  id: 'opencode',
  name: 'OpenCode',
  bin: 'opencode',
  dir: openCodeDir,
  aliases: ['oc'],
})

export default opencode
