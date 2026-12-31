import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createWorkbench } from '../packages/standalone/workbench.mjs'

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-adapter-workbench-'))
const dataDir = path.join(scratch, 'data')
const home = path.join(scratch, 'home')
const qoderDir = path.join(home, '.qoder')
fs.mkdirSync(qoderDir, { recursive: true })

try {
  const workbench = createWorkbench({
    dataDir, home, platform: 'win32',
    env: { ...process.env, QODER_CONFIG_DIR: qoderDir },
    info: () => ({ baseUrl: 'http://127.0.0.1:18900', enabled: true }),
    key: () => 'private-local-key',
    modelRows: () => [{ id: 'deepseek/model' }],
  })
  const qoder = workbench.clients().find(client => client.id === 'adapter:qoder')
  assert.equal(qoder.adapter, true)
  assert.equal(qoder.installed, true)
  assert.equal(qoder.connected, false)
  workbench.save({ id: 'adapter:qoder', model: 'deepseek/model' })
  const connected = workbench.connectAdapter('adapter:qoder')
  assert.equal(connected.connected, true)
  const settings = JSON.parse(fs.readFileSync(path.join(qoderDir, 'settings.json'), 'utf8'))
  assert.equal(settings.providers.magpie.baseUrl, 'http://127.0.0.1:18900/v1')
  workbench.disconnectAdapter('adapter:qoder')
  assert.equal(fs.existsSync(path.join(qoderDir, 'settings.json')), false)
  await workbench.dispose()
  console.log('agent-adapters-workbench: connect/disconnect persisted through the workbench API')
} finally {
  fs.rmSync(scratch, { recursive: true, force: true })
}
