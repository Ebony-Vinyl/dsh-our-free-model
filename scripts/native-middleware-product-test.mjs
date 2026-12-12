// Exact new integration boundary: real immutable packages and host hooks,
// owner page persistence and intentional rejection. No real upstream claim.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createExtensionRuntime } from '../src/extensions.js'
import { createProductionNativeCandidate } from '../src/plugin-platform/production.mjs'
import { openCandidateHost, prepareCandidateDirectory } from '../src/plugin-platform/candidate.mjs'

test('actual parameter and model-map packages share owner settings and preserve deliberate HTTP rejection across fail-open hooks', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-middleware-product-')), directory = path.join(root, 'native')
  let assembly, extensions, candidate
  t.after(async () => { await candidate?.close(); await extensions?.dispose(); await assembly?.close(); assert.equal(path.dirname(root), path.resolve(os.tmpdir())); fs.rmSync(root, { recursive: true, force: true }) })
  assembly = await createProductionNativeCandidate({ extensionsRoot: fileURLToPath(new URL('../../ofm-extensions', import.meta.url)), dataDir: directory, packageIds: ['middleware-model-map', 'middleware-param-override'], configuration: { 'middleware-model-map': { mapping: { fast: 'real' } }, 'middleware-param-override': { max_tokens: 9 } }, logger: { info() {} } })
  prepareCandidateDirectory(directory, assembly)
  extensions = createExtensionRuntime({ dataDir: directory, hostVersion: '2.8.4', nativeHost: assembly.nativeCapabilities, nativeSnapshot: assembly.snapshot })
  candidate = await openCandidateHost({ directory, options: assembly, extensions, ready: extensions.init(), hostVersion: '2.8.4' })
  const context = { sessionId: 'owner-session', requestId: 'owner-request', origin: 'local', model: 'fast', originalModel: 'fast', path: '/v1/chat/completions', protocol: 'chat', stream: true, phase: 'request' }
  const event = (type, payload) => ({ eventId: 'owner-event', type, sessionId: context.sessionId, turnId: context.requestId, occurredAt: Date.now(), payload })
  const mapped = await candidate.applyHooks(event('messages', { model: 'fast', messages: [] }), context)
  assert.equal(mapped.event.payload.model, 'real'); assert.equal(mapped.event.payload.max_tokens, 9)
  const streamed = await candidate.applyHooks(event('response', { executeEvent: { requestId: context.requestId, sequence: 0, type: 'start', payload: { model: 'real' } } }), { ...context, phase: 'stream' })
  assert.equal(streamed.event.payload.executeEvent.payload.model, 'fast')
  await candidate.applyHooks(event('response', {}), { ...context, phase: 'cleanup' })
  const cleared = await candidate.applyHooks(event('response', { model: 'real' }), { ...context, phase: 'response' })
  assert.equal(cleared.event.payload.model, 'real')
  const rpc = (method, params) => candidate.dispatch({ packageId: 'middleware-param-override', method, params })
  const view = await rpc('pages.open', { id: 'settings' })
  await rpc('pages.rpc', { viewId: view.viewId, token: view.token, method: 'settings.save', input: { expectedRevision: 0, options: { operations: [{ mode: 'return_error', value: { status: 418, message: 'Owner rule rejected this request' } }] } } })
  await assert.rejects(candidate.applyHooks(event('messages', { model: 'fast', messages: [] }), { ...context, requestId: 'rejected-request' }), error => error.code === 'HOOK_REJECTED' && error.statusCode === 418 && error.message === 'Owner rule rejected this request')
  await rpc('pages.close', { viewId: view.viewId, token: view.token })
  assert.equal(candidate.status().runtime.activeWorkers, 0)
})
