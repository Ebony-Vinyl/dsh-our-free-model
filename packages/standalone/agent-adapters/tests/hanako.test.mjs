import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { hanako, hanakoHome, hanakoCatalogPath } from '../adapters/hanako.mjs'
import { restoreFile } from '../helpers.mjs'

const TMP = fs.realpathSync(os.tmpdir())
const scratch = () => {
  const root = fs.mkdtempSync(path.join(TMP, 'ofm-hanako-'))
  return { root, home: path.join(root, 'home'), done: () => fs.rmSync(root, { recursive: true, force: true }) }
}
const KEY = ['test', 'gateway', 'key'].join('-')
const context = (home, extra = {}) => ({
  home, env: {}, platform: 'linux',
  gateway: { baseUrl: 'http://127.0.0.1:18900', key: KEY },
  model: 'relay/glm-4.6',
  ...extra,
})
const write = (file, text) => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
}
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'))
const wanted = {
  display_name: 'magpie',
  base_url: 'http://127.0.0.1:18900/v1',
  api: 'openai-completions',
  api_key: KEY,
  models: [{ id: 'relay/glm-4.6', name: 'relay/glm-4.6', image: false, reasoning: false }],
}

test('connect writes the provider and the chat model, keeps the rest, restores every file', () => {
  const { home, done } = scratch()
  try {
    const dir = path.join(home, '.hanako')
    const catalog = path.join(dir, 'provider-catalog.json')
    const original = `{
  "catalogVersion": 2,
  "providers": {
    "openai": { "api_key": "sk-x" },
    "mine": { "base_url": "https://x/v1", "api": "openai-completions", "api_key": "k", "models": ["m1", { "id": "m2", "name": "M2" }] }
  },
  "capabilities": { "x": 1 },
  "meta": { "deletedProviders": ["magpie", "old"] }
}
`
    write(catalog, original)
    const stale = path.join(dir, 'provider-plugins', 'magpie', 'providers', 'magpie.json')
    const staleText = '{"id":"magpie","defaultBaseUrl":"http://127.0.0.1:1/v1","models":[{"id":"gone"}]}'
    write(stale, staleText)
    const other = path.join(dir, 'provider-plugins', 'other', 'providers', 'other.json')
    write(other, '{"id":"other","models":[{"id":"o1"}]}')
    write(path.join(dir, 'user', 'preferences.json'), '{"primaryAgent":"hana"}')
    const config = path.join(dir, 'agents', 'hana', 'config.yaml')
    const configText = '# mine\nagent:\n  name: Hana\nmodels:\n  chat:\n    id: gpt-5\n    provider: openai\n  utility: x\n'
    write(config, configText)
    const first = path.join(dir, 'agents', 'aaa', 'config.yaml')
    write(first, 'models:\n  chat: {id: m1, provider: mine}\n')

    const entries = hanako.apply(context(home))
    const value = readJson(catalog)
    assert.deepEqual(value.providers.magpie, wanted)
    assert.deepEqual(value.providers.openai, { api_key: 'sk-x' })
    assert.deepEqual(value.providers.mine.models, ['m1', { id: 'm2', name: 'M2' }])
    assert.deepEqual(value.capabilities, { x: 1 })
    assert.deepEqual(value.meta.deletedProviders, ['old'])
    assert.equal(value.catalogVersion, 2)

    assert.equal(fs.existsSync(path.join(dir, 'provider-plugins', 'magpie')), false)
    assert.equal(fs.existsSync(other), true)
    assert.equal(fs.readFileSync(first, 'utf8'), 'models:\n  chat: {id: m1, provider: mine}\n')

    const yaml = fs.readFileSync(config, 'utf8')
    assert.match(yaml, /# mine/)
    assert.match(yaml, /name: Hana/)
    assert.match(yaml, /utility: x/)
    assert.match(yaml, /chat:\n {4}id: relay\/glm-4\.6\n {4}provider: magpie\n/)

    for (const entry of [...entries].reverse()) restoreFile(entry.before)
    assert.equal(fs.readFileSync(catalog, 'utf8'), original)
    assert.equal(fs.readFileSync(config, 'utf8'), configText)
    assert.equal(fs.readFileSync(stale, 'utf8'), staleText)
    assert.equal(fs.readFileSync(other, 'utf8'), '{"id":"other","models":[{"id":"o1"}]}')
  } finally { done() }
})

test('a sealed catalog is not written: the plugin file is kept up to date instead', () => {
  const { home, done } = scratch()
  try {
    const dir = path.join(home, '.hanako')
    const catalog = path.join(dir, 'provider-catalog.json')
    const sealedText = 'HANA-SECRET-1.AES-256-GCM.abcdef\n'
    write(catalog, sealedText)
    const plugin = path.join(dir, 'provider-plugins', 'magpie', 'providers', 'magpie.json')
    const pluginText = JSON.stringify({
      id: 'magpie', displayName: 'magpie', authType: 'api-key',
      defaultBaseUrl: 'http://127.0.0.1:1/v1', defaultApi: 'openai-completions',
      models: [{ id: 'gone' }], extra: 'kept',
    }, null, 2)
    write(plugin, pluginText)
    const config = path.join(dir, 'agents', 'hana', 'config.yaml')
    write(config, 'agent:\n  name: Hana\nmodels:\n  chat:\n    id: gpt-5\n    provider: openai\n')

    const entries = hanako.apply(context(home))
    const value = readJson(plugin)
    assert.equal(value.defaultBaseUrl, 'http://127.0.0.1:18900/v1')
    assert.equal(value.defaultApi, 'openai-completions')
    assert.deepEqual(value.models, wanted.models)
    assert.equal(value.id, 'magpie')
    assert.equal(value.authType, 'api-key')
    assert.equal(value.extra, 'kept')
    assert.equal(fs.readFileSync(catalog, 'utf8'), sealedText)
    assert.match(fs.readFileSync(config, 'utf8'), /id: relay\/glm-4\.6\n {4}provider: magpie/)

    for (const entry of [...entries].reverse()) restoreFile(entry.before)
    assert.equal(fs.readFileSync(plugin, 'utf8'), pluginText)
  } finally { done() }
})

test('a sealed catalog with no magpie plugin is refused before anything is written', () => {
  const { home, done } = scratch()
  try {
    const dir = path.join(home, '.hanako')
    const catalog = path.join(dir, 'provider-catalog.json')
    write(catalog, 'HANA-SECRET-1.AES-256-GCM.abcdef\n')
    const config = path.join(dir, 'agents', 'hana', 'config.yaml')
    const configText = 'models:\n  chat:\n    id: gpt-5\n    provider: openai\n'
    write(config, configText)
    assert.throws(() => hanako.apply(context(home)),
      error => error.code === 'ADAPTER_UNSUPPORTED' && /encrypted/.test(error.message))
    assert.equal(fs.readFileSync(catalog, 'utf8'), 'HANA-SECRET-1.AES-256-GCM.abcdef\n')
    assert.equal(fs.readFileSync(config, 'utf8'), configText)
  } finally { done() }
})

test('with no agent the connect is refused and no catalog is made', () => {
  const { home, done } = scratch()
  try {
    assert.throws(() => hanako.apply(context(home)), error => error.code === 'ADAPTER_TARGET_MISSING')
    assert.equal(fs.existsSync(path.join(home, '.hanako', 'provider-catalog.json')), false)
  } finally { done() }
})

test('a malformed catalog is refused byte for byte', () => {
  const { home, done } = scratch()
  try {
    const dir = path.join(home, '.hanako')
    const catalog = path.join(dir, 'provider-catalog.json')
    const broken = '{"providers": '
    write(catalog, broken)
    write(path.join(dir, 'agents', 'hana', 'config.yaml'), 'models:\n  chat:\n    id: gpt-5\n    provider: openai\n')
    assert.throws(() => hanako.apply(context(home)), error => error.code === 'ADAPTER_CONFIG_MALFORMED')
    assert.equal(fs.readFileSync(catalog, 'utf8'), broken)
  } finally { done() }
})

test('a YAML shape the editor cannot safely change is refused before the first write', () => {
  const { home, done } = scratch()
  try {
    const dir = path.join(home, '.hanako')
    const catalog = path.join(dir, 'provider-catalog.json')
    write(path.join(dir, 'agents', 'hana', 'config.yaml'), 'models: {chat: {id: m1, provider: mine}, utility: x}\n')
    assert.throws(() => hanako.apply(context(home)), error => error.code === 'ADAPTER_UNSUPPORTED')
    assert.equal(fs.existsSync(catalog), false)

    write(path.join(dir, 'agents', 'hana', 'config.yaml'), 'models:\n\tchat:\n\t\tid: m1\n')
    assert.throws(() => hanako.apply(context(home)), error => error.code === 'ADAPTER_UNSUPPORTED')
    assert.equal(fs.existsSync(catalog), false)
  } finally { done() }
})

test('a fresh catalog is made for the first agent, and disconnect deletes it', () => {
  const { home, done } = scratch()
  try {
    const dir = path.join(home, '.hanako')
    write(path.join(dir, 'agents', 'b', 'config.yaml'), 'agent:\n  name: B\n')
    write(path.join(dir, 'agents', 'a', 'config.yaml'), 'agent:\n  name: A\n')
    write(path.join(dir, 'user', 'preferences.json'), '{"primaryAgent":"gone"}')
    const catalog = path.join(dir, 'provider-catalog.json')
    const entries = hanako.apply(context(home))
    const entry = entries.find(row => row.file === catalog)
    const value = readJson(catalog)
    assert.equal(value.catalogVersion, 2)
    assert.deepEqual(value.providers.magpie, wanted)
    // the first agent by name, as OpenHanako picks it
    assert.match(fs.readFileSync(path.join(dir, 'agents', 'a', 'config.yaml'), 'utf8'), /chat:\n {4}id: relay/)
    assert.doesNotMatch(fs.readFileSync(path.join(dir, 'agents', 'b', 'config.yaml'), 'utf8'), /relay/)
    restoreFile(entry.before)
    assert.equal(fs.existsSync(catalog), false)
  } finally { done() }
})

test('the home follows HANA_HOME and detection uses the catalog or the agent folder', () => {
  const { home, done } = scratch()
  try {
    assert.equal(hanakoHome(context(home)), path.join(home, '.hanako'))
    assert.equal(hanakoCatalogPath(context(home)), path.join(home, '.hanako', 'provider-catalog.json'))
    assert.equal(hanakoHome(context(home, { env: { HANA_HOME: '~/hana' } })), path.join(home, 'hana'))
    assert.equal(hanakoHome(context(home, { env: { HANA_HOME: path.join(home, 'x') } })), path.join(home, 'x'))
    assert.equal(hanako.detect(context(home)), false)
    fs.mkdirSync(path.join(home, '.hanako', 'agents', 'hana'), { recursive: true })
    assert.equal(hanako.detect(context(home)), true)
    fs.writeFileSync(path.join(home, '.hanako', 'provider-catalog.json'), '{}\n')
    assert.equal(hanako.detect(context(home)), true)
  } finally { done() }
})

test('CRLF endings and a file with no trailing newline survive the edit', () => {
  const { home, done } = scratch()
  try {
    const dir = path.join(home, '.hanako')
    const config = path.join(dir, 'agents', 'hana', 'config.yaml')
    // no models at all, no trailing newline: the block is appended
    write(config, 'agent:\r\n  name: Hana')
    hanako.apply(context(home))
    const text = fs.readFileSync(config, 'utf8')
    assert.equal(text, 'agent:\r\n  name: Hana\r\nmodels:\r\n  chat:\r\n    id: relay/glm-4.6\r\n    provider: magpie\r\n')

    // an existing block, CRLF, is replaced in place
    write(config, 'models:\r\n  chat:\r\n    id: old\r\n    provider: mine\r\n  utility: x\r\n')
    hanako.apply(context(home))
    assert.equal(fs.readFileSync(config, 'utf8'),
      'models:\r\n  chat:\r\n    id: relay/glm-4.6\r\n    provider: magpie\r\n  utility: x\r\n')
  } finally { done() }
})
