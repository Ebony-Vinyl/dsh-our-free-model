import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openBotDir, openBotPath, openbot } from '../adapters/openbot.mjs'
import { restoreFile } from '../helpers.mjs'

const testKey = ['test', 'gateway', 'key'].join('-')

const scratch = () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-openbot-'))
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

const write = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, typeof value === 'string' ? value : `${JSON.stringify(value, null, 2)}\n`)
}
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'))

const fixture = {
  version: 1,
  providers: [
    {
      id: 'lm-studio',
      name: 'LM Studio',
      baseUrl: 'http://127.0.0.1:1234/v1',
      models: [{ id: 'qwen3-coder-30b', name: 'Qwen3 Coder 30B', contextWindow: 262144 }],
      secret: null,
    },
    {
      id: 'work',
      name: 'Work proxy',
      baseUrl: 'https://llm.example.com/v1',
      models: [{ id: 'gpt-5', name: 'gpt-5' }],
      secret: 'sealed-by-electron',
      harness: 'pi',
    },
  ],
}

test('connect makes version 1 and a keyless entry on the agent path; restore removes the file', () => {
  const { home, done } = scratch()
  try {
    const file = openBotPath(context(home))
    assert.equal(path.basename(file), 'openbot-custom-providers-v1.json')
    const entries = openbot.apply(context(home))
    assert.equal(entries[0].before.existed, false)
    const doc = read(file)
    assert.deepEqual(Object.keys(doc).sort(), ['providers', 'version'])
    assert.equal(doc.version, 1)
    assert.deepEqual(doc.providers, [{
      id: 'magpie',
      name: 'magpie',
      baseUrl: 'http://127.0.0.1:8787/agent/openbot/v1',
      models: [{ id: 'deepseek/pro', name: 'deepseek/pro' }],
      secret: null,
    }])
    restoreFile(entries[0].before)
    assert.equal(fs.existsSync(file), false)
  } finally { done() }
})

test('the user\'s entries stay and magpie\'s name, harness and key are kept', () => {
  const { home, done } = scratch()
  try {
    const file = openBotPath(context(home))
    const withMine = JSON.parse(JSON.stringify(fixture))
    withMine.providers.push({
      id: 'magpie',
      name: 'My magpie',
      baseUrl: 'http://127.0.0.1:1/v1',
      models: [{ id: 'gone', name: 'gone', contextWindow: 64000 }],
      secret: 'sealed-by-electron',
      harness: 'pi',
    })
    write(file, withMine)
    const entries = openbot.apply(context(home))
    const doc = read(file)
    assert.deepEqual(doc.providers.slice(0, 2), fixture.providers)
    const mine = doc.providers[2]
    assert.equal(mine.name, 'My magpie')
    assert.equal(mine.harness, 'pi')
    assert.equal(mine.secret, 'sealed-by-electron')
    assert.deepEqual(mine.models, [{ id: 'deepseek/pro', name: 'deepseek/pro' }])
    restoreFile(entries[0].before)
    assert.deepEqual(read(file), withMine)
  } finally { done() }
})

test('a file OpenBot cannot read is left byte-identical', () => {
  const { home, done } = scratch()
  try {
    const file = openBotPath(context(home))
    const cases = [
      ['{"version": 2, "providers": []}', 'ADAPTER_CONFIG_UNSUPPORTED'],
      ['{"providers": []}', 'ADAPTER_CONFIG_UNSUPPORTED'],
      ['{"version": "1", "providers": []}', 'ADAPTER_CONFIG_UNSUPPORTED'],
      ['{"version": 1}', 'ADAPTER_CONFIG_MALFORMED'],
      ['{"version": 1, "providers": {}}', 'ADAPTER_CONFIG_MALFORMED'],
      ['{"version": 1, ', 'ADAPTER_CONFIG_MALFORMED'],
    ]
    for (const [broken, code] of cases) {
      write(file, broken)
      assert.throws(() => openbot.apply(context(home)), error => error.code === code)
      assert.equal(fs.readFileSync(file, 'utf8'), broken)
    }
  } finally { done() }
})

test('a model id OpenBot would refuse is not listed', () => {
  const { home, done } = scratch()
  try {
    const file = openBotPath(context(home))
    const entries = openbot.apply(context(home, { model: 'has space' }))
    assert.deepEqual(read(file).providers[0].models, [])
    restoreFile(entries[0].before)
  } finally { done() }
})

test('the userData folder is app data joined with OpenBot per OS', () => {
  const { root, home, done } = scratch()
  try {
    assert.equal(openBotDir(context(home, { platform: 'darwin' })),
      path.join(home, 'Library', 'Application Support', 'OpenBot'))
    const roaming = path.join(root, 'Roaming')
    assert.equal(openBotDir(context(home, { platform: 'win32', env: { APPDATA: roaming } })),
      path.join(roaming, 'OpenBot'))
    assert.equal(openBotDir(context(home, { env: { XDG_CONFIG_HOME: path.join(root, 'cfg') } })),
      path.join(root, 'cfg', 'OpenBot'))
  } finally { done() }
})

test('detection uses its userData folder', () => {
  const { home, done } = scratch()
  try {
    assert.equal(openbot.detect(context(home)), false)
    fs.mkdirSync(openBotDir(context(home)), { recursive: true })
    assert.equal(openbot.detect(context(home)), true)
  } finally { done() }
})

