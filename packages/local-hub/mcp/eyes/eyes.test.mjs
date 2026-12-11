import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { deflateSync } from 'node:zlib'
import { createEyesServer } from './index.mjs'
import { mcpClient, payload } from '../tests/client.mjs'
import { sandbox } from '../../agents/tests/sandbox.mjs'
import { inspectImage } from '../../vision/images.mjs'

// Small valid RGBA PNG synthesized locally; no downloaded image fixtures.
function crc32(bytes) { let crc = 0xffffffff; for (const value of bytes) { crc ^= value; for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0) }; return (crc ^ 0xffffffff) >>> 0 }
function chunk(type, bytes) { const output = Buffer.alloc(bytes.length + 12); output.writeUInt32BE(bytes.length); output.write(type, 4); bytes.copy(output, 8); output.writeUInt32BE(crc32(output.subarray(4, -4)), output.length - 4); return output }
export function png() {
  const header = Buffer.alloc(13); header.writeUInt32BE(1); header.writeUInt32BE(1, 4); header[8] = 8; header[9] = 6
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header), chunk('tEXt', Buffer.from('Author\0private-metadata')), chunk('IDAT', deflateSync(Buffer.from([0, 255, 0, 0, 255]))), chunk('IEND', Buffer.alloc(0))])
}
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
