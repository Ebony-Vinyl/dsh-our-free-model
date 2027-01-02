import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseConfig } from '../../../local-hub/agents/formats.mjs'
import { cline } from '../adapters/cline.mjs'
import { restoreFile } from '../helpers.mjs'

const TMP = fs.realpathSync(os.tmpdir())
const scratch = () => {
  const root = fs.mkdtempSync(path.join(TMP, 'ofm-cline-'))
  return { root, home: path.join(root, 'home'), done: () => fs.rmSync(root, { recursive: true, force: true }) }
}
const context = (home, extra = {}) => ({
  home, env: {}, platform: 'linux',
  gateway: { baseUrl: 'http://127.0.0.1:8787', key: 'gw-key' },
  model: 'relay/glm-4.6',
  ...extra,
})
const plain = value => JSON.parse(JSON.stringify(value))
const readJson = file => plain(parseConfig(fs.readFileSync(file, 'utf8'), 'json'))
const write = (file, text) => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
}

const locations = home => {
  const data = path.join(home, '.cline', 'data')
  return {
    providers: path.join(data, 'settings', 'providers.json'),
    models: path.join(data, 'settings', 'models.json'),
    state: path.join(data, 'globalState.json'),
    secrets: path.join(data, 'secrets.json'),
  }
}

test('connect takes the openai-compatible slot and sets the model; disconnect restores both files', () => {
  const { home, done } = scratch()
  try {
    const files = locations(home)
    const originalModels = `${JSON.stringify({
      version: 1,
      providers: { openai: { provider: { name: 'OpenAI' }, models: { 'gpt-4o': { id: 'gpt-4o' } } } },
    }, null, 2)}\n`
    const originalProviders = `${JSON.stringify({
      version: 1,
      modes: { act: 'chat' },
      lastUsedProvider: 'cline',
      providers: {
        cline: { settings: { provider: 'cline', model: 'cline/sonnet', reasoning: { enabled: true, effort: 'high' } } },
      },
    }, null, 2)}\n`
    write(files.models, originalModels)
    write(files.providers, originalProviders)

    const entries = cline.apply(context(home))
    assert.deepEqual(entries.map(entry => entry.file), [files.models, files.providers])
    assert.equal(fs.existsSync(files.secrets), false)

    const models = readJson(files.models)
    assert.equal(models.version, 1)
    assert.deepEqual(models.providers.openai, { provider: { name: 'OpenAI' }, models: { 'gpt-4o': { id: 'gpt-4o' } } })
    assert.deepEqual(models.providers['openai-compatible'], {
      provider: { name: 'magpie', baseUrl: 'http://127.0.0.1:8787/v1', defaultModelId: 'relay/glm-4.6' },
      models: { 'relay/glm-4.6': { id: 'relay/glm-4.6', name: 'relay/glm-4.6', capabilities: ['streaming', 'tools'] } },
    })

    const providers = readJson(files.providers)
    assert.equal(providers.lastUsedProvider, 'openai-compatible')
    assert.deepEqual(providers.modes, { act: 'chat' })
    assert.deepEqual(providers.providers.cline.settings.reasoning, { enabled: true, effort: 'high' })
    const slot = providers.providers['openai-compatible']
    assert.deepEqual(slot.settings, {
      provider: 'openai-compatible',
      apiKey: 'gw-key',
      model: 'relay/glm-4.6',
      baseUrl: 'http://127.0.0.1:8787/v1',
      headers: { 'User-Agent': 'cline' },
      // the effort the provider in use asks for is carried into magpie's entry
      reasoning: { enabled: true, effort: 'high' },
    })
    assert.equal(slot.tokenSource, 'manual')
    assert.match(slot.updatedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)

    for (const entry of [...entries].reverse()) restoreFile(entry.before)
    assert.equal(fs.readFileSync(files.models, 'utf8'), originalModels)
    assert.equal(fs.readFileSync(files.providers, 'utf8'), originalProviders)
  } finally { done() }
})

test('the VS Code extension state is wired where it exists, and all four files come back', () => {
  const { home, done } = scratch()
  try {
    const files = locations(home)
    const originalState = `${JSON.stringify({
      actModeApiProvider: 'claude',
      planModeApiProvider: 'claude',
      actModeOpenAiModelInfo: { id: 'old' },
      planModeOpenAiModelInfo: { id: 'old' },
      openAiBaseUrl: 'https://old/v1',
      somethingElse: true,
    }, null, 2)}\n`
    const originalSecrets = `${JSON.stringify({ anthropicApiKey: 'sk-ant', openAiApiKey: 'old-key' }, null, 2)}\n`
    write(files.state, originalState)
    write(files.secrets, originalSecrets)

    const entries = cline.apply(context(home))
    assert.deepEqual(entries.map(entry => entry.file), [files.models, files.providers, files.state, files.secrets])

    const state = readJson(files.state)
    assert.equal(state.actModeApiProvider, 'openai')
    assert.equal(state.planModeApiProvider, 'openai')
    assert.equal(state.actModeOpenAiModelId, 'relay/glm-4.6')
    assert.equal(state.planModeOpenAiModelId, 'relay/glm-4.6')
    assert.equal(state.openAiBaseUrl, 'http://127.0.0.1:8787/v1')
    assert.deepEqual(state.openAiHeaders, { 'User-Agent': 'cline' })
    assert.equal(state.actModeOpenAiModelInfo, undefined)
    assert.equal(state.planModeOpenAiModelInfo, undefined)
    assert.equal(state.somethingElse, true)
    assert.deepEqual(readJson(files.secrets), { anthropicApiKey: 'sk-ant', openAiApiKey: 'gw-key' })

    for (const entry of [...entries].reverse()) restoreFile(entry.before)
    assert.equal(fs.readFileSync(files.state, 'utf8'), originalState)
    assert.equal(fs.readFileSync(files.secrets, 'utf8'), originalSecrets)
  } finally { done() }
})

test('a malformed models.json refuses the connect with every file untouched', () => {
  const { home, done } = scratch()
  try {
    const files = locations(home)
    const broken = '{"version": 1, "providers": [}\n'
    const originalProviders = '{"version":1,"providers":{}}\n'
    write(files.models, broken)
    write(files.providers, originalProviders)
    write(files.state, '{}\n')
    assert.throws(() => cline.apply(context(home)), error => error.code === 'ADAPTER_CONFIG_MALFORMED')
    assert.equal(fs.readFileSync(files.models, 'utf8'), broken)
    assert.equal(fs.readFileSync(files.providers, 'utf8'), originalProviders)
    assert.equal(fs.existsSync(files.secrets), false)
  } finally { done() }
})

test('a fresh connect creates the two settings files and disconnect removes them', () => {
  const { home, done } = scratch()
  try {
    const files = locations(home)
    const entries = cline.apply(context(home))
    assert.equal(entries.every(entry => entry.before.existed === false), true)
    assert.equal(readJson(files.providers).lastUsedProvider, 'openai-compatible')
    assert.equal(readJson(files.models).providers['openai-compatible'].provider.defaultModelId, 'relay/glm-4.6')
    for (const entry of [...entries].reverse()) restoreFile(entry.before)
    assert.equal(fs.existsSync(files.providers), false)
    assert.equal(fs.existsSync(files.models), false)
  } finally { done() }
})

test('the config paths follow CLINE_DIR and CLINE_DATA_DIR', () => {
  const { root, home, done } = scratch()
  try {
    assert.equal(cline.path(context(home)), path.join(home, '.cline', 'data', 'settings', 'providers.json'))
    const dir = path.join(root, 'cline-dir')
    assert.equal(cline.path(context(home, { env: { CLINE_DIR: dir } })),
      path.join(dir, 'data', 'settings', 'providers.json'))
    const data = path.join(root, 'cline-data')
    assert.equal(cline.path(context(home, { env: { CLINE_DIR: dir, CLINE_DATA_DIR: data } })),
      path.join(data, 'settings', 'providers.json'))
  } finally { done() }
})

test('detection uses providers.json, its folder variables or cline on PATH', () => {
  const { root, home, done } = scratch()
  try {
    assert.equal(cline.detect(context(home)), false)
    write(path.join(home, '.cline', 'data', 'settings', 'providers.json'), '{}\n')
    assert.equal(cline.detect(context(home)), true)
    assert.equal(cline.detect(context(home, { env: { CLINE_DATA_DIR: path.join(root, 'data') } })), true)
    const bin = path.join(root, 'bin')
    fs.mkdirSync(bin, { recursive: true })
    fs.writeFileSync(path.join(bin, 'cline'), '')
    const other = path.join(root, 'other-home')
    assert.equal(cline.detect(context(other, { env: { PATH: bin } })), true)
  } finally { done() }
})
