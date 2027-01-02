import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createAdapterRuntime } from '../packages/standalone/agent-adapters/runtime.mjs'
import { ADAPTERS } from '../packages/standalone/agent-adapters/registry.mjs'
import { ADAPTERS as BUNDLED } from '../packages/standalone/agent-adapters/registry.bundle.mjs'

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-agent-adapters-'))
const dataDir = path.join(scratch, 'data')
const home = path.join(scratch, 'home')
const qoderDir = path.join(home, '.qoder')
fs.mkdirSync(qoderDir, { recursive: true })

try {
  const runtime = createAdapterRuntime({
    dataDir, home, platform: 'win32',
    env: { ...process.env, QODER_CONFIG_DIR: qoderDir },
    gateway: () => ({ baseUrl: 'http://127.0.0.1:18900', key: 'private-local-key' }),
    logger: { info() {} },
  })
  const rows = runtime.list()
  assert.equal(rows.length, 90)
  assert.equal(new Set(ADAPTERS.map(adapter => adapter.id)).size, ADAPTERS.length)
  assert.deepEqual(ADAPTERS.map(adapter => adapter.id).sort(), BUNDLED.map(adapter => adapter.id).sort())
  const qoderRow = rows.find(row => row.id === 'qoder')
  assert.equal(qoderRow.detected, true)
  assert.equal(qoderRow.connected, false)

  const connected = runtime.connect('qoder', { model: 'deepseek/model' })
  assert.equal(connected.connected, true)
  const file = path.join(qoderDir, 'settings.json')
  const settings = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(settings.providers.magpie.protocol, 'openai')
  assert.equal(settings.providers.magpie.baseUrl, 'http://127.0.0.1:18900/v1')
  assert.equal(settings.providers.magpie.apiKey, 'private-local-key')
  assert.equal(settings.providers.magpie.models[0].model, 'deepseek/model')
  assert.equal(settings.model.name, 'magpie/deepseek/model')

  runtime.disconnect('qoder')
  assert.equal(fs.existsSync(file), false)
  assert.equal(runtime.status('qoder').connected, false)

  // An existing file is restored byte-for-byte, including unrelated keys.
  fs.writeFileSync(file, JSON.stringify({ theme: 'dark', providers: { keep: { baseUrl: 'https://example.invalid' } } }, null, 2) + '\n')
  const original = fs.readFileSync(file)
  runtime.connect('qoder', { model: 'glm-5.3-flash-free' })
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).providers.keep.baseUrl, 'https://example.invalid')
  runtime.disconnect('qoder')
  assert.deepEqual(fs.readFileSync(file), original)

  // Malformed JSON is refused without touching the file.
  fs.writeFileSync(file, '{ broken')
  const broken = fs.readFileSync(file)
  assert.throws(() => runtime.connect('qoder', { model: 'deepseek/model' }), /ADAPTER_CONFIG_MALFORMED|MALFORMED/)
  assert.deepEqual(fs.readFileSync(file), broken)

  console.log('agent-adapters: qoder connect/restore checks passed')
} finally {
  fs.rmSync(scratch, { recursive: true, force: true })
}
