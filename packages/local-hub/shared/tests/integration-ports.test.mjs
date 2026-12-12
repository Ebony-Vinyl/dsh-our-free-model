import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createWorkbenchLibrary } from '../../../standalone/library.mjs'
import { createManagedAgentPorts, createAgentVoicePort, createAgentVisionPort } from '../agent-host.mjs'
import { createCatalogInferencePorts } from '../llm-host.mjs'

test('scoped workbench resources survive restart and isolate clients, CAS, owned edits and rollback', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-scoped-library-'))
  const workbench = { clients: () => ['codex', 'claude', 'gemini'].map(id => ({ id, installed: true, mode: 'gateway', running: false })) }
  const resources = binding => [{ kind: 'mcp', name: 'ofm-mouth', content: JSON.stringify({ mcpServers: { 'ofm-mouth': { command: process.execPath, args: ['unused-fixture', binding] } } }) }]
  try {
    let library = createWorkbenchLibrary({ dataDir: root, workbench })
    const apply = (clientId, binding) => library.applyAgentResources({ clientId, plan: library.planAgentResources({ clientId, resources: resources(binding) }) })
    const receipt = apply('codex', 'codex-private-binding')
    apply('claude', 'claude-private-binding')
    library.materialize({ clientId: 'gemini' })
    const fragment = path.join(root, 'clients', 'codex', 'ofm-mcp.toml')
    const original = fs.readFileSync(fragment, 'utf8')
    assert.match(original, /codex-private-binding/); assert.doesNotMatch(original, /claude-private-binding/)
    assert.doesNotMatch(JSON.stringify(library.materialize({ clientId: 'gemini' })), /codex-private-binding/)
    library = createWorkbenchLibrary({ dataDir: root, workbench })
    assert.match(library.materialize({ clientId: 'codex' }).codexConfigFragment, /codex-private-binding/)
    assert.deepEqual(apply('codex', 'codex-private-binding').resourceIds, receipt.resourceIds)
    const plan = library.planAgentResources({ clientId: 'gemini', resources: resources('gemini-private-binding') })
    library.saveResource({ kind: 'prompt', name: 'Global user note', content: 'Keep user edits.', enabled: true })
    assert.throws(() => library.applyAgentResources({ clientId: 'gemini', plan }), /preview again/)
    assert.throws(() => library.rollbackAgentResources({ clientId: 'claude', resourceIds: receipt.resourceIds }), /another client/)
    assert.throws(() => library.saveResource({ id: receipt.resourceIds[0], kind: 'prompt', name: 'Broaden scope', content: 'x', enabled: true }), /scoped resources/)
    fs.writeFileSync(fragment, original + '\n# user edit')
    const before = fs.readFileSync(path.join(root, 'workbench-library.json'), 'utf8')
    assert.throws(() => library.rollbackAgentResources({ clientId: 'codex', resourceIds: receipt.resourceIds }), /modified file/)
    assert.equal(fs.readFileSync(path.join(root, 'workbench-library.json'), 'utf8'), before)
    fs.writeFileSync(fragment, original)
    library.rollbackAgentResources({ clientId: 'codex', resourceIds: receipt.resourceIds })
    assert.equal(library.list().resources.some(row => row.clientId === 'codex'), false)
    assert.equal(library.list().resources.some(row => row.clientId === 'claude'), true)
    assert.doesNotMatch(library.materialize({ clientId: 'codex' }).codexConfigFragment, /private-binding/)
  } finally {
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()))
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('managed agent ports defer existing owners and require host selection for native homes', async () => {
  let owner = null, calls = 0
  const ports = createManagedAgentPorts({ dataDir: path.join(os.tmpdir(), 'ofm-port-fixture'), workbench: () => owner,
    library: () => ({ planAgentResources: input => { calls++; return input.clientId } }) })
  assert.equal((await ports.detect()).find(row => row.agentId === 'codex').detected, null)
  await assert.rejects(ports.resolveTarget('codex'), { code: 'LH_NOT_READY' })
  owner = { clients: () => [{ id: 'codex', installed: true, mode: 'gateway' }] }
  const selected = await ports.resolveTarget('workbench-codex')
  assert.equal(selected.clientId, 'codex'); assert.deepEqual(selected.allowedRoots, [selected.profileRoot])
  assert.equal(ports.library.planAgentResources({ clientId: 'codex' }), 'codex'); assert.equal(calls, 1)
})

test('agent voice requires a selected playback consumer and forwards stop only to its own scope', async () => {
  assert.equal(createAgentVoicePort({ selection: { profileId: 'stock' } }), null)
  const played = [], stopped = []
  const port = createAgentVoicePort({ selection: { profileId: 'stock', engineId: 'fixture' },
    voice: () => ({ resolve: async input => {
      assert.equal(input.profileId, 'stock')
      return { provider: { async *synthesize() { yield { pcm: Buffer.alloc(480, 1), sampleRate: 24000, channels: 1 } } }, request: {} }
    } }), playback: { scoped: true, play: async input => { played.push(input) }, stop: async input => stopped.push(input) } })
  assert.equal((await port.listVoices())[0].id, 'stock')
  const result = await port.speak({ text: 'Synthetic speech.', scope: 'one-session', signal: new AbortController().signal })
  assert.match(result.utteranceId, /^[a-f0-9-]{36}$/); assert.equal(played[0].scope, 'one-session')
  assert.equal(played[0].mediaType, 'audio/wav')
  await port.stop({ scope: 'one-session' }); assert.deepEqual(stopped, [{ scope: 'one-session' }])
  await assert.rejects(port.speak({ text: 'x', voiceId: 'unselected', scope: 'one-session' }), { code: 'LH_INVALID_INPUT' })
  await port.close()
})

test('selected vision uses only admitted local model and bounded chat without tools', async () => {
  assert.equal(createAgentVisionPort({}), null)
  let trusted = false, calls = 0
  const port = createAgentVisionPort({ modelId: 'fixture-vlm', catalog: () => ({ resolveInstalledModel: async () => ({ trusted, capabilities: ['vision'] }) }),
    client: () => ({ chat: async (body, callback, options) => {
      calls++; assert.deepEqual(body.tools, []); assert.equal(body.tool_choice, 'none'); assert.equal(body.max_tokens, 1024)
      assert.equal(body.messages[1].content[1].image_url.url, 'data:image/png;base64,eA=='); assert.ok(options.signal)
      return { choices: [{ message: { content: 'Synthetic fixture image.' } }] }
    } }) })
  const input = { image: { bytes: Buffer.from('x'), mimeType: 'image/png' }, question: 'Describe.', signal: new AbortController().signal }
  await assert.rejects(port.describe(input), { code: 'LH_NOT_READY' }); assert.equal(calls, 0)
  trusted = true
  assert.equal((await port.describe(input)).description, 'Synthetic fixture image.'); assert.equal(calls, 1)
})

test('B1 installed-model projection adapts B2 paths without admitting untrusted or other engines', async () => {
  let trusted = false
  const catalog = { resolveInstalledModel: async id => ({ trusted, engineId: 'llama.cpp', path: path.join(os.tmpdir(), 'private.gguf'), sha256: 'a'.repeat(64) }),
    getModel: async id => ({ id, displayName: 'Fixture', family: 'fixture', quant: 'Q4', ctxMax: 4096, files: [{ size: 42 }], capabilities: ['chat'], evidence: { level: 'SOURCE' } }),
    installedModels: async () => [{ modelId: 'fixture', engineId: 'llama.cpp' }, { modelId: 'not-llm', engineId: 'sdcpp' }] }
  const ports = createCatalogInferencePorts(catalog)
  await assert.rejects(ports.getModel('fixture'), { code: 'LH_NOT_READY' })
  assert.deepEqual(await ports.listModels(), [])
  trusted = true
  const row = await ports.getModel('fixture')
  assert.equal(row.id, 'fixture'); assert.equal(row.installed, true); assert.ok(path.isAbsolute(row.modelPath)); assert.deepEqual(row.verifiedCapabilities, [])
  assert.equal((await ports.listModels()).length, 1)
})
