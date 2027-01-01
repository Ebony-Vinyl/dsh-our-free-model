import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import omo, { omoDir, omoPath } from '../adapters/omo.mjs'
import { restoreFile } from '../helpers.mjs'
const testKey = ['test', 'gateway', 'key'].join('-')

const roots = []
const scratch = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-omo-'))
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

test('omo writes Pi\'s two files and keeps the user\'s own keys', () => {
  const home = scratch()
  const dir = path.join(home, '.omo', 'agent')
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
  assert.equal(omo.path(ctx), settingsFile)
  assert.equal(omo.detect(ctx), true)

  const entries = omo.apply(ctx)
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

test('omo leaves enabledModels alone when a pattern already takes the model', () => {
  const home = scratch()
  const dir = path.join(home, '.omo', 'agent')
  fs.mkdirSync(dir, { recursive: true })
  const settingsFile = path.join(dir, 'settings.json')
  fs.writeFileSync(settingsFile, '{"enabledModels":["magpie/relay/*"]}\n')
  const entries = omo.apply(context(home))
  const settings = JSON.parse(fs.readFileSync(settingsFile, 'utf8'))
  assert.deepEqual(settings.enabledModels, ['magpie/relay/*'])
  assert.equal(settings.defaultProvider, 'magpie')
  disconnect(entries)
})

test('omo takes absolute OMO_CODING_AGENT_DIR and SENPI_CODING_AGENT_DIR, never ~', () => {
  const home = scratch()
  const custom = path.join(home, 'omo-config')
  const senpi = path.join(home, 'senpi-config')
  assert.equal(omoPath(context(home, { OMO_CODING_AGENT_DIR: custom })), path.join(custom, 'settings.json'))
  assert.equal(omoPath(context(home, { SENPI_CODING_AGENT_DIR: senpi })), path.join(senpi, 'settings.json'))
  assert.equal(omoPath(context(home, { OMO_CODING_AGENT_DIR: custom, SENPI_CODING_AGENT_DIR: senpi })),
    path.join(custom, 'settings.json'))
  // omoDir takes filepath.IsAbs values only: "~" is not expanded here, and a
  // relative folder is OmO's working directory's, which Go can't know either
  assert.equal(omoPath(context(home, { OMO_CODING_AGENT_DIR: '~/omo' })), path.join(home, '.omo', 'agent', 'settings.json'))
  assert.equal(omoPath(context(home, { OMO_CODING_AGENT_DIR: 'relative' })), path.join(home, '.omo', 'agent', 'settings.json'))
  assert.equal(omoDir(context(home, { OMO_CODING_AGENT_DIR: '  ' })), path.join(home, '.omo', 'agent'))
})

test('omo detects its settings file, its agent folder or the omo command', () => {
  const home = scratch()
  assert.equal(omo.detect(context(home)), false)

  const dir = path.join(home, '.omo', 'agent')
  fs.mkdirSync(path.join(dir, 'skills'), { recursive: true })
  fs.mkdirSync(path.join(dir, 'logs'), { recursive: true })
  assert.equal(omo.detect(context(home)), false)
  fs.writeFileSync(path.join(dir, 'models.json'), '{}\n')
  assert.equal(omo.detect(context(home)), true)

  const fresh = scratch()
  const file = path.join(fresh, '.omo', 'agent', 'settings.json')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, '{}\n')
  assert.equal(omo.detect(context(fresh)), true)

  const bin = path.join(scratch(), 'bin')
  fs.mkdirSync(bin, { recursive: true })
  fs.writeFileSync(path.join(bin, 'omo'), '')
  assert.equal(omo.detect(context(scratch(), { PATH: bin })), true)
})

test('omo refuses a malformed file and leaves both alone', () => {
  const home = scratch()
  const dir = path.join(home, '.omo', 'agent')
  fs.mkdirSync(dir, { recursive: true })
  const settingsFile = path.join(dir, 'settings.json')
  const modelsFile = path.join(dir, 'models.json')
  const brokenSettings = Buffer.from('{"defaultModel": ')
  fs.writeFileSync(settingsFile, brokenSettings)
  assert.throws(() => omo.apply(context(home)), { code: 'ADAPTER_CONFIG_MALFORMED' })
  assert.deepEqual(fs.readFileSync(settingsFile), brokenSettings)
  assert.equal(fs.existsSync(modelsFile), false)

  fs.writeFileSync(settingsFile, '{"theme":"dark"}\n')
  const brokenModels = Buffer.from('{"providers": ')
  fs.writeFileSync(modelsFile, brokenModels)
  assert.throws(() => omo.apply(context(home)), { code: 'ADAPTER_CONFIG_MALFORMED' })
  assert.equal(fs.readFileSync(settingsFile, 'utf8'), '{"theme":"dark"}\n')
  assert.deepEqual(fs.readFileSync(modelsFile), brokenModels)

  fs.writeFileSync(modelsFile, '{"providers": []}\n')
  assert.throws(() => omo.apply(context(home)), { code: 'CONFIG_SCHEMA_CONFLICT' })
  assert.equal(fs.readFileSync(settingsFile, 'utf8'), '{"theme":"dark"}\n')
})
