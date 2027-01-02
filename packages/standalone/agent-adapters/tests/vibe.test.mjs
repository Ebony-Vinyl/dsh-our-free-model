import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import vibe, { vibePath } from '../adapters/vibe.mjs'
import { restoreFile } from '../helpers.mjs'

const testKey = ['test', 'gateway', 'key'].join('-')

const roots = []
const scratch = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-vibe-'))
  roots.push(dir)
  return dir
}
after(() => { for (const dir of roots) fs.rmSync(dir, { recursive: true, force: true }) })

const context = (home, env = {}) => ({
  home, env, platform: process.platform,
  gateway: { baseUrl: 'http://127.0.0.1:18900', key: testKey },
  model: 'kimi/k2',
})

const original = `# my own pick
active_model = "devstral-2"
vim_keybindings = true

[[providers]]
name = "mistral"
api_base = "https://api.mistral.ai/v1"
api_key_env_var = "MISTRAL_API_KEY"
backend = "mistral"

[[models]]
name = "mistral-vibe-cli-latest"
provider = "mistral"
alias = "devstral-2"
`

test('vibe writes its provider and model, keeps the user, restores bytes', () => {
  const home = scratch()
  const file = vibePath(context(home))
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, original)

  const ctx = context(home)
  assert.equal(vibe.path(ctx), file)
  assert.equal(vibe.detect(ctx), true)

  const [touched] = vibe.apply(ctx)
  assert.equal(touched.file, file)
  assert.equal(touched.format, 'toml')
  const text = fs.readFileSync(file, 'utf8')
  assert.ok(text.startsWith('# my own pick\nactive_model = "magpie/kimi/k2"\nvim_keybindings = true\n'))
  assert.ok(text.includes('name = "mistral"'))
  assert.ok(text.includes('api_key_env_var = "MISTRAL_API_KEY"'))
  assert.ok(text.includes('alias = "devstral-2"'))
  assert.ok(text.includes('[[providers]]\nname = "magpie"'))
  assert.ok(text.includes('api_base = "http://127.0.0.1:18900/v1"'))
  assert.ok(text.includes('api_style = "openai"'))
  assert.ok(text.includes('backend = "generic"'))
  assert.ok(text.includes(`extra_headers = { Authorization = "Bearer ${testKey}" }`))
  assert.ok(text.includes('alias = "magpie/kimi/k2"'))
  assert.ok(text.includes('thinking_levels = ["off"]'))
  assert.ok(text.includes('max_context_length = 128000'))
  assert.equal((text.match(/name = "magpie"/g) ?? []).length, 1)

  restoreFile(touched.before)
  assert.deepEqual(fs.readFileSync(file), Buffer.from(original))
})

test('vibe replaces its own blocks on a reconnect instead of stacking them', () => {
  const home = scratch()
  const file = vibePath(context(home))
  vibe.apply(context(home))
  vibe.apply({ ...context(home), model: 'kimi/k2-vision' })
  vibe.apply({ ...context(home), model: 'kimi/k2' })
  const text = fs.readFileSync(file, 'utf8')
  assert.equal((text.match(/name = "magpie"/g) ?? []).length, 1)
  assert.equal((text.match(/alias = "magpie\//g) ?? []).length, 1)
  assert.ok(text.includes('active_model = "magpie/kimi/k2"'))
  assert.ok(!text.includes('active_model = "magpie/kimi/k2-vision"'))
})

test('vibe removes every magpie block it finds, not just the first', () => {
  const home = scratch()
  const file = vibePath(context(home))
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, `active_model = "magpie/a"

[[providers]]
name = "magpie"
api_base = "http://old/1"

[[providers]]
name = "magpie"
api_base = "http://old/2"

[[models]]
name = "a"
provider = "magpie"
alias = "magpie/a"

[[models]]
name = "b"
provider = "magpie"
alias = "magpie/b"
`)
  vibe.apply(context(home))
  const text = fs.readFileSync(file, 'utf8')
  assert.equal((text.match(/name = "magpie"/g) ?? []).length, 1)
  assert.equal((text.match(/alias = "magpie\//g) ?? []).length, 1)
  assert.doesNotMatch(text, /http:\/\/old/)
  assert.ok(text.includes('alias = "magpie/kimi/k2"'))
})

test('vibe creates a config and the snapshot removes it', () => {
  const home = scratch()
  const ctx = context(home)
  const file = vibePath(ctx)
  assert.equal(vibe.detect(ctx), false)
  const [touched] = vibe.apply(ctx)
  assert.equal(touched.before.existed, false)
  const text = fs.readFileSync(file, 'utf8')
  assert.ok(text.startsWith('active_model = "magpie/kimi/k2"'))
  assert.ok(text.includes('[[models]]\nname = "kimi/k2"'))
  restoreFile(touched.before)
  assert.equal(fs.existsSync(file), false)
})

test('vibe refuses a malformed config without touching it', () => {
  const home = scratch()
  const file = vibePath(context(home))
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const broken = Buffer.from('this = [is not\n')
  fs.writeFileSync(file, broken)
  assert.throws(() => vibe.apply(context(home)), { code: 'ADAPTER_CONFIG_MALFORMED' })
  assert.deepEqual(fs.readFileSync(file), broken)
})

test('vibe takes VIBE_HOME, with a leading ~ at home', () => {
  const home = scratch()
  assert.equal(vibePath(context(home, { VIBE_HOME: '~/elsewhere' })), path.join(home, 'elsewhere', 'config.toml'))
  assert.equal(vibePath(context(home, { VIBE_HOME: path.join(home, 'plain') })), path.join(home, 'plain', 'config.toml'))
})

test('vibe detects its file or folder, and not Avibe\'s command', () => {
  const home = scratch()
  const bin = path.join(home, 'avibe', 'bin')
  fs.mkdirSync(bin, { recursive: true })
  const name = process.platform === 'win32' ? 'vibe.cmd' : 'vibe'
  fs.writeFileSync(path.join(bin, name), '')
  assert.equal(vibe.detect(context(home, { PATH: bin })), false)

  const own = path.join(home, 'bin')
  fs.mkdirSync(own, { recursive: true })
  fs.writeFileSync(path.join(own, name), '')
  assert.equal(vibe.detect(context(home, { PATH: own })), true)
})
