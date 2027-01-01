import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import snow, { snowDir, snowFiles } from '../adapters/snow.mjs'
import { restoreFile } from '../helpers.mjs'

const testKey = ['test', 'gateway', 'key'].join('-')

const roots = []
const scratch = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-snow-'))
  roots.push(dir)
  return dir
}
after(() => { for (const dir of roots) fs.rmSync(dir, { recursive: true, force: true }) })

const context = (home, extra = {}) => ({
  home,
  env: { PATH: '' },
  platform: 'linux',
  gateway: { baseUrl: 'http://127.0.0.1:18900', key: testKey },
  model: 'deepseek/pro',
  ...extra,
})

const disconnect = entries => { for (const entry of [...entries].reverse()) restoreFile(entry.before) }

const defaultProfile = `{
  "snowcfg": {
    "baseUrl": "https://idealab.example.com/v1",
    "baseUrlMode": "auto",
    "apiKey": "team-key",
    "requestMethod": "chat",
    "advancedModel": "glm-5",
    "basicModel": "glm-5-air",
    "supportsVision": true,
    "maxContextTokens": 200000,
    "maxTokens": 64000,
    "streamingDisplay": false,
    "systemPromptId": "terse"
  },
  "companionMuted": true
}`

const workProfile = `{
  "snowcfg": {
    "baseUrl": "https://api.example.com/v1",
    "apiKey": "",
    "requestMethod": "responses",
    "advancedModel": "kimi-k3",
    "basicModel": "kimi-k3",
    "oauth": {"provider": "example", "accessToken": "secret"}
  }
}`

const activeDefault = '{\n  "activeProfile": "default"\n}'

function layout(home) {
  const dir = path.join(home, '.snow')
  fs.mkdirSync(path.join(dir, 'profiles'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'profiles', 'default.json'), defaultProfile)
  fs.writeFileSync(path.join(dir, 'profiles', 'work.json'), workProfile)
  fs.writeFileSync(path.join(dir, 'active-profile.json'), activeDefault)
  fs.writeFileSync(path.join(dir, 'config.json'), defaultProfile)
  return dir
}

test('snow writes magpie.json from the active profile, switches to it and restores every byte', () => {
  const home = scratch()
  const dir = layout(home)
  const ours = path.join(dir, 'profiles', 'magpie.json')
  const active = path.join(dir, 'active-profile.json')
  const config = path.join(dir, 'config.json')
  const originalActive = fs.readFileSync(active)
  const originalConfig = fs.readFileSync(config)

  const ctx = context(home)
  assert.equal(snow.path(ctx), ours)
  assert.equal(snow.detect(ctx), true)
  const entries = snow.apply(ctx)

  const written = fs.readFileSync(ours, 'utf8')
  const magpie = JSON.parse(written)
  const snowcfg = magpie.snowcfg
  assert.equal(snowcfg.baseUrl, 'http://127.0.0.1:18900/v1')
  assert.equal(snowcfg.baseUrlMode, 'base')
  assert.equal(snowcfg.apiKey, testKey)
  assert.equal(snowcfg.requestMethod, 'chat')
  assert.equal(snowcfg.advancedModel, 'deepseek/pro')
  assert.equal(snowcfg.basicModel, 'deepseek/pro')
  assert.equal(snowcfg.maxContextTokens, 200000)
  assert.equal(snowcfg.maxTokens, 64000)
  assert.equal(snowcfg.supportsVision, false)
  // the user's own settings come along
  assert.equal(snowcfg.streamingDisplay, false)
  assert.equal(snowcfg.systemPromptId, 'terse')
  assert.equal(magpie.companionMuted, true)
  // Go marshals a sorted map with two spaces and no trailing newline
  assert.equal(written.startsWith('{\n  "companionMuted": true,\n  "snowcfg": {\n'), true)
  assert.equal(written.endsWith('\n}'), true)

  // Snow is on magpie's profile and config.json is its copy
  assert.equal(fs.readFileSync(active, 'utf8'), '{\n  "activeProfile": "magpie"\n}')
  assert.deepEqual(fs.readFileSync(config), fs.readFileSync(ours))
  // the user's profiles are never rewritten
  assert.equal(fs.readFileSync(path.join(dir, 'profiles', 'default.json'), 'utf8'), defaultProfile)
  assert.equal(fs.readFileSync(path.join(dir, 'profiles', 'work.json'), 'utf8'), workProfile)
  assert.deepEqual(entries.map(entry => entry.file).sort(), [active, config, ours].sort())

  disconnect(entries)
  assert.equal(fs.existsSync(ours), false)
  assert.deepEqual(fs.readFileSync(active), originalActive)
  assert.deepEqual(fs.readFileSync(config), originalConfig)
})

test("snow keeps the user's own magpie profile out of the wiring and puts it back", () => {
  const home = scratch()
  const dir = layout(home)
  const ours = path.join(dir, 'profiles', 'magpie.json')
  fs.writeFileSync(ours, workProfile)
  fs.writeFileSync(path.join(dir, 'active-profile.json'), '{"activeProfile": "magpie"}')
  fs.writeFileSync(path.join(dir, 'config.json'), workProfile)
  const original = fs.readFileSync(ours)

  const entries = snow.apply(context(home))
  const written = fs.readFileSync(ours, 'utf8')
  assert.equal(written.includes('oauth'), false)
  assert.equal(written.includes('secret'), false)
  const snowcfg = JSON.parse(written).snowcfg
  assert.equal(snowcfg.apiKey, testKey)
  assert.equal(snowcfg.advancedModel, 'deepseek/pro')
  // their sign-in profile's settings are the base, with the gateway set in
  assert.equal(snowcfg.requestMethod, 'chat')

  disconnect(entries)
  assert.deepEqual(fs.readFileSync(ours), original)
  assert.equal(fs.readFileSync(path.join(dir, 'active-profile.json'), 'utf8'), '{"activeProfile": "magpie"}')
})

test('snow makes default.json from config.json on a Snow from before profiles', () => {
  const home = scratch()
  const dir = path.join(home, '.snow')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'config.json'), defaultProfile)
  const originalConfig = fs.readFileSync(path.join(dir, 'config.json'))

  const entries = snow.apply(context(home))
  const fallback = path.join(dir, 'profiles', 'default.json')
  // Snow's next start copies the user's config, not magpie's, into the profile
  assert.equal(fs.readFileSync(fallback, 'utf8'), defaultProfile)
  assert.equal(entries.some(entry => entry.file === fallback), true)

  disconnect(entries)
  assert.equal(fs.existsSync(fallback), false)
  assert.equal(fs.existsSync(path.join(dir, 'profiles', 'magpie.json')), false)
  assert.equal(fs.existsSync(path.join(dir, 'active-profile.json')), false)
  assert.deepEqual(fs.readFileSync(path.join(dir, 'config.json')), originalConfig)
})

test('snow refuses a malformed file before writing anything', () => {
  {
    const home = scratch()
    const dir = layout(home)
    const ours = path.join(dir, 'profiles', 'magpie.json')
    fs.writeFileSync(ours, '{"snowcfg": ')
    const broken = fs.readFileSync(ours)
    assert.throws(() => snow.apply(context(home)), { code: 'ADAPTER_CONFIG_MALFORMED' })
    assert.deepEqual(fs.readFileSync(ours), broken)
    assert.equal(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'), defaultProfile)
    assert.equal(fs.readFileSync(path.join(dir, 'active-profile.json'), 'utf8'), activeDefault)
  }
  {
    const home = scratch()
    const dir = layout(home)
    fs.writeFileSync(path.join(dir, 'active-profile.json'), 'not json')
    const broken = fs.readFileSync(path.join(dir, 'active-profile.json'))
    assert.throws(() => snow.apply(context(home)), { code: 'ADAPTER_CONFIG_MALFORMED' })
    assert.deepEqual(fs.readFileSync(path.join(dir, 'active-profile.json')), broken)
    assert.equal(fs.existsSync(path.join(dir, 'profiles', 'magpie.json')), false)
  }
  {
    const home = scratch()
    const dir = layout(home)
    fs.writeFileSync(path.join(dir, 'active-profile.json'), '{"activeProfile": "work"}')
    fs.writeFileSync(path.join(dir, 'profiles', 'work.json'), '{oops}')
    const broken = fs.readFileSync(path.join(dir, 'profiles', 'work.json'))
    assert.throws(() => snow.apply(context(home)), { code: 'ADAPTER_CONFIG_MALFORMED' })
    assert.deepEqual(fs.readFileSync(path.join(dir, 'profiles', 'work.json')), broken)
    assert.equal(fs.existsSync(path.join(dir, 'profiles', 'magpie.json')), false)
  }
})

test("snow keeps a vision model only with an endpoint and key of its own", () => {
  for (const [name, extra, kept] of [
    ['on the profile endpoint', '"supportsVision": false, "visionModel": "glm-4.5v", "visionBaseUrl": "", "visionApiKey": "", "visionRequestMethod": "chat"', false],
    ['own endpoint, the profile key', '"supportsVision": false, "visionModel": "glm-4.5v", "visionBaseUrl": "https://vision.example.com/v1", "visionApiKey": ""', false],
    ['own endpoint and key', '"supportsVision": false, "visionModel": "glm-4.5v", "visionBaseUrl": "https://vision.example.com/v1", "visionApiKey": "vkey"', true],
  ]) {
    const home = scratch()
    const dir = layout(home)
    const profile = defaultProfile.replace('"supportsVision": true', extra)
    fs.writeFileSync(path.join(dir, 'profiles', 'default.json'), profile)
    fs.writeFileSync(path.join(dir, 'config.json'), profile)
    const entries = snow.apply(context(home))
    const snowcfg = JSON.parse(fs.readFileSync(path.join(dir, 'profiles', 'magpie.json'), 'utf8')).snowcfg
    if (!kept) {
      assert.equal('visionModel' in snowcfg, false, name)
      assert.equal('visionApiKey' in snowcfg, false, name)
    } else {
      assert.equal(snowcfg.visionModel, 'glm-4.5v', name)
      assert.equal(snowcfg.visionApiKey, 'vkey', name)
      // the protocol and URL mode it was asked with in the user's profile
      assert.equal(snowcfg.visionRequestMethod, 'chat', name)
      assert.equal(snowcfg.visionBaseUrlMode, 'auto', name)
    }
    assert.equal(fs.readFileSync(path.join(dir, 'profiles', 'default.json'), 'utf8'), profile)
    disconnect(entries)
  }
})

test('snow follows SNOW_CONFIG_DIR and keeps its files there', () => {
  const home = scratch()
  const elsewhere = path.join(home, 'elsewhere')
  fs.mkdirSync(path.join(elsewhere, 'profiles'), { recursive: true })
  fs.writeFileSync(path.join(elsewhere, 'profiles', 'default.json'), defaultProfile)
  fs.writeFileSync(path.join(elsewhere, 'active-profile.json'), activeDefault)
  fs.writeFileSync(path.join(elsewhere, 'config.json'), defaultProfile)

  const ctx = context(home, { env: { PATH: '', SNOW_CONFIG_DIR: elsewhere } })
  assert.equal(snowDir(ctx), elsewhere)
  assert.equal(snow.path(ctx), path.join(elsewhere, 'profiles', 'magpie.json'))
  const entries = snow.apply(ctx)
  assert.equal(fs.existsSync(path.join(elsewhere, 'profiles', 'magpie.json')), true)
  assert.equal(fs.existsSync(path.join(home, '.snow', 'profiles', 'magpie.json')), false)
  disconnect(entries)
  // a relative value is not where Snow looks
  assert.equal(snowDir(context(home, { env: { SNOW_CONFIG_DIR: 'relative' } })), path.join(home, '.snow'))
})

test('snow detection reads the profile, a folder Snow made, or the command', () => {
  const home = scratch()
  const bin = path.join(home, 'bin')
  fs.mkdirSync(bin, { recursive: true })
  assert.equal(snow.detect(context(home)), false)

  fs.mkdirSync(path.join(home, '.snow', 'skills'), { recursive: true })
  assert.equal(snow.detect(context(home)), false)
  fs.mkdirSync(path.join(home, '.snow', 'profiles'))
  assert.equal(snow.detect(context(home)), true)

  const other = scratch()
  fs.writeFileSync(path.join(bin, 'snow'), '#!/bin/sh\n')
  assert.equal(snow.detect(context(other, { env: { PATH: bin } })), true)
  assert.equal(snow.detect(context(other, { platform: 'win32', env: { PATH: bin, PATHEXT: '.CMD' } })), false)
  fs.writeFileSync(path.join(bin, 'snow.cmd'), '@node snow.mjs\n')
  assert.equal(snow.detect(context(other, { platform: 'win32', env: { PATH: bin, PATHEXT: '.CMD' } })), true)

  // a file where Snow keeps its folder is another tool's, as in Go
  const clashing = scratch()
  fs.writeFileSync(path.join(clashing, '.snow'), 'not a folder\n')
  assert.equal(snow.detect(context(clashing, { env: { PATH: bin } })), false)
})

test('snow keeps a byte order mark of the files it rewrites', () => {
  const home = scratch()
  const dir = layout(home)
  const ours = path.join(dir, 'profiles', 'magpie.json')
  const config = path.join(dir, 'config.json')
  fs.writeFileSync(ours, `\ufeff${JSON.stringify({ snowcfg: { apiKey: testKey, advancedModel: 'old/model' } })}`)
  fs.writeFileSync(config, `\ufeff${defaultProfile}`)
  fs.writeFileSync(path.join(dir, 'active-profile.json'), '{"activeProfile": "work"}')
  const originalOurs = fs.readFileSync(ours)
  const originalConfig = fs.readFileSync(config)

  const entries = snow.apply(context(home))
  for (const file of [ours, config]) {
    const bytes = fs.readFileSync(file)
    assert.equal(bytes[0], 0xef)
    assert.equal(bytes[1], 0xbb)
    assert.equal(bytes[2], 0xbf)
  }
  disconnect(entries)
  assert.deepEqual(fs.readFileSync(ours), originalOurs)
  assert.deepEqual(fs.readFileSync(config), originalConfig)
})

test('snow refuses a connect without a gateway or a model, and writes nothing', () => {
  const home = scratch()
  const dir = layout(home)
  assert.throws(() => snow.apply(context(home, { model: '' })), { code: 'ADAPTER_MODEL_INVALID' })
  assert.throws(() => snow.apply(context(home, { gateway: { baseUrl: 'http://127.0.0.1:18900', key: '' } })),
    { code: 'ADAPTER_GATEWAY_UNAVAILABLE' })
  assert.throws(() => snow.apply(context(home, { gateway: { baseUrl: '', key: testKey } })),
    { code: 'ADAPTER_GATEWAY_UNAVAILABLE' })
  assert.equal(fs.existsSync(path.join(dir, 'profiles', 'magpie.json')), false)
  assert.equal(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'), defaultProfile)
  assert.deepEqual(snowFiles(context(home)).ours, path.join(dir, 'profiles', 'magpie.json'))
})

test('snow refuses a profile name that would read outside profiles/', () => {
  const home = scratch()
  const dir = layout(home)
  fs.writeFileSync(path.join(dir, 'active-profile.json'), '{"activeProfile": "../outside"}')
  assert.throws(() => snow.apply(context(home)), { code: 'ADAPTER_PATH_UNSAFE' })
  assert.equal(fs.existsSync(path.join(dir, 'profiles', 'magpie.json')), false)
  assert.equal(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'), defaultProfile)
})
