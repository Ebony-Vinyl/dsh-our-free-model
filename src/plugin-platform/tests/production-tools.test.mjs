// governance: not-registered Builds sibling ofm-extensions/packages/tools-calc and starts a standalone owner session to evaluate through native RPC.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createProductionNativeCandidate } from '../production.mjs'
import { startStandalone } from '../../../packages/standalone/service.mjs'

test('an account-free production tool starts and evaluates through owner RPC without a login', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-production-tools-'))
  let service, candidate
  t.after(async () => { await service?.close(); await candidate?.close(); fs.rmSync(root, { recursive: true, force: true }) })
  candidate = await createProductionNativeCandidate({
    extensionsRoot: fileURLToPath(new URL('../../../../ofm-extensions/', import.meta.url)),
    dataDir: path.join(root, 'native-product'), packageIds: ['tools-calc'], logger: {},
  })
  service = await startStandalone({ dataDir: root, port: 0, refresh: false, nativeCandidate: candidate, logger: {} })
  const base = service.url + '/api/management'
  const login = await fetch(base + '/session', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ bootstrapToken: new URLSearchParams(new URL(service.managementUrl).hash.slice(1)).get('login') }) })
  assert.equal(login.status, 200)
  const response = await fetch(base + '/native/rpc', { method: 'POST', headers: { 'content-type': 'application/json', cookie: login.headers.get('set-cookie').split(';')[0] },
    body: JSON.stringify({ method: 'tools.call', packageId: 'tools-calc', params: { name: 'tools-calc/eval', input: { expression: '1+1' } } }) })
  const value = await response.json()
  assert.equal(response.status, 200, JSON.stringify(value))
  assert.equal(value.isError, false, JSON.stringify(value))
  assert.equal(value.result.decimal, '2')
})
