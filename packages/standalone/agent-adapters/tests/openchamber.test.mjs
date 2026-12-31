import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import openchamber from '../adapters/openchamber.mjs'
import { restoreFile } from '../helpers.mjs'
const testKey = ['test', 'gateway', 'key'].join('-')

const roots = []
const scratch = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-openchamber-'))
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

function setup(home) {
  const dataDir = path.join(home, '.config', 'openchamber')
  const xdg = path.join(home, 'xdg')
  fs.mkdirSync(dataDir, { recursive: true })
  const prefsFile = path.join(dataDir, 'preferences.json')
  const settingsFile = path.join(dataDir, 'settings.json')
  const ocFile = path.join(xdg, 'opencode', 'opencode.json')
  fs.mkdirSync(path.dirname(ocFile), { recursive: true })
  const prefs = Buffer.from(`${JSON.stringify({
    version: 1,
    fields: {
      defaultModel: { value: 'anthropic/claude-sonnet-5', updatedAt: 1 },
      defaultVariant: { value: 'high', updatedAt: 1 },
      theme: { value: 'dark', updatedAt: 1 },
    },
  }, null, 2)}\n`)
  const settings = Buffer.from(`${JSON.stringify({
    defaultModel: 'anthropic/claude-sonnet-5',
    defaultVariant: 'high',
    theme: 'dark',
    projects: [{ label: 'proj', path: '/work', defaultModel: 'anthropic/claude-sonnet-5' }],
  }, null, 2)}\n`)
  const oc = Buffer.from(`${JSON.stringify({
    theme: 'dark',
    model: 'anthropic/claude-sonnet-5',
    provider: { lmstudio: { name: 'LM Studio' } },
  }, null, 2)}\n`)
  fs.writeFileSync(prefsFile, prefs)
  fs.writeFileSync(settingsFile, settings)
  fs.writeFileSync(ocFile, oc)
  return { dataDir, prefsFile, settingsFile, ocFile, prefs, settings, oc, xdg }
}

test('openchamber writes the profile and its settings copy, keeps the OpenCode config in step', () => {
  const home = scratch()
  const { prefsFile, settingsFile, ocFile, prefs, settings, oc, xdg } = setup(home)
  const ctx = context(home, { XDG_CONFIG_HOME: xdg })
  assert.equal(openchamber.path(ctx), prefsFile)
  assert.equal(openchamber.detect(ctx), true)

  const entries = openchamber.apply(ctx)
  const prefsNow = JSON.parse(fs.readFileSync(prefsFile, 'utf8'))
  assert.equal(prefsNow.version, 1)
  assert.equal(prefsNow.fields.defaultModel.value, 'magpie/relay/glm-4.6')
  assert.equal(typeof prefsNow.fields.defaultModel.updatedAt, 'number')
  assert.ok(prefsNow.fields.defaultModel.updatedAt > 1)
  assert.equal(prefsNow.fields.defaultVariant, undefined)
  assert.equal(prefsNow.fields.theme.value, 'dark')

  const settingsNow = JSON.parse(fs.readFileSync(settingsFile, 'utf8'))
  assert.equal(settingsNow.defaultModel, 'magpie/relay/glm-4.6')
  assert.equal(settingsNow.defaultVariant, undefined)
  assert.equal(settingsNow.theme, 'dark')
  assert.deepEqual(settingsNow.projects, [{ label: 'proj', path: '/work', defaultModel: 'anthropic/claude-sonnet-5' }])

  const ocNow = JSON.parse(fs.readFileSync(ocFile, 'utf8'))
  assert.equal(ocNow.model, 'anthropic/claude-sonnet-5')
  assert.deepEqual(ocNow.provider.lmstudio, { name: 'LM Studio' })
  assert.equal(ocNow.provider.magpie.options.baseURL, 'http://127.0.0.1:18900/v1')
  assert.equal(ocNow.provider.magpie.options.apiKey, testKey)
  assert.equal(ocNow.provider.magpie.models['relay/glm-4.6'].name, 'relay/glm-4.6')

  disconnect(entries)
  assert.deepEqual(fs.readFileSync(prefsFile), prefs)
  assert.deepEqual(fs.readFileSync(settingsFile), settings)
  assert.deepEqual(fs.readFileSync(ocFile), oc)
})

test('openchamber with no preferences writes settings.json alone and removes it on restore', () => {
  const home = scratch()
  const xdg = path.join(home, 'xdg')
  const ocFile = path.join(xdg, 'opencode', 'opencode.json')
  fs.mkdirSync(path.dirname(ocFile), { recursive: true })
  const oc = Buffer.from('{"theme":"dark"}\n')
  fs.writeFileSync(ocFile, oc)
  const settingsFile = path.join(home, '.config', 'openchamber', 'settings.json')
  const ctx = context(home, { XDG_CONFIG_HOME: xdg })
  assert.equal(openchamber.detect(ctx), false)

  const entries = openchamber.apply(ctx)
  const settings = JSON.parse(fs.readFileSync(settingsFile, 'utf8'))
  assert.equal(settings.defaultModel, 'magpie/relay/glm-4.6')
  assert.equal(JSON.parse(fs.readFileSync(ocFile, 'utf8')).provider.magpie.options.baseURL,
    'http://127.0.0.1:18900/v1')
  disconnect(entries)
  assert.equal(fs.existsSync(settingsFile), false)
  assert.deepEqual(fs.readFileSync(ocFile), oc)
})

test('openchamber refuses a preferences file it cannot read, before any write', () => {
  const home = scratch()
  const { prefsFile, settingsFile, ocFile, prefs, settings, oc, xdg } = setup(home)
  fs.writeFileSync(prefsFile, '{"version":2,"fields":{}}\n')
  const broken = Buffer.from(fs.readFileSync(prefsFile))
  assert.throws(() => openchamber.apply(context(home, { XDG_CONFIG_HOME: xdg })), { code: 'ADAPTER_CONFIG_MALFORMED' })
  assert.deepEqual(fs.readFileSync(prefsFile), broken)
  assert.deepEqual(fs.readFileSync(settingsFile), settings)
  assert.deepEqual(fs.readFileSync(ocFile), oc)
  assert.notDeepEqual(fs.readFileSync(prefsFile), prefs)
})

test('openchamber refuses malformed JSON and leaves every file alone', () => {
  const home = scratch()
  const { prefsFile, settingsFile, ocFile, prefs, settings, xdg } = setup(home)
  const broken = Buffer.from('{"provider": ')
  fs.writeFileSync(ocFile, broken)
  assert.throws(() => openchamber.apply(context(home, { XDG_CONFIG_HOME: xdg })), { code: 'ADAPTER_CONFIG_MALFORMED' })
  assert.deepEqual(fs.readFileSync(prefsFile), prefs)
  assert.deepEqual(fs.readFileSync(settingsFile), settings)
  assert.deepEqual(fs.readFileSync(ocFile), broken)
})
