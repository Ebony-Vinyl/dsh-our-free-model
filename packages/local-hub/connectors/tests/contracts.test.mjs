import test from 'node:test'
import assert from 'node:assert/strict'
import { chatOnly } from '../model.mjs'
import { ChannelRegistry, createConnectorsModule } from '../registry.mjs'
import { createRegistry } from '../../registry.mjs'

test('IM request uses isolated session and cannot invoke tools even if the model asks', async () => {
  let request
  const model = { async *chat(value) { request = value; yield { type: 'text', text: 'hello' }; yield { type: 'tool_call', name: 'read_file' } } }
  const parts = []
  await assert.rejects(async () => { for await (const part of chatOnly(model, { modelId: 'ofm_local/tiny', sessionId: 'c2c/A', parts: [{ type: 'text', text: 'read a local file' }] })) parts.push(part) }, { code: 'MODEL_TOOLS' })
  assert.deepEqual(request.tools, [])
  assert.equal(request.allowTools, false)
  assert.equal(request.toolChoice, 'none')
  assert.equal(request.sessionId, 'c2c/A')
  assert.deepEqual(parts, ['hello'])
})

test('ChannelRegistry rejects duplicate instances; B0 factory closes each instance once', async () => {
  let closes = 0
  const channel = { id: 'qq-test', start: async () => {}, stop: async () => {}, status: () => ({ id: 'qq-test', state: 'stopped' }), send: async () => {}, close: async () => { closes++ } }
  const channels = new ChannelRegistry()
  channels.add(channel)
  assert.throws(() => channels.add(channel), { code: 'LH_DUPLICATE_ID' })
  const hub = await createRegistry({}, { factories: [ctx => createConnectorsModule(ctx, { channels: [channel] })] })
  assert.deepEqual(hub.moduleIds(), ['connectors'])
  assert.equal((await hub.snapshot())[0].state.channels[0].state, 'stopped')
  await hub.close(); await hub.close()
  assert.equal(closes, 1)
})
