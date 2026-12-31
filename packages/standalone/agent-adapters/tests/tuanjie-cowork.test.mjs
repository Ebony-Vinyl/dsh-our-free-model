import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import tuanjieCowork, { coworkPath } from '../adapters/tuanjie-cowork.mjs'
import { restoreFile } from '../helpers.mjs'

const testKey = ['test', 'gateway', 'key'].join('-')
const roots = []
const scratch = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-cowork-'))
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
const write = (file, text) => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
}
const entry = (value, list, id) => (value[list] ?? []).find(item => item.id === id)

const coworkUser = `{
  "migratedToSingleProvider": true,
  "migratedToMultiProvider": true,
  "customModelProviders": [
    {
      "id": "custom-provider",
      "name": "My Relay",
      "baseUrl": "https://relay.example/v1",
      "apiKey": "sk-own",
      "authType": "openai",
      "flashModelId": "glm-4.5"
    }
  ],
  "customModels": [
    {
      "id": "glm-4.5",
      "model": "glm-4.5",
      "providerId": "custom-provider",
      "displayName": "glm-4.5",
      "roles": ["model", "flashModel"],
      "wireApi": "chat",
      "supportsMultimodal": false
    }
  ],
  "language": "zh-CN"
}
`

test('connect adds magpie\'s provider and model on chat completions; disconnect restores the bytes', () => {
  const home = scratch()
  const file = coworkPath(context(home))
  assert.equal(file, path.join(home, '.codely', 'settings.json'))
  write(file, coworkUser)
  const ctx = context(home)
  assert.equal(tuanjieCowork.detect(ctx), true)

  const entries = tuanjieCowork.apply(ctx)
  assert.equal(entries.length, 1)
  assert.deepEqual(entries[0].before, {
    path: file, existed: true, bytes: Buffer.from(coworkUser).toString('base64'),
  })

  const value = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.deepEqual(entry(value, 'customModelProviders', 'custom-provider'), JSON.parse(coworkUser).customModelProviders[0])
  assert.deepEqual(entry(value, 'customModels', 'glm-4.5'), JSON.parse(coworkUser).customModels[0])
  assert.equal(value.language, 'zh-CN')
  assert.equal(value.migratedToMultiProvider, true)
  assert.deepEqual(entry(value, 'customModelProviders', 'magpie'), {
    id: 'magpie',
    baseUrl: 'http://127.0.0.1:18900/v1',
    apiKey: testKey,
    authType: 'openai',
    name: 'magpie',
  })
  assert.deepEqual(entry(value, 'customModels', 'magpie'), {
    id: 'magpie',
    providerId: 'magpie',
    model: 'deepseek/pro',
    displayName: 'deepseek/pro',
    wireApi: 'chat',
    supportsMultimodal: false,
    roles: ['model'],
  })

  disconnect(entries)
  assert.equal(fs.readFileSync(file, 'utf8'), coworkUser)
})

test('a name and roles given magpie\'s entries in Cowork stay, one model still', () => {
  const home = scratch()
  const file = coworkPath(context(home))
  write(file, coworkUser)
  tuanjieCowork.apply(context(home))

  const value = JSON.parse(fs.readFileSync(file, 'utf8'))
  entry(value, 'customModelProviders', 'magpie').name = 'Mine'
  entry(value, 'customModels', 'magpie').roles = ['model', 'multimodalModel']
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`)

  tuanjieCowork.apply(context(home, { model: 'deepseek/flash' }))
  const next = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(entry(next, 'customModelProviders', 'magpie').name, 'Mine')
  assert.equal(entry(next, 'customModels', 'magpie').model, 'deepseek/flash')
  assert.deepEqual(entry(next, 'customModels', 'magpie').roles, ['model', 'multimodalModel'])
  assert.equal(next.customModels.length, 2)
})

test('a settings.json magpie made is deleted again on disconnect', () => {
  const home = scratch()
  const file = coworkPath(context(home))
  const entries = tuanjieCowork.apply(context(home))
  assert.equal(entries[0].before.existed, false)
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).customModels[0].providerId, 'magpie')
  disconnect(entries)
  assert.equal(fs.existsSync(file), false)
  assert.equal(fs.existsSync(path.join(home, '.codely')), true)
})

test('an empty settings.json is wired as an empty one, and its bytes are restored', () => {
  const home = scratch()
  const file = coworkPath(context(home))
  write(file, '')
  const entries = tuanjieCowork.apply(context(home))
  assert.equal(entries[0].before.existed, true)
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).customModelProviders[0].id, 'magpie')
  disconnect(entries)
  assert.equal(fs.readFileSync(file, 'utf8'), '')
})

test('an id magpie the user made is theirs: connect is refused and nothing is written', () => {
  const cases = [
    `{"customModelProviders":[{"id":"magpie","name":"m","baseUrl":"https://relay.example/v1","apiKey":"sk-own","authType":"openai"}],"customModels":[]}`,
    `{"customModelProviders":[{"id":"custom-provider","name":"m","baseUrl":"https://relay.example/v1","apiKey":"sk-own","authType":"openai"}],"customModels":[{"id":"magpie","model":"x","providerId":"custom-provider","roles":["model"],"wireApi":"chat"}]}`,
  ]
  for (const file of cases) {
    const home = scratch()
    const target = coworkPath(context(home))
    write(target, file)
    assert.throws(() => tuanjieCowork.apply(context(home)), { code: 'ADAPTER_CONFIG_CONFLICT' })
    assert.equal(fs.readFileSync(target, 'utf8'), file)
  }
})

test('malformed and non-object settings are refused untouched', () => {
  const home = scratch()
  const file = coworkPath(context(home))
  write(file, '{"customModels": [\n')
  assert.throws(() => tuanjieCowork.apply(context(home)), { code: 'ADAPTER_CONFIG_MALFORMED' })
  assert.equal(fs.readFileSync(file, 'utf8'), '{"customModels": [\n')

  write(file, '[]\n')
  // the shared JSON reader only takes an object at the top level
  assert.throws(() => tuanjieCowork.apply(context(home)), { code: 'ADAPTER_CONFIG_MALFORMED' })
  assert.equal(fs.readFileSync(file, 'utf8'), '[]\n')

  write(file, '{"customModelProviders": {}}\n')
  assert.throws(() => tuanjieCowork.apply(context(home)), { code: 'ADAPTER_CONFIG_SCHEMA' })
  assert.equal(fs.readFileSync(file, 'utf8'), '{"customModelProviders": {}}\n')
})

test('~/.codely is the detection, or the app on a Mac', () => {
  const home = scratch()
  assert.equal(tuanjieCowork.detect(context(home)), false)
  fs.mkdirSync(path.join(home, '.codely'), { recursive: true })
  assert.equal(tuanjieCowork.detect(context(home)), true)

  const mac = scratch()
  const bundle = path.join(mac, 'Applications', 'Tuanjie Cowork.app')
  fs.mkdirSync(path.join(bundle, 'Contents'), { recursive: true })
  assert.equal(tuanjieCowork.detect(context(mac, { platform: 'darwin' })), true)
  assert.equal(tuanjieCowork.detect(context(scratch(), { platform: 'darwin' })), false)
})
