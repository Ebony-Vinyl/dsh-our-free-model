import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import goose from '../adapters/goose.mjs'
import { restoreFile } from '../helpers.mjs'
const testKey = ['test','gateway','key'].join('-')

const roots = []
const scratch = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-goose-'))
  roots.push(dir)
  return dir
}
after(() => { for (const dir of roots) fs.rmSync(dir, { recursive: true, force: true }) })

const context = (home, env = {}) => ({
  home, env, platform: 'linux',
  gateway: { baseUrl: 'http://127.0.0.1:18900/', key: testKey },
  model: 'deepseek/pro',
})

const configPath = home => path.join(home, '.config', 'goose', 'config.yaml')
const providerPath = home => path.join(home, '.config', 'goose', 'custom_providers', 'magpie.json')

test('goose writes the provider and the flat model keys, restore removes both', () => {
  const home = scratch()
  const ctx = context(home)
  assert.equal(goose.path(ctx), configPath(home))

  const touched = goose.apply(ctx)
  assert.deepEqual(touched.map(entry => entry.file), [providerPath(home), configPath(home)])

  assert.equal(
    fs.readFileSync(configPath(home), 'utf8'),
    'GOOSE_PROVIDER: magpie\nGOOSE_MODEL: deepseek/pro\n',
  )
  const provider = JSON.parse(fs.readFileSync(providerPath(home), 'utf8'))
  assert.equal(provider.name, 'magpie')
  assert.equal(provider.engine, 'openai')
  assert.equal(provider.base_url, 'http://127.0.0.1:18900/v1')
  assert.deepEqual(provider.headers, { Authorization: `Bearer ${testKey}` })
  assert.equal(provider.api_key_env, '')
  assert.equal(provider.requires_auth, false)
  assert.equal(provider.dynamic_models, false)
  assert.equal(provider.skip_canonical_filtering, true)
  assert.deepEqual(provider.models, [{ name: 'deepseek/pro', reasoning: false }])

  for (const entry of [...touched].reverse()) restoreFile(entry.before)
  assert.equal(fs.existsSync(configPath(home)), false)
  assert.equal(fs.existsSync(providerPath(home)), false)
})

test('goose keeps the new layout, other providers and comments, restore is exact', () => {
  const home = scratch()
  const file = configPath(home)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const original = Buffer.from(
    '# mine\n'
    + 'active_provider: openai\n'
    + 'GOOSE_PROVIDER: openai\n'
    + 'GOOSE_MODEL: gpt-5.4\n'
    + 'providers:\n'
    + '  openai:\n'
    + '    enabled: true\n'
    + '    model: gpt-5.4\n'
    + '    configured: true\n'
    + '  magpie:\n'
    + '    enabled: false\n'
    + '    timeout_seconds: 60\n'
    + '    model: old/model\n'
    + 'extensions:\n'
    + '  developer:\n'
    + '    enabled: true\n',
  )
  fs.writeFileSync(file, original)

  const touched = goose.apply(context(home))
  const text = fs.readFileSync(file, 'utf8')
  assert.match(text, /^# mine\n/)
  assert.match(text, /^active_provider: magpie$/m)
  assert.doesNotMatch(text, /^GOOSE_PROVIDER:/m)
  assert.doesNotMatch(text, /^GOOSE_MODEL:/m)
  assert.match(text, /^  magpie:\n    enabled: true$/m)
  assert.match(text, /^    timeout_seconds: 60$/m)
  assert.match(text, /^    model: deepseek\/pro$/m)
  assert.match(text, /^    configured: true$/m)
  assert.match(text, /^  openai:\n    enabled: true\n    model: gpt-5.4\n    configured: true$/m)
  assert.match(text, /^extensions:\n  developer:\n    enabled: true$/m)

  for (const entry of [...touched].reverse()) restoreFile(entry.before)
  assert.deepEqual(fs.readFileSync(file), original)
  assert.equal(fs.existsSync(providerPath(home)), false)
})

test('goose keeps provider keys Goose\'s own editor carries', () => {
  const home = scratch()
  const file = providerPath(home)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const original = Buffer.from(JSON.stringify({
    name: 'magpie',
    display_name: 'mine',
    headers: { 'X-Test': '1', Authorization: 'Bearer old' },
    timeout_seconds: 60,
    toolshim: { enabled: true },
    models: [{ name: 'old/model' }],
  }, null, 2) + '\n')
  fs.writeFileSync(file, original)

  const touched = goose.apply(context(home))
  const provider = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(provider.display_name, 'mine')
  assert.equal(provider.timeout_seconds, 60)
  assert.deepEqual(provider.toolshim, { enabled: true })
  assert.deepEqual(provider.headers, { Authorization: `Bearer ${testKey}`, 'X-Test': '1' })
  assert.deepEqual(provider.models, [{ name: 'deepseek/pro', reasoning: false }])

  for (const entry of [...touched].reverse()) restoreFile(entry.before)
  assert.deepEqual(fs.readFileSync(file), original)
})

test('goose refuses malformed and unhandled YAML before writing', () => {
  const home = scratch()
  const file = configPath(home)
  fs.mkdirSync(path.dirname(file), { recursive: true })

  const broken = Buffer.from('providers:\n  magpie\n    model: x\n')
  fs.writeFileSync(file, broken)
  assert.throws(() => goose.apply(context(home)), { code: 'ADAPTER_CONFIG_MALFORMED' })
  assert.deepEqual(fs.readFileSync(file), broken)
  assert.equal(fs.existsSync(providerPath(home)), false)

  const flow = Buffer.from('providers: {magpie: {model: x}}\n')
  fs.writeFileSync(file, flow)
  assert.throws(() => goose.apply(context(home)), error => error.code === 'ADAPTER_UNSUPPORTED' && /YAML|providers/.test(error.message))
  assert.deepEqual(fs.readFileSync(file), flow)

  const duplicate = Buffer.from('a: 1\na: 2\n')
  fs.writeFileSync(file, duplicate)
  assert.throws(() => goose.apply(context(home)), { code: 'ADAPTER_CONFIG_MALFORMED' })
  assert.deepEqual(fs.readFileSync(file), duplicate)
})

test('goose detects its config folder and PATH binary, not an empty home', () => {
  const home = scratch()
  const ctx = context(home)
  assert.equal(goose.detect(ctx), false)

  fs.mkdirSync(path.join(home, '.config', 'goose'), { recursive: true })
  fs.writeFileSync(configPath(home), 'active_provider: magpie\n')
  assert.equal(goose.detect(ctx), true)

  const bare = scratch()
  const bin = path.join(bare, 'bin')
  fs.mkdirSync(bin)
  fs.writeFileSync(path.join(bin, 'goose'), '#!/bin/sh\n')
  fs.chmodSync(path.join(bin, 'goose'), 0o755)
  assert.equal(goose.detect({ ...context(bare), env: { PATH: bin } }), true)
})

test('goose keeps CRLF endings and restores a file with no trailing newline', () => {
  const home = scratch()
  const file = configPath(home)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const original = Buffer.from('active_provider: other\r\nproviders:\r\n  other:\r\n    model: x')
  fs.writeFileSync(file, original)

  const touched = goose.apply(context(home))
  const text = fs.readFileSync(file, 'utf8')
  assert.equal((text.match(/\n/g) ?? []).length, (text.match(/\r\n/g) ?? []).length)
  assert.match(text, /^active_provider: magpie\r\n/)
  assert.match(text, /^  magpie:\r\n    enabled: true\r\n    model: deepseek\/pro\r\n    configured: true\r\n/m)

  for (const entry of [...touched].reverse()) restoreFile(entry.before)
  assert.deepEqual(fs.readFileSync(file), original)
})
