import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import newMax, { newMaxPath } from '../adapters/newmax.mjs'
import { restoreFile } from '../helpers.mjs'

const testKey = ['test', 'gateway', 'key'].join('-')
const roots = []
const scratch = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-newmax-'))
  roots.push(dir)
  return dir
}
after(() => { for (const dir of roots) fs.rmSync(dir, { recursive: true, force: true }) })

const context = (home, extra = {}) => ({
  home,
  env: { PATH: '' },
  platform: 'linux',
  gateway: { baseUrl: 'http://127.0.0.1:18900/', key: testKey },
  model: 'deepseek/pro',
  ...extra,
})

const disconnect = entries => { for (const entry of [...entries].reverse()) restoreFile(entry.before) }

function makeDatabase(file, row) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const db = new DatabaseSync(file)
  db.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
  if (row !== null) db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('app', row)
  db.close()
}

function readApp(file) {
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    const found = db.prepare("SELECT value FROM settings WHERE key = 'app'").get()
    return found ? found.value : null
  } finally { db.close() }
}

const row = JSON.stringify({
  providerId: 'default',
  model: 'default',
  providers: [{ id: 'default', name: 'Default', baseUrl: 'https://api.example', apiKey: 'sk-own' }],
  providerOrder: ['default'],
  theme: 'dark',
})

test('connect adds magpie\'s Anthropic provider and its place in providerOrder; disconnect restores the bytes', () => {
  const home = scratch()
  const file = newMaxPath(context(home))
  assert.equal(file, path.join(home, '.newmax', 'newmax.db'))
  makeDatabase(file, row)
  const original = fs.readFileSync(file)

  const entries = newMax.apply(context(home))
  assert.equal(entries.length, 1)
  assert.equal(entries[0].file, file)
  assert.deepEqual(entries[0].before, { path: file, existed: true, bytes: original.toString('base64') })

  const value = JSON.parse(readApp(file))
  assert.equal(value.theme, 'dark')
  assert.deepEqual(value.providers[0], { id: 'default', name: 'Default', baseUrl: 'https://api.example', apiKey: 'sk-own' })
  assert.deepEqual(value.providerOrder, ['default', 'magpie-gateway'])
  assert.deepEqual(value.providers[1], {
    id: 'magpie-gateway',
    name: 'magpie',
    baseUrl: 'http://127.0.0.1:18900',
    apiKey: testKey,
    apiKeys: [testKey],
    apiKeyRotationEnabled: false,
    apiKeyField: 'ANTHROPIC_AUTH_TOKEN',
    apiFormat: 'anthropic',
    models: ['deepseek/pro'],
    enabledModels: ['deepseek/pro'],
    enabled: true,
    canDelete: true,
  })

  disconnect(entries)
  assert.deepEqual(fs.readFileSync(file), original)
})

test('a name, an on/off switch and NewMax\'s own fields on its entry stay', () => {
  const home = scratch()
  const file = newMaxPath(context(home))
  const first = JSON.parse(row)
  first.providers.push({
    id: 'magpie-gateway', name: 'Mine', baseUrl: 'http://127.0.0.1:1', apiKey: 'old',
    models: ['old/model'], enabledModels: ['old/model'], enabled: false, canDelete: false,
    capabilities: { tools: true },
  })
  first.providerOrder = ['default', 'magpie-gateway']
  makeDatabase(file, JSON.stringify(first))
  newMax.apply(context(home))

  const value = JSON.parse(readApp(file))
  const ours = value.providers.find(item => item.id === 'magpie-gateway')
  assert.equal(ours.name, 'Mine')
  assert.equal(ours.enabled, false)
  assert.equal(ours.canDelete, false)
  assert.deepEqual(ours.capabilities, { tools: true })
  assert.equal(ours.baseUrl, 'http://127.0.0.1:18900')
  assert.deepEqual(ours.models, ['deepseek/pro'])
  assert.deepEqual(value.providerOrder, ['default', 'magpie-gateway'])
})

test('a row magpie makes gets NewMax\'s default order, and its models', () => {
  const home = scratch()
  const file = newMaxPath(context(home))
  makeDatabase(file, null)
  newMax.apply(context(home))
  const value = JSON.parse(readApp(file))
  assert.deepEqual(value.providerOrder, ['default', 'magpie-gateway'])
  assert.deepEqual(value.providers.map(item => item.id), ['magpie-gateway'])
})

test('a database that is not there yet is refused, and none is made', () => {
  const home = scratch()
  const file = newMaxPath(context(home))
  assert.throws(() => newMax.apply(context(home)), { code: 'ADAPTER_CONFIG_MISSING' })
  assert.equal(fs.existsSync(file), false)
})

test('a row or a providers that NewMax would not read is refused, the database untouched', () => {
  const home = scratch()
  const file = newMaxPath(context(home))

  makeDatabase(file, 'not json')
  const broken = fs.readFileSync(file)
  assert.throws(() => newMax.apply(context(home)), { code: 'ADAPTER_CONFIG_SCHEMA' })
  assert.deepEqual(fs.readFileSync(file), broken)

  fs.rmSync(file)
  makeDatabase(file, JSON.stringify({ providers: { magpie: {} } }))
  assert.throws(() => newMax.apply(context(home)), { code: 'ADAPTER_CONFIG_SCHEMA' })
  assert.equal(readApp(file), JSON.stringify({ providers: { magpie: {} } }))

  fs.rmSync(file)
  makeDatabase(file, JSON.stringify({ providerOrder: 'default' }))
  assert.throws(() => newMax.apply(context(home)), { code: 'ADAPTER_CONFIG_SCHEMA' })
  assert.equal(readApp(file), JSON.stringify({ providerOrder: 'default' }))
})

test('$NEWMAX_USER_DATA_DIR moves the database; its folder or its app is the detection', () => {
  const home = scratch()
  const moved = path.join(home, 'elsewhere')
  assert.equal(newMaxPath(context(home, { env: { NEWMAX_USER_DATA_DIR: moved } })), path.join(moved, 'newmax.db'))
  assert.equal(newMaxPath(context(home, { env: { NEWMAX_USER_DATA_DIR: 'relative' } })), path.join(home, '.newmax', 'newmax.db'))

  assert.equal(newMax.detect(context(home)), false)
  fs.mkdirSync(path.join(home, '.newmax'), { recursive: true })
  assert.equal(newMax.detect(context(home)), true)

  const mac = scratch()
  fs.mkdirSync(path.join(mac, 'Applications', 'NewMax.app', 'Contents'), { recursive: true })
  assert.equal(newMax.detect(context(mac, { platform: 'darwin' })), true)
})
