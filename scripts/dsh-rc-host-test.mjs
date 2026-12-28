// governance: not-registered Requires the isolated DSH installation in docs/architecture.md.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { evaluatePluginCompatibility, getDshRuntimeVersion } from '@deepseek-ai/dsh-app-boot'
import * as connection from '@deepseek-ai/dsh-client-connection'
import { CommandRuntime } from '@deepseek-ai/dsh-commands'
import { CredentialProvider } from '@deepseek-ai/dsh-credentials'
import { LlmAdapter, LlmRuntime } from '@deepseek-ai/dsh-llm'
import { callRoute, until } from './lib/fake-kernel.mjs'

const require = createRequire(import.meta.url)
test('DSH RC: app-boot, Cordis, late connection admission and channel lifecycle', async t => {
  const version = '0.4.0-rc.1'
  assert.equal(getDshRuntimeVersion(), version)
  for (const name of ['llm', 'commands', 'credentials', 'client-connection']) {
    assert.equal(require(`@deepseek-ai/dsh-${name}/package.json`).version, version)
  }
  assert.equal(require('@deepseek-ai/cordis/package.json').version, '4.3.0')
  assert.equal(require('@deepseek-ai/schemastery/package.json').version, '3.21.0')
  const manifest = require('../package.json')
  assert.equal(evaluatePluginCompatibility(manifest), undefined)
  assert.equal(evaluatePluginCompatibility({ ...manifest, engines: { dsh: '<0.3.0' } }).exempted, false)

  // Run in a dedicated process. Never read ambient credentials or contact a provider.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-dsh-rc-'))
  Object.assign(process.env, {
    HOME: home, USERPROFILE: home, DSH_HOME: home, DSH_CHANNEL_PACK_STATE_DIR: home,
    DSH_OPENAI_GATEWAY_ENABLED: '0', OFM_NATIVE_PRODUCTION: '0',
    QODER_MACHINE_TOKEN_PATH: path.join(home, 'missing-token'), QODER_RUNTIME_INFO: path.join(home, 'missing-runtime'),
  })
  globalThis.fetch = async () => { throw new Error('external requests disabled') }
  const root = new Context()
  t.after(async () => {
    try { await root.fiber.dispose() } finally { fs.rmSync(home, { recursive: true, force: true }) }
  })
  fs.mkdirSync(path.join(home, 'our-free-model'))
  fs.writeFileSync(path.join(home, 'our-free-model/settings.json'), JSON.stringify({
    enabled: false, magpieEnabled: false, forward: { enabled: false },
  }))
  const llm = new LlmRuntime(root)
  const plugin = await root.plugin(await import('../index.js'), { distribution: 'managed' })
  assert.equal(llm.listProviders().length, 2)
  const routes = new Map()
  root.provide('webServer', { register(route) {
    assert.ok(!routes.has(route.path))
    routes.set(route.path, route)
    return () => { routes.delete(route.path) }
  } })
  const browser = await root.plugin(connection, {})
  const prefix = '/api/our-free-model'
  await until(() => routes.has(prefix) && routes.has(prefix + '/events') && !!root.get('connection'))
  const api = routes.get(prefix)
  assert.equal(api.auth, 'required')
  const status = async (host = 'localhost:8000') =>
    (await callRoute(api.handler, 'GET', prefix + '/summary', undefined, { host })).status
  await until(async () => await status() === 401, { what: 'scoped admission' })
  const withdraw = root.get('connection:authentication').register({
    authenticate: () => root.get('connection').browserPeer,
  })
  assert.equal(await status('untrusted.invalid'), 403)
  assert.equal(await status(), 200)
  await withdraw()
  assert.equal(await status(), 401)

  const reads = []
  class EmptyCredentials extends CredentialProvider {
    async resolve(ref) { reads.push(ref); return undefined }
    async describe() { return { configured: false } }
  }
  new CommandRuntime(root)
  new EmptyCredentials(root)
  await until(() => !!root.get('accountPool') && llm.listProviders().some(p => p.id === 'trae'))
  assert.ok(llm.adapters.get('trae').adapter instanceof LlmAdapter)
  const chunks = await Array.fromAsync(llm.stream({ provider: 'trae', model: 'auto', messages: [] }))
  assert.equal(chunks.at(-1)?.reason?.failure?.code, 'MISSING_CREDENTIAL')
  assert.ok(reads.includes('TRAE_ACCESS_TOKEN'))
  await plugin.dispose()
  assert.deepEqual(llm.listProviders(), [])
  assert.deepEqual([...routes.keys()], ['/api'])
  await browser.dispose()
  assert.equal(routes.size, 0)
})
