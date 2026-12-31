import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseConfig } from '../../../local-hub/agents/formats.mjs'
import { ante, antePath, anteSettingsPath } from '../adapters/ante.mjs'
import { restoreFile } from '../helpers.mjs'

const testKey = ['test', 'gateway', 'key'].join('-')

const scratch = () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-ante-'))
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
const read = file => plain(parseConfig(fs.readFileSync(file, 'utf8'), 'json'))
const write = (file, text) => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
}

test('connect writes magpie\'s catalog entry and starts Ante on it; disconnect removes both files', () => {
  const { home, done } = scratch()
  try {
    const catalog = antePath(context(home))
    const settings = anteSettingsPath(context(home))
    assert.equal(catalog, path.join(home, '.ante', 'catalog.json'))
    assert.equal(settings, path.join(home, '.ante', 'settings.json'))

    const entries = ante.apply(context(home))
    assert.deepEqual(entries.map(entry => entry.file), [catalog, settings])
    assert.equal(entries[0].before.existed, false)
    assert.equal(entries[1].before.existed, false)

    const entry = read(catalog).providers.magpie
    assert.equal(entry.display_name, 'magpie')
    assert.equal(entry.base_url, 'http://127.0.0.1:8787/v1')
    assert.equal(entry.wire_style, 'OpenAiCompatible')
    assert.deepEqual(entry.preferred_models, [{ id: 'relay/glm-4.6' }])

    const saved = read(settings)
    assert.equal(saved.provider, 'magpie')
    assert.equal(saved.model, 'relay/glm-4.6')

    for (const entry of [...entries].reverse()) restoreFile(entry.before)
    assert.equal(fs.existsSync(catalog), false)
    assert.equal(fs.existsSync(settings), false)
  } finally { done() }
})

test('the user\'s providers, models section and keys inside magpie\'s entry stay', () => {
  const { home, done } = scratch()
  try {
    const catalog = antePath(context(home))
    const original = `${JSON.stringify({
      providers: {
        mine: { display_name: 'Mine', base_url: 'https://example.test/v1', wire_style: 'OpenAiCompatible' },
        magpie: {
          display_name: 'renamed',
          base_url: 'http://old',
          wire_style: 'OpenAiCompatible',
          http_headers: { 'X-Test': '1' },
          extra_body: { temperature: 0 },
          stream_idle_timeout_secs: 60,
          preferred_models: [{ id: 'old/model' }],
        },
      },
      models: { 'old/model': { context_limit: 1000 } },
    }, null, 2)}\n`
    write(catalog, original)

    const entries = ante.apply(context(home))
    const value = read(catalog)
    assert.deepEqual(value.providers.mine, {
      display_name: 'Mine', base_url: 'https://example.test/v1', wire_style: 'OpenAiCompatible',
    })
    assert.deepEqual(value.providers.magpie.http_headers, { 'X-Test': '1' })
    assert.deepEqual(value.providers.magpie.extra_body, { temperature: 0 })
    assert.equal(value.providers.magpie.stream_idle_timeout_secs, 60)
    assert.equal(value.providers.magpie.display_name, 'magpie')
    assert.equal(value.providers.magpie.base_url, 'http://127.0.0.1:8787/v1')
    assert.deepEqual(value.providers.magpie.preferred_models, [{ id: 'relay/glm-4.6' }])
    assert.deepEqual(value.models, { 'old/model': { context_limit: 1000 } })

    const settings = read(anteSettingsPath(context(home)))
    assert.deepEqual(settings, { provider: 'magpie', model: 'relay/glm-4.6' })

    for (const entry of [...entries].reverse()) restoreFile(entry.before)
    assert.equal(fs.readFileSync(catalog, 'utf8'), original)
  } finally { done() }
})

test('another key in settings.json survives connect and disconnect', () => {
  const { home, done } = scratch()
  try {
    const settings = anteSettingsPath(context(home))
    const original = `${JSON.stringify({ provider: 'mine', model: 'mine/one', theme: 'dark' }, null, 2)}\n`
    write(settings, original)
    const entries = ante.apply(context(home))
    const value = read(settings)
    assert.equal(value.provider, 'magpie')
    assert.equal(value.model, 'relay/glm-4.6')
    assert.equal(value.theme, 'dark')
    for (const entry of [...entries].reverse()) restoreFile(entry.before)
    assert.equal(fs.readFileSync(settings, 'utf8'), original)
  } finally { done() }
})

test('a malformed catalog is refused before anything is written', () => {
  const { home, done } = scratch()
  try {
    const catalog = antePath(context(home))
    const settings = anteSettingsPath(context(home))
    const broken = '{"providers": {\n'
    write(catalog, broken)
    assert.throws(() => ante.apply(context(home)), error => error.code === 'ADAPTER_CONFIG_MALFORMED')
    assert.equal(fs.readFileSync(catalog, 'utf8'), broken)
    assert.equal(fs.existsSync(settings), false)

    write(catalog, '{"providers": []}\n')
    assert.throws(() => ante.apply(context(home)), error => error.code === 'ADAPTER_CONFIG_MALFORMED')
    assert.equal(fs.readFileSync(catalog, 'utf8'), '{"providers": []}\n')
  } finally { done() }
})

test('ANTE_HOME moves the folder; a relative one is ignored', () => {
  const { root, home, done } = scratch()
  try {
    const custom = path.join(root, 'custom')
    assert.equal(antePath(context(home, { env: { ANTE_HOME: custom } })), path.join(custom, 'catalog.json'))
    assert.equal(antePath(context(home, { env: { ANTE_HOME: ' relative ' } })), path.join(home, '.ante', 'catalog.json'))
  } finally { done() }
})

test('connecting twice over the same files writes the same bytes', () => {
  const { home, done } = scratch()
  try {
    const catalog = antePath(context(home))
    write(catalog, `${JSON.stringify({ providers: { mine: { base_url: 'https://example.test/v1' } } }, null, 2)}\n`)
    ante.apply(context(home))
    const firstCatalog = fs.readFileSync(catalog, 'utf8')
    const firstSettings = fs.readFileSync(anteSettingsPath(context(home)), 'utf8')
    ante.apply(context(home))
    assert.equal(fs.readFileSync(catalog, 'utf8'), firstCatalog)
    assert.equal(fs.readFileSync(anteSettingsPath(context(home)), 'utf8'), firstSettings)
  } finally { done() }
})

test('detection uses the catalog, the folder or the binary on PATH', () => {
  const { root, home, done } = scratch()
  try {
    assert.equal(ante.detect(context(home)), false)
    write(antePath(context(home)), '{}\n')
    assert.equal(ante.detect(context(home)), true)

    const bare = path.join(root, 'bare')
    const bin = path.join(bare, 'bin')
    fs.mkdirSync(bin, { recursive: true })
    fs.writeFileSync(path.join(bin, 'ante'), '')
    assert.equal(ante.detect(context(home, { home: bare, env: { PATH: bin } })), true)
  } finally { done() }
})
