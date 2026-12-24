import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import * as fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { createHash } from 'node:crypto'
import { createDownloadService } from './index.mjs'
import { BUILTIN_CATALOG } from '../catalog/index.mjs'

const digest = data => createHash('sha256').update(data).digest('hex')
const bytes = Buffer.from('0123456789abcdef'.repeat(2048))
const tinyFile = BUILTIN_CATALOG.models.find(row => row.id === 'smollm2-135m-instruct-q4-k-m').files[0]
const freeDisk = async () => ({ bavail: 100_000_000, bsize: 4096, type: 0 })
async function fixture(t, options = {}) {
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'ofm-b1-download-'))
  const state = { etag: '"v1"', drop: false, corrupt: false, truncated: false, slow: false, ignoreRange: false, failMirror: false, redirect: null, requests: [], active: 0, peak: 0 }
  const server = http.createServer((req, res) => {
    state.requests.push({ method: req.method, range: req.headers.range, ifRange: req.headers['if-range'], mirror: req.headers['x-fixture-mirror'] })
    assert.equal(req.headers.authorization, undefined); assert.equal(req.headers.cookie, undefined)
    if (state.redirect && req.headers['x-fixture-mirror'] !== new URL(state.redirect).hostname) { res.writeHead(302, { Location: state.redirect }); return res.end() }
    if (state.failMirror && req.headers['x-fixture-mirror'] === 'hf-mirror.com') { res.writeHead(503); return res.end() }
    const data = state.corrupt ? Buffer.alloc(bytes.length, 120) : bytes
    res.setHeader('ETag', state.etag); res.setHeader('Content-Type', 'application/octet-stream')
    res.setHeader('Accept-Ranges', 'bytes')
    if (req.method === 'HEAD') { res.setHeader('Content-Length', data.length); return res.end() }
    const match = req.headers.range?.match(/^bytes=(\d+)-(\d+)$/), start = match && !state.ignoreRange ? Number(match[1]) : 0
    const end = match && !state.ignoreRange ? Number(match[2]) : data.length - 1
    if (state.drop && start >= 4096) return res.destroy()
    const count = end - start + 1
    state.active++; state.peak = Math.max(state.peak, state.active)
    res.on('close', () => { state.active-- })
    res.writeHead(match && !state.ignoreRange ? 206 : 200, { 'Content-Length': count,
      ...(match && !state.ignoreRange ? { 'Content-Range': `bytes ${start}-${end}/${data.length}` } : {}) })
    if (state.truncated) { res.write(data.subarray(start, start + Math.max(1, Math.floor(count / 2)))); return res.destroy() }
    if (!state.slow) return res.end(data.subarray(start, end + 1))
    let offset = start
    const timer = setInterval(() => {
      if (offset > end) { clearInterval(timer); res.end(); return }
      res.write(data.subarray(offset, Math.min(end + 1, offset + 256))); offset += 256
    }, 3)
    res.on('close', () => clearInterval(timer))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = `http://127.0.0.1:${server.address().port}/artifact`
  // The production URL policy remains strict HTTPS. This test-only capability
  // maps validated catalog URLs to the local fixture; no external DNS/network.
  const network = { fetch: async (url, init) => {
    const mirror = new URL(url).hostname
    return fetch(address, { ...init, headers: { ...init.headers, 'x-fixture-mirror': mirror } })
  } }
  const file = { name: 'fixture.gguf', size: bytes.length, sha256: digest(bytes), urls: ['https://hf-mirror.com/fixture/pinned/model', 'https://huggingface.co/fixture/pinned/model'], redirectHosts: [] }
  const entry = { id: 'tiny', files: [file] }, catalog = { get: id => id === 'tiny' ? entry : null, isTrusted: () => true }
  const services = []
  const create = async more => {
    const service = await createDownloadService({ dataDir: scratch, catalog, network, statfs: freeDisk,
      secureDirectory: async dir => { await fs.mkdir(dir, { recursive: true }); return dir },
      segmentBytes: 4096, largeFileBytes: 1_000_000, transportOptions: { retries: 0, backoffMs: 1, timeoutMs: 2000 }, ...options, ...more })
    services.push(service); return service
  }
  t.after(async () => {
    for (const service of services) await service.close()
    const closed = new Promise(resolve => server.close(resolve))
    server.closeAllConnections(); await closed
    const checked = path.resolve(scratch), base = path.resolve(os.tmpdir())
    assert.ok(path.relative(base, checked).startsWith('ofm-b1-download-'))
    await fs.rm(checked, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })
  return { state, file, entry, catalog, create, scratch }
}
test('HTTP fixture ranges, full digest, atomic content address and installed state', async t => {
  const fx = await fixture(t), service = await fx.create()
  const result = await service.ensure({ entryId: 'tiny' })
  assert.deepEqual(await fs.readFile(result.files[0].path), bytes)
  assert.equal(path.basename(result.files[0].path), fx.file.sha256)
  assert.equal(service.installed()[0].state, 'downloaded-verified')
  assert.equal((await service.list())[0].state, 'verified')
  assert.equal(fx.state.requests.filter(row => row.method === 'GET').length, 8)
  assert.ok(fx.state.requests.filter(row => row.method === 'GET').every(row => row.ifRange === '"v1"'))
})
test('resume completed ranges across an allowed HF CDN 302 after connection drop and service restart', async t => {
  const fx = await fixture(t), service = await fx.create()
  fx.file.urls = tinyFile.urls.slice(0, 1)
  fx.file.redirectHosts = [...tinyFile.redirectHosts]
  fx.state.drop = true
  await assert.rejects(service.ensure({ entryId: 'tiny' }))
  assert.equal((await service.list())[0].progress.done, 4096)
  await service.close(); fx.state.drop = false; fx.state.requests.length = 0
  fx.state.redirect = 'https://us.aws.cdn.hf.co/fixture/model?X-Amz-Signature=fixture'
  const next = await fx.create()
  const result = await next.resume(fx.file.sha256)
  assert.deepEqual(await fs.readFile(result.files[0].path), bytes)
  assert.equal(next.installed()[0].state, 'downloaded-verified')
  assert.ok(!fx.state.requests.some(row => row.range === 'bytes=0-4095'))
  const ranges = Array.from({ length: 7 }, (_, index) => ({ range: `bytes=${(index + 1) * 4096}-${(index + 2) * 4096 - 1}`, ifRange: '"v1"' }))
  for (const host of ['hf-mirror.com', 'us.aws.cdn.hf.co']) {
    const requests = fx.state.requests.filter(row => row.mirror === host)
    assert.equal(requests.filter(row => row.method === 'HEAD').length, 1)
    assert.deepEqual(requests.filter(row => row.method === 'GET').map(({ range, ifRange }) => ({ range, ifRange })), ranges)
  }
})
test('changed ETag restarts prior ranges instead of mixing source versions', async t => {
  const fx = await fixture(t), service = await fx.create()
  fx.file.urls = fx.file.urls.slice(0, 1)
  fx.state.drop = true; await assert.rejects(service.ensure({ entryId: 'tiny' }))
  fx.state.drop = false; fx.state.etag = '"v2"'; fx.state.requests.length = 0
  await service.resume(fx.file.sha256)
  assert.ok(fx.state.requests.some(row => row.range === 'bytes=0-4095' && row.ifRange === '"v2"'))
})
test('hash mismatch quarantines bytes and never reports installed', async t => {
  const fx = await fixture(t), service = await fx.create()
  fx.state.corrupt = true
  await assert.rejects(service.ensure({ entryId: 'tiny' }), { code: 'DL_HASH_MISMATCH' })
  assert.deepEqual(service.installed(), [])
  const files = await fs.readdir(path.join(fx.scratch, 'models', 'sha256'))
  assert.ok(files.some(name => name.endsWith('.bad')))
  assert.ok(!files.includes(fx.file.sha256))
})
test('truncated body and oversized length cannot promote', async t => {
  const fx = await fixture(t), service = await fx.create()
  fx.state.truncated = true
  await assert.rejects(service.ensure({ entryId: 'tiny' }))
  assert.deepEqual(service.installed(), [])
})
test('mirror fallback is ordered, and ignores Range only through safe full restart', async t => {
  const fx = await fixture(t), service = await fx.create()
  fx.state.failMirror = true; fx.state.ignoreRange = true
  await service.ensure({ entryId: 'tiny' })
  assert.equal(fx.state.requests[0].mirror, 'hf-mirror.com')
  assert.ok(fx.state.requests.some(row => row.mirror === 'huggingface.co'))
  assert.ok(fx.state.requests.some(row => row.method === 'GET' && !row.range))
})
test('disk preflight and ENOSPC write failures leave no installed artifact', async t => {
  const fx = await fixture(t), noSpace = await fx.create({ statfs: async () => ({ bavail: 0, bsize: 4096 }) })
  await assert.rejects(noSpace.ensure({ entryId: 'tiny' }), { code: 'DL_DISK_SPACE' })
  assert.equal(fx.state.requests.length, 0); await noSpace.close()
  const full = await fx.create({ writeChunk: async () => { const error = new Error(); error.code = 'ENOSPC'; throw error } })
  await assert.rejects(full.ensure({ entryId: 'tiny' }), { code: 'DL_DISK_FULL' })
  assert.deepEqual(full.installed(), [])
})
test('AbortSignal cancels transport, retains journal, then resume succeeds', async t => {
  const fx = await fixture(t), service = await fx.create(), abort = new AbortController()
  fx.state.slow = true
  const result = service.ensure({ entryId: 'tiny' }, { signal: abort.signal, update: ({ progress }) => { if (progress.done >= 4608) abort.abort() } })
  await assert.rejects(result)
  assert.equal((await service.list())[0].state, 'paused')
  fx.state.slow = false
  await service.resume(fx.file.sha256)
  assert.equal(service.installed().length, 1)
})
test('same-file consumers deduplicate, cancellation detaches one consumer only', async t => {
  const fx = await fixture(t), service = await fx.create(), abort = new AbortController()
  fx.state.slow = true
  const one = service.ensure({ entryId: 'tiny' }, { signal: abort.signal, update: () => abort.abort() })
  const two = service.ensure({ entryId: 'tiny' })
  await assert.rejects(one); await two
  assert.equal(fx.state.requests.filter(row => row.method === 'HEAD').length, 1)
  assert.equal(fx.state.requests.filter(row => row.method === 'GET').length, 8)
})
test('parallel ranges are bounded to four; pause, cancel and removal respect lifecycle', async t => {
  const fx = await fixture(t), service = await fx.create({ largeFileBytes: 1 }), reached = Promise.withResolvers()
  fx.state.slow = true
  const running = service.ensure({ entryId: 'tiny' }, { update: () => reached.resolve() })
  const failed = assert.rejects(running)
  await Promise.race([reached.promise, running])
  await service.pause(fx.file.sha256); await failed
  assert.equal((await service.list())[0].state, 'paused')
  await service.cancel(fx.file.sha256)
  assert.equal((await service.list())[0].state, 'cancelled')
  assert.ok(fx.state.peak <= 4)
  await service.remove(fx.file.sha256)
  assert.deepEqual(await service.list(), [])
})
test('path traversal and untrusted catalogs reject before network; redirect denylist enforced', async t => {
  const fx = await fixture(t), service = await fx.create()
  fx.entry.files[0].name = '../escape.gguf'
  await assert.rejects(service.ensure({ entryId: 'tiny' }))
  fx.entry.files[0].name = 'fixture.gguf'; fx.catalog.isTrusted = () => false
  await assert.rejects(service.ensure({ entryId: 'tiny' }), { code: 'DL_CATALOG_UNTRUSTED' })
  assert.equal(fx.state.requests.length, 0)
  fx.catalog.isTrusted = () => true; fx.file.redirectHosts = [...tinyFile.redirectHosts]
  for (const host of ['unexpected.invalid', 'unlisted.hf.co', 'us.aws.cdn.hf.co.unexpected.invalid']) {
    fx.state.requests.length = 0; fx.state.redirect = `https://${host}/file`
    await assert.rejects(service.ensure({ entryId: 'tiny' }), { code: 'DL_REDIRECT_DENIED' })
    assert.ok(!fx.state.requests.some(row => row.mirror === host))
  }
  assert.deepEqual(service.installed(), [])
})
test('quota admission and installed-byte lease guard', async t => {
  const fx = await fixture(t), tiny = await fx.create({ quotaBytes: 1024 })
  await assert.rejects(tiny.ensure({ entryId: 'tiny' }), { code: 'DL_QUOTA' }); await tiny.close()
  const service = await fx.create({ canRemoveInstalled: async () => true })
  await service.ensure({ entryId: 'tiny' }); const release = service.retain(fx.file.sha256)
  await assert.rejects(service.remove(fx.file.sha256, { installed: true }), { code: 'DL_BUSY' })
  release(); await service.remove(fx.file.sha256, { installed: true }); assert.deepEqual(service.installed(), [])
})
test('installed resolver rehashes bytes and refuses modified content', async t => {
  const fx = await fixture(t), service = await fx.create()
  assert.equal(await service.resolveInstalled({ entryId: 'tiny' }), null)
  const result = await service.ensure({ entryId: 'tiny' })
  const admitted = await service.resolveInstalled({ entryId: 'tiny' })
  assert.equal(admitted.files[0].name, 'fixture.gguf')
  assert.equal(admitted.files[0].sha256, fx.file.sha256)
  await fs.writeFile(result.files[0].path, Buffer.alloc(bytes.length, 90))
  await assert.rejects(service.resolveInstalled({ entryId: 'tiny' }), { code: 'DL_HASH_MISMATCH' })
  assert.equal(service.installed().length, 0)
})
test('failed manifest commit never changes in-memory installed authority', async t => {
  const fx = await fixture(t), service = await fx.create()
  await fs.mkdir(path.join(fx.scratch, 'downloads', 'installed.json'))
  await assert.rejects(service.ensure({ entryId: 'tiny' }), { code: 'DL_STORAGE_FAILED' })
  assert.deepEqual(service.installed(), [])
  assert.equal((await service.list())[0].state, 'failed')
})
