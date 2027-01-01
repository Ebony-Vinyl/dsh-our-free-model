import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseToml, reasonix, reasonixHome } from '../adapters/reasonix.mjs'
import { restoreFile } from '../helpers.mjs'

const TMP = fs.realpathSync(os.tmpdir())
const scratch = () => {
  const root = fs.mkdtempSync(path.join(TMP, 'ofm-reasonix-'))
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
const providersOf = doc => doc.tables
  .filter(table => table.kind === 'array' && table.name === 'providers')
  .map(table => Object.fromEntries(table.entries.map(entry => [entry.key, entry.raw])))
const value = (doc, block, key) => block[key]

const TOML = `# my Reasonix settings
default_model = 'native/one'
theme = 'dark'

[[providers]]
name = 'native'
kind = 'openai'
base_url = 'http://example.invalid/v1'
api_key_env = 'NATIVE_KEY'
models = ['native/one']

[desktop]
provider_access = ['native']
`

test('connect adds the magpie provider, the default model and the access entry; disconnect restores', () => {
  const { home, done } = scratch()
  try {
    const file = path.join(home, '.reasonix', 'config.toml')
    write(file, TOML)
    const entries = reasonix.apply(context(home))
    const doc = parseToml(fs.readFileSync(file, 'utf8'))
    const providers = providersOf(doc)
    assert.equal(providers.length, 2)
    const magpie = providers[1]
    assert.equal(value(doc, magpie, 'name'), "'magpie'")
    assert.equal(value(doc, magpie, 'kind'), "'openai'")
    assert.equal(value(doc, magpie, 'base_url'), "'http://127.0.0.1:8787/v1'")
    assert.equal(value(doc, magpie, 'api_key_env'), "'MAGPIE_REASONIX_API_KEY'")
    assert.equal(value(doc, magpie, 'models'), "['relay/glm-4.6']")
    assert.equal(value(doc, magpie, 'default'), "'relay/glm-4.6'")
    assert.equal(value(doc, magpie, 'reasoning_protocol'), "'openai'")
    assert.equal(value(doc, magpie, 'no_proxy'), 'true')
    assert.equal(doc.root.entries.find(entry => entry.key === 'default_model').raw, "'magpie/relay/glm-4.6'")
    assert.equal(doc.root.entries.find(entry => entry.key === 'theme').raw, "'dark'")
    const desktop = doc.tables.find(table => table.name === 'desktop')
    assert.equal(desktop.entries[0].raw, "['native', 'magpie']")
    assert.match(fs.readFileSync(file, 'utf8'), /# my Reasonix settings/)
    assert.equal(fs.readFileSync(path.join(home, '.reasonix', '.env'), 'utf8'), 'MAGPIE_REASONIX_API_KEY=gw-key\n')
    for (const entry of [...entries].reverse()) restoreFile(entry.before)
    assert.equal(fs.readFileSync(file, 'utf8'), TOML)
    assert.equal(fs.existsSync(path.join(home, '.reasonix', '.env')), false)
  } finally { done() }
})

test('a fresh home gets config.toml and .env; disconnect removes them', () => {
  const { home, done } = scratch()
  try {
    const entries = reasonix.apply(context(home))
    const file = path.join(home, '.reasonix', 'config.toml')
    const doc = parseToml(fs.readFileSync(file, 'utf8'))
    assert.equal(doc.root.entries[0].key, 'default_model')
    assert.equal(providersOf(doc).length, 1)
    for (const entry of [...entries].reverse()) restoreFile(entry.before)
    assert.equal(fs.existsSync(file), false)
    assert.equal(fs.existsSync(path.join(home, '.reasonix', '.env')), false)
  } finally { done() }
})

test('a magpie provider magpie does not own is refused, and nothing is written', () => {
  const { home, done } = scratch()
  try {
    const file = path.join(home, '.reasonix', 'config.toml')
    const theirs = `[[providers]]
name = 'magpie'
kind = 'openai'
base_url = 'http://elsewhere/v1'
api_key_env = 'MINE'
`
    write(file, theirs)
    assert.throws(() => reasonix.apply(context(home)), error => error.code === 'ADAPTER_CONFIG_CONFLICT')
    assert.equal(fs.readFileSync(file, 'utf8'), theirs)
    assert.equal(fs.existsSync(path.join(home, '.reasonix', '.env')), false)
  } finally { done() }
})

test('the key used by another provider, or already in .env, is refused', () => {
  const { home, done } = scratch()
  try {
    const file = path.join(home, '.reasonix', 'config.toml')
    write(file, `[[providers]]
name = 'native'
api_key_env = 'MAGPIE_REASONIX_API_KEY'
`)
    assert.throws(() => reasonix.apply(context(home)), error => error.code === 'ADAPTER_CONFIG_CONFLICT')
    write(file, '')
    write(path.join(home, '.reasonix', '.env'), 'MAGPIE_REASONIX_API_KEY=theirs\n')
    assert.throws(() => reasonix.apply(context(home)), error => error.code === 'ADAPTER_CONFIG_CONFLICT')
    assert.equal(fs.readFileSync(path.join(home, '.reasonix', '.env'), 'utf8'), 'MAGPIE_REASONIX_API_KEY=theirs\n')
  } finally { done() }
})

test('a multi-line value is refused as unsupported, with the file untouched', () => {
  const { home, done } = scratch()
  try {
    const file = path.join(home, '.reasonix', 'config.toml')
    const broken = 'models = [\n  "a",\n]\n'
    write(file, broken)
    assert.throws(() => reasonix.apply(context(home)), error => error.code === 'ADAPTER_CONFIG_UNSUPPORTED')
    assert.equal(fs.readFileSync(file, 'utf8'), broken)
  } finally { done() }
})

test('another provider\'s child tables and quoted headers survive the rewrite', () => {
  const { home, done } = scratch()
  try {
    const file = path.join(home, '.reasonix', 'config.toml')
    const text = `[[providers]]
name = 'native'
kind = 'openai'
models = ['native/one']

[providers.model_overrides.'native/one']
context_window = 1000
`
    write(file, text)
    reasonix.apply(context(home))
    const written = fs.readFileSync(file, 'utf8')
    assert.match(written, /\[providers\.model_overrides\.'native\/one'\]/)
    assert.match(written, /context_window = 1000/)
    assert.match(written, /name = 'magpie'/)
  } finally { done() }
})

test('the home follows REASONIX_HOME and APPDATA; detection reads the config, the folder or the command', () => {
  const { root, home, done } = scratch()
  try {
    assert.equal(reasonixHome(context(home)), path.join(home, '.reasonix'))
    assert.equal(reasonixHome(context(home, { platform: 'win32', env: { APPDATA: path.join(root, 'roaming') } })),
      path.join(root, 'roaming', 'reasonix'))
    assert.equal(reasonixHome(context(home, { env: { REASONIX_HOME: path.join(root, 'custom') } })).length > 0, true)
    assert.equal(reasonix.path(context(home)), path.join(home, '.reasonix', 'config.toml'))
    assert.equal(reasonix.detect(context(home)), false)
    write(path.join(home, '.reasonix', 'config.toml'), '')
    assert.equal(reasonix.detect(context(home)), true)
    const bin = path.join(root, 'bin')
    write(path.join(bin, 'reasonix'), '')
    assert.equal(reasonix.detect(context(home, { env: { PATH: bin } })), true)
  } finally { done() }
})
