import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import obsidian, {
  copilotData, copilotModelID, obsidianPath, obsidianVaults,
} from '../adapters/obsidian.mjs'
import { restoreFile } from '../helpers.mjs'

const testKey = ['test', 'gateway', 'key'].join('-')
const roots = []
const scratch = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-obsidian-'))
  roots.push(dir)
  return dir
}
after(() => { for (const dir of roots) fs.rmSync(dir, { recursive: true, force: true }) })

const context = (home, extra = {}) => ({
  home,
  env: { PATH: '' },
  platform: 'linux',
  gateway: { baseUrl: 'http://127.0.0.1:18900', key: testKey },
  model: 'relay/glm-4.6',
  ...extra,
})

const disconnect = entries => { for (const entry of [...entries].reverse()) restoreFile(entry.before) }
const write = (file, text) => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
}

function plugin(vault, version = '4.0.19') {
  write(path.join(vault, '.obsidian', 'plugins', 'copilot', 'manifest.json'), JSON.stringify({ id: 'copilot', version }))
}

function configFile(home) {
  return path.join(home, '.config', 'obsidian', 'obsidian.json')
}

function vaults(home, entries) {
  write(configFile(home), JSON.stringify({ vaults: Object.fromEntries(entries.map((vault, index) => [String.fromCharCode(97 + index), { path: vault }])) }))
}

test('connect wires Copilot in every vault that has it, and disconnect restores every file', () => {
  const home = scratch()
  const a = path.join(home, 'vaults', 'a')
  const b = path.join(home, 'vaults', 'b')
  plugin(a)
  plugin(b)
  vaults(home, [a, b])
  const userA = `${JSON.stringify({
    settingsVersion: 4,
    providers: { mine: { providerId: 'mine', providerType: 'openai-compatible', displayName: 'Mine', baseUrl: 'https://relay.example/v1' } },
    configuredModels: [{ configuredModelId: 'mine-1', providerId: 'mine', info: { id: 'x' }, configuredAt: 1 }],
    backends: { chat: { enabledModels: ['mine-1'] }, embeddings: { enabledModels: ['mine-1'] } },
    defaultModelKey: 'mine-1',
  }, null, 2)}\n`
  write(copilotData(a), userA)

  const ctx = context(home)
  assert.equal(obsidian.detect(ctx), true)
  assert.equal(obsidianPath(ctx), configFile(home))
  const entries = obsidian.apply(ctx)
  assert.deepEqual(entries.map(entry => entry.file), [copilotData(a), copilotData(b)])
  assert.deepEqual(entries[0].before, { path: copilotData(a), existed: true, bytes: Buffer.from(userA).toString('base64') })
  assert.equal(entries[1].before.existed, false)

  const id = copilotModelID('relay/glm-4.6')
  assert.equal(id, '1f51e798-84ac-5e96-a808-d47e4959b79d')
  const value = JSON.parse(fs.readFileSync(copilotData(a), 'utf8'))
  assert.deepEqual(value.providers.mine, { providerId: 'mine', providerType: 'openai-compatible', displayName: 'Mine', baseUrl: 'https://relay.example/v1' })
  assert.deepEqual(value.providers.magpie, {
    providerId: 'magpie',
    providerType: 'openai-compatible',
    displayName: 'magpie',
    baseUrl: 'http://127.0.0.1:18900/agent/obsidian/v1',
    enableCors: false,
    apiKeyKeychainId: null,
    requiresApiKey: false,
    origin: { kind: 'byok' },
    addedAt: value.providers.magpie.addedAt,
  })
  assert.equal(typeof value.providers.magpie.addedAt, 'number')
  assert.deepEqual(value.configuredModels[0], { configuredModelId: 'mine-1', providerId: 'mine', info: { id: 'x' }, configuredAt: 1 })
  assert.deepEqual(value.configuredModels[1], {
    configuredModelId: id,
    providerId: 'magpie',
    info: { id: 'relay/glm-4.6', displayName: 'relay/glm-4.6', modalities: { input: ['text'], output: ['text'] } },
    configuredAt: value.configuredModels[1].configuredAt,
  })
  assert.deepEqual(value.backends.chat.enabledModels, ['mine-1', id])
  assert.deepEqual(value.backends.embeddings.enabledModels, ['mine-1'])
  // magpie's provider is new to this vault, so its model becomes the default
  assert.equal(value.defaultModelKey, id)

  const fresh = JSON.parse(fs.readFileSync(copilotData(b), 'utf8'))
  assert.deepEqual(fresh.backends, { chat: { enabledModels: [id] } })
  assert.equal(fresh.defaultModelKey, id)

  disconnect(entries)
  assert.equal(fs.readFileSync(copilotData(a), 'utf8'), userA)
  assert.equal(fs.existsSync(copilotData(b)), false)
})

test('the first connect in a vault makes magpie\'s model its default; a reconnect keeps the name it was given', () => {
  const home = scratch()
  const vault = path.join(home, 'vaults', 'a')
  plugin(vault)
  vaults(home, [vault])
  write(copilotData(vault), `${JSON.stringify({ settingsVersion: 4, defaultModelKey: 'mine-1' }, null, 2)}\n`)

  obsidian.apply(context(home))
  const id = copilotModelID('relay/glm-4.6')
  let value = JSON.parse(fs.readFileSync(copilotData(vault), 'utf8'))
  assert.equal(value.defaultModelKey, id)

  value.providers.magpie.displayName = 'My magpie'
  value.providers.magpie.addedAt = 1700000000000
  fs.writeFileSync(copilotData(vault), `${JSON.stringify(value, null, 2)}\n`)

  obsidian.apply(context(home, { model: 'other/model' }))
  value = JSON.parse(fs.readFileSync(copilotData(vault), 'utf8'))
  assert.equal(value.providers.magpie.displayName, 'My magpie')
  assert.equal(value.providers.magpie.addedAt, 1700000000000)
  // this runtime has one model to give, so the magpie model of the first
  // connect leaves with its place and the new one is on
  const next = copilotModelID('other/model')
  assert.deepEqual(value.configuredModels.map(model => model.configuredModelId), [next])
  assert.deepEqual(value.backends.chat.enabledModels, [next])
  // the default was magpie's and that model is gone: it moves to the one now
  assert.equal(value.defaultModelKey, next)
})

test('a provider of the user\'s own named magpie is theirs: the connect is refused and no vault is written', () => {
  const home = scratch()
  const a = path.join(home, 'vaults', 'a')
  const b = path.join(home, 'vaults', 'b')
  plugin(a)
  plugin(b)
  vaults(home, [a, b])
  const theirs = `${JSON.stringify({
    settingsVersion: 4,
    providers: { magpie: { providerId: 'magpie', providerType: 'openai-compatible', baseUrl: 'https://elsewhere/v1' } },
  }, null, 2)}\n`
  write(copilotData(a), theirs)
  assert.throws(() => obsidian.apply(context(home)), { code: 'ADAPTER_CONFIG_CONFLICT' })
  assert.equal(fs.readFileSync(copilotData(a), 'utf8'), theirs)
  assert.equal(fs.existsSync(copilotData(b)), false)
})

test('Copilot 3 is refused, as Go refuses it, and a data.json Copilot would not read is left alone', () => {
  const home = scratch()
  const vault = path.join(home, 'vaults', 'a')
  plugin(vault, '3.9.0')
  vaults(home, [vault])
  write(copilotData(vault), '{"activeModels": []}\n')
  assert.throws(() => obsidian.apply(context(home)), { code: 'ADAPTER_UNSUPPORTED' })
  assert.equal(fs.readFileSync(copilotData(vault), 'utf8'), '{"activeModels": []}\n')

  plugin(vault)
  const broken = '{"providers": {\n'
  write(copilotData(vault), broken)
  assert.throws(() => obsidian.apply(context(home)), { code: 'ADAPTER_CONFIG_SCHEMA' })
  assert.equal(fs.readFileSync(copilotData(vault), 'utf8'), broken)

  write(copilotData(vault), '{"providers": []}\n')
  assert.throws(() => obsidian.apply(context(home)), { code: 'ADAPTER_CONFIG_SCHEMA' })
  assert.equal(fs.readFileSync(copilotData(vault), 'utf8'), '{"providers": []}\n')

  write(copilotData(vault), '{"configuredModels": {}}\n')
  assert.throws(() => obsidian.apply(context(home)), { code: 'ADAPTER_CONFIG_SCHEMA' })
})

test('no vault with Copilot is refused with nothing written', () => {
  const home = scratch()
  const vault = path.join(home, 'vaults', 'a')
  fs.mkdirSync(vault, { recursive: true })
  vaults(home, [vault])
  assert.throws(() => obsidian.apply(context(home)), { code: 'ADAPTER_CONFIG_MISSING' })
  assert.equal(fs.existsSync(copilotData(vault)), false)
})

test('its folders are the ones Obsidian uses on each system, and the vaults its file lists', () => {
  const home = scratch()
  assert.equal(obsidianPath(context(home)), path.join(home, '.config', 'obsidian', 'obsidian.json'))
  const roaming = path.join(home, 'AppData', 'Roaming')
  assert.equal(obsidianPath(context(home, { platform: 'win32' })), path.join(roaming, 'obsidian', 'obsidian.json'))
  assert.equal(obsidianPath(context(home, { platform: 'darwin' })),
    path.join(home, 'Library', 'Application Support', 'obsidian', 'obsidian.json'))
  const xdg = path.join(home, 'xdg')
  assert.equal(obsidianPath(context(home, { env: { XDG_CONFIG_HOME: xdg } })), path.join(xdg, 'obsidian', 'obsidian.json'))

  const vault = path.join(home, 'vaults', 'a')
  fs.mkdirSync(vault, { recursive: true })
  vaults(home, [vault, vault, path.join(home, 'gone')])
  assert.deepEqual(obsidianVaults(context(home)), [vault])
})

test('a vault without Copilot is not a detection, and is not wired', () => {
  const home = scratch()
  const vault = path.join(home, 'vaults', 'a')
  fs.mkdirSync(path.join(vault, '.obsidian'), { recursive: true })
  vaults(home, [vault])
  assert.equal(obsidian.detect(context(home)), false)

  plugin(vault)
  assert.equal(obsidian.detect(context(home)), true)
})
