import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseConfig } from '../../../local-hub/agents/formats.mjs'
import { grok, grokDir, grokPath } from '../adapters/grok.mjs'
import { restoreFile } from '../helpers.mjs'

const testKey = ['test', 'gateway', 'key'].join('-')

const scratch = () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-grok-'))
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

const plain = value => JSON.parse(JSON.stringify(value))
const read = file => plain(parseConfig(fs.readFileSync(file, 'utf8'), 'toml'))
const write = (file, text) => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
}

test('connect writes magpie\'s model table, the default model and campaigns off', () => {
  const { home, done } = scratch()
  try {
    const file = grokPath(context(home))
    assert.equal(file, path.join(home, '.grok', 'config.toml'))
    const entries = grok.apply(context(home))
    assert.deepEqual(entries.map(entry => entry.file), [file])
    assert.equal(entries[0].before.existed, false)

    const value = read(file)
    assert.deepEqual(value.model['magpie/relay/glm-4.6'], {
      model: 'relay/glm-4.6',
      name: 'relay/glm-4.6',
      base_url: 'http://127.0.0.1:8787/v1',
      api_key: testKey,
      api_backend: 'chat_completions',
    })
    assert.equal(value.models.default, 'magpie/relay/glm-4.6')
    assert.equal(value.features.campaigns, false)

    restoreFile(entries[0].before)
    assert.equal(fs.existsSync(file), false)
  } finally { done() }
})

test('the user\'s own tables, comments and keys in magpie\'s table stay', () => {
  const { home, done } = scratch()
  try {
    const file = grokPath(context(home))
    const original = `# my grok settings
[models]
default = "grok-4"
default_reasoning_effort = "high"

[model."grok-4"]
name = "Grok 4"
base_url = "https://api.x.ai/v1"
api_key = "xai-mine"

[model."magpie/relay/glm-4.6"]
name = "My label"
context_window = 12345

[features]
campaigns = true
`
    write(file, original)
    const entries = grok.apply(context(home))
    const value = read(file)
    assert.equal(value.models.default, 'magpie/relay/glm-4.6')
    assert.equal(value.models.default_reasoning_effort, 'high')
    assert.deepEqual(value.model['grok-4'], {
      name: 'Grok 4', base_url: 'https://api.x.ai/v1', api_key: 'xai-mine',
    })
    const mine = value.model['magpie/relay/glm-4.6']
    assert.equal(mine.name, 'My label')
    assert.equal(mine.context_window, 12345)
    assert.equal(mine.base_url, 'http://127.0.0.1:8787/v1')
    assert.equal(mine.api_key, testKey)
    assert.equal(mine.model, 'relay/glm-4.6')
    assert.equal(value.features.campaigns, false)
    assert.match(fs.readFileSync(file, 'utf8'), /^# my grok settings/m)

    restoreFile(entries[0].before)
    assert.equal(fs.readFileSync(file, 'utf8'), original)
  } finally { done() }
})

test('a malformed config.toml is refused byte-identical', () => {
  const { home, done } = scratch()
  try {
    const file = grokPath(context(home))
    for (const broken of ['[models\ndefault = "x"\n', 'models = { default = "x"\n']) {
      write(file, broken)
      assert.throws(() => grok.apply(context(home)), error => error.code === 'ADAPTER_CONFIG_MALFORMED')
      assert.equal(fs.readFileSync(file, 'utf8'), broken)
    }
  } finally { done() }
})

test('GROK_HOME moves the folder; a relative one is ignored', () => {
  const { root, home, done } = scratch()
  try {
    const custom = path.join(root, 'custom')
    assert.equal(grokDir(context(home, { env: { GROK_HOME: custom } })), custom)
    assert.equal(grokDir(context(home, { env: { GROK_HOME: 'relative' } })), path.join(home, '.grok'))
  } finally { done() }
})

test('connecting twice over the same file writes the same bytes', () => {
  const { home, done } = scratch()
  try {
    const file = grokPath(context(home))
    write(file, '[model."grok-4"]\nname = "Grok 4"\n')
    grok.apply(context(home))
    const first = fs.readFileSync(file, 'utf8')
    grok.apply(context(home))
    assert.equal(fs.readFileSync(file, 'utf8'), first)
    assert.match(first, /^\[models\]\ndefault = "magpie\/relay\/glm-4\.6"$/m)
  } finally { done() }
})

test('detection uses the file or the folder', () => {
  const { home, done } = scratch()
  try {
    assert.equal(grok.detect(context(home)), false)
    write(grokPath(context(home)), '[models]\ndefault = "grok-4"\n')
    assert.equal(grok.detect(context(home)), true)
  } finally { done() }
})
