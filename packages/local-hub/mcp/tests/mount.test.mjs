import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { PassThrough } from 'node:stream'
import { createAgentMcpMount } from '../mount.mjs'
import { readBinding, bindingRequest } from '../binding-client.mjs'
import { runBridge } from '../bridge.mjs'
import { createMcpClient } from '../../../../src/agent-runtime/adapters/mcp-client.mjs'
import { sandbox } from '../../agents/tests/sandbox.mjs'
import { runClaudeHook } from '../../agents/hooks/claude-stop.mjs'
import { runCodexNotify } from '../../agents/hooks/codex-notify.mjs'

const fastProtect = async value => {
  await fs.mkdir(value, { recursive: true, mode: 0o700 })
  return fs.realpath(value)
}

test('existing HTTP/stdio adapters connect through scoped binding; hooks redact and revocation denies old tokens', async t => {
  const { root } = await sandbox('mount'), dataDir = path.join(root, 'hub'); await fs.mkdir(dataDir)
  const spoken = [], stopped = []
  let mount, origin
  const server = http.createServer((req, res) => { void mount.handle(req, res).then(handled => { if (!handled) { res.writeHead(404); res.end() } }) })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  origin = `http://127.0.0.1:${server.address().port}`
  const ctx = { dataDir, voice: { speak: async input => { spoken.push(input); return { utteranceId: 'fixture-utterance' } }, stop: async input => { stopped.push(input) }, listVoices: async () => [{ id: 'local' }] } }
  mount = createAgentMcpMount(ctx, { origin: async () => origin, resolvePolicy: async () => ({ images: true, spokenSummary: true }) })
  t.after(async () => { await mount.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) })
  const file = await mount.describeBinding({ agentId: 'claude' })
  await mount.activate({ agentId: 'claude', services: ['mouth'] })
  const binding = await readBinding(file)
  assert.notEqual(binding.hook.capability, binding.services.mouth.capability)
  const remote = createMcpClient({ endpoint: binding.services.mouth.address, headers: { authorization: `Bearer ${binding.services.mouth.capability}` }, request: bindingRequest })
  await remote.connect(); assert.equal((await remote.listTools()).length, 5); await remote.close()
  const denied = await bindingRequest(binding.services.mouth.address, { method: 'POST', headers: { origin: 'https://outside.invalid', authorization: `Bearer ${binding.services.mouth.capability}` } })
  assert.equal(denied.status, 403); await denied.body.cancel()
  const input = new PassThrough(), output = new PassThrough(), messages = [], waiters = new Map(); let held = '', sequence = 0
  output.setEncoding('utf8'); output.on('data', chunk => { held += chunk; for (;;) { const end = held.indexOf('\n'); if (end < 0) break; const response = JSON.parse(held.slice(0, end)); held = held.slice(end + 1); messages.push(response); waiters.get(response.id)?.(response); waiters.delete(response.id) } })
  const running = runBridge({ service: 'mouth', bindingPath: file, input, output })
  const request = (method, params) => new Promise(resolve => { const id = ++sequence; waiters.set(id, resolve); input.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n') })
  const init = await request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'bridge-fixture', version: '1.0.0' } }); assert.ok(init.result)
  input.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')
  const call = await request('tools/call', { name: 'ofm-mouth/speak', arguments: { text: 'The bridge is connected.' } })
  assert.equal(call.result.isError, false); assert.equal(spoken.length, 1)
  input.end(); await running; output.end()
  const hookOut = new PassThrough(); let stdout = ''; hookOut.on('data', chunk => { stdout += chunk.toString() })
  const hookPayload = { hook_event_name: 'Stop', session_id: 'test-session', turn_id: 'test-turn', transcript_path: '/never-read', tool_input: 'never-forward', last_assistant_message: 'The configuration is ready.' }
  await runClaudeHook({ input: (async function* () { yield Buffer.from(JSON.stringify(hookPayload)) })(), output: hookOut, bindingPath: file })
  assert.equal(stdout, '{}\n')
  // Hook HTTP is acknowledged on enqueue; wait a microtask, not audio playback.
  await new Promise(resolve => setImmediate(resolve)); assert.equal(spoken.length, 2)
  let forwarded
  await runCodexNotify({ value: JSON.stringify({ type: 'agent-turn-complete', 'thread-id': 'thread', 'turn-id': 'turn', 'last-assistant-message': 'Password: {{SECRET_e5k8labq}}\nThe result is ready.', inputs: ['never-forward'] }), bindingPath: file, send: async (_binding, agent, event) => { forwarded = { agent, event } } })
  assert.equal(forwarded.agent, 'codex'); assert.equal(forwarded.event.inputs, undefined); assert.equal(forwarded.event['last-assistant-message'], 'The result is ready.')
  await mount.activate({ agentId: 'claude', services: ['eyes'] })
  const removed = await bindingRequest(binding.services.mouth.address, { method: 'POST', headers: { authorization: `Bearer ${binding.services.mouth.capability}` } })
  assert.equal(removed.status, 404); await removed.body.cancel()
  await mount.revoke({ agentId: 'claude' })
  const stale = await bindingRequest(binding.services.mouth.address, { method: 'POST', headers: { authorization: `Bearer ${binding.services.mouth.capability}` } })
  assert.equal(stale.status, 404); await stale.body.cancel(); assert.ok(stopped.length)
})

test('port changes migrate persisted bindings and keep enable, disable and revoke working', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ofm-mcp-port-'))
  const ctx = { dataDir: path.join(root, 'hub'), voice: { speak: async () => ({}), stop: async () => {}, listVoices: async () => [] } }
  let first, restored
  t.after(async () => {
    await first?.close()
    await restored?.close()
    await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })

  first = createAgentMcpMount(ctx, { origin: async () => 'http://127.0.0.1:19001', protect: fastProtect })
  await first.activate({ agentId: 'claude', services: ['mouth'] })
  const file = await first.describeBinding({ agentId: 'claude' })
  const before = JSON.parse(await fs.readFile(file, 'utf8'))
  await first.close()

  restored = createAgentMcpMount(ctx, { origin: async () => 'http://127.0.0.1:19002', protect: fastProtect })
  await restored.restorePrivateBindings()
  const migrated = JSON.parse(await fs.readFile(file, 'utf8'))
  assert.equal(migrated.services.mouth.address,
    `http://127.0.0.1:19002/api/local-hub-agents/${migrated.instanceId}/mouth`)
  assert.equal(migrated.hook.address,
    `http://127.0.0.1:19002/api/local-hub-agents/${migrated.instanceId}/hook`)
  assert.equal(migrated.services.mouth.capability, before.services.mouth.capability)
  const status = await restored.testAgent({ agentId: 'claude' })
  assert.equal(status.state, 'needs-trust')
  assert.equal(status.mouth, true)

  await restored.ensureService({ agentId: 'claude', service: 'workflows' })
  const enabled = JSON.parse(await fs.readFile(file, 'utf8'))
  assert.equal(enabled.services.workflows.address,
    `http://127.0.0.1:19002/api/local-hub-agents/${enabled.instanceId}/workflows`)
  await restored.removeService({ agentId: 'claude', service: 'workflows' })
  const disabled = JSON.parse(await fs.readFile(file, 'utf8'))
  assert.equal('workflows' in disabled.services, false)
  await restored.revoke({ agentId: 'claude' })
  await assert.rejects(fs.stat(file), { code: 'ENOENT' })
})

test('an unwritable stale binding stays inactive without blocking other port migrations', async t => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ofm-mcp-readonly-'))
  const warnings = []
  const ctx = { dataDir, logger: { warn: code => warnings.push(code) } }
  const first = createAgentMcpMount(ctx, { origin: () => 'http://127.0.0.1:19001', protect: fastProtect })
  const blocked = await first.describeBinding({ agentId: 'claude' })
  const healthy = await first.describeBinding({ agentId: 'codex' })
  let restored
  t.after(async () => {
    await first.close()
    await restored?.close()
    await fs.rm(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })
  for (const agentId of ['claude', 'codex']) await first.activate({ agentId, services: ['mouth'] })
  const original = await fs.readFile(blocked, 'utf8')
  await first.close()
  // Windows rejects replacement of a read-only file. POSIX rename checks
  // the directory instead, so model a read-only mount at the protection step.
  if (process.platform === 'win32') await fs.chmod(blocked, 0o400)
  const protect = async directory => {
    if (process.platform !== 'win32' && directory === path.dirname(blocked)) throw Object.assign(new Error('private path'), { code: 'EROFS' })
    return fastProtect(directory)
  }
  restored = createAgentMcpMount(ctx, { origin: () => 'http://127.0.0.1:19002', protect })
  await restored.restorePrivateBindings()
  assert.deepEqual(warnings, ['LH_AGENT_BINDING_SKIPPED'])
  assert.equal(await fs.readFile(blocked, 'utf8'), original)
  assert.equal((await restored.testAgent({ agentId: 'claude' })).state, 'not-ready')
  assert.equal((await restored.testAgent({ agentId: 'codex' })).state, 'needs-trust')
  assert.equal(new URL(JSON.parse(await fs.readFile(healthy, 'utf8')).hook.address).port, '19002')
  if (process.platform === 'win32') await fs.chmod(blocked, 0o600)
  await restored.close()
  restored = createAgentMcpMount(ctx, { origin: () => 'http://127.0.0.1:19002', protect: fastProtect })
  await restored.restorePrivateBindings()
  assert.equal((await restored.testAgent({ agentId: 'claude' })).state, 'needs-trust')
})

test('direct service enable migrates a stale-origin binding without restore', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ofm-mcp-migrate-'))
  const ctx = { dataDir: path.join(root, 'hub'), voice: { speak: async () => ({}), stop: async () => {}, listVoices: async () => [] } }
  let first, migrated
  t.after(async () => {
    await first?.close()
    await migrated?.close()
    await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })

  first = createAgentMcpMount(ctx, { origin: async () => 'http://127.0.0.1:19003', protect: fastProtect })
  await first.activate({ agentId: 'claude', services: ['mouth'] })
  const file = await first.describeBinding({ agentId: 'claude' })
  const before = JSON.parse(await fs.readFile(file, 'utf8'))
  await first.close()

  migrated = createAgentMcpMount(ctx, { origin: async () => 'http://127.0.0.1:19004', protect: fastProtect })
  await migrated.ensureService({ agentId: 'claude', service: 'workflows' })
  const after = JSON.parse(await fs.readFile(file, 'utf8'))
  assert.equal(after.services.mouth.address,
    `http://127.0.0.1:19004/api/local-hub-agents/${after.instanceId}/mouth`)
  assert.equal(after.services.workflows.address,
    `http://127.0.0.1:19004/api/local-hub-agents/${after.instanceId}/workflows`)
  assert.equal(after.services.mouth.capability, before.services.mouth.capability)
  assert.equal((await migrated.testAgent({ agentId: 'claude' })).state, 'needs-trust')
})

test('enabling an already persisted service without restore instantiates the live endpoint', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ofm-mcp-instantiate-'))
  const ctx = { dataDir: path.join(root, 'hub'), voice: { speak: async () => ({}), stop: async () => {}, listVoices: async () => [] } }
  let first, current, origin
  const server = http.createServer((req, res) => {
    void current.handle(req, res).then(handled => { if (!handled) { res.writeHead(404); res.end() } })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  origin = `http://127.0.0.1:${server.address().port}`
  t.after(async () => {
    await first?.close(); await current?.close()
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve))
    await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })

  first = current = createAgentMcpMount(ctx, { origin: async () => origin, protect: fastProtect })
  await first.activate({ agentId: 'claude', services: ['mouth'] })
  const file = await first.describeBinding({ agentId: 'claude' })
  const binding = await readBinding(file)
  await first.close(); first = undefined

  current = createAgentMcpMount(ctx, { origin: async () => origin, protect: fastProtect })
  await current.ensureService({ agentId: 'claude', service: 'mouth' })
  assert.equal((await current.testAgent({ agentId: 'claude' })).mouth, true)
  const remote = createMcpClient({
    endpoint: binding.services.mouth.address,
    headers: { authorization: `Bearer ${binding.services.mouth.capability}` },
    request: bindingRequest,
  })
  await remote.connect()
  assert.equal((await remote.listTools()).length, 5)
  await remote.close()
})

test('failed binding mutation rolls back the file and keeps the previous live services', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ofm-mcp-atomic-'))
  const ctx = { dataDir: path.join(root, 'hub'), voice: { speak: async () => ({}), stop: async () => {}, listVoices: async () => [] } }
  let failPolicy = false, mount, origin
  const server = http.createServer((req, res) => {
    void mount.handle(req, res).then(handled => { if (!handled) { res.writeHead(404); res.end() } })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  origin = `http://127.0.0.1:${server.address().port}`
  t.after(async () => {
    await mount?.close()
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve))
    await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })
  mount = createAgentMcpMount(ctx, {
    origin: async () => origin,
    resolvePolicy: async () => { if (failPolicy) throw new Error('policy unavailable'); return {} },
    protect: fastProtect,
  })
  await mount.activate({ agentId: 'claude', services: ['mouth'] })
  const file = await mount.describeBinding({ agentId: 'claude' })
  const before = JSON.parse(await fs.readFile(file, 'utf8'))
  assert.equal((await mount.testAgent({ agentId: 'claude' })).mouth, true)

  failPolicy = true
  await assert.rejects(mount.ensureService({ agentId: 'claude', service: 'workflows' }), /policy unavailable/)
  assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')), before)
  const status = await mount.testAgent({ agentId: 'claude' })
  assert.equal(status.state, 'needs-trust')
  assert.equal(status.mouth, true)
  const remote = createMcpClient({
    endpoint: before.services.mouth.address,
    headers: { authorization: `Bearer ${before.services.mouth.capability}` },
    request: bindingRequest,
  })
  await remote.connect()
  assert.equal((await remote.listTools()).length, 5, 'the previous live endpoint still serves after rollback')
  await remote.close()
})
