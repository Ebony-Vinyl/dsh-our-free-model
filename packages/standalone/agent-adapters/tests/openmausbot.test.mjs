import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openmausbot, ombDir, ombConfigPath } from '../adapters/openmausbot.mjs'
import { restoreFile } from '../helpers.mjs'

const TMP = fs.realpathSync(os.tmpdir())
const scratch = () => {
  const root = fs.mkdtempSync(path.join(TMP, 'ofm-omb-'))
  return { root, home: path.join(root, 'home'), done: () => fs.rmSync(root, { recursive: true, force: true }) }
}
const context = (home, extra = {}) => ({
  home, env: {}, platform: 'linux',
  gateway: { baseUrl: 'http://127.0.0.1:18900', key: ['test', 'gateway', 'key'].join('-') },
  model: 'relay/glm-4.6',
  ...extra,
})
const write = (file, text) => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
}
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'))

test('connect adds the engine beside the default fleet; restore takes the fleet back out', () => {
  const { home, done } = scratch()
  try {
    const file = path.join(home, '.openmausbot', 'config.json')
    const original = '{"language":"de","threads":{"maxConcurrentPerBot":3}}\n'
    write(file, original)
    const [entry] = openmausbot.apply(context(home))
    assert.deepEqual(entry.before, { path: file, existed: true, bytes: Buffer.from(original).toString('base64') })

    const value = readJson(file)
    assert.equal(value.language, 'de')
    assert.deepEqual(value.threads, { maxConcurrentPerBot: 3 })
    assert.equal(Object.keys(value.instances).length, 28)
    assert.deepEqual(value.instances.grok, { driver: 'grokAgent' })
    assert.deepEqual(value.instances.chatgpt, { driver: 'codex', displayName: 'ChatGPT plan', config: { authMode: 'chatgpt-plan' } })
    assert.deepEqual(value.instances.openai.config, {
      url: 'https://api.openai.com/v1', apiKeyEnv: 'OMB_OPENAI_API_KEY', catalog: 'openai',
    })

    const engine = value.instances.magpie
    assert.equal(engine.driver, 'claudeAgent')
    assert.equal(engine.displayName, 'magpie')
    assert.equal(engine.access, 'custom')
    assert.deepEqual(engine.config, {
      configDir: path.join(home, '.openmausbot', 'providers', 'magpie'),
      requireApiKey: true,
      endpointModels: ['relay/glm-4.6'],
    })
    assert.deepEqual(engine.environment, {
      ANTHROPIC_BASE_URL: 'http://127.0.0.1:18900',
      ANTHROPIC_AUTH_TOKEN: ['test', 'gateway', 'key'].join('-'),
      ANTHROPIC_API_KEY: ['test', 'gateway', 'key'].join('-'),
      ANTHROPIC_MODEL: 'relay/glm-4.6',
    })

    restoreFile(entry.before)
    assert.equal(fs.readFileSync(file, 'utf8'), original)
  } finally { done() }
})

test('a fleet of the user\'s own is kept, their Claude is carried over, their keys stay', () => {
  const { home, done } = scratch()
  try {
    const file = path.join(home, '.openmausbot', 'config.json')
    write(file, JSON.stringify({
      instances: {
        codex: { driver: 'codex' },
        claude: { driver: 'claudeAgent', config: { cli: '/opt/claude/bin/claude' } },
        work: { driver: 'claudeAgent', displayName: 'Work', config: { configDir: '~/.claude-work' } },
        magpie: {
          driver: 'claudeAgent',
          displayName: 'Magpie GW',
          icon: { kind: 'preset', preset: 'magpie' },
          hidden: true,
          config: { requireApiKey: true, note: 'mine' },
          environment: { ANTHROPIC_MODEL: 'relay/glm-4.6', HTTPS_PROXY: 'http://proxy:8080' },
        },
      },
    }, null, 2))
    openmausbot.apply(context(home))
    const value = readJson(file)
    assert.deepEqual(value.instances.codex, { driver: 'codex' })
    assert.deepEqual(value.instances.claude, { driver: 'claudeAgent', config: { cli: '/opt/claude/bin/claude' } })
    assert.deepEqual(value.instances.work, { driver: 'claudeAgent', displayName: 'Work', config: { configDir: '~/.claude-work' } })
    const engine = value.instances.magpie
    assert.equal(engine.displayName, 'Magpie GW')
    assert.equal(engine.hidden, true)
    assert.deepEqual(engine.icon, { kind: 'preset', preset: 'magpie' })
    assert.equal(engine.config.note, 'mine')
    assert.equal(engine.config.cli, '/opt/claude/bin/claude')
    assert.deepEqual(engine.config.endpointModels, ['relay/glm-4.6'])
    assert.equal(engine.environment.HTTPS_PROXY, 'http://proxy:8080')
    assert.equal(engine.environment.ANTHROPIC_MODEL, 'relay/glm-4.6')
  } finally { done() }
})

test('a fresh config.json gets the default fleet and Magpie, and disconnect deletes it', () => {
  const { home, done } = scratch()
  try {
    const file = path.join(home, '.openmausbot', 'config.json')
    const [entry] = openmausbot.apply(context(home))
    assert.equal(entry.before.existed, false)
    const value = readJson(file)
    assert.equal(Object.keys(value.instances).length, 28)
    assert.equal(value.instances.magpie.driver, 'claudeAgent')
    restoreFile(entry.before)
    assert.equal(fs.existsSync(file), false)
  } finally { done() }
})

test('a model id OpenMausBot refuses leaves the file alone', () => {
  const { home, done } = scratch()
  try {
    const file = path.join(home, '.openmausbot', 'config.json')
    const original = '{"language":"de"}\n'
    write(file, original)
    assert.throws(() => openmausbot.apply(context(home, { model: 'glm 4.6 (beta)' })),
      error => error.code === 'ADAPTER_MODEL_INVALID' && /CLAUDE_MODEL_ID/.test(error.message))
    assert.equal(fs.readFileSync(file, 'utf8'), original)
  } finally { done() }
})

test('a malformed config is refused byte for byte', () => {
  const { home, done } = scratch()
  try {
    const file = path.join(home, '.openmausbot', 'config.json')
    const broken = '{"instances": '
    write(file, broken)
    assert.throws(() => openmausbot.apply(context(home)), error => error.code === 'ADAPTER_CONFIG_MALFORMED')
    assert.equal(fs.readFileSync(file, 'utf8'), broken)
  } finally { done() }
})

test('an instances that is not a map of engines is refused', () => {
  const { home, done } = scratch()
  try {
    const file = path.join(home, '.openmausbot', 'config.json')
    const original = '{"instances": []}\n'
    write(file, original)
    assert.throws(() => openmausbot.apply(context(home)), error => error.code === 'ADAPTER_CONFIG_MALFORMED')
    assert.equal(fs.readFileSync(file, 'utf8'), original)
  } finally { done() }
})

test('the data folder follows OMB_DATA_DIR, and detection uses the folder or the app', () => {
  const { root, home, done } = scratch()
  try {
    assert.equal(ombDir(context(home)), path.join(home, '.openmausbot'))
    assert.equal(ombConfigPath(context(home)), path.join(home, '.openmausbot', 'config.json'))
    const custom = path.join(root, 'omb')
    assert.equal(ombDir(context(home, { env: { OMB_DATA_DIR: custom } })), custom)
    assert.equal(ombDir(context(home, { env: { OMB_DATA_DIR: 'relative' } })), path.join(home, '.openmausbot'))

    assert.equal(openmausbot.detect(context(home)), false)
    fs.mkdirSync(path.join(home, '.openmausbot'), { recursive: true })
    assert.equal(openmausbot.detect(context(home)), true)

    const win = scratch()
    try {
      const local = path.join(win.root, 'local')
      write(path.join(local, 'Programs', 'openmausbot', 'OpenMausBot.exe'), '')
      assert.equal(openmausbot.detect(context(win.home, { platform: 'win32', env: { LOCALAPPDATA: local } })), true)
      assert.equal(openmausbot.detect(context(win.home, { platform: 'win32', env: { LOCALAPPDATA: path.join(local, 'nope') } })), false)
    } finally { win.done() }

    const mac = scratch()
    try {
      fs.mkdirSync(path.join(mac.home, 'Applications', 'OpenMausBot.app'), { recursive: true })
      assert.equal(openmausbot.detect(context(mac.home, { platform: 'darwin' })), true)
    } finally { mac.done() }
  } finally { done() }
})
