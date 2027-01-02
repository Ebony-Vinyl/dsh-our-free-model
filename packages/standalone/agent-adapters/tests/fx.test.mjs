import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import fx, { fxPath } from '../adapters/fx.mjs'
import { restoreFile } from '../helpers.mjs'

const testKey = ['test', 'gateway', 'key'].join('-')

const roots = []
const scratch = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-fx-'))
  roots.push(dir)
  return dir
}
after(() => { for (const dir of roots) fs.rmSync(dir, { recursive: true, force: true }) })

const context = (home, env = {}, gateway = {}) => ({
  home, env, platform: process.platform,
  gateway: { baseUrl: 'http://127.0.0.1:18900', key: testKey, ...gateway },
  model: 'deepseek/pro',
})

const original = `{"theme":"dark","model":"anthropic/claude-sonnet-5","providers":{"local":{"protocol":"openai-chat-completions","base_url":"http://localhost:11434/v1","auth":{"type":"none"}}}}`

test('fx writes its provider and pick, keeps the user, restores bytes', () => {
  const home = scratch()
  const file = fxPath(context(home))
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, original)

  const ctx = context(home)
  assert.equal(fx.path(ctx), file)
  assert.equal(fx.detect(ctx), true)

  const [touched] = fx.apply(ctx)
  assert.equal(touched.file, file)
  assert.equal(touched.format, 'json')
  const written = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(written.theme, 'dark')
  assert.equal(written.model, 'anthropic/claude-sonnet-5')
  assert.deepEqual(written.providers.local, {
    protocol: 'openai-chat-completions',
    base_url: 'http://localhost:11434/v1',
    auth: { type: 'none' },
  })
  assert.equal(written.provider, 'magpie')
  assert.equal(written.models.magpie, 'deepseek/pro')
  assert.deepEqual(written.providers.magpie, {
    protocol: 'openai-chat-completions',
    base_url: 'http://127.0.0.1:18900/v1',
    auth: { type: 'none' },
    tool_choice_mode: 'send',
    model_metadata: { 'deepseek/pro': { supports_tool_use: true } },
  })

  restoreFile(touched.before)
  assert.deepEqual(fs.readFileSync(file), Buffer.from(original))
})

test('fx keeps the reviewer model and tool_choice_mode the user set on magpie', () => {
  const home = scratch()
  const file = fxPath(context(home))
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify({
    theme: 'dark',
    providers: {
      magpie: {
        reviewer_model: 'relay/glm-4.6',
        tool_choice_mode: 'omit',
        base_url: 'http://127.0.0.1:1/v1',
        auth: { type: 'bearer', env: 'MY_KEY' },
        model_metadata: { 'gone/old': {} },
      },
      local: { base_url: 'http://localhost:11434/v1' },
    },
  }, null, 2) + '\n')

  fx.apply(context(home))
  const written = JSON.parse(fs.readFileSync(file, 'utf8'))
  const magpie = written.providers.magpie
  assert.equal(magpie.reviewer_model, 'relay/glm-4.6')
  assert.equal(magpie.tool_choice_mode, 'omit')
  assert.equal(magpie.base_url, 'http://127.0.0.1:18900/v1')
  assert.deepEqual(magpie.auth, { type: 'none' })
  assert.deepEqual(magpie.model_metadata, { 'deepseek/pro': { supports_tool_use: true } })
  assert.equal(written.providers.local.base_url, 'http://localhost:11434/v1')
  assert.equal(written.theme, 'dark')
})

test('fx creates a settings file and the snapshot removes it', () => {
  const home = scratch()
  const ctx = context(home)
  const file = fxPath(ctx)
  assert.equal(fx.detect(ctx), false)
  const [touched] = fx.apply(ctx)
  assert.equal(touched.before.existed, false)
  const written = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(written.provider, 'magpie')
  assert.equal(written.models.magpie, 'deepseek/pro')
  assert.equal(written.providers.magpie.base_url, 'http://127.0.0.1:18900/v1')
  restoreFile(touched.before)
  assert.equal(fs.existsSync(file), false)
})

test('fx refuses a malformed settings file without touching it', () => {
  const home = scratch()
  const file = fxPath(context(home))
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const broken = Buffer.from('{"theme":"dark",')
  fs.writeFileSync(file, broken)
  assert.throws(() => fx.apply(context(home)), { code: 'ADAPTER_CONFIG_MALFORMED' })
  assert.deepEqual(fs.readFileSync(file), broken)
})

test('fx refuses a gateway that is not on loopback, as its keyless auth cannot reach it', () => {
  const home = scratch()
  const file = fxPath(context(home))
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, original)
  assert.throws(
    () => fx.apply(context(home, {}, { baseUrl: 'http://192.168.1.9:18900' })),
    error => error.code === 'ADAPTER_UNSUPPORTED' && /loopback/.test(error.message),
  )
  assert.deepEqual(fs.readFileSync(file), Buffer.from(original))
})

test('fx is found by its folder, never by an fx command on PATH', () => {
  const home = scratch()
  assert.equal(fx.detect(context(home)), false)

  const bin = path.join(home, 'bin')
  fs.mkdirSync(bin, { recursive: true })
  fs.writeFileSync(path.join(bin, process.platform === 'win32' ? 'fx.cmd' : 'fx'), '')
  assert.equal(fx.detect(context(home, { PATH: bin })), false)

  const fake = path.join(home, '.fx')
  fs.writeFileSync(fake, '')
  assert.equal(fx.detect(context(home)), false)

  fs.rmSync(fake)
  fs.mkdirSync(fake)
  assert.equal(fx.detect(context(home)), true)
})
