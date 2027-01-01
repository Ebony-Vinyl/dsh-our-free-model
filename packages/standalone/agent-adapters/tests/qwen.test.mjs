import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseConfig } from '../../../local-hub/agents/formats.mjs'
import { qwen } from '../adapters/qwen.mjs'
import { restoreFile } from '../helpers.mjs'

const TMP = fs.realpathSync(os.tmpdir())
const scratch = () => {
  const root = fs.mkdtempSync(path.join(TMP, 'ofm-qwen-'))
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

test('connect appends magpie\'s provider after the user\'s own; disconnect restores the bytes', () => {
  const { home, done } = scratch()
  try {
    const file = path.join(home, '.qwen', 'settings.json')
    const original = `{
  // my qwen settings
  "modelProviders": {"openai": [
    {"baseUrl": "https://mine/v1", "envKey": "MY_KEY", "id": "mine/one", "name": "Mine"}
  ]},
  "env": {"MY_KEY": "mine"},
  "model": {"name": "mine/one", "baseUrl": "https://mine/v1"}
}
`
    write(file, original)
    const entries = qwen.apply(context(home))

    assert.equal(entries.length, 1)
    assert.equal(entries[0].file, file)
    assert.equal(entries[0].format, 'jsonc')

    const value = readJsonc(file)
    assert.deepEqual(value.modelProviders.openai.map(entry => entry.id), ['mine/one', 'relay/glm-4.6'])
    assert.deepEqual(value.modelProviders.openai[1], {
      baseUrl: 'http://127.0.0.1:8787/v1',
      envKey: 'MAGPIE_QWEN_API_KEY',
      id: 'relay/glm-4.6',
      name: 'relay/glm-4.6',
    })
    assert.deepEqual(value.env, { MY_KEY: 'mine', MAGPIE_QWEN_API_KEY: 'gw-key' })
    assert.deepEqual(value.security, { auth: { selectedType: 'openai' } })
    assert.deepEqual(value.model, { name: 'relay/glm-4.6', baseUrl: 'http://127.0.0.1:8787/v1' })
    assert.match(fs.readFileSync(file, 'utf8'), /\/\/ my qwen settings/)

    restoreFile(entries[0].before)
    assert.equal(fs.readFileSync(file, 'utf8'), original)
  } finally { done() }
})

test('a second connect replaces magpie\'s entry instead of repeating it', () => {
  const { home, done } = scratch()
  try {
    const file = path.join(home, '.qwen', 'settings.json')
    write(file, `${JSON.stringify({
      modelProviders: {
        openai: [
          { baseUrl: 'https://old/v1', envKey: 'MAGPIE_QWEN_API_KEY', id: 'old/model', name: 'old/model' },
          { baseUrl: 'https://mine/v1', envKey: 'MY_KEY', id: 'mine/one', name: 'Mine' },
        ],
      },
    }, null, 2)}\n`)
    qwen.apply(context(home))
    const value = readJsonc(file)
    assert.deepEqual(value.modelProviders.openai.map(entry => entry.id), ['mine/one', 'relay/glm-4.6'])
  } finally { done() }
})

test('a fresh connect creates settings.json and disconnect deletes it', () => {
  const { home, done } = scratch()
  try {
    const file = path.join(home, '.qwen', 'settings.json')
    const entries = qwen.apply(context(home))
    assert.equal(entries[0].before.existed, false)
    assert.equal(fs.existsSync(file), true)
    restoreFile(entries[0].before)
    assert.equal(fs.existsSync(file), false)
  } finally { done() }
})

test('a malformed settings file is refused and left byte-identical', () => {
  const { home, done } = scratch()
  try {
    const file = path.join(home, '.qwen', 'settings.json')
    const broken = '{"modelProviders": {"openai": [}\n'
    write(file, broken)
    assert.throws(() => qwen.apply(context(home)), error => error.code === 'ADAPTER_CONFIG_MALFORMED')
    assert.equal(fs.readFileSync(file, 'utf8'), broken)
  } finally { done() }
})

test('the config path follows QWEN_HOME', () => {
  const { root, home, done } = scratch()
  try {
    assert.equal(qwen.path(context(home)), path.join(home, '.qwen', 'settings.json'))
    assert.equal(qwen.path(context(home, { env: { QWEN_HOME: path.join(root, 'qwen-home') } })),
      path.join(root, 'qwen-home', 'settings.json'))
  } finally { done() }
})

test('detection uses the settings file, QWEN_HOME or qwen on PATH', () => {
  const { root, home, done } = scratch()
  try {
    assert.equal(qwen.detect(context(home)), false)
    assert.equal(qwen.detect(context(home, { env: { QWEN_HOME: path.join(root, 'qwen-home') } })), true)
    const bin = path.join(root, 'bin')
    fs.mkdirSync(bin, { recursive: true })
    fs.writeFileSync(path.join(bin, 'qwen'), '')
    assert.equal(qwen.detect(context(home, { env: { PATH: bin } })), true)
  } finally { done() }
})
