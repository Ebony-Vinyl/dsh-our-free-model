import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseConfig } from '../../../local-hub/agents/formats.mjs'
import { kigi, kigiDir, kigiPath } from '../adapters/kigi.mjs'
import { restoreFile } from '../helpers.mjs'

const testKey = ['test', 'gateway', 'key'].join('-')

const scratch = () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-kigi-'))
  return { root, home: path.join(root, 'home'), done: () => fs.rmSync(root, { recursive: true, force: true }) }
}

const context = (home, extra = {}) => ({
  home,
  env: {},
  platform: 'linux',
  gateway: { baseUrl: 'http://127.0.0.1:8787/', key: testKey },
  model: 'deepseek/pro',
  ...extra,
})

const read = file => JSON.parse(JSON.stringify(parseConfig(fs.readFileSync(file, 'utf8'), 'toml')))
const write = (file, text) => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
}

test('connect writes magpie\'s table, the default and campaigns off; restore removes the file', () => {
  const { home, done } = scratch()
  try {
    const file = kigiPath(context(home))
    assert.equal(file, path.join(home, '.kigi', 'config.toml'))
    const entries = kigi.apply(context(home))
    assert.deepEqual(entries.map(entry => entry.file), [file])
    assert.equal(entries[0].before.existed, false)

    const value = read(file)
    assert.deepEqual(value.model['magpie/deepseek/pro'], {
      model: 'deepseek/pro',
      name: 'deepseek/pro',
      base_url: 'http://127.0.0.1:8787/v1',
      api_key: testKey,
      api_backend: 'chat_completions',
    })
    assert.equal(value.models.default, 'magpie/deepseek/pro')
    assert.equal(value.features.campaigns, false)

    restoreFile(entries[0].before)
    assert.equal(fs.existsSync(file), false)
  } finally { done() }
})

test('the user\'s own table, comment and keys in magpie\'s table stay', () => {
  const { home, done } = scratch()
  try {
    const file = kigiPath(context(home))
    const original = `# mine
[model.my-own]
model = "k3"
base_url = "https://api.kimi.com/coding/v1"
context_window = 262144

[models]
default = "k3"

[model."magpie/deepseek/pro"]
name = "My Label"
context_window = 1000000
auto_compact_threshold_percent = 90
`
    write(file, original)
    const entries = kigi.apply(context(home))
    const value = read(file)
    assert.equal(value.models.default, 'magpie/deepseek/pro')
    assert.deepEqual(value.model['my-own'], {
      model: 'k3',
      base_url: 'https://api.kimi.com/coding/v1',
      context_window: 262144,
    })
    const mine = value.model['magpie/deepseek/pro']
    assert.equal(mine.name, 'My Label')
    assert.equal(mine.context_window, 1000000)
    assert.equal(mine.auto_compact_threshold_percent, 90)
    assert.equal(mine.base_url, 'http://127.0.0.1:8787/v1')
    assert.equal(mine.api_key, testKey)
    assert.match(fs.readFileSync(file, 'utf8'), /^# mine/m)

    restoreFile(entries[0].before)
    assert.equal(fs.readFileSync(file, 'utf8'), original)
  } finally { done() }
})

test('a malformed config.toml is refused byte-identical', () => {
  const { home, done } = scratch()
  try {
    const file = kigiPath(context(home))
    for (const broken of ['[models\ndefault = "x"\n', 'models = { default = "x"\n']) {
      write(file, broken)
      assert.throws(() => kigi.apply(context(home)), error => error.code === 'ADAPTER_CONFIG_MALFORMED')
      assert.equal(fs.readFileSync(file, 'utf8'), broken)
    }
  } finally { done() }
})

test('KIGI_SHARE_DIR moves the folder when absolute; detect uses the file or the folder', () => {
  const { root, home, done } = scratch()
  try {
    const custom = path.join(root, 'kigi')
    assert.equal(kigiDir(context(home, { env: { KIGI_SHARE_DIR: custom } })), custom)
    assert.equal(kigiDir(context(home, { env: { KIGI_SHARE_DIR: 'relative' } })), path.join(home, '.kigi'))

    assert.equal(kigi.detect(context(home)), false)
    fs.mkdirSync(path.join(home, '.kigi'), { recursive: true })
    assert.equal(kigi.detect(context(home)), true)
    write(kigiPath(context(home)), '[models]\ndefault = "k3"\n')
    assert.equal(kigi.detect(context(home)), true)
  } finally { done() }
})
