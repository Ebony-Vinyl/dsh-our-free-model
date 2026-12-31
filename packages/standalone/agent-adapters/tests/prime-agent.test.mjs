import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import primeAgent, { primeAgentDir, primeAgentPath } from '../adapters/prime-agent.mjs'
import { restoreFile } from '../helpers.mjs'
const testKey = ['test', 'gateway', 'key'].join('-')

const roots = []
const scratch = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-prime-agent-'))
  roots.push(dir)
  return dir
}
after(() => { for (const dir of roots) fs.rmSync(dir, { recursive: true, force: true }) })

const context = (home, env = {}) => ({
  home,
  env: { PATH: '', ...env },
  platform: 'linux',
  gateway: { baseUrl: 'http://127.0.0.1:18900', key: testKey },
  model: 'deepseek/pro',
})

const disconnect = entries => { for (const entry of [...entries].reverse()) restoreFile(entry.before) }

test('prime-agent writes defaultProvider/defaultModel and magpie\'s provider, keeping the user\'s keys', () => {
  const home = scratch()
  const dir = path.join(home, '.prime', 'agent')
  fs.mkdirSync(dir, { recursive: true })
  const settingsFile = path.join(dir, 'settings.json')
  const modelsFile = path.join(dir, 'models.json')
  const settingsOriginal = Buffer.from(`${JSON.stringify({
    defaultProvider: 'anthropic',
    defaultModel: 'claude-sonnet-4-5',
    defaultThinkingLevel: 'high',
    subagentDefaultModel: 'anthropic/claude-haiku-4-5',
    allowedModels: ['anthropic/*'],
  }, null, 2)}\n`)
  const modelsOriginal = Buffer.from(`${JSON.stringify({
    providers: { ollama: { name: 'Ollama', baseUrl: 'http://localhost:11434/v1', api: 'openai-completions' } },
  }, null, 2)}\n`)
  fs.writeFileSync(settingsFile, settingsOriginal)
  fs.writeFileSync(modelsFile, modelsOriginal)

  const ctx = context(home)
  assert.equal(primeAgent.path(ctx), settingsFile)
  assert.equal(primeAgent.detect(ctx), true)
  const entries = primeAgent.apply(ctx)
  assert.equal(entries.length, 2)

  const settings = JSON.parse(fs.readFileSync(settingsFile, 'utf8'))
  assert.equal(settings.defaultProvider, 'magpie')
  assert.equal(settings.defaultModel, 'deepseek/pro')
  // the user's project-side settings are left alone, as Go leaves them
  assert.equal(settings.defaultThinkingLevel, 'high')
  assert.equal(settings.subagentDefaultModel, 'anthropic/claude-haiku-4-5')
  assert.deepEqual(settings.allowedModels, ['anthropic/*'])

  const models = JSON.parse(fs.readFileSync(modelsFile, 'utf8'))
  assert.deepEqual(models.providers.ollama, { name: 'Ollama', baseUrl: 'http://localhost:11434/v1', api: 'openai-completions' })
  assert.deepEqual(models.providers.magpie, {
    name: 'magpie',
    baseUrl: 'http://127.0.0.1:18900/v1',
    api: 'openai-completions',
    apiKey: testKey,
    compat: { sendSessionAffinityHeaders: true },
    models: [{ id: 'deepseek/pro', name: 'deepseek/pro', reasoning: false }],
  })

  disconnect(entries)
  assert.deepEqual(fs.readFileSync(settingsFile), settingsOriginal)
  assert.deepEqual(fs.readFileSync(modelsFile), modelsOriginal)
})

test('prime-agent honours PRIME_AGENT_CODING_AGENT_DIR, "~" standing for home', () => {
  const home = scratch()
  assert.equal(primeAgentDir(context(home, { PRIME_AGENT_CODING_AGENT_DIR: '~/prime' })), path.join(home, 'prime'))
  // a relative one is the agent's working directory's, which Go can't know
  assert.equal(primeAgentDir(context(home, { PRIME_AGENT_CODING_AGENT_DIR: 'relative/dir' })),
    path.join(home, '.prime', 'agent'))
  assert.equal(primeAgentDir(context(home)), path.join(home, '.prime', 'agent'))

  const ctx = context(home, { PRIME_AGENT_CODING_AGENT_DIR: '~/prime' })
  assert.equal(primeAgent.detect(ctx), false)
  const entries = primeAgent.apply(ctx)
  const settingsFile = path.join(home, 'prime', 'settings.json')
  const modelsFile = path.join(home, 'prime', 'models.json')
  assert.equal(JSON.parse(fs.readFileSync(settingsFile, 'utf8')).defaultModel, 'deepseek/pro')
  assert.deepEqual(JSON.parse(fs.readFileSync(modelsFile, 'utf8')).providers.magpie.models,
    [{ id: 'deepseek/pro', name: 'deepseek/pro', reasoning: false }])
  disconnect(entries)
  assert.equal(fs.existsSync(settingsFile), false)
  assert.equal(fs.existsSync(modelsFile), false)
})

test('prime-agent detects its files, its agent folder or the prime-agent command', () => {
  const home = scratch()
  assert.equal(primeAgent.detect(context(home)), false)

  const dir = path.join(home, '.prime', 'agent')
  fs.mkdirSync(path.join(dir, 'skills'), { recursive: true })
  assert.equal(primeAgent.detect(context(home)), false)
  fs.writeFileSync(path.join(dir, 'settings.json'), '{}\n')
  assert.equal(primeAgent.detect(context(home)), true)

  const bin = path.join(scratch(), 'bin')
  fs.mkdirSync(bin, { recursive: true })
  fs.writeFileSync(path.join(bin, 'prime-agent'), '')
  assert.equal(primeAgent.detect(context(scratch(), { PATH: bin })), true)
})

test('prime-agent refuses a malformed file and leaves both alone', () => {
  const home = scratch()
  const dir = path.join(home, '.prime', 'agent')
  fs.mkdirSync(dir, { recursive: true })
  const settingsFile = path.join(dir, 'settings.json')
  const modelsFile = path.join(dir, 'models.json')
  const broken = Buffer.from('{"defaultModel": "x",}')
  fs.writeFileSync(settingsFile, broken)
  assert.throws(() => primeAgent.apply(context(home)), { code: 'ADAPTER_CONFIG_MALFORMED' })
  assert.deepEqual(fs.readFileSync(settingsFile), broken)
  assert.equal(fs.existsSync(modelsFile), false)

  fs.writeFileSync(settingsFile, '{"defaultProvider":"magpie"}\n')
  const brokenModels = Buffer.from('not json at all')
  fs.writeFileSync(modelsFile, brokenModels)
  assert.throws(() => primeAgent.apply(context(home)), { code: 'ADAPTER_CONFIG_MALFORMED' })
  assert.equal(fs.readFileSync(settingsFile, 'utf8'), '{"defaultProvider":"magpie"}\n')
  assert.deepEqual(fs.readFileSync(modelsFile), brokenModels)
})
