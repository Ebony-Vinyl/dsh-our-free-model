import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseConfig } from '../../../local-hub/agents/formats.mjs'
import { zed } from '../adapters/zed.mjs'
import { restoreFile } from '../helpers.mjs'

const TMP = fs.realpathSync(os.tmpdir())
const scratch = () => {
  const root = fs.mkdtempSync(path.join(TMP, 'ofm-zed-'))
  return { root, home: path.join(root, 'home'), done: () => fs.rmSync(root, { recursive: true, force: true }) }
}
const context = (home, extra = {}) => ({
  home, env: {}, platform: 'linux',
  gateway: { baseUrl: 'http://127.0.0.1:8787', key: 'gw-key' },
  model: 'relay/glm-4.6',
  ...extra,
})
const plain = value => JSON.parse(JSON.stringify(value))
const readJsonc = file => plain(parseConfig(fs.readFileSync(file, 'utf8'), 'jsonc'))
const write = (file, text) => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
}

test('connect writes the gateway provider and picks its model; disconnect restores the bytes', () => {
  const { home, done } = scratch()
  try {
    const file = path.join(home, '.config', 'zed', 'settings.json')
    const original = `{
  // my editor settings stay
  "theme": "One Dark",
  "agent": {"profiles": {"ask": {"name": "Ask"}}}
}
`
    write(file, original)
    const calls = []
    const entries = zed.apply(context(home, { keychain: call => calls.push(call) }))

    assert.deepEqual(calls, [{ platform: 'linux', url: 'http://127.0.0.1:8787/v1', key: 'gw-key' }])
    assert.equal(entries.length, 1)
    assert.equal(entries[0].file, file)
    assert.equal(entries[0].format, 'jsonc')
    assert.deepEqual(entries[0].before, { path: file, existed: true, bytes: Buffer.from(original).toString('base64') })

    const value = readJsonc(file)
    const provider = value.language_models.openai_compatible.magpie
    assert.equal(provider.api_url, 'http://127.0.0.1:8787/v1')
    assert.deepEqual(provider.available_models.map(model => model.name), ['relay/glm-4.6'])
    assert.equal(provider.available_models[0].max_tokens, 128000)
    assert.deepEqual(provider.available_models[0].capabilities, {
      tools: true, images: false,
      parallel_tool_calls: false, prompt_cache_key: false,
      chat_completions: true,
    })
    assert.deepEqual(value.agent.default_model, { provider: 'magpie', model: 'relay/glm-4.6' })
    assert.deepEqual(value.agent.profiles.ask, { name: 'Ask' })
    assert.equal(value.theme, 'One Dark')
    assert.match(fs.readFileSync(file, 'utf8'), /\/\/ my editor settings stay/)

    restoreFile(entries[0].before)
    assert.equal(fs.readFileSync(file, 'utf8'), original)
  } finally { done() }
})

test('a fresh connect creates settings.json and disconnect deletes it', () => {
  const { home, done } = scratch()
  try {
    const file = path.join(home, '.config', 'zed', 'settings.json')
    const entries = zed.apply(context(home, { keychain: () => {} }))
    assert.equal(entries[0].before.existed, false)
    assert.equal(fs.existsSync(file), true)
    restoreFile(entries[0].before)
    assert.equal(fs.existsSync(file), false)
  } finally { done() }
})

test('a malformed settings file is refused before the keychain or the file is touched', () => {
  const { home, done } = scratch()
  try {
    const file = path.join(home, '.config', 'zed', 'settings.json')
    const broken = '{"theme": "One Dark",\n'
    write(file, broken)
    const calls = []
    assert.throws(() => zed.apply(context(home, { keychain: call => calls.push(call) })),
      error => error.code === 'ADAPTER_CONFIG_MALFORMED')
    assert.deepEqual(calls, [])
    assert.equal(fs.readFileSync(file, 'utf8'), broken)
  } finally { done() }
})

test('a platform without a credential store refuses rather than writing settings Zed cannot use', () => {
  const { home, done } = scratch()
  try {
    const file = path.join(home, '.config', 'zed', 'settings.json')
    assert.throws(() => zed.apply(context(home)), error => error.code === 'ADAPTER_UNSUPPORTED')
    assert.equal(fs.existsSync(file), false)
  } finally { done() }
})

test('a credential store that refuses leaves settings.json untouched', () => {
  const { home, done } = scratch()
  try {
    const file = path.join(home, '.config', 'zed', 'settings.json')
    const original = '{"agent": {"default_model": {"provider": "zed.dev", "model": "claude-sonnet"}}}\n'
    write(file, original)
    const keychain = () => { throw Object.assign(new Error('ADAPTER_KEYCHAIN_FAILED'), { code: 'ADAPTER_KEYCHAIN_FAILED' }) }
    assert.throws(() => zed.apply(context(home, { keychain })), error => error.code === 'ADAPTER_KEYCHAIN_FAILED')
    assert.equal(fs.readFileSync(file, 'utf8'), original)
  } finally { done() }
})

test('a reasoning_effort the user picked on the model is kept', () => {
  const { home, done } = scratch()
  try {
    const file = path.join(home, '.config', 'zed', 'settings.json')
    write(file, JSON.stringify({
      language_models: {
        openai_compatible: {
          magpie: {
            api_url: 'http://127.0.0.1:8787/v1',
            available_models: [{ name: 'relay/glm-4.6', max_tokens: 1000, reasoning_effort: 'low' }],
          },
        },
      },
    }, null, 2) + '\n')
    zed.apply(context(home, { keychain: () => {} }))
    const provider = readJsonc(file).language_models.openai_compatible.magpie
    assert.equal(provider.available_models.length, 1)
    assert.equal(provider.available_models[0].reasoning_effort, 'low')
    assert.equal(provider.available_models[0].max_tokens, 128000)
  } finally { done() }
})

test('the config paths follow the platform and the env overrides Go reads', () => {
  const { root, home, done } = scratch()
  try {
    assert.equal(zed.path(context(home)), path.join(home, '.config', 'zed', 'settings.json'))
    assert.equal(zed.path(context(home, { platform: 'darwin' })), path.join(home, '.config', 'zed', 'settings.json'))
    assert.equal(zed.path(context(home, { platform: 'win32', env: { APPDATA: path.join(root, 'roaming') } })),
      path.join(root, 'roaming', 'Zed', 'settings.json'))
    assert.equal(zed.path(context(home, { platform: 'win32' })), path.join(home, 'AppData', 'Roaming', 'Zed', 'settings.json'))
    assert.equal(zed.path(context(home, { env: { XDG_CONFIG_HOME: path.join(root, 'xdg') } })),
      path.join(root, 'xdg', 'zed', 'settings.json'))
    assert.equal(zed.path(context(home, { env: { MAGPIE_ZED_CONFIG_DIR: path.join(root, 'custom') } })),
      path.join(root, 'custom', 'settings.json'))
  } finally { done() }
})

test('detection uses the settings file or the editor on PATH', () => {
  const { root, home, done } = scratch()
  try {
    assert.equal(zed.detect(context(home)), false)
    const bin = path.join(root, 'bin')
    fs.mkdirSync(bin, { recursive: true })
    fs.writeFileSync(path.join(bin, 'zed'), '')
    assert.equal(zed.detect(context(home, { env: { PATH: bin } })), true)
    fs.mkdirSync(path.join(home, '.config', 'zed'), { recursive: true })
    fs.writeFileSync(path.join(home, '.config', 'zed', 'settings.json'), '{}\n')
    assert.equal(zed.detect(context(home)), true)
  } finally { done() }
})
