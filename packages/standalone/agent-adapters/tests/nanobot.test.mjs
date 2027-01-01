import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import nanobot from '../adapters/nanobot.mjs'
import { restoreFile } from '../helpers.mjs'
const testKey = ['test','gateway','key'].join('-')
const relayKey = ['relay','fixture'].join('-')

const roots = []
const scratch = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-nanobot-'))
  roots.push(dir)
  return dir
}
after(() => { for (const dir of roots) fs.rmSync(dir, { recursive: true, force: true }) })

const context = (home, env = {}) => ({
  home, env, platform: process.platform,
  gateway: { baseUrl: 'http://127.0.0.1:18900', key: testKey },
  model: 'deepseek/pro',
})

test('nanobot selects its provider, drops presets and windows, restores bytes', () => {
  const home = scratch()
  const file = path.join(home, '.nanobot', 'config.json')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const original = Buffer.from(JSON.stringify({
    agents: { defaults: { workspace: '~/.nanobot/workspace', model: 'relay/glm-4.6', provider: 'relay', context_window_tokens: 65536, modelPreset: 'fast' } },
    modelPresets: { fast: { model: 'openai/gpt-5-mini', provider: 'openai' } },
    providers: { relay: { apiKey: relayKey, apiBase: 'https://relay.example/v1' } },
    channels: { telegram: { enabled: true } },
  }, null, 2) + '\n')
  fs.writeFileSync(file, original)

  const ctx = context(home)
  assert.equal(nanobot.path(ctx), file)
  assert.equal(nanobot.detect(ctx), true)

  const [touched] = nanobot.apply(ctx)
  const written = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(written.agents.defaults.provider, 'magpie')
  assert.equal(written.agents.defaults.model, 'magpie/deepseek/pro')
  assert.equal(written.agents.defaults.workspace, '~/.nanobot/workspace')
  for (const key of ['modelPreset', 'model_preset', 'contextWindowTokens', 'context_window_tokens']) {
    assert.equal(Object.hasOwn(written.agents.defaults, key), false)
  }
  assert.deepEqual(written.providers.magpie, {
    apiKey: testKey,
    apiBase: 'http://127.0.0.1:18900/v1',
    extraHeaders: { 'User-Agent': 'nanobot' },
  })
  assert.deepEqual(written.providers.relay, { apiKey: relayKey, apiBase: 'https://relay.example/v1' })
  assert.deepEqual(written.modelPresets, { fast: { model: 'openai/gpt-5-mini', provider: 'openai' } })
  assert.deepEqual(written.channels, { telegram: { enabled: true } })

  restoreFile(touched.before)
  assert.deepEqual(fs.readFileSync(file), original)
})

test('nanobot drops a snake_case window too and makes a new file', () => {
  const home = scratch()
  const file = path.join(home, '.nanobot', 'config.json')
  const ctx = context(home)
  assert.equal(nanobot.detect(ctx), false)
  const [touched] = nanobot.apply(ctx)
  const written = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.deepEqual(written.agents.defaults, { provider: 'magpie', model: 'magpie/deepseek/pro' })
  assert.equal(Object.hasOwn(written.providers.magpie, 'extraHeaders'), true)
  restoreFile(touched.before)
  assert.equal(fs.existsSync(file), false)
})

test('nanobot refuses a malformed file without touching it', () => {
  const home = scratch()
  const file = path.join(home, '.nanobot', 'config.json')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const broken = Buffer.from('{ "agents": { "defaults": ')
  fs.writeFileSync(file, broken)
  assert.throws(() => nanobot.apply(context(home)), { code: 'ADAPTER_CONFIG_MALFORMED' })
  assert.deepEqual(fs.readFileSync(file), broken)
})
