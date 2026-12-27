import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { createWorkbenchLibrary } from '../library.mjs'

// Scoped agent bindings are merged into a client's current set. A plan preview
// must say which rows are added, kept or deleted, and a rollback may only undo
// rows its own receipt wrote.

const client = { id: 'codex', installed: true, mode: 'gateway', running: false, launching: false, nativeOnly: false }
const workbench = { clients: () => [structuredClone(client)] }
const binding = name => ({ kind: 'mcp', name, content: JSON.stringify({ mcpServers: { [name]: { command: process.execPath, args: ['bridge.mjs', '--binding', `${name}.json`] } } }) })
const instructions = content => ({ kind: 'prompt', name: 'ofm-mouth-eyes-instructions', content })
const tmpRoot = fs.realpathSync(os.tmpdir())
const scratch = () => fs.mkdtempSync(path.join(tmpRoot, 'ofm-agent-bindings-'))
const names = library => library.list().resources.filter(row => row.clientId === 'codex').map(row => row.name)
const cleanup = root => {
  assert.ok(fs.realpathSync(root).startsWith(tmpRoot + path.sep))
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
}

test('merge keeps other features and reports add, keep and delete entries', () => {
  const root = scratch()
  try {
    const library = createWorkbenchLibrary({ dataDir: path.join(root, 'state'), workbench })
    const workflows = library.planAgentResources({ clientId: 'codex', resources: [binding('ofm-workflows')] })
    library.applyAgentResources({ clientId: 'codex', plan: workflows })
    assert.deepEqual(names(library), ['ofm-workflows'])

    const plan = library.planAgentResources({
      clientId: 'codex', merge: true,
      resources: [binding('ofm-mouth'), instructions('Speak one short sentence.')],
    })
    assert.deepEqual(plan.diff, [
      { key: 'ofm-mouth (mcp)', action: 'add' },
      { key: 'ofm-mouth-eyes-instructions (prompt)', action: 'add' },
    ])
    const applied = library.applyAgentResources({ clientId: 'codex', plan })
    assert.equal(applied.addedResourceIds.length, 2)
    assert.deepEqual(applied.updatedResourceIds, [])
    assert.deepEqual(applied.removedResourceIds, [])
    assert.deepEqual(names(library), ['ofm-workflows', 'ofm-mouth', 'ofm-mouth-eyes-instructions'])
    const fragment = fs.readFileSync(path.join(root, 'state', 'clients', 'codex', 'ofm-mcp.toml'), 'utf8')
    assert.match(fragment, /ofm-workflows/)
    assert.match(fragment, /ofm-mouth/)

    const repeat = library.planAgentResources({
      clientId: 'codex', merge: true,
      resources: [binding('ofm-mouth'), instructions('Speak one short sentence.')],
    })
    assert.deepEqual(repeat.diff.map(row => row.action), ['unchanged', 'unchanged'])
    const again = library.applyAgentResources({ clientId: 'codex', plan: repeat })
    assert.deepEqual(again.addedResourceIds, [])
    assert.deepEqual(again.resourceIds, applied.resourceIds)

    const edited = library.planAgentResources({
      clientId: 'codex', merge: true,
      resources: [binding('ofm-mouth'), instructions('Speak two short sentences.')],
    })
    assert.deepEqual(edited.diff.map(row => row.action), ['unchanged', 'merge'])
    const updated = library.applyAgentResources({ clientId: 'codex', plan: edited })
    assert.deepEqual(updated.addedResourceIds, [])
    assert.deepEqual(updated.updatedResourceIds, [applied.resourceIds[1]])

    const removal = library.planAgentResources({
      clientId: 'codex', merge: true, resources: [instructions('Speak two short sentences.')],
      remove: [{ kind: 'mcp', name: 'ofm-mouth' }],
    })
    assert.deepEqual(removal.diff, [
      { key: 'ofm-mouth-eyes-instructions (prompt)', action: 'unchanged' },
      { key: 'ofm-mouth (mcp)', action: 'remove' },
    ])
    const removed = library.applyAgentResources({ clientId: 'codex', plan: removal })
    assert.deepEqual(removed.removedResourceIds, [applied.resourceIds[0]])
    assert.deepEqual(removed.addedResourceIds, [])
    assert.deepEqual(names(library), ['ofm-workflows', 'ofm-mouth-eyes-instructions'])

    // A receipt only revokes the rows it wrote; the workflow binding stays.
    library.rollbackAgentResources({ clientId: 'codex', resourceIds: applied.resourceIds })
    assert.deepEqual(names(library), ['ofm-workflows'])
    assert.match(fs.readFileSync(path.join(root, 'state', 'clients', 'codex', 'ofm-mcp.toml'), 'utf8'), /ofm-workflows/)
  } finally { cleanup(root) }
})

test('legacy full selection stays available for callers that pass every row', () => {
  const root = scratch()
  try {
    const library = createWorkbenchLibrary({ dataDir: path.join(root, 'state'), workbench })
    library.applyAgentResources({ clientId: 'codex', plan: library.planAgentResources({ clientId: 'codex', resources: [binding('ofm-workflows')] }) })
    const replaced = library.planAgentResources({ clientId: 'codex', resources: [binding('ofm-mouth')] })
    assert.deepEqual(replaced.diff, [
      { key: 'ofm-mouth (mcp)', action: 'add' },
      { key: 'ofm-workflows (mcp)', action: 'remove' },
    ])
    const applied = library.applyAgentResources({ clientId: 'codex', plan: replaced })
    assert.equal(applied.removedResourceIds.length, 1)
    assert.deepEqual(names(library), ['ofm-mouth'])
  } finally { cleanup(root) }
})

test('rollback removes exactly the receipt rows and is idempotent', () => {
  const root = scratch()
  try {
    const library = createWorkbenchLibrary({ dataDir: path.join(root, 'state'), workbench })
    const first = library.applyAgentResources({ clientId: 'codex', plan: library.planAgentResources({
      clientId: 'codex', merge: true, resources: [binding('ofm-mouth')],
    }) })
    const second = library.applyAgentResources({ clientId: 'codex', plan: library.planAgentResources({
      clientId: 'codex', merge: true, resources: [binding('ofm-eyes')],
    }) })
    assert.deepEqual(names(library), ['ofm-mouth', 'ofm-eyes'])
    library.rollbackAgentResources({ clientId: 'codex', resourceIds: second.addedResourceIds })
    assert.deepEqual(names(library), ['ofm-mouth'])
    library.rollbackAgentResources({ clientId: 'codex', resourceIds: first.addedResourceIds })
    assert.deepEqual(names(library), [])
    assert.deepEqual(library.rollbackAgentResources({ clientId: 'codex', resourceIds: first.addedResourceIds }), { rolledBack: true, removed: 0 })
    const other = library.applyAgentResources({ clientId: 'codex', plan: library.planAgentResources({
      clientId: 'codex', merge: true, resources: [binding('ofm-eyes')],
    }) })
    assert.throws(() => library.rollbackAgentResources({ clientId: 'claude', resourceIds: other.addedResourceIds }), /another client/)
    assert.deepEqual(names(library), ['ofm-eyes'])
    assert.throws(() => library.rollbackAgentResources({ clientId: 'codex', resourceIds: [] }), /Invalid agent resource receipt/)
  } finally { cleanup(root) }
})

test('corrupt workbench state keeps read-only recovery available and fails readably', () => {
  const root = scratch()
  try {
    const stateDir = path.join(root, 'state')
    const healthy = createWorkbenchLibrary({ dataDir: stateDir, workbench })
    const applied = healthy.applyAgentResources({ clientId: 'codex', plan: healthy.planAgentResources({
      clientId: 'codex', merge: true, resources: [binding('ofm-mouth')],
    }) })
    const broken = createWorkbenchLibrary({ dataDir: stateDir, workbench: { clients() { throw new Error('workbench.json is corrupt') } } })
    assert.deepEqual(names(broken), ['ofm-mouth'])
    assert.throws(() => broken.planAgentResources({ clientId: 'codex', merge: true, resources: [binding('ofm-eyes')] }),
      error => error.statusCode === 409 && /Workbench configuration is unreadable/.test(error.message))
    assert.throws(() => broken.saveProfile({ name: 'Daily' }),
      error => error.statusCode === 409 && /Workbench configuration is unreadable/.test(error.message))
    // Recovery does not depend on workbench.json at all.
    assert.deepEqual(broken.rollbackAgentResources({ clientId: 'codex', resourceIds: applied.addedResourceIds }), { rolledBack: true, removed: 1 })
    assert.deepEqual(names(broken), [])
    const reloaded = createWorkbenchLibrary({ dataDir: stateDir, workbench })
    assert.deepEqual(reloaded.list().resources, [])
  } finally { cleanup(root) }
})

test('rollback still refuses a running client when the selection is readable', () => {
  const root = scratch()
  try {
    const dataDir = path.join(root, 'state')
    const library = createWorkbenchLibrary({ dataDir, workbench })
    const applied = library.applyAgentResources({ clientId: 'codex', plan: library.planAgentResources({
      clientId: 'codex', merge: true, resources: [binding('ofm-mouth')],
    }) })
    const running = createWorkbenchLibrary({ dataDir, workbench: { clients: () => [{ ...client, running: true }] } })
    assert.throws(() => running.rollbackAgentResources({ clientId: 'codex', resourceIds: applied.addedResourceIds }), /Stop the selected client/)
    assert.deepEqual(names(running), ['ofm-mouth'])
    library.rollbackAgentResources({ clientId: 'codex', resourceIds: applied.addedResourceIds })
    assert.deepEqual(names(library), [])
  } finally { cleanup(root) }
})

test('agent plans reject foreign names and clashing remove/add entries', () => {
  const root = scratch()
  try {
    const library = createWorkbenchLibrary({ dataDir: path.join(root, 'state'), workbench })
    assert.throws(() => library.planAgentResources({ clientId: 'codex', resources: [{ kind: 'mcp', name: 'other-server', content: '{"command":"x"}' }] }), /Invalid agent resource/)
    assert.throws(() => library.planAgentResources({ clientId: 'codex', resources: [binding('ofm-mouth')], remove: [{ kind: 'mcp', name: 'ofm-mouth' }] }), /Invalid agent resource removal/)
    assert.throws(() => library.planAgentResources({ clientId: 'codex', resources: [], remove: [{ kind: 'mcp', name: 'other-server' }] }), /Invalid agent resource removal/)
    assert.throws(() => library.planAgentResources({ clientId: 'unknown', resources: [] }), /Client does not support/)
    assert.equal(library.list().resources.some(row => row.clientId), false)
    const id = crypto.randomUUID()
    // An unknown receipt ID is a no-op, never a reason to delete another row.
    assert.deepEqual(library.rollbackAgentResources({ clientId: 'codex', resourceIds: [id] }), { rolledBack: true, removed: 0 })
    assert.deepEqual(library.list().resources, [])
  } finally { cleanup(root) }
})

test('a rollback receipt restores updated and removed rows instead of deleting them', () => {
  const root = scratch()
  try {
    const library = createWorkbenchLibrary({ dataDir: path.join(root, 'state'), workbench })
    const first = library.applyAgentResources({ clientId: 'codex', plan: library.planAgentResources({
      clientId: 'codex', merge: true, resources: [binding('ofm-mouth'), instructions('Speak one short sentence.')],
    }) })
    const mouthId = first.resourceIds[0]
    const promptId = first.resourceIds[1]

    const edited = library.applyAgentResources({ clientId: 'codex', plan: library.planAgentResources({
      clientId: 'codex', merge: true, resources: [binding('ofm-mouth'), instructions('Speak two short sentences.')],
    }) })
    assert.equal(edited.restore.length, 1)
    assert.match(library.list().resources.find(row => row.id === promptId).content, /two short/)
    library.rollbackAgentResources({ clientId: 'codex', resourceIds: edited.writtenResourceIds, restore: edited.restore })
    assert.match(library.list().resources.find(row => row.id === promptId).content, /one short/)

    const removed = library.applyAgentResources({ clientId: 'codex', plan: library.planAgentResources({
      clientId: 'codex', merge: true, resources: [instructions('Speak one short sentence.')],
      remove: [{ kind: 'mcp', name: 'ofm-mouth' }],
    }) })
    assert.equal(library.list().resources.some(row => row.id === mouthId), false)
    assert.equal(removed.restore.length, 1)
    library.rollbackAgentResources({ clientId: 'codex', resourceIds: removed.writtenResourceIds, restore: removed.restore })
    assert.equal(library.list().resources.some(row => row.id === mouthId), true)
  } finally { cleanup(root) }
})
