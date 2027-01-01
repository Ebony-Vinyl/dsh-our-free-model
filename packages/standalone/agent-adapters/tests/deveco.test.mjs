import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import deveco from '../adapters/deveco.mjs'
import { restoreFile } from '../helpers.mjs'
const testKey = ['test', 'gateway', 'key'].join('-')

const roots = []
const scratch = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-deveco-'))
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

test('deveco writes its OpenCode-shaped config and restores bytes', () => {
  const home = scratch()
  const xdg = path.join(home, 'xdg')
  const file = path.join(xdg, 'deveco', 'deveco.json')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const original = Buffer.from(`${JSON.stringify({ theme: 'deveco', provider: { other: { name: 'other' } } }, null, 2)}\n`)
  fs.writeFileSync(file, original)
  const ctx = context(home, { XDG_CONFIG_HOME: xdg })
  assert.equal(deveco.path(ctx), file)
  assert.equal(deveco.detect(ctx), true)

  const entries = deveco.apply(ctx)
  const written = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(written.model, 'magpie/relay/glm-4.6')
  assert.equal(written.theme, 'deveco')
  assert.deepEqual(written.provider.other, { name: 'other' })
  assert.equal(written.provider.magpie.npm, '@ai-sdk/openai-compatible')
  assert.equal(written.provider.magpie.options.baseURL, 'http://127.0.0.1:18900/v1')
  assert.equal(written.provider.magpie.options.apiKey, testKey)
  disconnect(entries)
  assert.deepEqual(fs.readFileSync(file), original)
})

test('deveco honours DEVECO_CONFIG_DIR', () => {
  const home = scratch()
  const custom = path.join(home, 'deveco-conf')
  const file = path.join(custom, 'deveco.jsonc')
  fs.mkdirSync(custom, { recursive: true })
  fs.writeFileSync(file, '{\n  // deveco note\n  "theme": "dark"\n}\n')
  const ctx = context(home, { DEVECO_CONFIG_DIR: custom })
  assert.equal(deveco.path(ctx), file)
  const entries = deveco.apply(ctx)
  const text = fs.readFileSync(file, 'utf8')
  assert.match(text, /\/\/ deveco note/)
  assert.equal(JSON.parse(text.replace(/^\s*\/\/.*$/gm, '')).model, 'magpie/relay/glm-4.6')
  disconnect(entries)
})

test('deveco refuses malformed JSON and writes nothing', () => {
  const home = scratch()
  const xdg = path.join(home, 'xdg')
  const file = path.join(xdg, 'deveco', 'config.json')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const broken = Buffer.from('{ nope }')
  fs.writeFileSync(file, broken)
  assert.throws(() => deveco.apply(context(home, { XDG_CONFIG_HOME: xdg })), { code: 'ADAPTER_CONFIG_MALFORMED' })
  assert.deepEqual(fs.readFileSync(file), broken)
})
