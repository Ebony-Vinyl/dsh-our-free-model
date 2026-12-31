import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import pi from '../adapters/pi.mjs'
import { restoreFile } from '../helpers.mjs'
const testKey = ['test', 'gateway', 'key'].join('-')

const roots = []
const scratch = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-pi-'))
  roots.push(dir)
  return dir
}
after(() => { for (const dir of roots) fs.rmSync(dir, { recursive: true, force: true }) })

const context = (home, env = {}) => ({
  home,
  env: { PATH: '', ...env },
  platform: 'linux',
  gateway: { baseUrl: 'http://127.0.0.1:18900', key: testKey },
  model: 'relay/glm-4.6',
})

const disconnect = entries => { for (const entry of [...entries].reverse()) restoreFile(entry.before) }

test('pi writes defaultProvider/defaultModel, models.json provider and keeps user keys', () => {
  const home = scratch()
  const dir = path.join(home, '.pi', 'agent')
  fs.mkdirSync(dir, { recursive: true })
  const settingsFile = path.join(dir, 'settings.json')
  const modelsFile = path.join(dir, 'models.json')
  const settingsOriginal = Buffer.from(`${JSON.stringify({
    theme: 'dark',
    defaultProvider: 'xai',
    defaultModel: 'grok-4.6',
    enabledModels: ['xai/grok-4.6', 'openai/*'],
  }, null, 2)}\n`)
  const modelsOriginal = Buffer.from(`${JSON.stringify({
    providers: { lmstudio: { name: 'LM Studio', baseUrl: 'http://localhost:1234/v1' } },
    custom: true,
  }, null, 2)}\n`)
  fs.writeFileSync(settingsFile, settingsOriginal)
  fs.writeFileSync(modelsFile, modelsOriginal)

  const ctx = context(home)
  assert.equal(pi.path(ctx), settingsFile)
  assert.equal(pi.detect(ctx), true)

  const entries = pi.apply(ctx)
  const settings = JSON.parse(fs.readFileSync(settingsFile, 'utf8'))
  assert.equal(settings.defaultProvider, 'magpie')
  assert.equal(settings.defaultModel, 'relay/glm-4.6')
  assert.equal(settings.theme, 'dark')
  assert.deepEqual(settings.enabledModels, ['xai/grok-4.6', 'openai/*', 'magpie/relay/glm-4.6'])

  const models = JSON.parse(fs.readFileSync(modelsFile, 'utf8'))
  assert.equal(models.custom, true)
  assert.deepEqual(models.providers.lmstudio, { name: 'LM Studio', baseUrl: 'http://localhost:1234/v1' })
  const block = models.providers.magpie
  assert.equal(block.name, 'magpie')
  assert.equal(block.baseUrl, 'http://127.0.0.1:18900/v1')
  assert.equal(block.api, 'openai-completions')
  assert.equal(block.apiKey, testKey)
  assert.deepEqual(block.compat, { sendSessionAffinityHeaders: true })
  assert.deepEqual(block.models, [{ id: 'relay/glm-4.6', name: 'relay/glm-4.6', reasoning: false }])

  disconnect(entries)
  assert.deepEqual(fs.readFileSync(settingsFile), settingsOriginal)
  assert.deepEqual(fs.readFileSync(modelsFile), modelsOriginal)
})

test('pi leaves enabledModels alone when a pattern already takes the model', () => {
  const home = scratch()
  const dir = path.join(home, '.pi', 'agent')
  fs.mkdirSync(dir, { recursive: true })
  const settingsFile = path.join(dir, 'settings.json')
  fs.writeFileSync(settingsFile, '{"enabledModels":["magpie/relay/*"]}\n')
  const ctx = context(home)
  const entries = pi.apply(ctx)
  const settings = JSON.parse(fs.readFileSync(settingsFile, 'utf8'))
  assert.deepEqual(settings.enabledModels, ['magpie/relay/*'])
  assert.equal(settings.defaultProvider, 'magpie')
  disconnect(entries)
})

test('pi honours PI_CODING_AGENT_DIR with ~ expansion', () => {
  const home = scratch()
  const ctx = context(home, { PI_CODING_AGENT_DIR: '~/pi-config' })
  const settingsFile = path.join(home, 'pi-config', 'settings.json')
  assert.equal(pi.path(ctx), settingsFile)
  assert.equal(pi.detect(ctx), false)
  const entries = pi.apply(ctx)
  const modelsFile = path.join(home, 'pi-config', 'models.json')
  assert.equal(JSON.parse(fs.readFileSync(settingsFile, 'utf8')).defaultModel, 'relay/glm-4.6')
  assert.deepEqual(JSON.parse(fs.readFileSync(modelsFile, 'utf8')).providers.magpie.models,
    [{ id: 'relay/glm-4.6', name: 'relay/glm-4.6', reasoning: false }])
  disconnect(entries)
  assert.equal(fs.existsSync(settingsFile), false)
  assert.equal(fs.existsSync(modelsFile), false)
})

test('pi leaves models.json to the pi-magpie extension and drops its stale block', () => {
  const home = scratch()
  const dir = path.join(home, '.pi', 'agent')
  fs.mkdirSync(dir, { recursive: true })
  const settingsFile = path.join(dir, 'settings.json')
  const modelsFile = path.join(dir, 'models.json')
  fs.writeFileSync(settingsFile, `${JSON.stringify({ packages: ['npm:pi-magpie@0.1.6'] }, null, 2)}\n`)
  const modelsOriginal = Buffer.from(`${JSON.stringify({
    providers: {
      magpie: { name: 'magpie', baseUrl: 'http://127.0.0.1:18900/v1', apiKey: testKey, models: [] },
      lmstudio: { name: 'LM Studio', baseUrl: 'http://localhost:1234/v1' },
    },
  }, null, 2)}\n`)
  fs.writeFileSync(modelsFile, modelsOriginal)

  const ctx = context(home)
  const entries = pi.apply(ctx)
  const models = JSON.parse(fs.readFileSync(modelsFile, 'utf8'))
  assert.equal(models.providers.magpie, undefined)
  assert.deepEqual(models.providers.lmstudio, { name: 'LM Studio', baseUrl: 'http://localhost:1234/v1' })
  assert.equal(JSON.parse(fs.readFileSync(settingsFile, 'utf8')).defaultModel, 'relay/glm-4.6')
  assert.equal(entries.length, 2)
  disconnect(entries)
  assert.deepEqual(fs.readFileSync(modelsFile), modelsOriginal)

  // No stale block: models.json is not touched at all.
  fs.writeFileSync(modelsFile, '{"providers":{"lmstudio":{"name":"LM Studio"}}}\n')
  const untouched = fs.readFileSync(modelsFile)
  const only = pi.apply(context(home))
  assert.equal(only.length, 1)
  assert.deepEqual(fs.readFileSync(modelsFile), untouched)
  disconnect(only)
})

test('pi refuses malformed JSON and leaves both files alone', () => {
  const home = scratch()
  const dir = path.join(home, '.pi', 'agent')
  fs.mkdirSync(dir, { recursive: true })
  const settingsFile = path.join(dir, 'settings.json')
  const modelsFile = path.join(dir, 'models.json')
  const brokenSettings = Buffer.from('{"defaultModel": ')
  fs.writeFileSync(settingsFile, brokenSettings)
  assert.throws(() => pi.apply(context(home)), { code: 'ADAPTER_CONFIG_MALFORMED' })
  assert.deepEqual(fs.readFileSync(settingsFile), brokenSettings)
  assert.equal(fs.existsSync(modelsFile), false)

  fs.writeFileSync(settingsFile, '{"theme":"dark"}\n')
  const brokenModels = Buffer.from('{"providers": ')
  fs.writeFileSync(modelsFile, brokenModels)
  assert.throws(() => pi.apply(context(home)), { code: 'ADAPTER_CONFIG_MALFORMED' })
  assert.equal(fs.readFileSync(settingsFile, 'utf8'), '{"theme":"dark"}\n')
  assert.deepEqual(fs.readFileSync(modelsFile), brokenModels)

  fs.writeFileSync(modelsFile, '{"providers": []}\n')
  assert.throws(() => pi.apply(context(home)), { code: 'CONFIG_SCHEMA_CONFLICT' })
  assert.equal(fs.readFileSync(settingsFile, 'utf8'), '{"theme":"dark"}\n')
})
