import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import mimocode from '../adapters/mimocode.mjs'
import { restoreFile } from '../helpers.mjs'
const testKey = ['test', 'gateway', 'key'].join('-')

const roots = []
const scratch = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-mimocode-'))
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

test('mimocode writes its OpenCode-shaped config and restores bytes', () => {
  const home = scratch()
  const xdg = path.join(home, 'xdg')
  const file = path.join(xdg, 'mimocode', 'mimocode.json')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const original = Buffer.from(`${JSON.stringify({ theme: 'mimo', provider: { other: { name: 'other' } } }, null, 2)}\n`)
  fs.writeFileSync(file, original)
  const ctx = context(home, { XDG_CONFIG_HOME: xdg })
  assert.equal(mimocode.path(ctx), file)
  assert.equal(mimocode.detect(ctx), true)

  const entries = mimocode.apply(ctx)
  const written = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(written.model, 'magpie/relay/glm-4.6')
  assert.equal(written.theme, 'mimo')
  assert.deepEqual(written.provider.other, { name: 'other' })
  assert.equal(written.provider.magpie.npm, '@ai-sdk/openai-compatible')
  assert.equal(written.provider.magpie.options.baseURL, 'http://127.0.0.1:18900/v1')
  assert.equal(written.provider.magpie.options.apiKey, testKey)
  assert.equal(written.provider.magpie.models['relay/glm-4.6'].name, 'relay/glm-4.6')
  disconnect(entries)
  assert.deepEqual(fs.readFileSync(file), original)
})

test('mimocode honours MIMOCODE_HOME/config', () => {
  const home = scratch()
  const custom = path.join(home, 'mimo-home')
  const file = path.join(custom, 'config', 'mimocode.json')
  const ctx = context(home, { MIMOCODE_HOME: custom })
  assert.equal(mimocode.path(ctx), file)
  assert.equal(mimocode.detect(ctx), false)
  const entries = mimocode.apply(ctx)
  const written = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(written.model, 'magpie/relay/glm-4.6')
  disconnect(entries)
  assert.equal(fs.existsSync(file), false)
})

test('mimocode refuses malformed JSON and writes nothing', () => {
  const home = scratch()
  const xdg = path.join(home, 'xdg')
  const file = path.join(xdg, 'mimocode', 'mimocode.json')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const broken = Buffer.from('[1, 2')
  fs.writeFileSync(file, broken)
  assert.throws(() => mimocode.apply(context(home, { XDG_CONFIG_HOME: xdg })), { code: 'ADAPTER_CONFIG_MALFORMED' })
  assert.deepEqual(fs.readFileSync(file), broken)
})
