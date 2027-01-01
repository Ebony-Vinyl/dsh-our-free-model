/**
 * T3 Code, ported from Magpie's internal/agent/t3code.go (revision
 * 3bf298e7, MIT).
 *
 * T3 Code keeps its settings in <base>/userdata/settings.json, base being
 * $T3CODE_HOME (with ~, resolved against the home folder) else ~/.t3. A
 * provider it lists is an instance of a driver, so Magpie is an instance of
 * its own, "magpie": a claudeAgent instance (T3 Code runs Claude Code on
 * it) whose environment sends Claude Code to the gateway and whose custom
 * models are the models picked for it; T3 Code picks a model as
 * <provider instance>/<model>.
 *
 * Go merges its instance into the one already there: the user's name, its
 * on/off switch, every key Magpie does not write (config.autoCompactWindow,
 * config.launchArgs, accentColor) and the environment entries besides the
 * gateway's and Claude Code's provider switches stay. A model's Reasoning
 * and Thinking picks come from Magpie's catalog; this port carries no
 * catalog, so a custom model is written without capabilities, exactly as Go
 * writes one for a model with neither a level nor a thinking mode.
 *
 * Two parts of the Go wiring are not written here, with the evidence in
 * docs/research/ports/wave3-c.md:
 * - the second instance, "magpie-codex": its launchArgs are fine, but its
 *   model catalog (magpie-codex-models.json) is rendered by
 *   internal/codexcat, and every entry must carry Codex's own instructions
 *   (codex_prompt.md, ~0.5 MB of OpenAI's prompt embedded in the Go binary)
 *   or Codex fails the whole catalog. Neither the prompt nor Magpie's model
 *   catalog is carried here, so no valid catalog can be written; a
 *   magpie-codex instance an older Magpie left is not touched.
 * - the per-model [1m] mark and Claude's dashed spelling (claude1MFor,
 *   provider.ClaudeSpelled) need Magpie's served-model list; the selected
 *   id is written as it is.
 */
import fs from 'node:fs'
import path from 'node:path'
import { editConfig } from '../../../local-hub/agents/formats.mjs'
import { readConfig, snapshotFile, writeConfigText } from '../helpers.mjs'

const fail = code => { throw Object.assign(new Error(code), { code }) }
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)

const PROVIDER = 'magpie'
const DRIVER = 'claudeAgent'
const BASE_ENV = 'ANTHROPIC_BASE_URL'
const TOKEN_ENV = 'ANTHROPIC_AUTH_TOKEN'
// Claude Code's auto-mode switch (claudeReviewEnv): "0" turns the review
// off, which Go writes unless every model Claude Code can reach through
// Magpie surely answers it. This port has no catalog to check, so it writes
// the off value, Go's answer for a model that does not.
const REVIEW_ENV = 'CLAUDE_CODE_AUTO_MODE_SERVER'
// Claude Code's tool search (claudeSearchEnv), on as Go turns it on.
const SEARCH_ENV = 'ENABLE_TOOL_SEARCH'
// Claude Code's own switches that send it to a cloud's endpoint in place of
// ANTHROPIC_BASE_URL (agentenv.ClaudeProviders): kept on Magpie's instance,
// they would take it past the gateway, so Go drops them there.
const PROVIDER_SWITCHES = [
  'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY',
  'CLAUDE_CODE_USE_ANTHROPIC_AWS', 'CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD', 'CLAUDE_CODE_USE_MANTLE',
]
// The environment names Magpie owns on its instance (t3Env).
const OWNED_ENV = [BASE_ENV, TOKEN_ENV, REVIEW_ENV]
const BUNDLES = ['T3 Code (Alpha).app', 'T3 Code.app']

function absolute(value) {
  return typeof value === 'string' && value !== '' && path.isAbsolute(value)
}

function isDirectory(target) {
  try { return fs.statSync(target).isDirectory() } catch { return false }
}

// t3Base is T3 Code's folder for home: $T3CODE_HOME (an absolute path, or
// "~" and "~/..." as appdir.T3Code resolves them), else ~/.t3.
export function t3Base(ctx) {
  const raw = ctx.env?.T3CODE_HOME ?? ''
  if (raw === '~') return ctx.home
  if (raw.startsWith('~/') || raw.startsWith('~\\')) return path.join(ctx.home, raw.slice(2))
  if (absolute(raw)) return raw
  return path.join(ctx.home, '.t3')
}

export function t3SettingsPath(ctx) {
  return path.join(t3Base(ctx), 'userdata', 'settings.json')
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
  if (typeof model !== 'string' || model.trim() === '') fail('ADAPTER_MODEL_INVALID')
  if (/[\0\r\n]/.test(model)) fail('ADAPTER_MODEL_INVALID')
  return model
}

function at(value, keys) {
  let node = value
  for (const key of keys) {
    if (!isObject(node) || !Object.hasOwn(node, key)) return undefined
    node = node[key]
  }
  return node
}

// readJsonFile treats an empty file as one T3 Code has not written yet:
// Go's edit.GetJSON finds nothing in it and the next write makes it.
function readJsonFile(file) {
  const exists = fs.existsSync(file)
  const raw = exists ? fs.readFileSync(file, 'utf8') : ''
  if (raw.trim() === '') return { exists, text: exists ? raw : '', value: {}, blank: true }
  return { ...readConfig(file, 'json'), blank: false }
}

// mergeTheirs (sync.go): want, with each key of have that want lacks kept,
// objects in both merged alike; a key named in whole is want's as it is.
function mergeTheirs(have, want, whole = []) {
  const out = { ...want }
  for (const [key, value] of Object.entries(have)) {
    if (!Object.hasOwn(want, key)) { out[key] = value; continue }
    if (whole.includes(key)) continue
    if (isObject(value) && isObject(want[key])) out[key] = mergeTheirs(value, want[key])
  }
  return out
}

// carried is the binary path or Claude home T3 Code's own Claude has, as
// Go reads it from its instance, else from the key T3 Code had before
// instances (t3InstanceJSON).
function carried(settings, field) {
  for (const keys of [
    ['providerInstances', DRIVER, 'config', field],
    ['providers', DRIVER, field],
  ]) {
    const value = at(settings, keys)
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
  }
  return ''
}

function instanceWant(settings, base, key, model) {
  const config = { customModels: [{ slug: model, name: model }] }
  for (const field of ['binaryPath', 'homePath']) {
    const value = carried(settings, field)
    if (value !== '') config[field] = value
  }
  return {
    driver: DRIVER,
    displayName: 'magpie',
    enabled: true,
    environment: [
      { name: BASE_ENV, value: base, sensitive: false },
      { name: TOKEN_ENV, value: key, sensitive: false },
      { name: REVIEW_ENV, value: '0', sensitive: false },
      { name: SEARCH_ENV, value: 'true', sensitive: false },
    ],
    config,
  }
}

// instanceMerged is t3Merged: the user's name, switch, keys and own
// environment on Magpie's instance stay; the models, the gateway's
// variables and the carried Claude settings are Magpie's.
function instanceMerged(settings, base, key, model) {
  const want = instanceWant(settings, base, key, model)
  const have = at(settings, ['providerInstances', PROVIDER])
  if (!isObject(have)) return want
  if (typeof have.displayName === 'string' && have.displayName.trim() !== '') want.displayName = have.displayName
  if (typeof have.enabled === 'boolean') want.enabled = have.enabled
  // Go decodes the list into []map[string]any and leaves Magpie's as it is
  // when one row is not an object
  if (Array.isArray(have.environment) && have.environment.every(row => row === null || isObject(row))) {
    const env = [...want.environment]
    for (const row of have.environment) {
      const name = isObject(row) ? row.name : undefined
      // a value of the user's on tool search is theirs: Magpie's goes
      if (name === SEARCH_ENV) {
        for (let index = env.length - 1; index >= 0; index--) {
          if (env[index].name === SEARCH_ENV) env.splice(index, 1)
        }
      }
      if (typeof name === 'string' && name !== '' && !OWNED_ENV.includes(name) && !PROVIDER_SWITCHES.includes(name)) {
        env.push(row)
      }
    }
    want.environment = env
  }
  return mergeTheirs(have, want, ['environment'])
}

function appBundle(ctx) {
  if (ctx.platform !== 'darwin') return false
  const folders = ['/Applications', path.join(ctx.home, 'Applications')]
  return folders.some(folder => BUNDLES.some(name => isDirectory(path.join(folder, name))))
}

export const t3code = {
  id: 't3code',
  name: 'T3 Code',
  format: 'json',
  path: t3SettingsPath,
  detect(ctx) {
    try { if (isDirectory(t3Base(ctx))) return true } catch { return false }
    return appBundle(ctx)
  },
  apply(ctx) {
    const file = t3SettingsPath(ctx)
    const { base, key } = gatewayOf(ctx)
    const model = modelId(ctx)
    const before = snapshotFile(file)
    const current = readJsonFile(file)
    const settings = current.value
    if (!isObject(settings)) fail('ADAPTER_CONFIG_MALFORMED')
    if (Object.hasOwn(settings, 'providerInstances') && !isObject(settings.providerInstances)) {
      fail('ADAPTER_CONFIG_MALFORMED')
    }
    const merged = instanceMerged(settings, base, key, model)
    let text = current.blank ? '{}\n' : current.text
    text = editConfig(text, 'json', ['providerInstances', PROVIDER], merged)
    writeConfigText(file, text)
    return [{ file, format: 'json', before }]
  },
}

export default t3code
