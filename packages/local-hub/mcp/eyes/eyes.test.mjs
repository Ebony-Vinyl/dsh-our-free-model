import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { createEyesServer } from './index.mjs'
import { mcpClient, payload } from '../tests/client.mjs'
import { sandbox } from '../../agents/tests/sandbox.mjs'
import { inspectImage } from '../../vision/images.mjs'
import { png } from '../../vision/test-image.mjs'
test('eyes via MCP: consent, cache by image/question/scope, bounded data, paths and NOT_READY', async t => {
  const { home, root } = await sandbox('eyes'); await fs.mkdir(home)
  const file = path.join(home, 'image.png'); await fs.writeFile(file, png())
  const outside = path.join(root, 'outside.png'); await fs.writeFile(outside, png())
  let calls = 0
  const service = createEyesServer({ vision: { locality: 'local', revision: 'fake-v1', describe: async ({ image }) => {
    calls++; assert.equal(image.bytes.includes(Buffer.from('private-metadata')), false)
    return { description: 'A red pixel.', backend: 'test-vlm', privateField: 'never-public' }
  } } }, { instanceId: 'test', policy: { images: true, allowedRoots: [home] } })
  const client = await mcpClient(service); t.after(() => client.close())
  const first = await client.call('see_image', { path: file, question: 'Color?' })
  assert.equal(first.result.isError, false); assert.equal(payload(first).description, 'A red pixel.')
  assert.equal(payload(await client.call('see_image', { path: file, question: 'Color?' })).cacheHit, true); assert.equal(calls, 1)
  await client.call('see_image', { path: file, question: 'Text?' }); assert.equal(calls, 2)
  assert.equal(payload(await client.call('see_image', { path: outside, question: 'Color?' })).code, 'IMAGE_PATH_DENIED')
  assert.equal(payload(await client.call('see_screen', { question: 'Screen?' })).code, 'PERMISSION_REQUIRED')
  assert.equal(payload(await client.call('describe_clipboard')).code, 'PERMISSION_REQUIRED')
  assert.equal(payload(await client.call('see_image', { url: 'https://127.0.0.1/private', question: 'Color?' })).code, 'URL_DENIED')
  assert.equal(JSON.stringify(first).includes('never-public'), false)
  const unavailable = await mcpClient(createEyesServer({}, { instanceId: 'empty', policy: { images: true } })); t.after(() => unavailable.close())
  assert.equal(payload(await unavailable.call('see_image', { path: file, question: 'Color?' })).code, 'NOT_READY')
  assert.throws(() => inspectImage(Buffer.alloc(10 * 1024 * 1024 + 1)), { code: 'IMAGE_TOO_LARGE' })
  const dimensionsBomb = png(); dimensionsBomb.writeUInt32BE(100_000, 16)
  assert.throws(() => inspectImage(dimensionsBomb), { code: 'IMAGE_TOO_LARGE' })
  const denied = await mcpClient(createEyesServer({ vision: { locality: 'local', describe: async () => {} } }, { instanceId: 'no-consent' })); t.after(() => denied.close())
  assert.equal(payload(await denied.call('see_image', { path: file, question: 'Color?' })).code, 'PERMISSION_REQUIRED')
})
