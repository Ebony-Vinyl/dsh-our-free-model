// governance: not-registered Builds middleware-nowledge-mem from sibling ofm-extensions sources and reopens its encrypted-vault host; measured 93.2s on Windows.
// Actual immutable package, native runtime, owner page capability and encrypted
// vault. No external memory server or real account is contacted by this check.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createExtensionRuntime } from '../../extensions.js'
import { createProductionNativeCandidate } from '../production.mjs'
import { prepareCandidateDirectory, openCandidateHost, CANDIDATE_CAPABILITIES } from '../candidate.mjs'

test('artifact-bound package page saves private secrets in the existing vault and restores settings before hooks', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-package-contributions-'))
  let current
  const close = async () => {
    if (!current) return
    const active = current; current = null
    await active.host.close(); await active.options.close(); await active.extensions.dispose()
  }
  t.after(async () => { await close(); assert.equal(path.dirname(root), path.resolve(os.tmpdir())); fs.rmSync(root, { recursive: true, force: true }) })
  const directory = path.join(root, 'candidate'), packageId = 'middleware-nowledge-mem'
  const start = async () => {
    const options = await createProductionNativeCandidate({ dataDir: directory, extensionsRoot: fileURLToPath(new URL('../../../../ofm-extensions/', import.meta.url)), packageIds: [packageId], logger: { info() {} } })
    prepareCandidateDirectory(directory, options)
    const extensions = createExtensionRuntime({ dataDir: directory, hostVersion: '2.8.4', nativeHost: CANDIDATE_CAPABILITIES, nativeSnapshot: options.snapshot })
    const host = await openCandidateHost({ directory, options, extensions, ready: extensions.init(), hostVersion: '2.8.4' })
    current = { options, extensions, host }
    const rpc = (method, params = {}) => host.dispatch({ method, packageId, params })
    const view = await rpc('pages.open', { id: 'settings' })
    const page = (method, input = {}) => rpc('pages.rpc', { viewId: view.viewId, token: view.token, method, input })
    return { host, rpc, view, page }
  }
  let h = await start()
  const initial = await h.page('settings.load')
  assert.equal(initial.options.recall, false)
  assert.equal(initial.options.capture, false)
  assert.equal(initial.keyConfigured, false)
  const resource = await h.rpc('pages.resource', { viewId: h.view.viewId, token: h.view.token, resourcePath: 'page/index.html' })
  assert.match(Buffer.from(resource.contentBase64, 'base64').toString(), /Nowledge/)
  await assert.rejects(h.rpc('pages.rpc', { viewId: h.view.viewId, token: 'invalid', method: 'settings.load', input: {} }), { code: 'PAGE_CAPABILITY_INVALID' })
  const secret = 'synthetic-owner-memory-key-4d6de75c'
  await h.page('settings.save', { expectedRevision: initial.revision, options: { ...initial.options, recall: true }, apiKey: secret })
  const saved = await h.page('settings.load')
  assert.equal(saved.options.recall, true)
  assert.equal(saved.keyConfigured, true)
  assert.equal(JSON.stringify(saved).includes(secret), false)
  assert.equal(fs.readFileSync(path.join(directory, 'native-auth', 'vault.json'), 'utf8').includes(secret), false)
  assert.equal(fs.readFileSync(path.join(root, 'candidate-state.json'), 'utf8').includes(secret), false)
  await close()
  h = await start()
  // Inspect the hook before visiting the settings page on this new process.
  const event = { eventId: 'memory-restart-check', sessionId: 'test-session', occurredAt: Date.now(), type: 'messages', payload: { messages: [{ role: 'user', content: 'hello' }] } }
  const hooked = await h.host.applyHooks(event, { origin: 'remote', sessionId: 'test-session', protocol: 'chat' })
  assert.equal(hooked.outcomes[0].status, 'applied')
  assert.deepEqual(hooked.event.payload, event.payload)
  const restored = await h.page('settings.load')
  assert.equal(restored.options.recall, true)
  assert.equal(restored.revision, saved.revision)
  assert.equal(restored.keyConfigured, true)
  assert.equal(current.extensions.native.stats().workersCreated, 0)
  await h.rpc('pages.close', { viewId: h.view.viewId, token: h.view.token })
  await assert.rejects(h.page('settings.load'), { code: 'PAGE_CAPABILITY_INVALID' })
})
