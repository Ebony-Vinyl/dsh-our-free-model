import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { commandCode } from '../adapters/commandcode.mjs'
import { restoreFile } from '../helpers.mjs'

const TMP = fs.realpathSync(os.tmpdir())
const scratch = () => {
  const root = fs.mkdtempSync(path.join(TMP, 'ofm-commandcode-'))
  return { root, home: path.join(root, 'home'), done: () => fs.rmSync(root, { recursive: true, force: true }) }
}
const context = (home, extra = {}) => ({
  home,
  env: {},
  platform: 'linux',
  gateway: { baseUrl: 'http://127.0.0.1:8787', key: 'gw-key' },
  model: 'relay/glm-4.6',
  ...extra,
})
const write = (file, text) => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
}

const SETTINGS = `{
  "model": "native/one",
  "modelProvider": "native",
  "reasoningEffort": {
    "native/one": "high"
  },
  "theme": "dark"
}
`
const PROVIDERS = `{
  "provider": {
    "native": {
      "name": "native",
      "api": "openai-completions",
      "baseURL": "http://example.invalid/v1",
      "apiKey": "native-key",
      "models": {
        "native/one": {
          "name": "One"
        }
      }
    }
  }
}
`

test('connect writes the provider and selects it; other providers and keys stay; disconnect restores', () => {
  const { home, done } = scratch()
  try {
    const dir = path.join(home, '.commandcode')
    const settingsFile = path.join(dir, 'settings.json')
    const providersFile = path.join(dir, 'providers.json')
    write(settingsFile, SETTINGS)
    write(providersFile, PROVIDERS)
    const entries = commandCode.apply(context(home))
    assert.deepEqual(entries.map(entry => entry.file).sort(), [providersFile, settingsFile].sort())

    const providers = JSON.parse(fs.readFileSync(providersFile, 'utf8'))
    assert.deepEqual(Object.keys(providers.provider).sort(), ['magpie', 'native'])
    assert.deepEqual(providers.provider.magpie, {
      name: 'magpie',
      api: 'openai-completions',
      baseURL: 'http://127.0.0.1:8787/v1',
      apiKey: false,
      models: { 'relay/glm-4.6': { name: 'relay/glm-4.6' } },
    })
    assert.equal(providers.provider.native.baseURL, 'http://example.invalid/v1')

    const settings = JSON.parse(fs.readFileSync(settingsFile, 'utf8'))
    assert.equal(settings.model, 'magpie/relay/glm-4.6')
    assert.equal(settings.modelProvider, 'magpie')
    assert.deepEqual(settings.reasoningEffort, { 'native/one': 'high' })
    assert.equal(settings.theme, 'dark')

    for (const entry of [...entries].reverse()) restoreFile(entry.before)
    assert.equal(fs.readFileSync(settingsFile, 'utf8'), SETTINGS)
    assert.equal(fs.readFileSync(providersFile, 'utf8'), PROVIDERS)
  } finally { done() }
})

test('a fresh connect creates both files; disconnect removes them', () => {
  const { home, done } = scratch()
  try {
    const dir = path.join(home, '.commandcode')
    const entries = commandCode.apply(context(home))
    const providers = JSON.parse(fs.readFileSync(path.join(dir, 'providers.json'), 'utf8'))
    assert.equal(providers.provider.magpie.apiKey, false)
    const settings = JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8'))
    assert.equal(settings.model, 'magpie/relay/glm-4.6')
    assert.equal(settings.modelProvider, 'magpie')
    for (const entry of [...entries].reverse()) restoreFile(entry.before)
    assert.equal(fs.existsSync(path.join(dir, 'providers.json')), false)
    assert.equal(fs.existsSync(path.join(dir, 'settings.json')), false)
  } finally { done() }
})

test('fields the user added inside the magpie provider survive; models are magpie\'s', () => {
  const { home, done } = scratch()
  try {
    const dir = path.join(home, '.commandcode')
    write(path.join(dir, 'providers.json'), JSON.stringify({
      provider: {
        magpie: {
          name: 'magpie', api: 'openai-completions', baseURL: 'http://old/v1', apiKey: false,
          models: { 'relay/old': { name: 'Old' } },
          contextWindow: 1234,
          note: 'mine',
        },
      },
    }, null, 2))
    commandCode.apply(context(home))
    const providers = JSON.parse(fs.readFileSync(path.join(dir, 'providers.json'), 'utf8'))
    assert.equal(providers.provider.magpie.contextWindow, 1234)
    assert.equal(providers.provider.magpie.note, 'mine')
    assert.equal(providers.provider.magpie.baseURL, 'http://127.0.0.1:8787/v1')
    assert.deepEqual(Object.keys(providers.provider.magpie.models), ['relay/glm-4.6'])
  } finally { done() }
})

test('a malformed file is refused before either file is written', () => {
  const { home, done } = scratch()
  try {
    const dir = path.join(home, '.commandcode')
    const settingsFile = path.join(dir, 'settings.json')
    write(path.join(dir, 'providers.json'), '{"provider": {"native": {}}\n')
    write(settingsFile, SETTINGS)
    assert.throws(() => commandCode.apply(context(home)), error => error.code === 'ADAPTER_CONFIG_MALFORMED')
    assert.equal(fs.readFileSync(settingsFile, 'utf8'), SETTINGS)
    assert.equal(fs.readFileSync(path.join(dir, 'providers.json'), 'utf8'), '{"provider": {"native": {}}\n')
  } finally { done() }
})

test('a provider that is not an object is refused as a schema conflict', () => {
  const { home, done } = scratch()
  try {
    const dir = path.join(home, '.commandcode')
    write(path.join(dir, 'providers.json'), '{"provider": "nope"}\n')
    assert.throws(() => commandCode.apply(context(home)), error => error.code === 'ADAPTER_CONFIG_SCHEMA')
  } finally { done() }
})

test('path and detection follow the folder and the command', () => {
  const { root, home, done } = scratch()
  try {
    assert.equal(commandCode.path(context(home)), path.join(home, '.commandcode', 'settings.json'))
    assert.equal(commandCode.detect(context(home)), false)
    const bin = path.join(root, 'bin')
    write(path.join(bin, 'command-code'), '')
    assert.equal(commandCode.detect(context(home, { env: { PATH: bin } })), true)
    write(path.join(home, '.commandcode', 'providers.json'), '{}\n')
    assert.equal(commandCode.detect(context(home)), true)
  } finally { done() }
})
