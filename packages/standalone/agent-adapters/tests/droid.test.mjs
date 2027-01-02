import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseConfig } from '../../../local-hub/agents/formats.mjs'
import { droid } from '../adapters/droid.mjs'
import { restoreFile } from '../helpers.mjs'

const TMP = fs.realpathSync(os.tmpdir())
const scratch = () => {
  const root = fs.mkdtempSync(path.join(TMP, 'ofm-droid-'))
  return { root, home: path.join(root, 'home'), done: () => fs.rmSync(root, { recursive: true, force: true }) }
}
const context = (home, extra = {}) => ({
  home, env: {}, platform: 'linux',
  gateway: { baseUrl: 'http://127.0.0.1:8787', key: 'gw-key' },
  model: 'relay/glm-4.6',
  ...extra,
})
const plain = value => JSON.parse(JSON.stringify(value))
const readJson = file => plain(parseConfig(fs.readFileSync(file, 'utf8'), 'json'))
const write = (file, text) => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
}

test('connect appends magpie\'s custom model and sets the default; disconnect restores the bytes', () => {
  const { home, done } = scratch()
  try {
    const file = path.join(home, '.factory', 'settings.json')
    const original = `${JSON.stringify({
      customModels: [{
        model: 'kimi-k2', id: 'custom:Kimi-K2-[Groq]-0', displayName: 'Kimi K2 [Groq]',
        baseUrl: 'https://groq/v1', apiKey: 'gsk', provider: 'generic-chat-completion-api',
      }],
      sessionDefaultSettings: { model: 'custom:Kimi-K2-[Groq]-0' },
      theme: 'dark',
    }, null, 2)}\n`
    write(file, original)
    const entries = droid.apply(context(home))

    assert.equal(entries.length, 1)
    assert.equal(entries[0].file, file)
    assert.equal(entries[0].format, 'json')

    const value = readJson(file)
    assert.equal(value.theme, 'dark')
    assert.deepEqual(value.customModels.map(model => model.id), ['custom:Kimi-K2-[Groq]-0', 'custom:magpie/relay/glm-4.6'])
    assert.deepEqual(value.customModels[1], {
      model: 'relay/glm-4.6',
      id: 'custom:magpie/relay/glm-4.6',
      displayName: 'relay/glm-4.6',
      baseUrl: 'http://127.0.0.1:8787/v1',
      apiKey: 'gw-key',
      provider: 'generic-chat-completion-api',
      noImageSupport: true,
    })
    assert.deepEqual(value.sessionDefaultSettings, { model: 'custom:magpie/relay/glm-4.6' })

    restoreFile(entries[0].before)
    assert.equal(fs.readFileSync(file, 'utf8'), original)
  } finally { done() }
})

test('the provider follows the model name, as droid reads it', () => {
  const { home, done } = scratch()
  try {
    const file = path.join(home, '.factory', 'settings.json')
    const providerOf = model => {
      droid.apply(context(home, { model }))
      const entry = readJson(file).customModels.at(-1)
      return { provider: entry.provider, baseUrl: entry.baseUrl }
    }
    assert.deepEqual(providerOf('relay/glm-4.6'), {
      provider: 'generic-chat-completion-api', baseUrl: 'http://127.0.0.1:8787/v1',
    })
    assert.deepEqual(providerOf('relay/gpt-5.2'), { provider: 'openai', baseUrl: 'http://127.0.0.1:8787/v1' })
    assert.deepEqual(providerOf('relay/claude-sonnet-4-6'), { provider: 'anthropic', baseUrl: 'http://127.0.0.1:8787' })
  } finally { done() }
})

test('a previous magpie entry is replaced instead of repeated', () => {
  const { home, done } = scratch()
  try {
    const file = path.join(home, '.factory', 'settings.json')
    write(file, `${JSON.stringify({
      customModels: [
        { model: 'old/model', id: 'custom:magpie/old/model', displayName: 'old', baseUrl: 'https://old/v1', provider: 'openai' },
        { model: 'kimi-k2', id: 'custom:mins', displayName: 'Mine' },
      ],
    }, null, 2)}\n`)
    droid.apply(context(home))
    assert.deepEqual(readJson(file).customModels.map(model => model.id), ['custom:mins', 'custom:magpie/relay/glm-4.6'])
  } finally { done() }
})

test('a fresh connect creates settings.json and disconnect deletes it', () => {
  const { home, done } = scratch()
  try {
    const file = path.join(home, '.factory', 'settings.json')
    const entries = droid.apply(context(home))
    assert.equal(entries[0].before.existed, false)
    assert.equal(readJson(file).sessionDefaultSettings.model, 'custom:magpie/relay/glm-4.6')
    restoreFile(entries[0].before)
    assert.equal(fs.existsSync(file), false)
  } finally { done() }
})

test('a malformed settings file is refused and left byte-identical', () => {
  const { home, done } = scratch()
  try {
    const file = path.join(home, '.factory', 'settings.json')
    const broken = '{"customModels": [\n'
    write(file, broken)
    assert.throws(() => droid.apply(context(home)), error => error.code === 'ADAPTER_CONFIG_MALFORMED')
    assert.equal(fs.readFileSync(file, 'utf8'), broken)
  } finally { done() }
})

test('the config path follows FACTORY_HOME_OVERRIDE, and the legacy config is left alone', () => {
  const { root, home, done } = scratch()
  try {
    assert.equal(droid.path(context(home)), path.join(home, '.factory', 'settings.json'))
    const custom = path.join(root, 'factory-home')
    assert.equal(droid.path(context(home, { env: { FACTORY_HOME_OVERRIDE: custom } })),
      path.join(custom, '.factory', 'settings.json'))
    const legacy = path.join(home, '.factory', 'config.json')
    write(legacy, '{"custom_models": [{"model": "kimi-k2", "model_display_name": "Kimi"}]}\n')
    const before = fs.readFileSync(legacy, 'utf8')
    droid.apply(context(home))
    assert.equal(fs.readFileSync(legacy, 'utf8'), before)
  } finally { done() }
})
