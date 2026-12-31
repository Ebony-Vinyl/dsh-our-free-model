import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseConfig } from '../../../local-hub/agents/formats.mjs'
import { grokApp, grokAppDir, grokAppPath } from '../adapters/grokapp.mjs'
import { restoreFile } from '../helpers.mjs'

const testKey = ['test', 'gateway', 'key'].join('-')

const scratch = () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-grokapp-'))
  return { root, home: path.join(root, 'home'), done: () => fs.rmSync(root, { recursive: true, force: true }) }
}

const context = (home, extra = {}) => ({
  home,
  env: {},
  platform: 'linux',
  gateway: { baseUrl: 'http://127.0.0.1:8787/', key: testKey },
  model: 'kimi/k2',
  ...extra,
})

const read = file => JSON.parse(JSON.stringify(parseConfig(fs.readFileSync(file, 'utf8'), 'toml')))
const write = (file, text) => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
}

const fixture = `[models]
default = "deepseek"
max_retries = 3

# my own channel
[model.deepseek]
model = "deepseek-v4-flash"
base_url = "https://api.deepseek.com/v1"
name = "DeepSeek"
api_key = "sk-test"
api_backend = "chat_completions"
app_provider_mode = "generic"
app_models = "[{\\"id\\":\\"deepseek-v4-flash\\",\\"name\\":\\"Flash\\"}]"
app_efforts = "[]"
supports_reasoning_effort = false
context_window = 1000000
`

test('connect adds magpie\'s channel and leaves the App\'s route alone', () => {
  const { home, done } = scratch()
  try {
    const file = grokAppPath(context(home))
    const entries = grokApp.apply(context(home))
    assert.deepEqual(entries.map(entry => entry.file), [file])
    assert.equal(entries[0].before.existed, false)

    const value = read(file)
    assert.equal(Object.hasOwn(value, 'models'), false)
    const channel = value.model.magpie
    assert.equal(channel.model, 'kimi/k2')
    assert.equal(channel.base_url, 'http://127.0.0.1:8787/v1')
    assert.equal(channel.name, 'magpie')
    assert.equal(channel.api_key, testKey)
    assert.equal(channel.api_backend, 'chat_completions')
    assert.equal(channel.app_provider_mode, 'generic')
    assert.deepEqual(JSON.parse(channel.app_models), [{ id: 'kimi/k2', name: 'kimi/k2' }])
    assert.equal(channel.app_efforts, '[]')
    assert.equal(channel.supports_reasoning_effort, false)
    assert.equal(Object.hasOwn(channel, 'context_window'), false)
    assert.equal(Object.hasOwn(channel, 'app_supports_vision'), false)

    restoreFile(entries[0].before)
    assert.equal(fs.existsSync(file), false)
  } finally { done() }
})

test('an existing channel and the [models] route keep their keys and comment', () => {
  const { home, done } = scratch()
  try {
    const file = grokAppPath(context(home))
    write(file, fixture.replace('[model.deepseek]', '[model.magpie]\nsome_user_key = "kept"\n\n[model.deepseek]'))
    const entries = grokApp.apply(context(home))
    const value = read(file)
    assert.equal(value.models.default, 'deepseek')
    assert.equal(value.models.max_retries, 3)
    assert.deepEqual(value.model.deepseek, {
      model: 'deepseek-v4-flash',
      base_url: 'https://api.deepseek.com/v1',
      name: 'DeepSeek',
      api_key: 'sk-test',
      api_backend: 'chat_completions',
      app_provider_mode: 'generic',
      app_models: '[{"id":"deepseek-v4-flash","name":"Flash"}]',
      app_efforts: '[]',
      supports_reasoning_effort: false,
      context_window: 1000000,
    })
    assert.equal(value.model.magpie.some_user_key, 'kept')
    assert.equal(value.model.magpie.context_window, undefined)
    assert.match(fs.readFileSync(file, 'utf8'), /# my own channel/m)

    restoreFile(entries[0].before)
    assert.equal(fs.readFileSync(file, 'utf8'), fixture.replace('[model.deepseek]', '[model.magpie]\nsome_user_key = "kept"\n\n[model.deepseek]'))
  } finally { done() }
})

test('a malformed config.toml is refused byte-identical', () => {
  const { home, done } = scratch()
  try {
    const file = grokAppPath(context(home))
    for (const broken of ['[models\ndefault = "x"\n', 'models = { default = "x"\n']) {
      write(file, broken)
      assert.throws(() => grokApp.apply(context(home)), error => error.code === 'ADAPTER_CONFIG_MALFORMED')
      assert.equal(fs.readFileSync(file, 'utf8'), broken)
    }
  } finally { done() }
})

test('the data folder follows the App\'s default per OS, its fallback and GROK_APP_HOME', () => {
  const { root, home, done } = scratch()
  try {
    const darwin = context(home, { platform: 'darwin' })
    assert.equal(grokAppDir(darwin), path.join(home, 'Library', 'Application Support', 'com.grokapp.grok-app'))
    const roaming = path.join(root, 'Roaming')
    const win = context(home, { platform: 'win32', env: { APPDATA: roaming } })
    assert.equal(grokAppDir(win), path.join(roaming, 'grokapp', 'grok-app', 'data'))
    const linux = context(home, { env: { XDG_DATA_HOME: path.join(root, 'share') } })
    assert.equal(grokAppDir(linux), path.join(root, 'share', 'grok-app'))
    fs.mkdirSync(path.join(home, '.grok-app'), { recursive: true })
    assert.equal(grokAppDir(linux), path.join(home, '.grok-app'))
    const custom = path.join(root, 'custom')
    assert.equal(grokAppDir(context(home, { env: { GROK_APP_HOME: custom } })), custom)
  } finally { done() }
})

test('detection is the App\'s data folder', () => {
  const { home, done } = scratch()
  try {
    assert.equal(grokApp.detect(context(home)), false)
    fs.mkdirSync(grokAppDir(context(home)), { recursive: true })
    assert.equal(grokApp.detect(context(home)), true)
  } finally { done() }
})
