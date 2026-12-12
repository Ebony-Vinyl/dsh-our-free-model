import test from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { createHash } from 'node:crypto'
import { createDownloadService } from '../../downloads/index.mjs'
import { MARKET_REDIRECT_HOSTS } from '../normalize.mjs'

const sha = data => createHash('sha256').update(data).digest('hex')
async function fixture(t) {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'market-download-')), bytes = Buffer.from('gguf-fixture'.repeat(4096))
  let drop = true, corrupt = false, redirect = false; const requests = [], services = []
  const file = { name: 'sub/model.gguf', size: bytes.length, sha256: sha(bytes), urls: ['https://hf-mirror.com/a/b/resolve/abc/model.gguf'], redirectHosts: [...MARKET_REDIRECT_HOSTS] }
  const network = { fetch: async (address, init) => {
    const headers = new Headers(init.headers); requests.push({ address, method: init.method, range: headers.get('range'), authorization: headers.get('authorization') })
    if (redirect && new URL(address).hostname === 'hf-mirror.com') return new Response(null, { status: 302, headers: { Location: `https://${redirect}/file?signature=fixture` } })
    if (init.method === 'HEAD') return new Response(null, { headers: { 'Content-Length': String(bytes.length), ETag: '"v1"' } })
    const match = headers.get('range')?.match(/^bytes=(\d+)-(\d+)$/), start = match ? Number(match[1]) : 0, end = match ? Number(match[2]) : bytes.length - 1
    if (drop && start >= 4096) throw new Error('fixture-offline')
    return new Response((corrupt ? Buffer.alloc(bytes.length, 1) : bytes).subarray(start, end + 1), { status: match ? 206 : 200,
      headers: { 'Content-Range': `bytes ${start}-${end}/${bytes.length}`, ETag: '"v1"', 'content-type': 'application/octet-stream' } })
  } }
  const create = async more => {
    const service = await createDownloadService({ dataDir, catalog: { get: () => ({ files: [file] }), isTrusted: () => false }, network,
      secureDirectory: async dir => { await fs.mkdir(dir, { recursive: true }); return dir }, statfs: async () => ({ bavail: 1e8, bsize: 4096 }),
      segmentBytes: 4096, transportOptions: { retries: 0 }, ...more })
    services.push(service); return service
  }
  t.after(async () => { for (const service of services) await service.close(); assert.match(path.basename(dataDir), /^market-download-/); await fs.rm(dataDir, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 }) })
  return { dataDir, bytes, file, requests, create, set: options => { ({ drop = drop, corrupt = corrupt, redirect = redirect } = options) } }
}
test('external resume survives restart, uses B1 transport and retains catalog fail-closed', async t => {
  const f = await fixture(t), first = await f.create()
  await assert.rejects(first.ensureExternal({ files: [f.file] }))
  assert.equal((await first.list())[0].progress.done, 4096)
  await first.close(); f.set({ drop: false }); f.requests.length = 0
  const next = await f.create(), result = await next.ensureExternal({ files: [f.file] })
  assert.equal(result.files[0].sha256, f.file.sha256); assert.deepEqual(await fs.readFile(result.files[0].path), f.bytes)
  assert.ok(!f.requests.some(row => row.range === 'bytes=0-4095'))
  await assert.rejects(next.ensure({ entryId: 'builtin' }), { code: 'DL_CATALOG_UNTRUSTED' })
})
test('non-LFS computes hash with explicit missing upstream warning; LFS mismatch is quarantined', async t => {
  const f = await fixture(t), service = await f.create(); f.set({ drop: false })
  const result = await service.ensureExternal({ files: [{ ...f.file, name: 'config.json', sha256: null }] })
  assert.equal(result.files[0].sha256, sha(f.bytes)); assert.equal(result.files[0].upstreamSha256, null)
  assert.deepEqual(result.files[0].warnings, ['UPSTREAM_SHA256_UNAVAILABLE'])
  assert.equal(path.basename(result.files[0].path), sha(f.bytes))
  await assert.rejects(service.ensureExternal({ files: [{ ...f.file, isLfs: true, sha256: null }] }), { code: 'DL_INVALID_INPUT' })
  f.set({ corrupt: true })
  await assert.rejects(service.ensureExternal({ files: [{ ...f.file, sha256: 'a'.repeat(64) }] }), { code: 'DL_HASH_MISMATCH' })
})
test('external URLs/names/disk guards reject before I/O, Bearer strips on CDN redirects', async t => {
  const denied = await fixture(t), service = await denied.create(); denied.set({ drop: false })
  const deniedHosts = ['evil.test', 'evil.xethub.hf.co.evil.test', 'notxethub.hf.co', 'xethub.hf.co', 'us.aws.cdn.hf.co.evil.test']
  for (const override of [{ name: '../escape' }, { urls: ['https://evil.test/file'] }, ...deniedHosts.map(host => ({ redirectHosts: [host] }))]) await assert.rejects(service.ensureExternal({ files: [{ ...denied.file, ...override }] }), { code: 'DL_INVALID_INPUT' })
  assert.equal(denied.requests.length, 0)
  for (const host of [...deniedHosts, 'unlisted.xethub.hf.co']) {
    denied.requests.length = 0; denied.set({ redirect: host })
    await assert.rejects(service.ensureExternal({ files: [denied.file], token: 'hf_fixture_private' }), { code: 'DL_REDIRECT_DENIED' })
    assert.ok(denied.requests.length > 0 && denied.requests.every(row => new URL(row.address).hostname === 'hf-mirror.com'))
  }
  for (const host of ['cdn-lfs.hf.co', 'us.aws.cdn.hf.co', 'cas-bridge.xethub.hf.co', 'transfer.xethub.hf.co']) {
    const f = await fixture(t), download = await f.create(); f.set({ drop: false, redirect: host })
    await download.ensureExternal({ files: [f.file], token: 'hf_fixture_private' })
    assert.ok(f.requests.some(row => row.authorization === 'Bearer hf_fixture_private'))
    const cdn = f.requests.filter(row => new URL(row.address).hostname === host)
    assert.ok(cdn.some(row => row.method === 'HEAD') && cdn.some(row => row.method === 'GET'))
    assert.ok(cdn.every(row => row.authorization === null))
    const journals = (await fs.readdir(path.join(f.dataDir, 'downloads'))).filter(name => name.endsWith('.json'))
    for (const name of journals) assert.ok(!(await fs.readFile(path.join(f.dataDir, 'downloads', name), 'utf8')).includes('hf_fixture_private'))
  }
})
test('shard layout preserves filenames in a verified owned directory and accounts for its disk use', async t => {
  const f = await fixture(t), service = await f.create(); f.set({ drop: false })
  const result = await service.ensureExternal({ files: [{ ...f.file, name: 'model-Q4_K_M-00001-of-00002.gguf' }, { ...f.file, name: 'model-Q4_K_M-00002-of-00002.gguf' }] })
  const layout = await service.resolveExternalLayout(result.files)
  assert.equal(layout.files.length, 2)
  assert.equal(path.dirname(layout.files[0].path), path.dirname(layout.files[1].path))
  assert.equal(path.basename(layout.files[1].path), 'model-Q4_K_M-00002-of-00002.gguf')
  assert.deepEqual(await fs.readFile(layout.files[0].path), f.bytes)
  await fs.writeFile(layout.files[0].path, 'tampered')
  await assert.rejects(service.resolveExternalLayout(result.files), { code: 'DL_HASH_MISMATCH' })
})
