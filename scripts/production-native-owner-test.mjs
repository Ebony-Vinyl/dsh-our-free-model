// Default locked bundle -> actual standalone owner HTTP. No upstream login or
// generation is claimed; this covers new multi-package assembly boundaries.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { startStandalone } from '../packages/standalone/service.mjs'

test('locked production packages initialize their existing vault and expose channels and owner pages over HTTP', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-locked-owner-'))
  let service
  t.after(async () => { await service?.close(); assert.equal(path.dirname(root), path.resolve(os.tmpdir())); fs.rmSync(root, { recursive: true, force: true }) })
  service = await startStandalone({ dataDir: root, port: 0, refresh: false, nativeCandidate: 'auto', logger: { warn() {}, info() {}, log() {} } })
  const base = service.url + '/api/management'
  const login = await fetch(base + '/session', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ bootstrapToken: new URLSearchParams(new URL(service.managementUrl).hash.slice(1)).get('login') }) })
  assert.equal(login.status, 200)
  const cookie = login.headers.get('set-cookie').split(';')[0], headers = { cookie, 'content-type': 'application/json' }
  const rpc = async (method, packageId, params = {}) => {
    const response = await fetch(base + '/native/rpc', { method: 'POST', headers, body: JSON.stringify({ method, ...(packageId ? { packageId } : {}), params }) })
    const value = await response.json(); assert.equal(response.status, 200, JSON.stringify(value)); return value
  }
  const channels = (await rpc('channels.list')).channels
  for (const id of ['kiro', 'agy-cli', 'grok', 'zed']) assert.ok(channels.some(row => row.packageId === id), id)
  for (const packageId of ['middleware-aelios', 'middleware-respire-memory']) {
    const pages = await rpc('pages.list', packageId); assert.ok(pages.some(row => row.id === 'settings'))
    const view = await rpc('pages.open', packageId, { id: 'settings' })
    const saved = await rpc('pages.rpc', packageId, { viewId: view.viewId, token: view.token, method: 'settings.load', input: {} })
    assert.ok(Number.isSafeInteger(saved.revision))
    await rpc('pages.close', packageId, { viewId: view.viewId, token: view.token })
  }
  assert.equal((await fetch(base + '/native/status')).status, 401)
  assert.equal(fs.existsSync(path.join(root, 'magpie')), false)
})
