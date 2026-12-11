import test from 'node:test'
import assert from 'node:assert/strict'
import { deflateSync } from 'node:zlib'
import { createVisionProxy } from './proxy.mjs'

// Header-valid deterministic fixture; backend is a fake and no decoder runs.
const header = Buffer.alloc(13); header.writeUInt32BE(1); header.writeUInt32BE(1, 4); header[8] = 8; header[9] = 6
const chunk = (name, value) => { const bytes = Buffer.alloc(value.length + 12); bytes.writeUInt32BE(value.length); bytes.write(name, 4); value.copy(bytes, 8); return bytes }
const image = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header), chunk('IDAT', deflateSync(Buffer.from([0, 255, 0, 0, 255]))), chunk('IEND', Buffer.alloc(0))]).toString('base64')
const dataUrl = `data:image/png;base64,${image}`

test('OpenAI and Responses proxy preserve text/tools, opt in only, cache and error visibly', async () => {
  let calls = 0
  const proxy = createVisionProxy({ vision: { locality: 'local', revision: 'test-v1', describe: async () => { calls++; return { description: 'A red pixel.' } } } }, { images: true })
  const original = { messages: [{ role: 'user', content: [{ type: 'text', text: 'What is this?' }, { type: 'image_url', image_url: { url: dataUrl } }] }, { role: 'assistant', content: null, tool_calls: [{ id: 'call-1', function: { arguments: '{"keep":"exact"}' } }] }, { role: 'tool', tool_call_id: 'call-1', content: 'result' }] }
  const options = { enabled: true, targetVision: false, scope: 'agent-a' }
  assert.equal((await proxy.transform(original)).request, original)
  assert.equal((await proxy.transform(original, { ...options, targetVision: null })).request, original)
  const output = await proxy.transform(original, options)
  assert.equal(output.images, 1); assert.equal(output.request.messages[0].content[1].type, 'text')
  assert.deepEqual(output.request.messages.slice(1), original.messages.slice(1)); assert.equal(original.messages[0].content[1].type, 'image_url')
  await proxy.transform(original, options); assert.equal(calls, 1)
  const response = await proxy.transform({ input: [{ role: 'user', content: [{ type: 'input_image', image_url: dataUrl }] }, { type: 'function_call', arguments: 'keep exact' }] }, { ...options, format: 'responses' })
  assert.equal(response.request.input[0].content[0].type, 'input_text'); assert.equal(response.request.input[1].arguments, 'keep exact')
  await assert.rejects(proxy.transform({ input: [{ role: 'user', content: [{ type: 'input_image', file_id: 'private-file' }] }] }, { ...options, format: 'responses' }), { code: 'UNSUPPORTED' })
  await assert.rejects(createVisionProxy({}, { images: true }).transform(original, options), { code: 'NOT_READY' })
})

test('Anthropic nested tool results retain pairing and signed thinking while invalidating image cache control', async () => {
  const proxy = createVisionProxy({ vision: { locality: 'local', describe: async () => ({ description: 'A red pixel.' }) } }, { images: true })
  const input = { system: 'Keep system.', messages: [{ role: 'assistant', content: [{ type: 'thinking', thinking: 'exact', signature: 'signed' }, { type: 'tool_use', id: 't1', name: 'draw', input: {} }] }, { role: 'user', cache_control: { type: 'ephemeral' }, content: [{ type: 'tool_result', tool_use_id: 't1', cache_control: { type: 'ephemeral' }, content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: image } }] }] }] }
  const result = await proxy.transform(input, { enabled: true, targetVision: false, format: 'anthropic', scope: 'test' })
  assert.deepEqual(result.request.messages[0], input.messages[0]); assert.equal(result.request.system, input.system)
  assert.equal(result.request.messages[1].cache_control, undefined)
  assert.equal(result.request.messages[1].content[0].tool_use_id, 't1')
  assert.equal(result.request.messages[1].content[0].cache_control, undefined)
  assert.equal(result.request.messages[1].content[0].content[0].type, 'text')
})
