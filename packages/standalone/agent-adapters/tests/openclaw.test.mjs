import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseConfig } from '../../../local-hub/agents/formats.mjs'
import { openclaw, openClawPath, openClawPaths } from '../adapters/openclaw.mjs'
import { restoreFile } from '../helpers.mjs'

const testKey = ['test', 'gateway', 'key'].join('-')

const scratch = () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-openclaw-'))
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
const read = file => plain(parseConfig(fs.readFileSync(file, 'utf8'), 'jsonc'))
const write = (file, text) => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
}

test('connect writes magpie\'s provider and makes its model primary; disconnect deletes the file', () => {
  const { home, done } = scratch()
  try {
    const file = openClawPath(context(home))
    assert.equal(file, path.join(home, '.openclaw', 'openclaw.json'))
    const entries = openclaw.apply(context(home))
    assert.deepEqual(entries.map(entry => entry.file), [file])
    assert.equal(entries[0].before.existed, false)

    const value = read(file)
    assert.deepEqual(value.models.providers.magpie, {
      baseUrl: 'http://127.0.0.1:8787/v1',
      apiKey: testKey,
      api: 'openai-completions',
      models: [{
        id: 'relay/glm-4.6',
        name: 'relay/glm-4.6',
        reasoning: false,
        input: ['text'],
        contextWindow: 128000,
      }],
    })
    assert.equal(value.agents.defaults.model, 'magpie/relay/glm-4.6')
    assert.equal(Object.hasOwn(value.agents.defaults, 'models'), false)
    assert.equal(Object.hasOwn(value.agents.defaults, 'modelPolicy'), false)

    restoreFile(entries[0].before)
    assert.equal(fs.existsSync(file), false)
  } finally { done() }
})

test('an object model keeps its fallbacks, the models map and the allow list take magpie', () => {
  const { home, done } = scratch()
  try {
    const file = openClawPath(context(home))
    const original = `{
  // my openclaw settings
  "models": {
    "providers": {
      "magpie": {
        "baseUrl": "http://old",
        "api": "openai-completions",
        "apiKey": "old",
        "timeoutSeconds": 60,
        "headers": { "X-Test": "1" },
        "models": [{ "id": "relay/glm-4.6", "name": "Mine", "maxTokens": 1000, "reasoning": true }]
      }
    }
  },
  "agents": {
    "defaults": {
      "model": { "primary": "a/b", "fallbacks": ["c/d"] },
      "models": { "a/b": {} },
      "modelPolicy": { "allow": ["a/*"] }
    }
  }
}
`
    write(file, original)
    const entries = openclaw.apply(context(home))
    const value = read(file)
    const provider = value.models.providers.magpie
    assert.equal(provider.baseUrl, 'http://127.0.0.1:8787/v1')
    assert.equal(provider.apiKey, testKey)
    assert.equal(provider.timeoutSeconds, 60)
    assert.deepEqual(provider.headers, { 'X-Test': '1' })
    assert.deepEqual(provider.models[0], {
      id: 'relay/glm-4.6',
      name: 'relay/glm-4.6',
      reasoning: false,
      input: ['text'],
      contextWindow: 128000,
      maxTokens: 1000,
    })
    assert.deepEqual(value.agents.defaults.model, { primary: 'magpie/relay/glm-4.6', fallbacks: ['c/d'] })
    assert.deepEqual(value.agents.defaults.models, { 'a/b': {}, 'magpie/relay/glm-4.6': {} })
    assert.deepEqual(value.agents.defaults.modelPolicy.allow, ['a/*', 'magpie/*'])
    assert.match(fs.readFileSync(file, 'utf8'), /\/\/ my openclaw settings/)

    restoreFile(entries[0].before)
    assert.equal(fs.readFileSync(file, 'utf8'), original)
  } finally { done() }
})

test('a file that is not plain JSON/JSONC is refused byte-identical', () => {
  const { home, done } = scratch()
  try {
    const file = openClawPath(context(home))
    for (const broken of ['{"models": {\n', '{models: {}}\n']) {
      write(file, broken)
      assert.throws(() => openclaw.apply(context(home)), error => error.code === 'ADAPTER_CONFIG_MALFORMED')
      assert.equal(fs.readFileSync(file, 'utf8'), broken)
    }
    write(file, '[]\n')
    assert.throws(() => openclaw.apply(context(home)), error => error.code === 'ADAPTER_CONFIG_MALFORMED')
    assert.equal(fs.readFileSync(file, 'utf8'), '[]\n')
  } finally { done() }
})

test('an empty openclaw.json is taken as the empty object, as openclaw.go does', () => {
  const { home, done } = scratch()
  try {
    const file = openClawPath(context(home))
    write(file, '')
    const entries = openclaw.apply(context(home))
    const value = read(file)
    assert.equal(value.models.providers.magpie.baseUrl, 'http://127.0.0.1:8787/v1')
    assert.equal(value.agents.defaults.model, 'magpie/relay/glm-4.6')
    restoreFile(entries[0].before)
    assert.equal(fs.readFileSync(file, 'utf8'), '')
  } finally { done() }
})

test('the paths follow OPENCLAW_HOME, PROFILE, STATE_DIR and CONFIG_PATH', () => {
  const { root, home, done } = scratch()
  try {
    assert.equal(openClawPath(context(home)), path.join(home, '.openclaw', 'openclaw.json'))

    const moved = path.join(root, 'moved')
    assert.equal(openClawPath(context(home, { env: { OPENCLAW_HOME: moved } })), path.join(moved, '.openclaw', 'openclaw.json'))
    assert.equal(openClawPath(context(home, { env: { OPENCLAW_HOME: '~' } })), path.join(home, '.openclaw', 'openclaw.json'))
    assert.equal(openClawPath(context(home, { env: { OPENCLAW_HOME: 'undefined' } })), path.join(home, '.openclaw', 'openclaw.json'))
    assert.equal(openClawPath(context(home, { env: { OPENCLAW_HOME: 'relative' } })), path.join(home, '.openclaw', 'openclaw.json'))

    assert.equal(openClawPath(context(home, { env: { OPENCLAW_PROFILE: 'work' } })), path.join(home, '.openclaw-work', 'openclaw.json'))
    assert.equal(openClawPath(context(home, { env: { OPENCLAW_PROFILE: 'default' } })), path.join(home, '.openclaw', 'openclaw.json'))
    assert.equal(openClawPath(context(home, { env: { OPENCLAW_PROFILE: 'bad name' } })), path.join(home, '.openclaw', 'openclaw.json'))

    const state = path.join(root, 'state')
    assert.deepEqual(openClawPaths(context(home, { env: { OPENCLAW_STATE_DIR: state } })),
      { dir: state, file: path.join(state, 'openclaw.json') })

    const own = path.join(root, 'own.json')
    assert.equal(openClawPath(context(home, { env: { OPENCLAW_CONFIG_PATH: own } })), own)
    assert.equal(openClawPath(context(home, { env: { OPENCLAW_CONFIG_PATH: 'relative.json' } })),
      path.join(home, '.openclaw', 'openclaw.json'))
  } finally { done() }
})

test('connecting twice over the same file writes the same bytes', () => {
  const { home, done } = scratch()
  try {
    const file = openClawPath(context(home))
    write(file, JSON.stringify({
      agents: { defaults: { model: { primary: 'a/b' }, models: {}, modelPolicy: { allow: ['a/*'] } } },
    }, null, 2) + '\n')
    openclaw.apply(context(home))
    const first = fs.readFileSync(file, 'utf8')
    openclaw.apply(context(home))
    assert.equal(fs.readFileSync(file, 'utf8'), first)
  } finally { done() }
})

test('detection uses the file, the folder or the binary on PATH', () => {
  const { root, home, done } = scratch()
  try {
    assert.equal(openclaw.detect(context(home)), false)
    fs.mkdirSync(path.join(home, '.openclaw'), { recursive: true })
    assert.equal(openclaw.detect(context(home)), true)

    const bare = path.join(root, 'bare')
    const bin = path.join(bare, 'bin')
    fs.mkdirSync(bin, { recursive: true })
    fs.writeFileSync(path.join(bin, 'openclaw'), '')
    assert.equal(openclaw.detect(context(home, { home: bare, env: { PATH: bin } })), true)
  } finally { done() }
})
