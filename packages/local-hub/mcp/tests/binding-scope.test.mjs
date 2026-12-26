import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createAgentMcpMount } from '../mount.mjs'

// One revocable binding per agent is shared by several features. The agents
// installer owns mouth/eyes; activating or revoking them must not remove the
// workflow service (or its capability), and a removed capability stays dead.

const fastProtect = async value => {
  await fs.mkdir(value, { recursive: true, mode: 0o700 })
  return fs.realpath(value)
}

test('agent activation and scoped revoke preserve other services on the same binding', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ofm-mcp-scope-'))
  const mount = createAgentMcpMount({ dataDir: path.join(root, 'hub') }, { origin: async () => 'http://127.0.0.1:18900', protect: fastProtect })
  t.after(async () => {
    await mount.close()
    await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })
  const agentId = 'workbench-codex'
  const file = await mount.describeBinding({ agentId })
  const read = async () => JSON.parse(await fs.readFile(file, 'utf8'))

  await mount.activate({ agentId, services: ['mouth'] })
  const mouthCapability = (await read()).services.mouth.capability
  await mount.ensureService({ agentId, service: 'workflows' })
  const workflowCapability = (await read()).services.workflows.capability

  // Disabling both agent toggles removes only those services.
  await mount.activate({ agentId, services: [] })
  const cleared = await read()
  assert.equal(cleared.services.mouth, undefined)
  assert.equal(cleared.services.workflows.capability, workflowCapability)

  await mount.activate({ agentId, services: ['eyes'] })
  const withEyes = await read()
  assert.ok(withEyes.services.eyes)
  assert.equal(withEyes.services.workflows.capability, workflowCapability)
  assert.equal((await mount.testAgent({ agentId })).state, 'needs-trust')

  await mount.revoke({ agentId, services: ['eyes'] })
  const afterRevoke = await read()
  assert.equal(afterRevoke.services.eyes, undefined)
  assert.equal(afterRevoke.services.workflows.capability, workflowCapability)
  assert.equal((await mount.testAgent({ agentId })).workflows, false, 'no shared workflow port was injected')

  // A revoked service gets a fresh capability; the old one is not resurrected.
  await mount.activate({ agentId, services: ['mouth'] })
  assert.notEqual((await read()).services.mouth.capability, mouthCapability)

  // Revoking the agent services keeps the remaining workflow binding.
  await mount.revoke({ agentId, services: ['mouth', 'eyes'] })
  const remaining = await read()
  assert.equal(remaining.services.mouth, undefined)
  assert.equal(remaining.services.workflows.capability, workflowCapability)
  // A full revoke still deletes the binding entirely.
  await mount.revoke({ agentId })
  await assert.rejects(fs.stat(file), { code: 'ENOENT' })
  assert.equal((await mount.testAgent({ agentId })).state, 'not-ready')

  await assert.rejects(mount.revoke({ agentId, services: [] }), { code: 'INVALID_INPUT' })
  await assert.rejects(mount.revoke({ agentId, services: ['unknown'] }), { code: 'INVALID_INPUT' })
})

test('activating an unknown service is rejected without rewriting the binding', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ofm-mcp-scope-invalid-'))
  const mount = createAgentMcpMount({ dataDir: path.join(root, 'hub') }, { origin: async () => 'http://127.0.0.1:18900', protect: fastProtect })
  t.after(async () => {
    await mount.close()
    await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })
  await mount.activate({ agentId: 'workbench-codex', services: ['mouth'] })
  const file = await mount.describeBinding({ agentId: 'workbench-codex' })
  const before = await fs.readFile(file, 'utf8')
  await assert.rejects(mount.activate({ agentId: 'workbench-codex', services: ['tool'] }), { code: 'INVALID_INPUT' })
  await assert.rejects(mount.activate({ agentId: 'workbench-codex', services: ['mouth', 'mouth'] }), { code: 'INVALID_INPUT' })
  assert.equal(await fs.readFile(file, 'utf8'), before)
})
