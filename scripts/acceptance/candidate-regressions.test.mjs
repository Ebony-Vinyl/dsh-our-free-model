// Actual signed install/runtime/auth paths with explicitly synthetic protocols.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fixture } from '../../src/plugin-platform/install/tests/fixtures.mjs'
import { NativeRuntime } from '../../src/plugin-platform/runtime.mjs'
import { openCandidateHost, prepareCandidateDirectory, CANDIDATE_CAPABILITIES } from '../../src/plugin-platform/candidate.mjs'
import { minimalManifest } from '../../packages/plugin-sdk/src/vectors.mjs'

const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done }); return { promise, resolve } }
async function until(predicate) {
  const deadline = Date.now() + 5000
  while (!predicate()) { assert.ok(Date.now() < deadline, 'actual worker did not reach the observed phase'); await new Promise(resolve => setTimeout(resolve, 5)) }
}
const code = expected => error => { assert.equal(error.code, expected); return true }
async function setup(t, { main, agent = false, adapter, drainTimeoutMs = 40 }) {
  const cleanups = []
  t.after(async () => { const failures = []; for (const close of cleanups.reverse()) { try { await close() } catch (error) { failures.push(error) } }; if (failures.length) throw new AggregateError(failures) })
  const manifest = structuredClone(minimalManifest), id = 'fixture-lifecycle'
  manifest.id = id
  manifest.contributes.providers[0] = { id, name: 'Lifecycle fixture', operationKinds: ['chat'], authMethods: [{ id: 'key', label: 'Synthetic key', kind: 'api-key', inputSchema: {}, resumable: false }] }
  manifest.contributes.tools = [{ id: 'wait', name: 'Wait', description: 'Controlled pending fixture work', inputSchema: {}, permissions: ['tools.execute'], accountRequired: false, idempotent: true }]
  if (agent) {
    manifest.contributes.hooks = [{ id: 'wait-open', event: 'session-start', priority: 0, errorPolicy: 'fail-closed', cancellable: false }]
    manifest.contributes.agents = [{ id: 'assistant', name: 'Assistant', description: 'Opening fixture', tools: [], hooks: ['wait-open'], permissions: ['hooks'], sessionEvents: true }]
  }
  const h = await fixture({ after: fn => cleanups.push(fn) }, [{ id, version: '1.0.0', manifest, main }])
  const directory = path.join(h.root, 'candidate')
  const options = { id: 'lifecycle-regressions', purpose: 'mechanism-fixtures', environment: {}, drainTimeoutMs, permissionGrants: { [id]: ['tools.execute', 'hooks'] },
    installation: { catalog: { sources: h.catalogOptions.sources, trust: h.trust, grants: h.grants, environment: {}, network: { proxy: null }, limits: { timeoutMs: 3000 } }, initialRequests: [{ id, version: '1.0.0', builtin: true }], authorize: async () => true },
    trustedProviders: [{ packageId: id, providerId: id, artifactDigest: h.built[0].digest, adapter, credentialBindings: [] }],
  }
  prepareCandidateDirectory(directory, options)
  let candidate, runtime
  const close = async () => { await candidate?.close(); candidate = null; await runtime?.shutdown(); runtime = null }
  cleanups.push(close)
  const open = async () => {
    runtime = new NativeRuntime({ host: { ...CANDIDATE_CAPABILITIES, hostVersion: '2.9.1' } })
    candidate = await openCandidateHost({ directory, options, extensions: { native: runtime }, ready: Promise.resolve(), hostVersion: '2.9.1' })
  }
  await open()
  return { id, directory, open, close, get candidate() { return candidate }, get runtime() { return runtime }, rpc: (method, params = {}, context) => candidate.dispatch({ method, packageId: id, providerId: id, params }, context) }
}

test('signed candidate cancels authentication, retries unopened plans and reconciles deletion across a failed vault and restart', { timeout: 180000 }, async t => {
  const entered = deferred(), late = deferred(); let slow = true, adapterSignal
  const h = await setup(t, { main: 'export function createPlugin(ctx){return {providers:{[ctx.packageId]:{}},tools:{wait:{call(){return new Promise(()=>{})}}}}}', adapter: {
    begin: async ({ signal }) => { if (slow) { adapterSignal = signal; entered.resolve(); return late.promise }; return { state: 'completed', credential: { secrets: { key: 'synthetic-lifecycle-key' } } } }, step: async () => ({ state: 'waiting' }),
  } })
  const controller = new AbortController()
  const auth = h.rpc('auth.begin', { methodId: 'key' }, { signal: controller.signal })
  const rejected = assert.rejects(auth, code('AUTH_CANCELLED'))
  await entered.promise; controller.abort(); await rejected
  assert.equal(adapterSignal.aborted, true)
  late.resolve({ state: 'completed', credential: { secrets: { key: 'late-credential-must-not-commit' } } })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal((await h.rpc('accounts.list')).length, 0); assert.equal(h.candidate.status().lifecycle.activeRequests, 0)
  slow = false
  const login = await h.rpc('auth.begin', { methodId: 'key' })
  const plan = await h.rpc('packages.plan', { requests: [{ id: h.id, version: '1.0.0' }] })
  const cancelled = new AbortController(); cancelled.abort()
  for (let i = 0; i < 33; i++) await assert.rejects(h.rpc('packages.apply', { planId: plan.id }, { signal: cancelled.signal }), code('CANCELLED'))
  assert.equal((await h.rpc('packages.apply', { planId: plan.id })).packages[0].version, '1.0.0')
  const waitingPlan = await h.rpc('packages.plan', { requests: [{ id: h.id, version: '1.0.0' }] })
  const workController = new AbortController()
  const work = h.rpc('tools.call', { name: `${h.id}/wait`, input: {} }, { signal: workController.signal }).catch(error => error)
  await until(() => h.runtime.stats().pendingRpc === 1)
  await assert.rejects(h.rpc('packages.apply', { planId: waitingPlan.id }), code('CANDIDATE_REQUESTS_BUSY'))
  workController.abort(); await work
  await h.rpc('packages.apply', { planId: waitingPlan.id })
  assert.equal((await h.rpc('accounts.list'))[0].accountRef.accountId, login.accountRef.accountId)
  await h.rpc('packages.uninstall', { id: h.id, data: 'delete' })
  assert.equal((await h.rpc('accounts.list')).length, 0)
  await h.rpc('packages.install', { request: { id: h.id, version: '1.0.0' } })
  assert.equal((await h.rpc('accounts.list')).length, 0)
  const replacement = await h.rpc('auth.begin', { methodId: 'key' })
  assert.notEqual(replacement.accountRef.accountId, login.accountRef.accountId)
  // Fail the real vault staging write after the F08 deletion state committed.
  const blocker = path.join(h.directory, 'native-auth', '.vault.next')
  fs.mkdirSync(blocker)
  await assert.rejects(h.rpc('packages.uninstall', { id: h.id, data: 'delete' }), code('CANDIDATE_INSTALL_RECOVERY_NOT_READY'))
  assert.equal(h.candidate.status().packagesManager.recoveryRequired, true)
  await assert.rejects(h.rpc('tools.list'), code('CANDIDATE_INSTALL_RECOVERY_NOT_READY'))
  await assert.rejects(h.rpc('auth.begin', { methodId: 'key' }), code('CANDIDATE_INSTALL_RECOVERY_NOT_READY'))
  assert.equal((await h.rpc('accounts.list'))[0].state, 'error')
  await h.close()
  fs.rmdirSync(blocker) // Only the exact empty fault-injection directory.
  await h.open()
  assert.equal(h.candidate.status().packagesManager.recoveryRequired, false)
  assert.equal((await h.rpc('accounts.list')).length, 0)
  const fresh = await h.rpc('auth.begin', { methodId: 'key' })
  await h.close(); await h.open()
  assert.equal((await h.rpc('accounts.list'))[0].accountRef.accountId, fresh.accountRef.accountId, 'applied deletion epoch must not erase a subsequent explicit login')
})

test('candidate owns pending Agent opens and drains real session-start worker work on cancel and close', { timeout: 120000 }, async t => {
  const h = await setup(t, { agent: true, main: `export function createPlugin(ctx){return {providers:{[ctx.packageId]:{}},tools:{wait:{call(){return null}}},hooks:{'wait-open':{handle(){return new Promise(()=>{})}}},agents:{assistant:{onEvent(){throw new Error('cancelled opening must not send session-end')}}}}}`, adapter: {
    begin: async () => ({ state: 'completed', credential: { secrets: { key: 'synthetic-agent-open-key' } } }), step: async () => ({ state: 'waiting' }),
  } })
  const login = await h.rpc('auth.begin', { methodId: 'key' }), params = { accountRef: login.accountRef, agent: { packageId: h.id, id: 'assistant' } }
  const controller = new AbortController()
  const first = h.rpc('agents.open', params, { signal: controller.signal }).catch(error => error)
  await until(() => h.runtime.stats().pendingRpc === 1)
  assert.equal(h.candidate.status().agent.opening, 1)
  controller.abort(); assert.ok((await first).code)
  assert.equal(h.candidate.status().agent.opening, 0); assert.equal(h.candidate.status().agent.sessions, 0)
  assert.equal(h.runtime.stats().pendingRpc, 0); assert.equal(h.candidate.status().lifecycle.activeRequests, 0)
  const second = h.rpc('agents.open', params).catch(error => error)
  await until(() => h.runtime.stats().pendingRpc === 1)
  const current = h.candidate, runtime = h.runtime
  await current.close(); assert.ok((await second).code)
  assert.equal(runtime.stats().pendingRpc, 0); assert.equal(current.status().agent.opening, 0)
  assert.equal(current.status().agent.sessions, 0); assert.equal(current.status().lifecycle.activeRequests, 0)
})
