import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import jcode, { jcodePath } from '../adapters/jcode.mjs'
import { restoreFile } from '../helpers.mjs'

const testKey = ['test', 'gateway', 'key'].join('-')

const roots = []
const scratch = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-jcode-'))
  roots.push(dir)
  return dir
}
after(() => { for (const dir of roots) fs.rmSync(dir, { recursive: true, force: true }) })

const context = (home, env = {}) => ({
  home, env, platform: process.platform,
  gateway: { baseUrl: 'http://127.0.0.1:18900', key: testKey },
  model: 'kimi/k2',
})

const original = `[provider]
# my own pick
default_provider = "deepseek"
default_model = "deepseek-chat"

[providers.deepseek]
type = "openai-compatible"
base_url = "https://api.deepseek.com/v1"
auth = "bearer"
api_key_env = "JCODE_PROVIDER_DEEPSEEK_API_KEY"
env_file = "provider-deepseek.env"
default_model = "deepseek-chat"
requires_api_key = true

[[providers.deepseek.models]]
id = "deepseek-chat"
`

test('jcode writes its profile and pick, keeps the user, restores bytes', () => {
  const home = scratch()
  const file = jcodePath(context(home))
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, original)

  const ctx = context(home)
  assert.equal(jcode.path(ctx), file)
  assert.equal(jcode.detect(ctx), true)

  const [touched] = jcode.apply(ctx)
  assert.equal(touched.file, file)
  assert.equal(touched.format, 'toml')
  const text = fs.readFileSync(file, 'utf8')
  assert.ok(text.includes('[provider]\n# my own pick\ndefault_provider = "magpie"\ndefault_model = "kimi/k2"\n'))
  assert.ok(text.includes('[providers.magpie]'))
  assert.ok(text.includes('type = "openai-compatible"'))
  assert.ok(text.includes('base_url = "http://127.0.0.1:18900/v1"'))
  assert.ok(text.includes(`api_key = "${testKey}"`))
  assert.ok(text.includes('requires_api_key = true'))
  assert.ok(text.includes('models = [\n  { id = "kimi/k2", context_window = 128000, input = ["text"] },\n]'))
  assert.match(text, /\[providers\.deepseek\]/)
  assert.match(text, /\[\[providers\.deepseek\.models\]\]/)
  assert.match(text, /# my own pick/)
  assert.doesNotMatch(text, /\[\[providers\.magpie\.models\]\]/)
  assert.equal((text.match(/\[providers\.magpie\]/g) ?? []).length, 1)

  restoreFile(touched.before)
  assert.deepEqual(fs.readFileSync(file), Buffer.from(original))
})

test('jcode creates a config and the snapshot removes it', () => {
  const home = scratch()
  const ctx = context(home)
  const file = jcodePath(ctx)
  assert.equal(jcode.detect(ctx), false)
  const [touched] = jcode.apply(ctx)
  assert.equal(touched.before.existed, false)
  const text = fs.readFileSync(file, 'utf8')
  assert.match(text, /^\[provider\]\ndefault_provider = "magpie"\ndefault_model = "kimi\/k2"\n/)
  assert.match(text, /\[providers\.magpie\]/)
  restoreFile(touched.before)
  assert.equal(fs.existsSync(file), false)
})

test('jcode refuses a malformed TOML file without touching it', () => {
  const home = scratch()
  const file = jcodePath(context(home))
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const broken = Buffer.from('this = [is not\n')
  fs.writeFileSync(file, broken)
  assert.throws(() => jcode.apply(context(home)), { code: 'ADAPTER_CONFIG_MALFORMED' })
  assert.deepEqual(fs.readFileSync(file), broken)
})

test('jcode keeps the user\'s keys in magpie profile and drops old model tables', () => {
  const home = scratch()
  const file = jcodePath(context(home))
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, `[provider]
default_provider = "magpie"
default_model = "kimi/k2"

[providers.magpie]
type = "openai-compatible"
base_url = "http://old/v1"
api_key = "old"
default_model = "kimi/k2"
requires_api_key = true
reviewer_model = "keep/me"

[[providers.magpie.models]]
id = "old/model"
reasoning = true

[providers.magpie.headers]
X-Team = "mine"
`)
  jcode.apply(context(home))
  const text = fs.readFileSync(file, 'utf8')
  assert.match(text, /reviewer_model = "keep\/me"/)
  assert.match(text, /\[providers\.magpie\.headers\]\nX-Team = "mine"/)
  assert.doesNotMatch(text, /old\/model/)
  assert.match(text, /models = \[\n  \{ id = "kimi\/k2"/)
})

test('jcode takes JCODE_HOME, and PATH jcode detects it', () => {
  const home = scratch()
  const elsewhere = path.join(home, 'elsewhere')
  assert.equal(jcodePath(context(home, { JCODE_HOME: elsewhere })), path.join(elsewhere, 'config.toml'))
  assert.equal(jcode.detect(context(home, { JCODE_HOME: elsewhere })), false)

  const bin = path.join(home, 'bin')
  fs.mkdirSync(bin, { recursive: true })
  fs.writeFileSync(path.join(bin, process.platform === 'win32' ? 'jcode.cmd' : 'jcode'), '')
  assert.equal(jcode.detect(context(home, { PATH: bin })), true)
})
