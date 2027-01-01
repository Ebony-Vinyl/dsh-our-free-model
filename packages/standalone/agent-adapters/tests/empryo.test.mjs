import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import empryo from '../adapters/empryo.mjs'
import { restoreFile } from '../helpers.mjs'
const testKey = ['test','gateway','key'].join('-')

const roots = []
const scratch = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-empryo-'))
  roots.push(dir)
  return dir
}
after(() => { for (const dir of roots) fs.rmSync(dir, { recursive: true, force: true }) })

const context = (home, env = {}) => ({
  home, env, platform: process.platform,
  gateway: { baseUrl: 'http://127.0.0.1:18900', key: testKey },
  model: 'deepseek/pro',
})

test('empryo appends its provider, keeps the user array, restores bytes', () => {
  const home = scratch()
  const file = path.join(home, '.empryo', 'config.json')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const original = Buffer.from(JSON.stringify({
    providers: [
      { id: 'lmstudio', name: 'LM Studio', baseURL: 'http://localhost:1234/v1' },
      { id: 'magpie', name: 'stale', baseURL: 'http://127.0.0.1:1/v1' },
    ],
    defaultModel: 'anthropic/claude-sonnet-5-5',
    theme: 'dark',
  }, null, 2) + '\n')
  fs.writeFileSync(file, original)

  const ctx = context(home)
  assert.equal(empryo.path(ctx), file)
  assert.equal(empryo.detect(ctx), true)

  const [touched] = empryo.apply(ctx)
  const written = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.deepEqual(written.providers, [
    { id: 'lmstudio', name: 'LM Studio', baseURL: 'http://localhost:1234/v1' },
    { id: 'magpie', name: 'Magpie', baseURL: 'http://127.0.0.1:18900/v1', modelsAPI: 'http://127.0.0.1:18900/v1/models' },
  ])
  assert.equal(written.defaultModel, 'deepseek/pro')
  assert.equal(written.theme, 'dark')

  restoreFile(touched.before)
  assert.deepEqual(fs.readFileSync(file), original)
})

test('empryo writes a new config and removes it on restore', () => {
  const home = scratch()
  const file = path.join(home, '.empryo', 'config.json')
  const ctx = context(home)
  assert.equal(empryo.detect(ctx), false)
  const [touched] = empryo.apply(ctx)
  const written = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(written.providers.length, 1)
  assert.equal(written.providers[0].id, 'magpie')
  assert.equal(written.defaultModel, 'deepseek/pro')
  restoreFile(touched.before)
  assert.equal(fs.existsSync(file), false)
})

test('empryo refuses a malformed file and a providers value that is not an array', () => {
  const home = scratch()
  const file = path.join(home, '.empryo', 'config.json')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const broken = Buffer.from('{ "providers": [')
  fs.writeFileSync(file, broken)
  assert.throws(() => empryo.apply(context(home)), { code: 'ADAPTER_CONFIG_MALFORMED' })
  assert.deepEqual(fs.readFileSync(file), broken)

  const conflicted = Buffer.from('{"providers": {"lmstudio": {}}, "theme": "dark"}\n')
  fs.writeFileSync(file, conflicted)
  assert.throws(() => empryo.apply(context(home)), { code: 'CONFIG_SCHEMA_CONFLICT' })
  assert.deepEqual(fs.readFileSync(file), conflicted)
})
