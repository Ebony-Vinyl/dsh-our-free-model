import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { png } from './test-image.mjs'
import { inspectImage, loadImage } from './images.mjs'
import { createVisionDescriber } from './describe.mjs'
import { sandbox } from '../agents/tests/sandbox.mjs'

test('PNG strict parsing rejects CRC corruption/trailing data, strips metadata, and refuses path links', async () => {
  const bytes = png(), checked = inspectImage(bytes, 'image/png')
  assert.equal(checked.transformed, true); assert.ok(checked.bytes.length < bytes.length)
  const broken = Buffer.from(bytes); broken[broken.length - 1] ^= 1
  assert.throws(() => inspectImage(broken), { code: 'IMAGE_TYPE_DENIED' })
  assert.throws(() => inspectImage(Buffer.concat([bytes, Buffer.from('trailing')])), { code: 'IMAGE_TYPE_DENIED' })
  assert.throws(() => inspectImage(bytes, 'image/jpeg'), { code: 'IMAGE_TYPE_DENIED' })
  const { home, root } = await sandbox('image-safety'); await fs.mkdir(home)
  const target = path.join(root, 'outside'); await fs.mkdir(target); await fs.writeFile(path.join(target, 'picture.png'), bytes)
  await fs.symlink(target, path.join(home, 'link'), process.platform === 'win32' ? 'junction' : 'dir')
  await assert.rejects(loadImage({ path: path.join(home, 'link', 'picture.png') }, {}, { allowedRoots: [home] }), { code: 'IMAGE_PATH_DENIED' })
})

test('URL images require allowlisted HTTPS and policy transport, enforce response bounds and no redirects', async () => {
  const bytes = png(), policy = { remoteHosts: ['images.example.invalid'] }
  let calls = 0
  const ctx = { network: { fetchImage: async (url, options) => { calls++; assert.equal(options.redirect, 'error'); return new Response(bytes, { headers: { 'content-type': 'image/png' } }) } } }
  assert.equal((await loadImage({ url: 'https://images.example.invalid/red.png' }, ctx, policy)).width, 1)
  for (const url of ['http://images.example.invalid/red.png', 'https://127.0.0.1/x', 'https://[::1]/x', 'https://user:pass@images.example.invalid/x', 'https://localhost/x', 'https://outside.example.invalid/x']) await assert.rejects(loadImage({ url }, ctx, policy), { code: 'URL_DENIED' })
  assert.equal(calls, 1)
  await assert.rejects(loadImage({ url: 'https://images.example.invalid/x' }, {}, policy), { code: 'NOT_READY' })
  const redirect = { network: { fetchImage: async () => ({ status: 302, headers: {}, body: null }) } }
  await assert.rejects(loadImage({ url: 'https://images.example.invalid/x' }, redirect, policy), { code: 'URL_DENIED' })
  await assert.rejects(loadImage({ url: 'https://images.example.invalid/x' }, ctx, policy, undefined, 10), { code: 'IMAGE_TOO_LARGE' })
})

test('description caches are question/scope/revision/TTL bound and cloud needs a separate opt-in', async () => {
  let now = 0, calls = 0
  const ctx = { clock: () => now, vision: { locality: 'local', revision: 'one', describe: async () => { calls++; return { description: 'A red pixel.' } } } }
  const source = { bytes: png() }, port = createVisionDescriber(ctx, { images: true })
  await port.describe(source, { scope: 'a', question: 'Color?' })
  assert.equal((await port.describe(source, { scope: 'a', question: 'Color?' })).cacheHit, true)
  await port.describe(source, { scope: 'b', question: 'Color?' }); await port.describe(source, { scope: 'a', question: 'Text?' }); assert.equal(calls, 3)
  now = 600_001; await port.describe(source, { scope: 'a', question: 'Color?' }); assert.equal(calls, 4)
  ctx.vision.revision = 'two'; await port.describe(source, { scope: 'a', question: 'Color?' }); assert.equal(calls, 5)
  ctx.vision.locality = 'cloud'; await assert.rejects(port.describe(source), { code: 'PERMISSION_REQUIRED' })
})
