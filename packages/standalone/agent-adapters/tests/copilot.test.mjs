import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseConfig } from '../../../local-hub/agents/formats.mjs'
import { copilot, copilotLocations } from '../adapters/copilot.mjs'
import { restoreFile } from '../helpers.mjs'

const TMP = fs.realpathSync(os.tmpdir())
const scratch = () => {
  const root = fs.mkdtempSync(path.join(TMP, 'ofm-copilot-'))
  return { root, home: path.join(root, 'home'), done: () => fs.rmSync(root, { recursive: true, force: true }) }
}
const context = (home, extra = {}) => ({
  home, env: {}, platform: 'linux',
  gateway: { baseUrl: 'http://127.0.0.1:8787', key: 'gw-key' },
  model: 'deepseek/pro',
  ...extra,
})
const plain = value => JSON.parse(JSON.stringify(value))
const readJson = file => plain(parseConfig(fs.readFileSync(file, 'utf8'), 'json'))
const readJsonc = file => plain(parseConfig(fs.readFileSync(file, 'utf8'), 'jsonc'))
const write = (file, text) => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
}

test('connect writes the BYOK provider and model; disconnect restores both files', () => {
  const { home, done } = scratch()
  try {
    const files = copilotLocations(context(home))
    const originalProviders = `${JSON.stringify({
      theme: 'x',
      providers: [{ name: 'mine', type: 'openai', baseUrl: 'https://mine.example/v1', apiKey: 'K' }],
      models: [{ id: 'm1', provider: 'mine', name: 'Mine' }],
    }, null, 2)}\n`
    const originalSettings = '{\n\t// mine\n\t"model": "mine/m1",\n\t"effortLevel": "high"\n}\n'
    write(files.providers, originalProviders)
    write(files.settings, originalSettings)

    const entries = copilot.apply(context(home))
    assert.deepEqual(entries.map(entry => entry.file), [files.providers, files.settings])

    const providers = readJson(files.providers)
    assert.equal(providers.theme, 'x')
    assert.deepEqual(providers.providers, [
      { name: 'mine', type: 'openai', baseUrl: 'https://mine.example/v1', apiKey: 'K' },
      { name: 'magpie', type: 'openai', baseUrl: 'http://127.0.0.1:8787/v1', apiKey: 'gw-key' },
    ])
    assert.deepEqual(providers.models, [
      { id: 'm1', provider: 'mine', name: 'Mine' },
      { id: 'deepseek/pro', provider: 'magpie', name: 'deepseek/pro' },
    ])
    assert.equal(readJsonc(files.settings).model, 'magpie/deepseek/pro')
    assert.equal(readJsonc(files.settings).effortLevel, 'high')

    for (const entry of [...entries].reverse()) restoreFile(entry.before)
    assert.equal(fs.readFileSync(files.providers, 'utf8'), originalProviders)
    assert.equal(fs.readFileSync(files.settings, 'utf8'), originalSettings)
  } finally { done() }
})

test('a second connect replaces magpie\'s model entries rather than adding to them', () => {
  const { home, done } = scratch()
  try {
    const files = copilotLocations(context(home))
    copilot.apply(context(home))
    copilot.apply(context(home, { model: 'deepseek/flash' }))
    const providers = readJson(files.providers)
    assert.deepEqual(providers.models, [{ id: 'deepseek/flash', provider: 'magpie', name: 'deepseek/flash' }])
    assert.equal(providers.providers.length, 1)
  } finally { done() }
})

test('a providers.json that does not parse is refused, and settings.json is not picked', () => {
  const { home, done } = scratch()
  try {
    const files = copilotLocations(context(home))
    const broken = '{"providers": [oops'
    write(files.providers, broken)
    assert.throws(() => copilot.apply(context(home)), error => error.code === 'ADAPTER_CONFIG_MALFORMED')
    assert.equal(fs.readFileSync(files.providers, 'utf8'), broken)
    assert.equal(fs.existsSync(files.settings), false)
  } finally { done() }
})

test('providers or models that is not a list is refused before any write', () => {
  for (const body of ['{"providers": {"name": "x"}}', '{"models": "nope"}']) {
    const { home, done } = scratch()
    try {
      const files = copilotLocations(context(home))
      write(files.providers, `${body}\n`)
      assert.throws(() => copilot.apply(context(home)), error => error.code === 'ADAPTER_CONFIG_MALFORMED')
      assert.equal(fs.readFileSync(files.providers, 'utf8'), `${body}\n`)
      assert.equal(fs.existsSync(files.settings), false)
    } finally { done() }
  }
})

test('COPILOT_HOME and COPILOT_PROVIDERS_CONFIG move the files', () => {
  const { root, home, done } = scratch()
  try {
    const custom = path.join(root, 'ch')
    const other = path.join(root, 'mine.json')
    assert.deepEqual(copilotLocations(context(home, { env: { COPILOT_HOME: custom } })), {
      dir: custom,
      settings: path.join(custom, 'settings.json'),
      providers: path.join(custom, 'providers.json'),
    })
    assert.equal(copilotLocations(context(home, {
      env: { COPILOT_HOME: custom, COPILOT_PROVIDERS_CONFIG: other },
    })).providers, other)
    // a relative COPILOT_HOME is ignored, as Go's appdir.Getenv does
    assert.equal(copilotLocations(context(home, { env: { COPILOT_HOME: 'relative' } })).dir, path.join(home, '.copilot'))

    copilot.apply(context(home, { env: { COPILOT_HOME: custom, COPILOT_PROVIDERS_CONFIG: other } }))
    assert.equal(readJson(other).providers[0].name, 'magpie')
    assert.equal(readJsonc(path.join(custom, 'settings.json')).model, 'magpie/deepseek/pro')
  } finally { done() }
})

test('detection is settings.json or the copilot command, not the folder VS Code writes', () => {
  const { root, home, done } = scratch()
  try {
    // GitHub Copilot's plugins write ~/.copilot too: the folder alone says nothing
    fs.mkdirSync(path.join(home, '.copilot', 'ide'), { recursive: true })
    assert.equal(copilot.detect(context(home)), false)
    write(path.join(home, '.copilot', 'settings.json'), '{}\n')
    assert.equal(copilot.detect(context(home)), true)

    const bin = path.join(root, 'bin')
    fs.mkdirSync(bin, { recursive: true })
    fs.writeFileSync(path.join(bin, 'copilot'), '#!/bin/sh\n')
    assert.equal(copilot.detect(context(home, { env: { PATH: bin } })), true)

    // VS Code 1.143's copilot launcher beside its product.json is the editor's
    const install = path.join(root, 'VSCode')
    write(path.join(install, 'resources', 'app', 'product.json'), '{"applicationName":"code"}')
    write(path.join(install, 'bin', 'copilot'), 'not the CLI\n')
    const other = fs.mkdtempSync(path.join(TMP, 'ofm-copilot-empty-'))
    try {
      assert.equal(copilot.detect(context(other, { env: { PATH: path.join(install, 'bin') } })), false)
    } finally { fs.rmSync(other, { recursive: true, force: true }) }
  } finally { done() }
})
