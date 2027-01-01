import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import miniq, { miniqDataDir } from '../adapters/miniq.mjs'
import { restoreFile } from '../helpers.mjs'
const testKey = ['test','gateway','key'].join('-')

const roots = []
const scratch = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-miniq-'))
  roots.push(dir)
  return dir
}
after(() => { for (const dir of roots) fs.rmSync(dir, { recursive: true, force: true }) })

const context = (home, env = {}) => ({
  home, env, platform: process.platform,
  gateway: { baseUrl: 'http://127.0.0.1:18900', key: testKey },
  model: 'deepseek/pro',
})

test('miniq writes the provider, keeps the rest of settings.json, restores bytes', () => {
  const home = scratch()
  const file = path.join(home, '.local', 'share', 'miniq', 'settings.json')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const userKey = ['sk','fixture','local'].join('-')
  const original = Buffer.from(JSON.stringify({
    provider: { baseUrl: 'https://oneapi.zaiwenai.com/v1', apiKey: userKey, model: 'glm-4.6', apiProtocol: 'auto', reasoningEffort: 'high' },
    mcpServers: { docs: { command: 'npx', args: ['docs-mcp'] } },
    approvalMode: 'auto',
    remoteAccess: { enabled: true, relayUrl: 'wss://relay.example' },
  }, null, 2) + '\n')
  fs.writeFileSync(file, original)

  const ctx = context(home)
  assert.equal(miniq.path(ctx), file)
  assert.equal(miniq.detect(ctx), true)

  const [touched] = miniq.apply(ctx)
  const written = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.deepEqual(written.provider, {
    baseUrl: 'http://127.0.0.1:18900/v1',
    apiKey: testKey,
    model: 'deepseek/pro',
    apiProtocol: 'chat_completions',
  })
  assert.deepEqual(written.mcpServers, { docs: { command: 'npx', args: ['docs-mcp'] } })
  assert.equal(written.approvalMode, 'auto')
  assert.deepEqual(written.remoteAccess, { enabled: true, relayUrl: 'wss://relay.example' })

  restoreFile(touched.before)
  assert.deepEqual(fs.readFileSync(file), original)
})

test('miniq makes settings.json private and removes a file it made', () => {
  const home = scratch()
  const ctx = context(home)
  const file = path.join(home, '.local', 'share', 'miniq', 'settings.json')
  assert.equal(miniq.detect(ctx), false)
  const [touched] = miniq.apply(ctx)
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o077, 0)
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).provider.model, 'deepseek/pro')
  restoreFile(touched.before)
  assert.equal(fs.existsSync(file), false)
})

test('miniq refuses a malformed file without touching it', () => {
  const home = scratch()
  const file = path.join(home, '.local', 'share', 'miniq', 'settings.json')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const broken = Buffer.from('{ "provider": ')
  fs.writeFileSync(file, broken)
  assert.throws(() => miniq.apply(context(home)), { code: 'ADAPTER_CONFIG_MALFORMED' })
  assert.deepEqual(fs.readFileSync(file), broken)
})

test('miniq data dir follows MINIQ_DATA_DIR, LOCALAPPDATA and the pointer', () => {
  const home = scratch()
  const envDir = path.join(home, 'env-miniq')
  assert.equal(miniqDataDir(context(home, { MINIQ_DATA_DIR: envDir })), envDir)

  const appData = path.join(home, 'AppData', 'Local')
  assert.equal(miniqDataDir(context(home, { LOCALAPPDATA: appData })), path.join(appData, 'miniq'))

  const parent = path.join(home, '.local', 'share')
  fs.mkdirSync(parent, { recursive: true })
  const moved = path.join(home, 'elsewhere', 'miniq')
  fs.writeFileSync(path.join(parent, 'miniq-data-dir.json'), JSON.stringify({ data_dir: moved }))
  assert.equal(miniqDataDir(context(home)), moved)
})
