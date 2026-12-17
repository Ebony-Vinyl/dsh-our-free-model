import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { createAgentsModule } from '../index.mjs'
import { createJobs } from '../../jobs.mjs'
import { createRegistry } from '../../registry.mjs'
import { locateAgent } from '../descriptors.mjs'
import { sandbox } from './sandbox.mjs'

test('six module routes provide public grid/plan/job/rollback/test/journal DTOs without leaking paths', async t => {
  const { root, home } = await sandbox('module'); await fs.mkdir(home)
  const files = new Map(), store = { read: async (area, name, fallback) => structuredClone(files.get(`${area}/${name}`) ?? fallback), write: async (area, name, value) => { files.set(`${area}/${name}`, structuredClone(value)) } }
  const target = { agentId: 'codex', family: 'codex', mode: 'AUTO', detected: true, reason: 'SANDBOX_TEST',
    configPaths: locateAgent('codex', { sandboxHome: home, platform: process.platform }), allowedRoots: [home], capabilities: { mcp: true, hooks: true, instructions: true, providerBaseUrl: true } }
  const jobs = await createJobs({ store }); t.after(() => jobs.close())
  const ctx = { dataDir: path.join(root, 'hub'), store, jobs, signal: new AbortController().signal, clock: Date.now,
    agents: { detect: async () => [target], resolveTarget: async () => target },
    voice: { speak() {} }, mcp: { describeBinding: async () => path.join(root, 'hub', 'agent-journal', 'binding.json'), activate: async () => {}, revoke: async () => {},
      testAgent: async ({ agentId }) => ({ agentId, state: 'needs-trust', toolsVerified: false, mouth: true, eyes: false }) } }
  const registry = await createRegistry(ctx, { factories: [createAgentsModule] }); t.after(() => registry.close())
  const routes = registry.routes(), call = (method, suffix, body) => routes.find(row => row.method === method && row.path === suffix).handle({ body, signal: ctx.signal })
  assert.equal(routes.length, 6)
  const grid = await call('GET', '/agents')
  assert.equal(grid.agents[0].mode, 'AUTO'); assert.equal(grid.agents[0].detected, true)
  assert.equal(grid.agents[0].canPreview, true); assert.equal(JSON.stringify(grid).includes(home), false)
  assert.equal(grid.mouth.state, 'experimental'); assert.equal(grid.eyes.state, 'not-ready')
  const plan = await call('POST', '/agents/plan', { agentId: 'codex' })
  assert.equal(plan.state, 'preview')
  const queued = await call('POST', '/agents/apply', { planId: plan.planId })
  const result = await jobs.wait(queued.job.id)
  assert.equal(result.state, 'succeeded'); assert.equal(result.result.state, 'needs-trust')
  assert.equal((await call('GET', '/agents/journal')).entries.length, 1)
  assert.equal((await call('POST', '/agents/test', { agentId: 'codex' })).toolsVerified, false)
  const undo = await call('POST', '/agents/rollback', { agentId: 'codex' })
  assert.equal((await jobs.wait(undo.job.id)).state, 'succeeded')
  assert.equal((await call('GET', '/agents/journal')).entries.length, 0)
  await assert.rejects(call('POST', '/agents/plan', { agentId: 'codex', forbidden: true }), { code: 'LH_INVALID_INPUT' })
})

test('module constructors do not inspect native configs and missing host ports fail closed', async () => {
  const module = createAgentsModule({ dataDir: '/unused', jobs: {} })
  const grid = await module.routes[0].handle({})
  assert.ok(grid.agents.every(row => row.detected === null && row.canPreview === false))
  await assert.rejects(module.routes.find(row => row.path === '/agents/plan').handle({ body: { agentId: 'codex' } }), { code: 'LH_NOT_READY' })
  await module.close()
})
