import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import crush from '../adapters/crush.mjs'
import { restoreFile } from '../helpers.mjs'
const testKey = ['test', 'gateway', 'key'].join('-')

const roots = []
const scratch = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-crush-'))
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

test('crush writes providers.magpie and the large pick, keeps user keys', () => {
  const home = scratch()
  const xdg = path.join(home, 'xdg')
  const dataHome = path.join(home, 'data')
  const configFile = path.join(xdg, 'crush', 'crush.json')
  const dataFile = path.join(dataHome, 'crush', 'crush.json')
  fs.mkdirSync(path.dirname(configFile), { recursive: true })
  fs.mkdirSync(path.dirname(dataFile), { recursive: true })
  const configOriginal = Buffer.from(`${JSON.stringify({
    theme: 'dark',
    providers: { lmstudio: { name: 'LM Studio', base_url: 'http://localhost:1234/v1' } },
  }, null, 2)}\n`)
  const dataOriginal = Buffer.from(`${JSON.stringify({ models: { small: { provider: 'xai', model: 'grok' } } }, null, 2)}\n`)
  fs.writeFileSync(configFile, configOriginal)
  fs.writeFileSync(dataFile, dataOriginal)

  const ctx = context(home, { XDG_CONFIG_HOME: xdg, XDG_DATA_HOME: dataHome })
  assert.equal(crush.path(ctx), configFile)
  assert.equal(crush.detect(ctx), true)

  const entries = crush.apply(ctx)
  const config = JSON.parse(fs.readFileSync(configFile, 'utf8'))
  assert.equal(config.theme, 'dark')
  assert.deepEqual(config.providers.lmstudio, { name: 'LM Studio', base_url: 'http://localhost:1234/v1' })
  const block = config.providers.magpie
  assert.equal(block.type, 'openai')
  assert.equal(block.name, 'magpie')
  assert.equal(block.base_url, 'http://127.0.0.1:18900/v1')
  assert.equal(block.api_key, testKey)
  assert.deepEqual(block.models, [{
    id: 'relay/glm-4.6',
    name: 'relay/glm-4.6',
    context_window: 200000,
    default_max_tokens: 16384,
    can_reason: false,
    supports_attachments: false,
  }])
  const data = JSON.parse(fs.readFileSync(dataFile, 'utf8'))
  assert.deepEqual(data.models.large, { provider: 'magpie', model: 'relay/glm-4.6' })
  assert.deepEqual(data.models.small, { provider: 'xai', model: 'grok' })

  disconnect(entries)
  assert.deepEqual(fs.readFileSync(configFile), configOriginal)
  assert.deepEqual(fs.readFileSync(dataFile), dataOriginal)
})

test('crush keeps a reasoning_effort on a pick that was already magpie\'s and nothing more', () => {
  const home = scratch()
  const xdg = path.join(home, 'xdg')
  const dataHome = path.join(home, 'data')
  const dataFile = path.join(dataHome, 'crush', 'crush.json')
  fs.mkdirSync(path.dirname(dataFile), { recursive: true })
  fs.writeFileSync(dataFile, '{"models":{"large":{"provider":"magpie","model":"old","reasoning_effort":"high"}}}\n')
  const ctx = context(home, { XDG_CONFIG_HOME: xdg, XDG_DATA_HOME: dataHome })
  let entries = crush.apply(ctx)
  assert.deepEqual(JSON.parse(fs.readFileSync(dataFile, 'utf8')).models.large,
    { provider: 'magpie', model: 'relay/glm-4.6', reasoning_effort: 'high' })
  disconnect(entries)

  fs.writeFileSync(dataFile, '{"models":{"large":{"provider":"magpie","model":"old","reasoning_effort":"high","max_tokens":9}}}\n')
  entries = crush.apply(ctx)
  assert.deepEqual(JSON.parse(fs.readFileSync(dataFile, 'utf8')).models.large,
    { provider: 'magpie', model: 'relay/glm-4.6' })
  disconnect(entries)
})

test('crush refuses malformed JSON and leaves both files alone', () => {
  const home = scratch()
  const xdg = path.join(home, 'xdg')
  const dataHome = path.join(home, 'data')
  const configFile = path.join(xdg, 'crush', 'crush.json')
  const dataFile = path.join(dataHome, 'crush', 'crush.json')
  fs.mkdirSync(path.dirname(configFile), { recursive: true })
  fs.mkdirSync(path.dirname(dataFile), { recursive: true })
  const configOriginal = Buffer.from('{"theme":"dark"}\n')
  fs.writeFileSync(configFile, configOriginal)
  const brokenData = Buffer.from('{"models": ')
  fs.writeFileSync(dataFile, brokenData)
  assert.throws(() => crush.apply(context(home, { XDG_CONFIG_HOME: xdg, XDG_DATA_HOME: dataHome })), { code: 'ADAPTER_CONFIG_MALFORMED' })
  assert.deepEqual(fs.readFileSync(configFile), configOriginal)
  assert.deepEqual(fs.readFileSync(dataFile), brokenData)

  fs.writeFileSync(dataFile, '{"models":{}}\n')
  const brokenConfig = Buffer.from('{"providers":}')
  fs.writeFileSync(configFile, brokenConfig)
  assert.throws(() => crush.apply(context(home, { XDG_CONFIG_HOME: xdg, XDG_DATA_HOME: dataHome })), { code: 'ADAPTER_CONFIG_MALFORMED' })
  assert.deepEqual(fs.readFileSync(configFile), brokenConfig)
  assert.equal(fs.readFileSync(dataFile, 'utf8'), '{"models":{}}\n')
})

test('crush on Windows keeps config and data in one file under LOCALAPPDATA', () => {
  const home = scratch()
  const local = path.join(home, 'local')
  const file = path.join(local, 'crush', 'crush.json')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const original = Buffer.from('{"theme":"dark","models":{"small":{"provider":"xai","model":"grok"}}}\n')
  fs.writeFileSync(file, original)
  const ctx = { ...context(home, { LOCALAPPDATA: local }), platform: 'win32' }
  const entries = crush.apply(ctx)
  assert.equal(entries.length, 1)
  assert.equal(crush.path(ctx), file)
  const written = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(written.theme, 'dark')
  assert.equal(written.providers.magpie.base_url, 'http://127.0.0.1:18900/v1')
  assert.deepEqual(written.models.large, { provider: 'magpie', model: 'relay/glm-4.6' })
  disconnect(entries)
  assert.deepEqual(fs.readFileSync(file), original)
})
