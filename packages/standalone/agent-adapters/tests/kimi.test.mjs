import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseConfig } from '../../../local-hub/agents/formats.mjs'
import { kimi } from '../adapters/kimi.mjs'
import { restoreFile } from '../helpers.mjs'

const TMP = fs.realpathSync(os.tmpdir())
const scratch = () => {
  const root = fs.mkdtempSync(path.join(TMP, 'ofm-kimi-'))
  return { root, home: path.join(root, 'home'), done: () => fs.rmSync(root, { recursive: true, force: true }) }
}
const context = (home, extra = {}) => ({
  home, env: {}, platform: 'linux',
  gateway: { baseUrl: 'http://127.0.0.1:8787', key: 'gw-key' },
  model: 'relay/glm-4.6',
  ...extra,
})
const plain = value => JSON.parse(JSON.stringify(value))
const readToml = file => plain(parseConfig(fs.readFileSync(file, 'utf8'), 'toml'))
const write = (file, text) => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
}

const ORIGINAL = `default_model = "moonshot/kimi-k2"

[providers.moonshot]
type = "kimi"
base_url = "https://api.moonshot.cn/v1"
api_key = "sk-mine"

[models."moonshot/kimi-k2"]
provider = "moonshot"
model = "kimi-k2"
max_context_size = 256000
`

test('connect adds the gateway provider, its model and the default; disconnect restores the bytes', () => {
  const { home, done } = scratch()
  try {
    const file = path.join(home, '.kimi-code', 'config.toml')
    write(file, ORIGINAL)
    const entries = kimi.apply(context(home))

    assert.equal(entries.length, 1)
    assert.equal(entries[0].file, file)
    assert.equal(entries[0].format, 'toml')

    const value = readToml(file)
    assert.equal(value.default_model, 'magpie/relay/glm-4.6')
    assert.deepEqual(value.providers.magpie, {
      type: 'kimi', base_url: 'http://127.0.0.1:8787/v1', api_key: 'gw-key',
    })
    assert.deepEqual(value.models['magpie/relay/glm-4.6'], {
      provider: 'magpie',
      model: 'relay/glm-4.6',
      max_context_size: 128000,
      capabilities: ['tool_use'],
    })
    // the user's own provider and model are untouched
    assert.deepEqual(value.providers.moonshot, {
      type: 'kimi', base_url: 'https://api.moonshot.cn/v1', api_key: 'sk-mine',
    })
    assert.deepEqual(value.models['moonshot/kimi-k2'], {
      provider: 'moonshot', model: 'kimi-k2', max_context_size: 256000,
    })

    restoreFile(entries[0].before)
    assert.equal(fs.readFileSync(file, 'utf8'), ORIGINAL)
  } finally { done() }
})

test('the old kimi-cli config gets no capabilities, which it refuses', () => {
  const { home, done } = scratch()
  try {
    fs.mkdirSync(path.join(home, '.kimi'), { recursive: true })
    const file = path.join(home, '.kimi', 'config.toml')
    write(file, 'default_model = "moonshot/kimi-k2"\n')
    kimi.apply(context(home))
    const value = readToml(file)
    assert.equal(kimi.path(context(home)), file)
    assert.equal(value.models['magpie/relay/glm-4.6'].capabilities, undefined)
    assert.equal(value.models['magpie/relay/glm-4.6'].provider, 'magpie')
  } finally { done() }
})

test('~/.kimi-code wins over ~/.kimi, and KIMI_CODE_HOME wins over both', () => {
  const { root, home, done } = scratch()
  try {
    fs.mkdirSync(path.join(home, '.kimi'), { recursive: true })
    assert.equal(kimi.path(context(home)), path.join(home, '.kimi', 'config.toml'))
    fs.mkdirSync(path.join(home, '.kimi-code'), { recursive: true })
    assert.equal(kimi.path(context(home)), path.join(home, '.kimi-code', 'config.toml'))
    const custom = path.join(root, 'kimi-home')
    assert.equal(kimi.path(context(home, { env: { KIMI_CODE_HOME: custom } })), path.join(custom, 'config.toml'))
    assert.equal(kimi.path(context(home, { env: { KIMI_SHARE_DIR: path.join(root, 'share') } })),
      path.join(home, '.kimi-code', 'config.toml'))
  } finally { done() }
})

test('a fresh connect creates config.toml and disconnect deletes it', () => {
  const { home, done } = scratch()
  try {
    const file = path.join(home, '.kimi-code', 'config.toml')
    const entries = kimi.apply(context(home))
    assert.equal(entries[0].before.existed, false)
    const value = readToml(file)
    assert.equal(value.default_model, 'magpie/relay/glm-4.6')
    assert.equal(value.providers.magpie.api_key, 'gw-key')
    restoreFile(entries[0].before)
    assert.equal(fs.existsSync(file), false)
  } finally { done() }
})

test('a malformed config.toml is refused and left byte-identical', () => {
  const { home, done } = scratch()
  try {
    const file = path.join(home, '.kimi-code', 'config.toml')
    const broken = 'default_model =\n\n[providers.magpie]\ntype = "kimi"\n'
    write(file, broken)
    assert.throws(() => kimi.apply(context(home)), error => error.code === 'ADAPTER_CONFIG_MALFORMED')
    assert.equal(fs.readFileSync(file, 'utf8'), broken)
  } finally { done() }
})

test('detection uses the config file, its folder variable or kimi on PATH', () => {
  const { root, home, done } = scratch()
  try {
    assert.equal(kimi.detect(context(home)), false)
    write(path.join(home, '.kimi-code', 'config.toml'), '')
    assert.equal(kimi.detect(context(home)), true)
    assert.equal(kimi.detect(context(home, { env: { KIMI_SHARE_DIR: path.join(root, 'share') } })), true)
  } finally { done() }
})
