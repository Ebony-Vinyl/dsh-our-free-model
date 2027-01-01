import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import antigravity, { antigravityFiles } from '../adapters/antigravity.mjs'
import { restoreFile } from '../helpers.mjs'
const testKey = ['test', 'gateway', 'key'].join('-')

const roots = []
const scratch = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-antigravity-'))
  roots.push(dir)
  return dir
}
after(() => { for (const dir of roots) fs.rmSync(dir, { recursive: true, force: true }) })

const context = (home, env = {}) => ({
  home,
  env: { PATH: '', ...env },
  platform: 'linux',
  gateway: { baseUrl: 'http://127.0.0.1:18900', key: testKey },
  model: 'gemini-3-pro',
})

const disconnect = entries => { for (const entry of [...entries].reverse()) restoreFile(entry.before) }

test('antigravity writes the gateway into both of its files and drops the user\'s list', () => {
  const home = scratch()
  const [modern, legacy] = antigravityFiles(context(home))
  fs.mkdirSync(path.dirname(modern), { recursive: true })
  fs.mkdirSync(path.dirname(legacy), { recursive: true })
  const legacyOriginal = Buffer.from(`${JSON.stringify({
    theme: 'dark',
    models: { defaultModelId: 'gemini-2.5-pro', list: [{ modelId: 'gemini-2.5-pro' }] },
  }, null, 2)}\n`)
  const modernOriginal = Buffer.from('{"userSettings":{"telemetry":false}}\n')
  fs.writeFileSync(legacy, legacyOriginal)
  fs.writeFileSync(modern, modernOriginal)

  const ctx = context(home)
  assert.equal(antigravity.path(ctx), legacy)
  assert.equal(antigravity.detect(ctx), true)
  const entries = antigravity.apply(ctx)
  assert.equal(entries.length, 2)
  assert.deepEqual(entries.map(entry => entry.file), [modern, legacy])

  const settings = JSON.parse(fs.readFileSync(legacy, 'utf8'))
  assert.deepEqual(settings.gateway, {
    enabled: true,
    url: 'http://127.0.0.1:18900',
    apiKey: testKey,
    wireProtocol: 'openai',
  })
  assert.equal(settings.models.defaultModelId, 'gemini-3-pro')
  assert.equal(settings.models.listSource, 'http://127.0.0.1:18900/v1/models?format=antigravity')
  assert.equal(settings.models.list, undefined)
  assert.equal(settings.theme, 'dark')

  const modernSettings = JSON.parse(fs.readFileSync(modern, 'utf8'))
  assert.deepEqual(modernSettings.gateway, settings.gateway)
  assert.equal(modernSettings.models.defaultModelId, 'gemini-3-pro')
  assert.deepEqual(modernSettings.userSettings, { telemetry: false })

  disconnect(entries)
  assert.deepEqual(fs.readFileSync(legacy), legacyOriginal)
  assert.deepEqual(fs.readFileSync(modern), modernOriginal)
})

test('antigravity creates both files and deletes them on disconnect', () => {
  const home = scratch()
  const entries = antigravity.apply(context(home))
  const [modern, legacy] = antigravityFiles(context(home))
  for (const file of [modern, legacy]) {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'))
    assert.equal(value.gateway.enabled, true)
    assert.equal(value.models.listSource, 'http://127.0.0.1:18900/v1/models?format=antigravity')
  }
  disconnect(entries)
  assert.equal(fs.existsSync(modern), false)
  assert.equal(fs.existsSync(legacy), false)
})

test('antigravity keeps what the user added inside a gateway already on magpie', () => {
  const home = scratch()
  const [, legacy] = antigravityFiles(context(home))
  fs.mkdirSync(path.dirname(legacy), { recursive: true })
  fs.writeFileSync(legacy, `${JSON.stringify({
    gateway: { enabled: true, url: 'http://127.0.0.1:18900', apiKey: testKey, wireProtocol: 'openai', timeoutMs: 9000 },
  }, null, 2)}\n`)
  const entries = antigravity.apply(context(home))
  const gateway = JSON.parse(fs.readFileSync(legacy, 'utf8')).gateway
  assert.equal(gateway.timeoutMs, 9000)
  assert.equal(gateway.enabled, true)
  assert.equal(gateway.apiKey, testKey)
  disconnect(entries)
})

test('antigravity refuses a malformed file with both untouched', () => {
  const home = scratch()
  const [modern, legacy] = antigravityFiles(context(home))
  fs.mkdirSync(path.dirname(modern), { recursive: true })
  fs.mkdirSync(path.dirname(legacy), { recursive: true })
  const broken = Buffer.from('{"gateway": ')
  fs.writeFileSync(legacy, broken)
  assert.throws(() => antigravity.apply(context(home)), { code: 'ADAPTER_CONFIG_MALFORMED' })
  assert.deepEqual(fs.readFileSync(legacy), broken)
  assert.equal(fs.existsSync(modern), false)

  fs.writeFileSync(legacy, '{"theme":"dark"}\n')
  fs.writeFileSync(modern, '{"models": []}\n')
  assert.throws(() => antigravity.apply(context(home)), { code: 'CONFIG_SCHEMA_CONFLICT' })
  assert.equal(fs.readFileSync(legacy, 'utf8'), '{"theme":"dark"}\n')
  assert.equal(fs.readFileSync(modern, 'utf8'), '{"models": []}\n')
})

test('antigravity detects its own file, its backend\'s marker, and never a bare folder', () => {
  const home = scratch()
  assert.equal(antigravity.detect(context(home)), false)

  // ~/.antigravity alone is the IDE's and agy's too (dirShared)
  fs.mkdirSync(path.join(home, '.antigravity'), { recursive: true })
  fs.writeFileSync(path.join(home, '.antigravity', 'argv.json'), '{}\n')
  assert.equal(antigravity.detect(context(home)), false)

  fs.mkdirSync(path.join(home, '.gemini', 'antigravity'), { recursive: true })
  fs.writeFileSync(path.join(home, '.gemini', 'antigravity', 'agyhub_summaries_proto.pb'), '')
  assert.equal(antigravity.detect(context(home)), true)

  // a file where the folder would be is another tool's
  const other = scratch()
  fs.writeFileSync(path.join(other, '.antigravity'), 'not a folder\n')
  assert.equal(antigravity.detect(context(other)), false)

  const settings = scratch()
  const [, legacy] = antigravityFiles(context(settings))
  fs.mkdirSync(path.dirname(legacy), { recursive: true })
  fs.writeFileSync(legacy, '{}\n')
  assert.equal(antigravity.detect(context(settings)), true)
})
