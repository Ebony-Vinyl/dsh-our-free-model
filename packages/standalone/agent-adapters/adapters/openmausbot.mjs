/**
 * OpenMausBot, ported from Magpie's internal/agent/openmausbot.go (revision
 * 3bf298e7, MIT).
 *
 * OpenMausBot (an Electron chat app whose bots run the CLIs installed on the
 * computer) keeps its settings in config.json in its data folder:
 * $OMB_DATA_DIR (only an absolute path, as OpenMausBot takes it as written),
 * else ~/.openmausbot. Each engine a bot runs on is an instance in that
 * file's "instances" map; with none saved it runs its default fleet.
 *
 * Magpie is an engine of its own, "magpie", written as OpenMausBot's own
 * "Claude endpoint" is: a claudeAgent instance with access "custom", a
 * Claude home of its own under the data folder, requireApiKey, the gateway's
 * address and key as ANTHROPIC_BASE_URL, ANTHROPIC_AUTH_TOKEN and
 * ANTHROPIC_API_KEY, and the models picked for it in endpointModels. A
 * saved map is the whole fleet, so a file that has none gets OpenMausBot's
 * default fleet beside Magpie's engine, exactly as OpenMausBot itself adds
 * one (persistableInstanceConfigs); the file Restores byte-wise on
 * disconnect, which takes that fleet out again.
 *
 * The merge follows ombMerged: the user's name, colour, icon, on/off or
 * hidden switch, every key Magpie does not write and the environment
 * besides Claude Code's routing stay, and so does the model picked first
 * while Magpie still lists it. The routing, the Claude home and the models
 * are Magpie's. A key is passed over by OpenMausBot's CLAUDE_MODEL_ID, and
 * one Magpie model the picker cannot list leaves the engine unwired, as Go
 * refuses to write an engine with no model.
 *
 * Differences from Go, all from the catalog this port does not carry: the
 * model list is the one model this connect selected (Go writes every model
 * picked for OpenMausBot), the id is written as it is (Go applies
 * provider.ClaudeSpelled and the [1m] mark from its served list), and the
 * key is the runtime's gateway key (Go mints a per-agent one, agentKey).
 */
import fs from 'node:fs'
import path from 'node:path'
import { editConfig } from '../../../local-hub/agents/formats.mjs'
import { readConfig, snapshotFile, writeConfigText } from '../helpers.mjs'

const fail = code => { throw Object.assign(new Error(code), { code }) }
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)

const PROVIDER = 'magpie'
// CLAUDE_MODEL_ID (server/drivers/claude-model-extras.ts): one id
// OpenMausBot would not take makes it refuse the whole engine.
const MODEL_ID = /^[a-z0-9][a-z0-9._:/-]*(?:\[1m\])?$/i
const ROUTING = [
  'ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_CUSTOM_HEADERS',
  'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY',
]
const BUNDLES = ['OpenMausBot.app']

// ombFleet is OpenMausBot's DEFAULT_FLEET (server/instance-fleets.ts at
// 516ca75), the engines it runs while its file saves none.
const FLEET = {
  grok: { driver: 'grokAgent' },
  kimi: { driver: 'kimiAgent' },
  droid: { driver: 'droidAgent' },
  cursor: { driver: 'cursorAgent' },
  githubCopilot: { driver: 'copilotAgent' },
  commandCode: { driver: 'commandCodeAgent' },
  claude: { driver: 'claudeAgent' },
  codex: { driver: 'codex' },
  chatgpt: { driver: 'codex', displayName: 'ChatGPT plan', config: { authMode: 'chatgpt-plan' } },
  antigravity: { driver: 'antigravityAgent' },
  opencodeGo: { driver: 'opencodeGo' },
  openaiCompat: { driver: 'openai-compat' },
  mistral: { driver: 'mistral' },
  cerebras: { driver: 'cerebras' },
  groq: { driver: 'groq' },
  greenference: { driver: 'greenference' },
  meta: { driver: 'meta' },
  deepseek: { driver: 'deepseekAgent' },
  museCode: { driver: 'museCode' },
  openai: {
    driver: 'openai-compat', displayName: 'OpenAI', access: 'api', icon: { kind: 'preset', preset: 'openai' },
    config: { url: 'https://api.openai.com/v1', apiKeyEnv: 'OMB_OPENAI_API_KEY', catalog: 'openai' },
  },
  claudeApi: {
    driver: 'claudeAgent', displayName: 'Claude (API key)', access: 'api', icon: { kind: 'preset', preset: 'anthropic' },
    config: { requireApiKey: true },
  },
  xaiApi: { driver: 'grok', displayName: 'xAI', access: 'api', icon: { kind: 'preset', preset: 'xai' } },
  openrouter: {
    driver: 'openai-compat', displayName: 'OpenRouter', access: 'api', icon: { kind: 'preset', preset: 'openrouter' },
    config: { url: 'https://openrouter.ai/api/v1', apiKeyEnv: 'OMB_OPENROUTER_API_KEY' },
  },
  qwen: { driver: 'qwenAgent' },
  hermes: { driver: 'hermesAgent' },
  cline: { driver: 'clineAgent' },
  pi: { driver: 'piAgent' },
}

function isDirectory(target) {
  try { return fs.statSync(target).isDirectory() } catch { return false }
}

function isFile(target) {
  try { return fs.statSync(target).isFile() } catch { return false }
}

// ombDir is OpenMausBot's data folder: $OMB_DATA_DIR (only an absolute
// path: OpenMausBot takes it as written), else ~/.openmausbot.
export function ombDir(ctx) {
  const raw = String(ctx.env?.OMB_DATA_DIR ?? '').trim()
  if (raw !== '' && path.isAbsolute(raw)) return raw
  return path.join(ctx.home, '.openmausbot')
}

export function ombConfigPath(ctx) {
  return path.join(ombDir(ctx), 'config.json')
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
  if (!MODEL_ID.test(model)) {
    throw Object.assign(new Error('openmausbot: OpenMausBot refuses its magpie engine for a model id outside its CLAUDE_MODEL_ID pattern'), {
      code: 'ADAPTER_MODEL_INVALID',
    })
  }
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

// readJsonFile treats an empty file as one OpenMausBot has not written yet:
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

// inheritedCli is the Claude Code the user gave OpenMausBot (inheritedCli):
// the first claudeAgent with a binary that is no endpoint, by id.
function inheritedCli(settings) {
  const instances = at(settings, ['instances'])
  if (!isObject(instances)) return ''
  for (const id of Object.keys(instances).sort()) {
    if (id === PROVIDER) continue
    const entry = instances[id]
    if (!isObject(entry) || entry.driver !== 'claudeAgent') continue
    if (isObject(entry.config) && Object.hasOwn(entry.config, 'endpointModels')) continue
    const cli = isObject(entry.config) ? entry.config.cli : undefined
    if (typeof cli === 'string' && cli !== '') return cli
  }
  return ''
}

function instanceWant(settings, dir, base, key, model) {
  const config = {
    configDir: path.join(dir, 'providers', PROVIDER),
    requireApiKey: true,
    endpointModels: [model],
  }
  const cli = inheritedCli(settings)
  if (cli !== '') config.cli = cli
  return {
    driver: 'claudeAgent',
    displayName: 'magpie',
    access: 'custom',
    config,
    environment: {
      ANTHROPIC_BASE_URL: base,
      ANTHROPIC_AUTH_TOKEN: key,
      // Claude Code's own sign-in check needs a key it knows, as on
      // OpenMausBot's endpoints
      ANTHROPIC_API_KEY: key,
      ANTHROPIC_MODEL: model,
    },
  }
}

// instanceMerged is ombMerged: the user's name and the keys Magpie does not
// write stay, and so do their environment entries besides the routing and
// the model picked first while it is still listed.
function instanceMerged(settings, dir, base, key, model) {
  const want = instanceWant(settings, dir, base, key, model)
  const have = at(settings, ['instances', PROVIDER])
  if (!isObject(have)) return want
  if (isObject(have.environment)) {
    const env = want.environment
    for (const [name, value] of Object.entries(have.environment)) {
      if (typeof value !== 'string' || ROUTING.includes(name)) continue
      if (name === 'ANTHROPIC_MODEL') {
        if (want.config.endpointModels.includes(value)) env[name] = value
        continue
      }
      env[name] = value
    }
  }
  // displayName is the user's once they renamed it, so Magpie's goes and
  // mergeTheirs keeps theirs
  if (Object.hasOwn(have, 'displayName')) delete want.displayName
  return mergeTheirs(have, want, ['environment'])
}

function app(ctx) {
  if (ctx.platform === 'darwin') {
    const folders = ['/Applications', path.join(ctx.home, 'Applications')]
    if (folders.some(folder => BUNDLES.some(name => isDirectory(path.join(folder, name))))) return true
  }
  if (ctx.platform === 'win32') {
    const local = ctx.env?.LOCALAPPDATA
    if (typeof local === 'string' && local !== '' && isFile(path.join(local, 'Programs', 'openmausbot', 'OpenMausBot.exe'))) return true
  }
  return false
}

export const openmausbot = {
  id: 'openmausbot',
  name: 'OpenMausBot',
  format: 'json',
  path: ombConfigPath,
  detect(ctx) {
    try { if (isDirectory(ombDir(ctx))) return true } catch { return false }
    return app(ctx)
  },
  apply(ctx) {
    const dir = ombDir(ctx)
    const file = path.join(dir, 'config.json')
    const { base, key } = gatewayOf(ctx)
    const model = modelId(ctx)
    const before = snapshotFile(file)
    const current = readJsonFile(file)
    const settings = current.value
    if (!isObject(settings)) fail('ADAPTER_CONFIG_MALFORMED')
    const instances = at(settings, ['instances'])
    if (instances !== undefined && instances !== null && !isObject(instances)) fail('ADAPTER_CONFIG_MALFORMED')
    const merged = instanceMerged(settings, dir, base, key, model)
    let text = current.blank ? '{}\n' : current.text
    if (isObject(instances) && Object.keys(instances).length > 0) {
      text = editConfig(text, 'json', ['instances', PROVIDER], merged)
    } else {
      text = editConfig(text, 'json', ['instances'], { ...FLEET, [PROVIDER]: merged })
    }
    writeConfigText(file, text)
    return [{ file, format: 'json', before }]
  },
}

export default openmausbot
