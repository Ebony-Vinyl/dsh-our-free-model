import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import mothx from '../adapters/mothx.mjs'
import { restoreFile } from '../helpers.mjs'
const testKey = ['test','gateway','key'].join('-')

const roots = []
const scratch = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-mothx-'))
  roots.push(dir)
  return dir
}
after(() => { for (const dir of roots) fs.rmSync(dir, { recursive: true, force: true }) })

const context = (home, env = {}, platform = 'linux') => ({
  home, env, platform,
  gateway: { baseUrl: 'http://127.0.0.1:18900/', key: testKey },
  model: 'deepseek/pro',
})

test('mothx writes the provider block and the default pair, restore removes the file', () => {
  const home = scratch()
  const file = path.join(home, '.mothx', 'settings.json')
  const ctx = context(home)
  assert.equal(mothx.path(ctx), file)
  assert.equal(mothx.detect(ctx), false)

  const [touched] = mothx.apply(ctx)
  const settings = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(settings.defaultProvider, 'magpie')
  assert.equal(settings.defaultModel, 'deepseek/pro')
  assert.deepEqual(settings.providers.magpie, {
    baseUrl: 'http://127.0.0.1:18900/v1',
    api: 'openai-chat',
    apiKey: testKey,
    thinkingFormat: 'openai',
    models: [{ id: 'deepseek/pro', name: 'deepseek/pro' }],
  })

  restoreFile(touched.before)
  assert.equal(fs.existsSync(file), false)
})

test('mothx keeps another provider, an own thinkingFormat and httpProxy, restore is exact', () => {
  const home = scratch()
  const file = path.join(home, '.mothx', 'settings.json')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const original = Buffer.from(JSON.stringify({
    defaultProvider: 'other',
    defaultModel: 'x',
    providers: {
      other: { baseUrl: 'https://example/v1', models: [{ id: 'x', name: 'X' }] },
      magpie: {
        baseUrl: 'http://old/v1',
        apiKey: 'old',
        thinkingFormat: 'gemini',
        httpProxy: 'http://127.0.0.1:8888',
        models: [],
      },
    },
    defaultThinkingLevel: 'high',
  }, null, 2) + '\n')
  fs.writeFileSync(file, original)

  const [touched] = mothx.apply(context(home))
  const settings = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(settings.defaultProvider, 'magpie')
  assert.equal(settings.defaultModel, 'deepseek/pro')
  assert.equal(settings.defaultThinkingLevel, 'high')
  assert.equal(settings.providers.magpie.thinkingFormat, 'gemini')
  assert.equal(settings.providers.magpie.httpProxy, 'http://127.0.0.1:8888')
  assert.equal(settings.providers.magpie.baseUrl, 'http://127.0.0.1:18900/v1')
  assert.deepEqual(settings.providers.other, { baseUrl: 'https://example/v1', models: [{ id: 'x', name: 'X' }] })

  restoreFile(touched.before)
  assert.deepEqual(fs.readFileSync(file), original)
})

test('mothx uses %APPDATA%\\mothx on Windows', () => {
  const home = scratch()
  const appData = path.join(home, 'Roaming')
  const ctx = context(home, { APPDATA: appData }, 'win32')
  assert.equal(mothx.path(ctx), path.join(appData, 'mothx', 'settings.json'))

  const [touched] = mothx.apply(ctx)
  assert.equal(JSON.parse(fs.readFileSync(mothx.path(ctx), 'utf8')).defaultProvider, 'magpie')
  restoreFile(touched.before)
  assert.equal(fs.existsSync(mothx.path(ctx)), false)
})

test('mothx honours MOTHX_DIR and refuses a relative one', () => {
  const home = scratch()
  const dir = path.join(home, 'custom')
  assert.equal(mothx.path(context(home, { MOTHX_DIR: dir })), path.join(dir, 'settings.json'))
  assert.throws(() => mothx.path(context(home, { MOTHX_DIR: 'relative' })), { code: 'ADAPTER_PATH_UNAVAILABLE' })
})

test('mothx refuses a malformed settings file without writing', () => {
  const home = scratch()
  const file = path.join(home, '.mothx', 'settings.json')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const broken = Buffer.from('{ "providers": ')
  fs.writeFileSync(file, broken)
  assert.throws(() => mothx.apply(context(home)), { code: 'ADAPTER_CONFIG_MALFORMED' })
  assert.deepEqual(fs.readFileSync(file), broken)
})
