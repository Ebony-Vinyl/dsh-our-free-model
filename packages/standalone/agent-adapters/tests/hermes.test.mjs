import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { hermes, hermesDir, hermesPath, loadYaml } from '../adapters/hermes.mjs'
import { restoreFile } from '../helpers.mjs'

const testKey = ['test', 'gateway', 'key'].join('-')

const scratch = () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-hermes-'))
  return { root, home: path.join(root, 'home'), done: () => fs.rmSync(root, { recursive: true, force: true }) }
}

const context = (home, extra = {}) => ({
  home,
  env: {},
  platform: 'linux',
  gateway: { baseUrl: 'http://127.0.0.1:8787/', key: testKey },
  model: 'relay/glm-4.6',
  ...extra,
})

const write = (file, text) => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
}

const findEntry = (node, key) => (node && node.kind === 'map' ? node.entries.find(entry => entry.key === key) : null)
const at = (node, keys) => keys.reduce((current, key) => {
  const entry = findEntry(current, key)
  return entry ? entry.node : null
}, node)
const scalar = node => (node && node.kind === 'scalar' ? node.value.replace(/^['"]|['"]$/g, '') : null)
const items = node => (node && node.kind === 'seq'
  ? node.items.map(item => scalar(item.node))
  : null)
const document = file => loadYaml(file).root

test('connect writes magpie\'s provider and the model; disconnect deletes the file', () => {
  const { home, done } = scratch()
  try {
    const file = hermesPath(context(home))
    assert.equal(file, path.join(home, '.hermes', 'config.yaml'))
    const entries = hermes.apply(context(home))
    assert.deepEqual(entries.map(entry => entry.file), [file])
    assert.equal(entries[0].before.existed, false)

    const text = fs.readFileSync(file, 'utf8')
    assert.match(text, /^providers:\n {2}magpie:\n/m)
    assert.match(text, /^ {4}name: magpie$/m)
    assert.match(text, /^ {4}base_url: http:\/\/127\.0\.0\.1:8787\/v1$/m)
    assert.match(text, new RegExp(`^ {4}api_key: ${testKey}$`, 'm'))
    assert.match(text, /^ {4}api_mode: chat_completions$/m)
    assert.match(text, /^ {4}extra_headers:\n {6}User-Agent: hermes-agent$/m)
    assert.match(text, /^ {4}models:\n {6}- relay\/glm-4\.6$/m)
    assert.match(text, /^model:\n {2}provider: magpie\n {2}default: relay\/glm-4\.6$/m)

    const root = document(file)
    assert.deepEqual(items(at(root, ['providers', 'magpie', 'models'])), ['relay/glm-4.6'])

    restoreFile(entries[0].before)
    assert.equal(fs.existsSync(file), false)
  } finally { done() }
})

test('comments, other providers and the user\'s keys in magpie\'s entry stay; disconnect is byte-exact', () => {
  const { home, done } = scratch()
  try {
    const file = hermesPath(context(home))
    const original = `# my hermes settings
model:
  provider: openrouter
  default: some/model
providers:
  openrouter:
    base_url: https://openrouter.ai/api/v1
    api_key: \${OPENROUTER_KEY}
  magpie:
    # my own note
    default_model: old/model
    key_env: MAGPIE_API_KEY
    request_timeout_seconds: 60
    extra_headers:
      X-Trace: 1
agent:
  reasoning_effort: low
`
    write(file, original)
    const entries = hermes.apply(context(home))
    const text = fs.readFileSync(file, 'utf8')
    assert.match(text, /^# my hermes settings\n/)
    assert.match(text, /^ {2}openrouter:\n {4}base_url: https:\/\/openrouter\.ai\/api\/v1\n {4}api_key: \$\{OPENROUTER_KEY\}$/m)
    assert.match(text, /^ {4}# my own note$/m)
    assert.match(text, /^ {4}default_model: old\/model$/m)
    assert.match(text, /^ {4}key_env: MAGPIE_API_KEY$/m)
    assert.match(text, /^ {4}request_timeout_seconds: 60$/m)
    assert.match(text, /^ {4}extra_headers:\n {6}X-Trace: 1\n {6}User-Agent: hermes-agent$/m)
    assert.match(text, /^ {2}provider: magpie\n {2}default: relay\/glm-4\.6$/m)
    assert.match(text, /^agent:\n {2}reasoning_effort: low$/m)

    const root = document(file)
    assert.equal(scalar(at(root, ['providers', 'openrouter', 'base_url'])), 'https://openrouter.ai/api/v1')
    assert.equal(scalar(at(root, ['providers', 'magpie', 'api_key'])), testKey)

    restoreFile(entries[0].before)
    assert.equal(fs.readFileSync(file, 'utf8'), original)
  } finally { done() }
})

test('a ${VAR} api_key and an api_mode the user set stay; the address follows the mode', () => {
  const { home, done } = scratch()
  try {
    const file = hermesPath(context(home))
    write(file, `providers:
  magpie:
    api_key: \${MAGPIE_API_KEY}
    transport: anthropic
`)
    hermes.apply(context(home))
    const root = document(file)
    assert.equal(scalar(at(root, ['providers', 'magpie', 'api_key'])), '${MAGPIE_API_KEY}')
    assert.equal(scalar(at(root, ['providers', 'magpie', 'api_mode'])), 'anthropic_messages')
    assert.equal(scalar(at(root, ['providers', 'magpie', 'base_url'])), 'http://127.0.0.1:8787')
  } finally { done() }
})

test('every profile with a config.yaml gets the provider; only the active one is put on the model', () => {
  const { home, done } = scratch()
  try {
    const rootConfig = path.join(home, '.hermes', 'config.yaml')
    const botConfig = path.join(home, '.hermes', 'profiles', 'bot', 'config.yaml')
    write(rootConfig, 'model:\n  provider: openrouter\n  default: some/model\n')
    write(botConfig, '# bot\nmodel:\n  provider: openrouter\n  default: other/model\n')
    write(path.join(home, '.hermes', 'active_profile'), 'bot\n')

    assert.equal(hermesDir(context(home)), path.join(home, '.hermes', 'profiles', 'bot'))
    const entries = hermes.apply(context(home))
    assert.deepEqual(entries.map(entry => entry.file), [botConfig, rootConfig])

    const bot = document(botConfig)
    assert.equal(scalar(at(bot, ['providers', 'magpie', 'base_url'])), 'http://127.0.0.1:8787/v1')
    assert.equal(scalar(at(bot, ['model', 'provider'])), 'magpie')
    assert.equal(scalar(at(bot, ['model', 'default'])), 'relay/glm-4.6')

    const root = document(rootConfig)
    assert.equal(scalar(at(root, ['providers', 'magpie', 'api_key'])), testKey)
    // the other profile's own model is left as its user set it
    assert.equal(scalar(at(root, ['model', 'provider'])), 'openrouter')
    assert.equal(scalar(at(root, ['model', 'default'])), 'some/model')

    for (const entry of [...entries].reverse()) restoreFile(entry.before)
    assert.equal(fs.readFileSync(botConfig, 'utf8'), '# bot\nmodel:\n  provider: openrouter\n  default: other/model\n')
  } finally { done() }
})

test('YAML this editor cannot splice is refused before anything is written', () => {
  const { home, done } = scratch()
  try {
    const file = hermesPath(context(home))

    write(file, 'providers:\n\tmagpie:\n')
    assert.throws(() => hermes.apply(context(home)), error => error.code === 'ADAPTER_CONFIG_UNSUPPORTED')
    assert.equal(fs.readFileSync(file, 'utf8'), 'providers:\n\tmagpie:\n')

    write(file, 'providers: {magpie: {api_key: x}}\n')
    assert.throws(() => hermes.apply(context(home)), error => error.code === 'ADAPTER_CONFIG_UNSUPPORTED')
    assert.equal(fs.readFileSync(file, 'utf8'), 'providers: {magpie: {api_key: x}}\n')

    write(file, 'model: 5\nproviders: 7\n')
    assert.throws(() => hermes.apply(context(home)), error => error.code === 'ADAPTER_CONFIG_MALFORMED')
    assert.equal(fs.readFileSync(file, 'utf8'), 'model: 5\nproviders: 7\n')
  } finally { done() }
})

test('a profile that cannot be edited refuses the whole connect', () => {
  const { home, done } = scratch()
  try {
    const rootConfig = path.join(home, '.hermes', 'config.yaml')
    const botConfig = path.join(home, '.hermes', 'profiles', 'bot', 'config.yaml')
    write(rootConfig, 'model:\n  provider: openrouter\n')
    write(botConfig, 'providers: {flow: 1}\n')
    write(path.join(home, '.hermes', 'active_profile'), 'bot\n')
    const before = fs.readFileSync(rootConfig)
    assert.throws(() => hermes.apply(context(home)), error => error.code === 'ADAPTER_CONFIG_UNSUPPORTED')
    assert.deepEqual(fs.readFileSync(rootConfig), before)
    assert.equal(fs.readFileSync(botConfig, 'utf8'), 'providers: {flow: 1}\n')
  } finally { done() }
})

test('CRLF and a file without a trailing newline are kept', () => {
  const { home, done } = scratch()
  try {
    const file = hermesPath(context(home))
    const original = 'model:\r\n  provider: openrouter\r\n  default: other/model'
    write(file, original)
    const entries = hermes.apply(context(home))
    const text = fs.readFileSync(file, 'utf8')
    assert.equal((text.match(/\n/g) ?? []).length, (text.match(/\r\n/g) ?? []).length)
    assert.match(text, /^ {2}provider: magpie\r\n {2}default: relay\/glm-4\.6/m)
    restoreFile(entries[0].before)
    assert.equal(fs.readFileSync(file, 'utf8'), original)
  } finally { done() }
})

test('connecting twice over the same file writes the same bytes', () => {
  const { home, done } = scratch()
  try {
    const file = hermesPath(context(home))
    write(file, 'model:\n  provider: openrouter\n  default: some/model\nproviders:\n  openrouter:\n    base_url: https://openrouter.ai/api/v1\n')
    hermes.apply(context(home))
    const first = fs.readFileSync(file, 'utf8')
    hermes.apply(context(home))
    assert.equal(fs.readFileSync(file, 'utf8'), first)
  } finally { done() }
})

test('flow collections, block scalars and sequences of mappings elsewhere are left alone', () => {
  const { home, done } = scratch()
  try {
    const file = hermesPath(context(home))
    const original = `model:
  provider: openrouter
  default: some/model
providers:
  openrouter:
    base_url: https://openrouter.ai/api/v1
system_prompt: |
  You are a helpful bot.
  # not a comment
mcp_servers:
  filesystem:
    command: npx
    args: ["-y", "@modelcontextprotocol/server-filesystem"]
skills:
  - name: one
    path: /tmp/one
  - name: two
    path: /tmp/two
notes:
  - |
    first line
    second line
`
    write(file, original)
    const entries = hermes.apply(context(home))
    const text = fs.readFileSync(file, 'utf8')
    assert.match(text, /^system_prompt: \|\n {2}You are a helpful bot\.\n {2}# not a comment$/m)
    assert.match(text, /^ {4}args: \["-y", "@modelcontextprotocol\/server-filesystem"\]$/m)
    assert.match(text, /^skills:\n {2}- name: one\n {4}path: \/tmp\/one\n {2}- name: two\n {4}path: \/tmp\/two$/m)
    assert.match(text, /^notes:\n {2}- \|\n {4}first line\n {4}second line$/m)
    assert.match(text, /^ {2}provider: magpie\n {2}default: relay\/glm-4\.6$/m)

    restoreFile(entries[0].before)
    assert.equal(fs.readFileSync(file, 'utf8'), original)
  } finally { done() }
})

test('the paths follow the platform, HERMES_HOME and the sticky profile', () => {
  const { root, home, done } = scratch()
  try {
    assert.equal(hermesPath(context(home)), path.join(home, '.hermes', 'config.yaml'))
    assert.equal(hermesPath(context(home, { platform: 'darwin' })), path.join(home, '.hermes', 'config.yaml'))
    assert.equal(hermesPath(context(home, { platform: 'win32' })), path.join(home, 'AppData', 'Local', 'hermes', 'config.yaml'))
    assert.equal(hermesPath(context(home, { platform: 'win32', env: { LOCALAPPDATA: path.join(root, 'local') } })),
      path.join(root, 'local', 'hermes', 'config.yaml'))

    const moved = path.join(root, 'moved')
    assert.equal(hermesPath(context(home, { env: { HERMES_HOME: moved } })), path.join(moved, 'config.yaml'))
    assert.equal(hermesPath(context(home, { env: { HERMES_HOME: 'relative' } })), path.join(home, '.hermes', 'config.yaml'))

    // a HERMES_HOME naming a profile is that profile
    const profile = path.join(home, '.hermes', 'profiles', 'bot')
    assert.equal(hermesPath(context(home, { env: { HERMES_HOME: profile } })), path.join(profile, 'config.yaml'))

    // a sticky profile in active_profile
    write(path.join(home, '.hermes', 'active_profile'), '\ufeffbot\n')
    fs.mkdirSync(profile, { recursive: true })
    assert.equal(hermesDir(context(home)), profile)
    // a deleted profile is not live
    write(path.join(home, '.hermes', 'profiles', '.deleted', 'bot'), '')
    assert.equal(hermesDir(context(home)), path.join(home, '.hermes'))
  } finally { done() }
})

test('detection uses the config, the folder or the binary on PATH', () => {
  const { root, home, done } = scratch()
  try {
    assert.equal(hermes.detect(context(home)), false)
    write(hermesPath(context(home)), 'model:\n  provider: openrouter\n')
    assert.equal(hermes.detect(context(home)), true)

    const bare = path.join(root, 'bare')
    const bin = path.join(bare, 'bin')
    fs.mkdirSync(bin, { recursive: true })
    fs.writeFileSync(path.join(bin, 'hermes'), '')
    assert.equal(hermes.detect(context(home, { home: bare, env: { PATH: bin } })), true)
    assert.equal(hermes.detect(context(home, { home: bare, env: { PATH: bin, HERMES_HOME: path.join(root, 'none') } })), true)
  } finally { done() }
})
