import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { createAgentInstaller } from '../installer.mjs'
import { createAgentMcpMount } from '../../mcp/mount.mjs'
import { createManagedAgentPorts } from '../../shared/agent-host.mjs'
import { createWorkbenchLibrary } from '../../../standalone/library.mjs'
import { sandbox } from './sandbox.mjs'

// Workbench clients keep per-agent capabilities as scoped library resources.
// Apply must merge with what another feature already bound, previews must name
// every added/kept/deleted row, and rollback must undo only recorded writes.

const fastProtect = async value => {
  await fs.mkdir(value, { recursive: true, mode: 0o700 })
  return fs.realpath(value)
}
const mcpResource = (name, binding) => ({ kind: 'mcp', name,
  content: JSON.stringify({ mcpServers: { [name]: { command: process.execPath, args: ['bridge.mjs', '--service', name.slice(4), '--binding', binding] } } }) })
const scopedNames = library => library.list().resources.filter(row => row.clientId === 'codex').map(row => row.name)

async function harness(name) {
  const { root, home } = await sandbox(name)
  await fs.mkdir(home)
  const dataDir = path.join(root, 'hub')
  const clients = [{ id: 'codex', installed: true, mode: 'gateway', running: false, launching: false, nativeOnly: false,
    model: 'test/model', cwd: home, executable: process.execPath }]
  const workbench = { clients: () => structuredClone(clients) }
  const library = createWorkbenchLibrary({ dataDir, workbench })
  const mount = createAgentMcpMount({ dataDir }, { origin: async () => 'http://127.0.0.1:18900', protect: fastProtect })
  const activations = [], revocations = []
  const bridge = {
    describeBinding: args => mount.describeBinding(args),
    gatewayOrigin: () => mount.gatewayOrigin(),
    activate: async args => { activations.push(args); return mount.activate(args) },
    revoke: async args => { revocations.push(args); return mount.revoke(args) },
  }
  const stored = new Map()
  const store = {
    read: async (area, file, fallback) => stored.has(file) ? structuredClone(stored.get(file)) : structuredClone(fallback),
    write: async (area, file, value) => { stored.set(file, structuredClone(value)) },
  }
  const ports = createManagedAgentPorts({ dataDir, workbench: () => workbench, library: () => library, nativeSelection: { home } })
  const installer = createAgentInstaller({ dataDir, store }, { resolveTarget: ports.resolveTarget, bridge, workbench: ports.workbench, library: ports.library })
  const binding = await mount.describeBinding({ agentId: 'workbench-codex' })
  return { root, dataDir, home, clients, workbench, library, mount, bridge, ports, installer, binding, stored, activations, revocations }
}

async function seedWorkflows(h) {
  await h.mount.ensureService({ agentId: 'workbench-codex', service: 'workflows' })
  const plan = h.library.planAgentResources({ clientId: 'codex', merge: true,
    resources: [mcpResource('ofm-workflows', h.binding)] })
  h.library.applyAgentResources({ clientId: 'codex', plan })
}

test('preview names added, kept and deleted rows; apply merges another feature binding', async () => {
  const h = await harness('library-install-merge')
  await seedWorkflows(h)

  const preview = await h.installer.preview('workbench-codex', { mouth: true, eyes: false, instructions: true })
  assert.deepEqual(preview.diff, [
    { key: 'workbench resource ofm-mouth (mcp)', action: 'add' },
    { key: 'workbench resource ofm-mouth-eyes-instructions (prompt)', action: 'add' },
  ])
  assert.doesNotMatch(JSON.stringify(preview), /[a-z]:\\\\/i, 'the preview DTO carries no absolute paths')
  const applied = await h.installer.apply(preview.planId, { signal: new AbortController().signal })
  assert.equal(applied.state, 'pending-restart'); assert.equal(applied.toolsVerified, false)
  assert.deepEqual(scopedNames(h.library), ['ofm-workflows', 'ofm-mouth', 'ofm-mouth-eyes-instructions'])
  const binding = JSON.parse(await fs.readFile(h.binding, 'utf8'))
  assert.ok(binding.services.workflows, 'the workflow service survives an agents apply')
  assert.ok(binding.services.mouth)
  assert.equal(binding.services.eyes, undefined)
  assert.equal(h.activations.at(-1).services.includes('workflows'), false)

  const second = await h.installer.preview('workbench-codex', { mouth: true, eyes: true, instructions: true })
  assert.deepEqual(second.diff, [
    { key: 'workbench resource ofm-mouth (mcp)', action: 'unchanged' },
    { key: 'workbench resource ofm-eyes (mcp)', action: 'add' },
    { key: 'workbench resource ofm-mouth-eyes-instructions (prompt)', action: 'unchanged' },
  ])
  await h.installer.apply(second.planId, {})

  const disabling = await h.installer.preview('workbench-codex', { mouth: false, eyes: false, instructions: true })
  assert.deepEqual(disabling.diff, [
    { key: 'workbench resource ofm-mouth-eyes-instructions (prompt)', action: 'unchanged' },
    { key: 'workbench resource ofm-mouth (mcp)', action: 'remove' },
    { key: 'workbench resource ofm-eyes (mcp)', action: 'remove' },
  ])
  await h.installer.apply(disabling.planId, {})
  assert.deepEqual(scopedNames(h.library), ['ofm-workflows', 'ofm-mouth-eyes-instructions'])
  assert.match(await fs.readFile(path.join(h.dataDir, 'clients', 'codex', 'ofm-mcp.toml'), 'utf8'), /ofm-workflows/)

  const rolled = await h.installer.rollback('workbench-codex', {})
  assert.equal(rolled.state, 'rolled-back')
  assert.deepEqual(scopedNames(h.library), ['ofm-workflows'])
  const after = JSON.parse(await fs.readFile(h.binding, 'utf8'))
  assert.ok(after.services.workflows, 'rollback keeps the workflow service')
  assert.equal(after.services.mouth, undefined)
  assert.equal(after.services.eyes, undefined)
  assert.deepEqual(await h.installer.journal(), [])
})

test('rollback still works after the client switches back to native mode', async () => {
  const h = await harness('library-install-native')
  await seedWorkflows(h)
  const preview = await h.installer.preview('workbench-codex', { mouth: true, eyes: true })
  await h.installer.apply(preview.planId, {})
  assert.ok(scopedNames(h.library).includes('ofm-mouth'))

  h.clients[0].mode = 'native'
  await assert.rejects(h.ports.resolveTarget('workbench-codex'), { code: 'LH_NOT_READY' })
  const rolled = await h.installer.rollback('workbench-codex', {})
  assert.equal(rolled.state, 'rolled-back')
  assert.deepEqual(scopedNames(h.library), ['ofm-workflows'])
  assert.equal(JSON.parse(await fs.readFile(h.binding, 'utf8')).services.mouth, undefined)
  assert.equal((await h.installer.journal()).length, 0)
})

test('rollback restores removed rows from a receipt persisted before a restart', async () => {
  const h = await harness('library-install-reload')
  await seedWorkflows(h)
  // A row that existed before this receipt history (for example from an older
  // install) is removed by the disable apply and must be restored on rollback.
  const seeded = h.library.planAgentResources({ clientId: 'codex', merge: true,
    resources: [mcpResource('ofm-mouth', h.binding)] })
  h.library.applyAgentResources({ clientId: 'codex', plan: seeded })

  const preview = await h.installer.preview('workbench-codex', { mouth: false, eyes: false, instructions: false })
  assert.deepEqual(preview.diff, [{ key: 'workbench resource ofm-mouth (mcp)', action: 'remove' }])
  await h.installer.apply(preview.planId, {})
  assert.deepEqual(scopedNames(h.library), ['ofm-workflows'])

  // A fresh installer instance only sees agents.json, like after a restart.
  const store = { read: async (area, file, fallback) => h.stored.has(file) ? structuredClone(h.stored.get(file)) : structuredClone(fallback),
    write: async (area, file, value) => { h.stored.set(file, structuredClone(value)) } }
  const restarted = createAgentInstaller({ dataDir: h.dataDir, store },
    { resolveTarget: h.ports.resolveTarget, bridge: h.bridge, workbench: h.ports.workbench, library: h.ports.library })
  const rolled = await restarted.rollback('workbench-codex', {})
  assert.equal(rolled.state, 'rolled-back')
  assert.deepEqual(scopedNames(h.library), ['ofm-workflows', 'ofm-mouth'])
  assert.deepEqual(await restarted.journal(), [])
})

test('rollback restores an updated row from a receipt persisted before a restart', async () => {
  const h = await harness('library-install-update-reload')
  await seedWorkflows(h)
  const stale = mcpResource('ofm-mouth', '/stale/binding')
  const seeded = h.library.planAgentResources({ clientId: 'codex', merge: true, resources: [stale] })
  h.library.applyAgentResources({ clientId: 'codex', plan: seeded })

  const preview = await h.installer.preview('workbench-codex', { mouth: true, eyes: false, instructions: false })
  assert.deepEqual(preview.diff, [{ key: 'workbench resource ofm-mouth (mcp)', action: 'merge' }])
  await h.installer.apply(preview.planId, {})
  assert.notEqual(h.library.list().resources.find(row => row.name === 'ofm-mouth')?.content, stale.content)

  const store = { read: async (area, file, fallback) => h.stored.has(file) ? structuredClone(h.stored.get(file)) : structuredClone(fallback),
    write: async (area, file, value) => { h.stored.set(file, structuredClone(value)) } }
  const restarted = createAgentInstaller({ dataDir: h.dataDir, store },
    { resolveTarget: h.ports.resolveTarget, bridge: h.bridge, workbench: h.ports.workbench, library: h.ports.library })
  await restarted.rollback('workbench-codex', {})
  const mouth = h.library.list().resources.find(row => row.name === 'ofm-mouth')
  assert.equal(mouth?.content, stale.content)
})

test('a missing receipt never revokes first, and an empty receipt deletes nothing', async () => {
  const h = await harness('library-install-receipts')
  await seedWorkflows(h)
  await assert.rejects(h.installer.rollback('workbench-codex', {}), { code: 'CONFIG_RECEIPT_NOT_FOUND' })
  assert.deepEqual(h.revocations, [], 'nothing is revoked without a receipt')
  assert.deepEqual(scopedNames(h.library), ['ofm-workflows'])

  h.stored.set('agents.json', { schemaVersion: 1, agents: [{ agentId: 'workbench-codex',
    receipts: [{ id: randomUUID(), library: true, clientId: 'codex', resourceIds: [] }] }] })
  const ports = createManagedAgentPorts({ dataDir: h.dataDir, workbench: () => h.workbench, library: () => h.library, nativeSelection: { home: h.home } })
  const store = { read: async (area, file, fallback) => h.stored.has(file) ? structuredClone(h.stored.get(file)) : structuredClone(fallback),
    write: async (area, file, value) => { h.stored.set(file, structuredClone(value)) } }
  const installer = createAgentInstaller({ dataDir: h.dataDir, store }, { resolveTarget: ports.resolveTarget, bridge: h.bridge, workbench: ports.workbench, library: ports.library })
  assert.equal((await installer.journal()).length, 1)
  const rolled = await installer.rollback('workbench-codex', {})
  assert.equal(rolled.state, 'rolled-back')
  assert.deepEqual(scopedNames(h.library), ['ofm-workflows'], 'an empty receipt must not delete kept rows')
  assert.deepEqual(h.revocations.at(-1), { agentId: 'workbench-codex', services: ['mouth', 'eyes'] })
  assert.deepEqual(await installer.journal(), [])
})

test('a corrupt workbench.json keeps journal and rollback usable with a readable preview error', async () => {
  const h = await harness('library-install-corrupt')
  await seedWorkflows(h)
  const preview = await h.installer.preview('workbench-codex', { mouth: true, eyes: false, instructions: false })
  await h.installer.apply(preview.planId, {})

  const target = await h.ports.resolveTarget('workbench-codex')
  const brokenWorkbench = { clients() { throw new Error('workbench.json is corrupt') } }
  const broken = createWorkbenchLibrary({ dataDir: h.dataDir, workbench: brokenWorkbench })
  const library = { list: () => broken.list(), planAgentResources: input => broken.planAgentResources(input),
    applyAgentResources: input => broken.applyAgentResources(input), rollbackAgentResources: input => broken.rollbackAgentResources(input) }
  const store = { read: async (area, file, fallback) => h.stored.has(file) ? structuredClone(h.stored.get(file)) : structuredClone(fallback),
    write: async (area, file, value) => { h.stored.set(file, structuredClone(value)) } }
  const installer = createAgentInstaller({ dataDir: h.dataDir, store }, { resolveTarget: async () => target, bridge: h.bridge, workbench: h.workbench, library })
  assert.deepEqual(scopedNames(broken), ['ofm-workflows', 'ofm-mouth'])
  assert.equal((await installer.journal()).length, 1)
  await assert.rejects(installer.preview('workbench-codex', { mouth: true, eyes: false, instructions: false }),
    error => error.statusCode === 409 && /Workbench configuration is unreadable/.test(error.message))
  const rolled = await installer.rollback('workbench-codex', {})
  assert.equal(rolled.state, 'rolled-back')
  assert.deepEqual(scopedNames(broken), ['ofm-workflows'])
  assert.equal(await fs.readFile(h.binding, 'utf8').then(value => JSON.parse(value).services.mouth), undefined)
})

test('private receipt store round-trips Windows MCP paths without publishing them', async t => {
  const { openHubStore } = await import('../../store.mjs')
  const h = await harness('library-install-private')
  const store = await openHubStore({ dataDir: h.dataDir, protect: fastProtect })
  t.after(() => store.close())
  const create = () => createAgentInstaller({ dataDir: h.dataDir, store },
    { resolveTarget: h.ports.resolveTarget, bridge: h.bridge, workbench: h.ports.workbench, library: h.ports.library })
  const clientId = 'codex'
  const plan = h.library.planAgentResources({ clientId, merge: true,
    resources: [mcpResource('ofm-mouth', 'C:\\Users\\example\\binding')] })
  h.library.applyAgentResources({ clientId, plan })
  const before = h.library.list().resources
  const installer = create()
  const preview = await installer.preview('workbench-codex', { mouth: false, eyes: false, instructions: false })
  await installer.apply(preview.planId, {})
  const restarted = create()
  const journal = await restarted.journal()
  assert.equal(journal.length, 1)
  assert.deepEqual(Object.keys(journal[0]).sort(), ['agentId', 'experimental', 'receiptId', 'state'])
  await restarted.rollback('workbench-codex', {})
  assert.deepEqual(h.library.list().resources, before)
  await assert.rejects(async () => store.write('state', 'other.json', before), { code: 'LH_PUBLIC_DATA_UNSAFE' })
})

test('a receipt cannot target another client or replace an unrelated resource by ID', async () => {
  const h = await harness('library-install-ownership')
  await seedWorkflows(h)
  const before = h.library.list().resources
  const workflow = before.find(row => row.name === 'ofm-workflows')
  const mouth = { ...workflow, ...mcpResource('ofm-mouth', h.binding) }
  for (const fields of [{ clientId: 'other' }, { restore: [workflow] }, { restore: [mouth] }, { resourceIds: [workflow.id] }]) {
    const receipt = { id: randomUUID(), library: true, clientId: 'codex', resourceIds: [], ...fields }
    const store = { read: async () => ({ schemaVersion: 1, agents: [{ agentId: 'workbench-codex', receipts: [receipt] }] }) }
    const installer = createAgentInstaller({ dataDir: h.dataDir, store }, { ...h.ports, bridge: h.bridge })
    await assert.rejects(installer.rollback('workbench-codex', {}), { code: 'CONFIG_RECOVERY_REQUIRED' })
    assert.deepEqual(h.library.list().resources, before)
    assert.deepEqual(h.revocations, [])
  }
})

test('private history rejects oversized replacements and symlinks without changing prior bytes', async t => {
  const { openHubStore } = await import('../../store.mjs')
  const h = await harness('library-install-budget')
  const store = await openHubStore({ dataDir: h.dataDir, protect: fastProtect })
  t.after(() => store.close())
  const file = path.join(store.dataDir, 'state', 'agents.json')
  await store.write('state', 'agents.json', { schemaVersion: 1, agents: [] })
  const original = await fs.readFile(file)
  if (process.platform !== 'win32') assert.equal((await fs.stat(file)).mode & 0o777, 0o600)
  const oversized = Array(4).fill('x'.repeat(4 * 1024 * 1024))
  await assert.rejects(async () => store.write('state', 'agents.json', oversized), { code: 'LH_PUBLIC_DATA_UNSAFE' })
  assert.deepEqual(await fs.readFile(file), original)
  if (process.platform === 'win32') return
  await fs.rename(file, file + '.prior')
  await fs.symlink(file + '.prior', file)
  await assert.rejects(store.read('state', 'agents.json'), { code: 'LH_STORAGE_UNSAFE' })
  await assert.rejects(store.write('state', 'agents.json', {}), { code: 'LH_STORAGE_FAILED' })
  assert.deepEqual(await fs.readFile(file + '.prior'), original)
})
