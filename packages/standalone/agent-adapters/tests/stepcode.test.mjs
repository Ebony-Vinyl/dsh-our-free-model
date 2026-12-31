import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import stepcode from '../adapters/stepcode.mjs'
import { restoreFile } from '../helpers.mjs'
const testKey = ['test','gateway','key'].join('-')

const roots = []
const scratch = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-stepcode-'))
  roots.push(dir)
  return dir
}
after(() => { for (const dir of roots) fs.rmSync(dir, { recursive: true, force: true }) })

const context = (home, env = {}) => ({
  home, env, platform: 'linux',
  gateway: { baseUrl: 'http://127.0.0.1:18900/', key: testKey },
  model: 'deepseek/pro',
})

const configPath = home => path.join(home, '.stepcode', 'config.toml')
const modelsPath = home => path.join(home, '.stepcode', 'models.json')

test('stepcode writes default provider/model and the provider block, restore removes both', () => {
  const home = scratch()
  const ctx = context(home)
  assert.equal(stepcode.path(ctx), configPath(home))
  assert.equal(stepcode.detect(ctx), false)

  const touched = stepcode.apply(ctx)
  assert.deepEqual(touched.map(entry => entry.file), [modelsPath(home), configPath(home)])
  assert.equal(
    fs.readFileSync(configPath(home), 'utf8'),
    'defaultProvider = "magpie"\ndefaultModel = "deepseek/pro"\n',
  )
  const models = JSON.parse(fs.readFileSync(modelsPath(home), 'utf8'))
  assert.deepEqual(models.providers.magpie, {
    name: 'magpie',
    baseUrl: 'http://127.0.0.1:18900/v1',
    api: 'openai-completions',
    apiKey: testKey,
    models: [{ id: 'deepseek/pro', name: 'deepseek/pro' }],
  })

  for (const entry of [...touched].reverse()) restoreFile(entry.before)
  assert.equal(fs.existsSync(configPath(home)), false)
  assert.equal(fs.existsSync(modelsPath(home)), false)
})

test('stepcode adds the model to a non-empty enabledModels list and keeps unrelated keys', () => {
  const home = scratch()
  const file = configPath(home)
  const modelsFile = modelsPath(home)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const original = Buffer.from(
    '# mine\n'
    + 'defaultProvider = "other"\n'
    + 'defaultModel = "x"\n'
    + 'enabledModels = ["other/x"]\n'
    + '\n'
    + '[ui]\n'
    + 'theme = "dark"\n',
  )
  fs.writeFileSync(file, original)
  const originalModels = Buffer.from(JSON.stringify({
    providers: { magpie: { baseUrl: 'old', compat: { sendSessionAffinityHeaders: true }, custom: 1, models: [] } },
  }, null, 2) + '\n')
  fs.writeFileSync(modelsFile, originalModels)

  const touched = stepcode.apply(context(home))
  const text = fs.readFileSync(file, 'utf8')
  assert.match(text, /^# mine$/m)
  assert.match(text, /^defaultProvider = "magpie"$/m)
  assert.match(text, /^defaultModel = "deepseek\/pro"$/m)
  assert.match(text, /^enabledModels = \["other\/x", "magpie\/deepseek\/pro"\]$/m)
  assert.match(text, /^\[ui\]\ntheme = "dark"$/m)

  const models = JSON.parse(fs.readFileSync(modelsFile, 'utf8'))
  assert.equal(models.providers.magpie.compat.sendSessionAffinityHeaders, true)
  assert.equal(models.providers.magpie.custom, 1)
  assert.equal(models.providers.magpie.baseUrl, 'http://127.0.0.1:18900/v1')
  assert.deepEqual(models.providers.magpie.models, [{ id: 'deepseek/pro', name: 'deepseek/pro' }])

  for (const entry of [...touched].reverse()) restoreFile(entry.before)
  assert.deepEqual(fs.readFileSync(file), original)
  assert.deepEqual(fs.readFileSync(modelsFile), originalModels)
})

test('stepcode leaves enabledModels alone when a pattern already takes the model', () => {
  const home = scratch()
  const file = configPath(home)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const original = Buffer.from('enabledModels = ["magpie/deepseek/*"]\n')
  fs.writeFileSync(file, original)

  const touched = stepcode.apply(context(home))
  const text = fs.readFileSync(file, 'utf8')
  assert.match(text, /^enabledModels = \["magpie\/deepseek\/\*"\]$/m)
  assert.equal(text.includes('"magpie/deepseek/pro"'), false)

  for (const entry of [...touched].reverse()) restoreFile(entry.before)
  assert.deepEqual(fs.readFileSync(file), original)
  assert.equal(fs.existsSync(modelsPath(home)), false)
})

test('stepcode refuses malformed files without writing either', () => {
  const home = scratch()
  const file = configPath(home)
  const modelsFile = modelsPath(home)
  fs.mkdirSync(path.dirname(file), { recursive: true })

  fs.writeFileSync(file, 'defaultProvider = "x"\n')
  const brokenModels = Buffer.from('{ "providers": [ }')
  fs.writeFileSync(modelsFile, brokenModels)
  assert.throws(() => stepcode.apply(context(home)), { code: 'ADAPTER_CONFIG_MALFORMED' })
  assert.equal(fs.readFileSync(file, 'utf8'), 'defaultProvider = "x"\n')
  assert.deepEqual(fs.readFileSync(modelsFile), brokenModels)

  const brokenConfig = Buffer.from('defaultProvider = "x\n[ui]\ntheme = "dark"\n')
  fs.writeFileSync(file, brokenConfig)
  fs.writeFileSync(modelsFile, '{}\n')
  assert.throws(() => stepcode.apply(context(home)), { code: 'ADAPTER_CONFIG_MALFORMED' })
  assert.deepEqual(fs.readFileSync(file), brokenConfig)
  assert.equal(fs.readFileSync(modelsFile, 'utf8'), '{}\n')
})

test('stepcode takes STEP_CODING_AGENT_DIR\'s parent and STEPCODE_CONFIG_DIR', () => {
  const home = scratch()
  const agentDir = path.join(home, 'elsewhere', 'agent')
  assert.equal(stepcode.path(context(home, { STEP_CODING_AGENT_DIR: agentDir })), path.join(home, 'elsewhere', 'config.toml'))
  assert.equal(stepcode.path(context(home, { STEPCODE_CONFIG_DIR: 'custom-step' })), path.join(home, 'custom-step', 'config.toml'))
  assert.throws(() => stepcode.path(context(home, { STEPCODE_CONFIG_DIR: '../escape' })), { code: 'ADAPTER_PATH_UNAVAILABLE' })
})
