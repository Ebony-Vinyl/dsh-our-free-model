import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import opencode from '../adapters/opencode.mjs'
import { restoreFile } from '../helpers.mjs'
const testKey = ['test', 'gateway', 'key'].join('-')

const roots = []
const scratch = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-opencode-'))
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

test('opencode writes provider.magpie and model, keeps other keys, restores bytes', () => {
  const home = scratch()
  const xdg = path.join(home, 'xdg')
  const file = path.join(xdg, 'opencode', 'opencode.json')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const original = Buffer.from(`${JSON.stringify({
    theme: 'dark',
    model: 'anthropic/claude-sonnet-5',
    provider: { lmstudio: { npm: '@ai-sdk/openai-compatible', name: 'LM Studio' } },
  }, null, 2)}\n`)
  fs.writeFileSync(file, original)

  const ctx = context(home, { XDG_CONFIG_HOME: xdg })
  assert.equal(opencode.path(ctx), file)
  assert.equal(opencode.detect(ctx), true)

  const entries = opencode.apply(ctx)
  const written = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(written.model, 'magpie/relay/glm-4.6')
  assert.equal(written.theme, 'dark')
  assert.deepEqual(written.provider.lmstudio, { npm: '@ai-sdk/openai-compatible', name: 'LM Studio' })
  const block = written.provider.magpie
  assert.equal(block.npm, '@ai-sdk/openai-compatible')
  assert.equal(block.name, 'magpie')
  assert.equal(block.options.baseURL, 'http://127.0.0.1:18900/v1')
  assert.equal(block.options.apiKey, testKey)
  assert.equal(block.options.setCacheKey, true)
  assert.deepEqual(block.models['relay/glm-4.6'], { name: 'relay/glm-4.6', variants: {} })

  disconnect(entries)
  assert.deepEqual(fs.readFileSync(file), original)
})

test('opencode creates a new config and removes it on restore', () => {
  const home = scratch()
  const xdg = path.join(home, 'xdg')
  const file = path.join(xdg, 'opencode', 'opencode.json')
  const ctx = context(home, { XDG_CONFIG_HOME: xdg })
  assert.equal(opencode.detect(ctx), false)
  assert.equal(opencode.path(ctx), file)
  const entries = opencode.apply(ctx)
  const written = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(written.model, 'magpie/relay/glm-4.6')
  assert.equal(written.provider.magpie.options.baseURL, 'http://127.0.0.1:18900/v1')
  disconnect(entries)
  assert.equal(fs.existsSync(file), false)
})

test('opencode keeps JSONC comments and writes the first config file it finds', () => {
  const home = scratch()
  const xdg = path.join(home, 'xdg')
  const dir = path.join(xdg, 'opencode')
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, 'opencode.jsonc')
  const original = Buffer.from('{\n  // the user\'s own note\n  "theme": "dark"\n}\n')
  fs.writeFileSync(file, original)
  fs.writeFileSync(path.join(dir, 'opencode.json'), '{"theme":"light"}\n')

  const ctx = context(home, { XDG_CONFIG_HOME: xdg })
  assert.equal(opencode.path(ctx), file)
  const entries = opencode.apply(ctx)
  const text = fs.readFileSync(file, 'utf8')
  assert.match(text, /\/\/ the user's own note/)
  const written = JSON.parse(text.replace(/^\s*\/\/.*$/gm, ''))
  assert.equal(written.theme, 'dark')
  assert.equal(written.model, 'magpie/relay/glm-4.6')
  assert.equal(written.provider.magpie.options.apiKey, testKey)
  assert.equal(fs.readFileSync(path.join(dir, 'opencode.json'), 'utf8'), '{"theme":"light"}\n')
  disconnect(entries)
  assert.deepEqual(fs.readFileSync(file), original)
})

test('opencode writes OpenCode 2 spelling too when providers.magpie is already there', () => {
  const home = scratch()
  const xdg = path.join(home, 'xdg')
  const file = path.join(xdg, 'opencode', 'opencode.json')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, '{"providers":{"magpie":{"name":"magpie","settings":{"baseURL":"http://old"}}}}\n')
  const ctx = context(home, { XDG_CONFIG_HOME: xdg })
  const entries = opencode.apply(ctx)
  const written = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(written.provider.magpie.options.baseURL, 'http://127.0.0.1:18900/v1')
  assert.equal(written.providers.magpie.package, 'aisdk:@ai-sdk/openai-compatible')
  assert.equal(written.providers.magpie.settings.baseURL, 'http://127.0.0.1:18900/v1')
  assert.equal(written.providers.magpie.compatibility.supportsPromptCacheKey, true)
  assert.deepEqual(written.providers.magpie.models['relay/glm-4.6'], { name: 'relay/glm-4.6', variants: [] })
  disconnect(entries)
})

test('opencode refuses malformed JSON and writes nothing', () => {
  const home = scratch()
  const xdg = path.join(home, 'xdg')
  const file = path.join(xdg, 'opencode', 'opencode.json')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const broken = Buffer.from('{ "provider": ')
  fs.writeFileSync(file, broken)
  assert.throws(() => opencode.apply(context(home, { XDG_CONFIG_HOME: xdg })), { code: 'ADAPTER_CONFIG_MALFORMED' })
  assert.deepEqual(fs.readFileSync(file), broken)
})
