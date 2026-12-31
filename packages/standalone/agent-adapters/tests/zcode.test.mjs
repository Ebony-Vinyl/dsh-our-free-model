import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { zcode, zcodeDir, zcodePaths } from '../adapters/zcode.mjs'
import { restoreFile } from '../helpers.mjs'

const testKey = ['test', 'gateway', 'key'].join('-')

const scratch = () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-zcode-'))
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

test('connect writes the provider in both files and restores both away', () => {
  const { home, done } = scratch()
  try {
    const { config: configFile, rules } = zcodePaths(context(home))
    const entries = zcode.apply(context(home))
    assert.deepEqual(entries.map(entry => entry.file), [configFile, rules])
    assert.deepEqual(entries.map(entry => entry.before.existed), [false, false])

    const config = read(configFile)
    const provider = config.provider.magpie
    assert.equal(provider.name, 'magpie')
    assert.equal(provider.kind, 'anthropic')
    assert.equal(provider.enabled, true)
    assert.equal(provider.source, 'custom')
    assert.equal(provider.options.apiKey, testKey)
    assert.equal(provider.options.baseURL, 'http://127.0.0.1:8787')
    assert.equal(provider.models['deepseek/pro'].limit.context, 200000)
    assert.deepEqual(provider.models['deepseek/pro'].modalities, { input: ['text'], output: ['text'] })

    const doc = read(rules)
    assert.equal(doc.schemaVersion, 1)
    const rule = doc.config.providerConfigRules.providerRules[0]
    assert.equal(rule.providerId, 'magpie')
    assert.equal(rule.providerName, 'magpie')
    assert.equal(rule.enabled, true)
    assert.equal(rule.config.group, 'standard-personal')
    assert.deepEqual(rule.config.access, { type: 'api-key', apiKey: testKey })
    assert.deepEqual(rule.config.api, { type: 'anthropic-messages', baseUrl: 'http://127.0.0.1:8787' })
    assert.deepEqual(rule.config.personalModelIds, ['deepseek/pro'])
    assert.deepEqual(rule.config.modelOrder, ['deepseek/pro'])
    const modelRule = doc.config.modelConfigRules.providerModelRules[0]
    assert.deepEqual(modelRule, {
      providerId: 'magpie',
      modelId: 'deepseek/pro',
      config: { properties: { inputFormat: { supportsImage: false } } },
    })

    for (const entry of [...entries].reverse()) restoreFile(entry.before)
    assert.equal(fs.existsSync(configFile), false)
    assert.equal(fs.existsSync(rules), false)
  } finally { done() }
})

test('the user\'s providers, rules and off switch survive; a manual rule is not duplicated', () => {
  const { home, done } = scratch()
  try {
    const { config: configFile, rules } = zcodePaths(context(home))
    const configDoc = {
      provider: {
        'builtin:bigmodel': { name: 'Bigmodel', kind: 'anthropic', enabled: true },
        magpie: { name: 'magpie', kind: 'anthropic', enabled: false, custom: 'kept' },
      },
      theme: 'dark',
    }
    const rulesDoc = {
      schemaVersion: 1,
      other: 1,
      config: {
        providerConfigRules: {
          providerRules: [
            { providerId: 'a', config: {} },
            {
              providerId: 'magpie',
              providerName: 'My GW',
              enabled: false,
              config: {
                logo: { type: 'builtin', key: 'openai' },
                visibility: 'visible',
                access: { apiKeyManagementUrl: 'https://x/keys' },
                api: { headers: { 'X-Mine': '1' }, baseUrl: 'http://127.0.0.1:1' },
                personalModelIds: ['gone/old'],
              },
            },
            { providerId: 'b', config: {} },
          ],
        },
        modelConfigRules: {
          providerModelRules: [{ providerId: 'mine', modelId: 'x', config: { optionSpecs: { maxOutputTokens: { max: 7 } } } }],
          manualProviderModelRules: [{ providerId: 'magpie', modelId: 'deepseek/pro', config: { enabled: true } }],
        },
      },
    }
    write(configFile, configDoc)
    write(rules, rulesDoc)
    const entries = zcode.apply(context(home))

    const config = read(configFile)
    assert.deepEqual(config.provider['builtin:bigmodel'], configDoc.provider['builtin:bigmodel'])
    assert.equal(config.provider.magpie.enabled, false)
    assert.equal(config.provider.magpie.custom, 'kept')
    assert.equal(config.theme, 'dark')
    assert.deepEqual(config.provider.magpie.models['deepseek/pro'].modalities.input, ['text'])

    const doc = read(rules)
    const order = doc.config.providerConfigRules.providerRules.map(rule => rule.providerId)
    assert.deepEqual(order, ['a', 'magpie', 'b'])
    const rule = doc.config.providerConfigRules.providerRules[1]
    assert.equal(rule.providerName, 'My GW')
    assert.equal(rule.enabled, false)
    assert.deepEqual(rule.config.logo, { type: 'builtin', key: 'openai' })
    assert.equal(rule.config.visibility, 'visible')
    assert.equal(rule.config.access.apiKeyManagementUrl, 'https://x/keys')
    assert.equal(rule.config.api.headers['X-Mine'], '1')
    assert.equal(rule.config.api.baseUrl, 'http://127.0.0.1:8787')
    assert.deepEqual(rule.config.personalModelIds, ['deepseek/pro'])
    assert.equal(doc.other, 1)
    assert.deepEqual(doc.config.modelConfigRules.providerModelRules, rulesDoc.config.modelConfigRules.providerModelRules)
    assert.deepEqual(doc.config.modelConfigRules.manualProviderModelRules, rulesDoc.config.modelConfigRules.manualProviderModelRules)

    for (const entry of [...entries].reverse()) restoreFile(entry.before)
    assert.deepEqual(read(configFile), configDoc)
    assert.deepEqual(read(rules), rulesDoc)
  } finally { done() }
})

test('a format picked in ZCode stays and is carried to the other file', () => {
  const { home, done } = scratch()
  try {
    const { config: configFile, rules } = zcodePaths(context(home))
    write(configFile, {})
    write(rules, {
      schemaVersion: 1,
      config: {
        providerConfigRules: {
          providerRules: [{ providerId: 'magpie', providerName: 'magpie', enabled: true, config: { api: { type: 'openai-chat-completions' } } }],
        },
      },
    })
    const entries = zcode.apply(context(home))
    const config = read(configFile)
    const doc = read(rules)
    assert.equal(config.provider.magpie.kind, 'openai-compatible')
    assert.equal(doc.config.providerConfigRules.providerRules[0].config.api.type, 'openai-chat-completions')
    for (const entry of [...entries].reverse()) restoreFile(entry.before)
  } finally { done() }
})

test('a bad or unknown file is refused before either write', () => {
  const { home, done } = scratch()
  try {
    const { config: configFile, rules } = zcodePaths(context(home))
    const brokenConfig = '{ "provider": '
    write(configFile, brokenConfig)
    write(rules, { schemaVersion: 1, config: {} })
    const rulesBefore = fs.readFileSync(rules)
    assert.throws(() => zcode.apply(context(home)), error => error.code === 'ADAPTER_CONFIG_MALFORMED')
    assert.equal(fs.readFileSync(configFile, 'utf8'), brokenConfig)
    assert.deepEqual(fs.readFileSync(rules), rulesBefore)

    write(configFile, {})
    write(rules, { schemaVersion: 2, config: {} })
    const configBefore = fs.readFileSync(configFile)
    assert.throws(() => zcode.apply(context(home)), error => error.code === 'ADAPTER_CONFIG_UNSUPPORTED')
    assert.deepEqual(fs.readFileSync(configFile), configBefore)
    assert.deepEqual(fs.readFileSync(rules), Buffer.from(`${JSON.stringify({ schemaVersion: 2, config: {} }, null, 2)}\n`))
  } finally { done() }
})

test('dataBaseDir moves the folder read; a relative one is ignored', () => {
  const { root, home, done } = scratch()
  try {
    const setting = path.join(home, '.zcode', 'v2', 'setting.json')
    const moved = path.join(root, 'ZCodeData')
    write(setting, { dataBaseDir: moved })
    assert.equal(zcodeDir(context(home)), path.join(moved, '.zcode'))
    write(setting, { dataBaseDir: 'relative' })
    assert.equal(zcodeDir(context(home)), path.join(home, '.zcode'))
  } finally { done() }
})

test('on Windows ZCode reads the rooted $HOME when it is the user\'s own', () => {
  const { root, home, done } = scratch()
  try {
    const set = path.join(root, 'set-home')
    const ctx = context(home, { platform: 'win32', env: { HOME: set, USERPROFILE: home } })
    assert.equal(zcodeDir(ctx), path.join(set, '.zcode'))

    const other = path.join(root, 'other')
    const notProfile = context(other, { platform: 'win32', env: { HOME: set, USERPROFILE: home } })
    assert.equal(zcodeDir(notProfile), path.join(other, '.zcode'))

    const relative = context(home, { platform: 'win32', env: { HOME: 'relative', USERPROFILE: home } })
    assert.equal(zcodeDir(relative), path.join(home, '.zcode'))
  } finally { done() }
})

test('detection uses the config file or ZCode\'s folder', () => {
  const { home, done } = scratch()
  try {
    assert.equal(zcode.detect(context(home)), false)
    fs.mkdirSync(zcodeDir(context(home)), { recursive: true })
    assert.equal(zcode.detect(context(home)), true)
  } finally { done() }
})
