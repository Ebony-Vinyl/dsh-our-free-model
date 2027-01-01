import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import ocr, { ocrPath } from '../adapters/ocr.mjs'
import { restoreFile } from '../helpers.mjs'

const testKey = ['test', 'gateway', 'key'].join('-')

const roots = []
const scratch = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-ocr-'))
  roots.push(dir)
  return dir
}
after(() => { for (const dir of roots) fs.rmSync(dir, { recursive: true, force: true }) })

const context = (home, env = {}) => ({
  home, env, platform: process.platform,
  gateway: { baseUrl: 'http://127.0.0.1:18900', key: testKey },
  model: 'deepseek/pro',
})

const original = `{
  "provider": "anthropic",
  "model": "claude-sonnet-4-6",
  "language": "zh",
  "providers": {
    "anthropic": {"api_key": "sk-ant-own", "model": "claude-sonnet-4-6"}
  }
}
`

test('ocr writes its custom provider and pick, keeps the user, restores bytes', () => {
  const home = scratch()
  const file = ocrPath(context(home))
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, original)

  const ctx = context(home)
  assert.equal(ocr.path(ctx), file)
  assert.equal(ocr.detect(ctx), true)

  const [touched] = ocr.apply(ctx)
  assert.equal(touched.file, file)
  assert.equal(touched.format, 'json')
  const written = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(written.provider, 'magpie')
  assert.deepEqual(written.custom_providers.magpie, {
    protocol: 'openai',
    url: 'http://127.0.0.1:18900/v1',
    api_key: testKey,
    model: 'deepseek/pro',
  })
  assert.equal(written.model, 'claude-sonnet-4-6')
  assert.equal(written.language, 'zh')
  assert.deepEqual(written.providers.anthropic, { api_key: 'sk-ant-own', model: 'claude-sonnet-4-6' })

  restoreFile(touched.before)
  assert.deepEqual(fs.readFileSync(file), Buffer.from(original))
})

test('ocr keeps unknown keys on its existing entry', () => {
  const home = scratch()
  const file = ocrPath(context(home))
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify({
    custom_providers: { magpie: { protocol: 'old', url: 'http://old', api_key: 'old', model: 'old', extra: 'keep' } },
  }, null, 2) + '\n')
  ocr.apply(context(home))
  const written = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(written.custom_providers.magpie.extra, 'keep')
  assert.equal(written.custom_providers.magpie.protocol, 'openai')
  assert.equal(written.custom_providers.magpie.url, 'http://127.0.0.1:18900/v1')
})

test('ocr creates a config and the snapshot removes it', () => {
  const home = scratch()
  const ctx = context(home)
  const file = ocrPath(ctx)
  assert.equal(ocr.detect(ctx), false)
  const [touched] = ocr.apply(ctx)
  assert.equal(touched.before.existed, false)
  const written = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(written.provider, 'magpie')
  assert.equal(written.custom_providers.magpie.model, 'deepseek/pro')
  restoreFile(touched.before)
  assert.equal(fs.existsSync(file), false)
})

test('ocr refuses a malformed config without touching it', () => {
  const home = scratch()
  const file = ocrPath(context(home))
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const broken = Buffer.from('{ "provider": "anthropic", ')
  fs.writeFileSync(file, broken)
  assert.throws(() => ocr.apply(context(home)), { code: 'ADAPTER_CONFIG_MALFORMED' })
  assert.deepEqual(fs.readFileSync(file), broken)
})

test('ocr takes only an ocr under a folder named for Open Code Review', () => {
  const home = scratch()
  const name = process.platform === 'win32' ? 'ocr.cmd' : 'ocr'
  const other = path.join(home, 'usr', 'bin')
  fs.mkdirSync(other, { recursive: true })
  fs.writeFileSync(path.join(other, name), '')
  assert.equal(ocr.detect(context(home, { PATH: other })), false)

  const own = path.join(home, 'node_modules', '@alibaba-group', 'open-code-review', 'bin')
  fs.mkdirSync(own, { recursive: true })
  fs.writeFileSync(path.join(own, name), '')
  assert.equal(ocr.detect(context(home, { PATH: own })), true)
})
