import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import muse from '../adapters/muse.mjs'
import { restoreFile } from '../helpers.mjs'
const testKey = ['test','gateway','key'].join('-')

const roots = []
const scratch = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-muse-'))
  roots.push(dir)
  return dir
}
after(() => { for (const dir of roots) fs.rmSync(dir, { recursive: true, force: true }) })

const context = (home, env = {}) => ({
  home, env, platform: process.platform,
  gateway: { baseUrl: 'http://127.0.0.1:18900/', key: testKey },
  model: 'deepseek/pro',
})

test('muse writes endpoint_transport and model, keeps the rest, restores bytes', () => {
  const home = scratch()
  const file = path.join(home, '.config', 'muse', 'settings.json')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const original = Buffer.from(JSON.stringify({
    schema_version: 1,
    model: 'muse-spark',
    endpoint_transport: { base_url: 'https://api.meta.ai/v1', proxy: 'http://127.0.0.1:8888' },
    mcpServers: { docs: { type: 'streamable-http', url: 'https://example/mcp' } },
    tui: { theme: 'dark' },
  }, null, 2) + '\n')
  fs.writeFileSync(file, original)

  const ctx = context(home)
  assert.equal(muse.path(ctx), file)
  assert.equal(muse.detect(ctx), true)

  const [touched] = muse.apply(ctx)
  assert.equal(touched.file, file)
  assert.equal(touched.format, 'json')
  assert.equal(touched.before.existed, true)

  const written = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.deepEqual(written.endpoint_transport, { base_url: 'http://127.0.0.1:18900/v1', auth: 'none' })
  assert.equal(written.model, 'deepseek/pro')
  assert.equal(written.schema_version, 1)
  assert.deepEqual(written.mcpServers, { docs: { type: 'streamable-http', url: 'https://example/mcp' } })
  assert.deepEqual(written.tui, { theme: 'dark' })

  restoreFile(touched.before)
  assert.deepEqual(fs.readFileSync(file), original)
})

test('muse makes a settings file it can read and removes it on restore', () => {
  const home = scratch()
  const file = path.join(home, '.config', 'muse', 'settings.json')
  const ctx = context(home)
  assert.equal(muse.detect(ctx), false)

  const [touched] = muse.apply(ctx)
  assert.equal(touched.before.existed, false)
  const written = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(written.schema_version, 1)
  assert.equal(written.model, 'deepseek/pro')
  restoreFile(touched.before)
  assert.equal(fs.existsSync(file), false)
})

test('muse refuses a malformed file without touching it', () => {
  const home = scratch()
  const file = path.join(home, '.config', 'muse', 'settings.json')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const broken = Buffer.from('{ "schema_version": 1, ')
  fs.writeFileSync(file, broken)
  assert.throws(() => muse.apply(context(home)), { code: 'ADAPTER_CONFIG_MALFORMED' })
  assert.deepEqual(fs.readFileSync(file), broken)
})

test('muse takes XDG_CONFIG_HOME for the config root', () => {
  const home = scratch()
  const root = path.join(home, 'xdg')
  const ctx = context(home, { XDG_CONFIG_HOME: root })
  assert.equal(muse.path(ctx), path.join(root, 'muse', 'settings.json'))
})
