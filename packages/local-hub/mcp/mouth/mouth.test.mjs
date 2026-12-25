import test from 'node:test'
import assert from 'node:assert/strict'
import { createMouthServer } from './index.mjs'
import { mcpClient, payload } from '../tests/client.mjs'

test('mouth uses actual MCP handshake/tools/resources with an injected port and private session', async t => {
  const spoken = [], stopped = []
  const service = createMouthServer({ voice: {
    listVoices: async () => [{ id: 'local-en', language: 'en-US', referencePath: 'never-public' }],
    speak: async input => { spoken.push(input); return { utteranceId: 'utterance-1', debug: 'never-public' } },
    stop: async input => { stopped.push(input) },
  } }, { instanceId: 'sandbox' })
  const client = await mcpClient(service); t.after(() => client.close())
  assert.equal((await client.request('tools/list').result).result.tools.length, 5)
  assert.equal((await client.call('list_voices')).result.isError, false)
  assert.equal(JSON.stringify(await client.call('list_voices')).includes('never-public'), false)
  await client.call('set_voice', { voiceId: 'local-en' })
  assert.deepEqual(payload(await client.call('speak', { text: 'The sandbox test is ready.' })), { utteranceId: 'utterance-1' })
  assert.equal(spoken[0].voiceId, 'local-en')
  await client.call('stop'); assert.equal(stopped[0].scope, spoken[0].scope)
  const resources = (await client.request('resources/list').result).result.resources
  assert.equal(resources[0].uri, 'ofm-resource://ofm-mouth-voices')
  const bytes = (await client.request('resources/read', { uri: resources[0].uri }).result).result.contents[0].blob
  assert.equal(JSON.parse(Buffer.from(bytes, 'base64').toString()).voices[0].id, 'local-en')
  assert.equal((await client.call('speak', { text: 'x'.repeat(1001) })).result.isError, true)
})

test('mouth NOT_READY and cancel are honest and errors never echo port details', async t => {
  const unavailable = await mcpClient(createMouthServer({}, { instanceId: 'none' })); t.after(() => unavailable.close())
  assert.equal((await unavailable.request('tools/list').result).result.tools.length, 5)
  assert.equal(payload(await unavailable.call('speak', { text: 'Hello.' })).code, 'NOT_READY')
  let entered; const ready = new Promise(resolve => { entered = resolve }); let cancelled = false
  const client = await mcpClient(createMouthServer({ voice: {
    speak: async ({ signal }) => { entered(); await new Promise((resolve, reject) => signal.addEventListener('abort', () => { cancelled = true; reject(new Error('private-provider-details')) }, { once: true })) },
    stop: async () => {},
  } }, { instanceId: 'cancel' })); t.after(() => client.close())
  const call = client.request('tools/call', { name: 'ofm-mouth/speak', arguments: { text: 'Hello.' } })
  await ready; client.notify('notifications/cancelled', { requestId: call.id })
  const response = await call.result
  assert.ok(cancelled); assert.equal(JSON.stringify(response).includes('private-provider-details'), false)
  assert.ok(response.error || response.result.isError)
})
