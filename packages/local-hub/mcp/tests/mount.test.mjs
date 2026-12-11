import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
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
