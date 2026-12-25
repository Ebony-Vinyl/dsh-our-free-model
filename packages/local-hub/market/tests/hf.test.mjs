import test from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { createHfClient, hfUrl, repoId, CACHE_TTL, README_BYTES, HF_TOKEN_KEY } from '../hf.mjs'

const directory = async dir => { await fs.mkdir(dir, { recursive: true }); return dir }
const json = (data, headers = {}) => new Response(JSON.stringify(data), { headers: { 'content-type': 'application/json', ...headers } })
test('mirror-first cache revalidates ETag, survives restart and serves stale offline', async t => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'market-hf-'))
  t.after(async () => { assert.match(path.basename(dataDir), /^market-hf-/); await fs.rm(dataDir, { recursive: true, force: true }) })
  let now = Date.now(), mode = 'fresh'; const calls = []
  const network = { fetch: async (url, init) => { calls.push({ url, init }); if (mode === 'offline') throw new Error('offline'); return mode === '304' ? new Response(null, { status: 304 }) : json([{ id: 'a/b' }], { ETag: '"v1"' }) } }
  const options = { dataDir, network, secureDirectory: directory, clock: () => now, retries: 0 }
  const client = await createHfClient(options)
  assert.equal((await client.search({ q: 'qwen' })).stale, false)
  await client.search({ q: 'qwen' }); assert.equal(calls.length, 1); assert.match(calls[0].url, /^https:\/\/hf-mirror.com/)
  now += CACHE_TTL.search + 1; mode = '304'
  await client.search({ q: 'qwen' }); assert.equal(calls[1].init.headers['If-None-Match'], '"v1"')
  await client.close(); const next = await createHfClient(options)
  await next.search({ q: 'qwen' }); assert.equal(calls.length, 2)
  now += CACHE_TTL.search + 1; mode = 'offline'
  const result = await next.search({ q: 'qwen' }); assert.equal(result.stale, true); assert.deepEqual(result.data, [{ id: 'a/b' }])
  assert.match(calls.at(-1).url, /^https:\/\/huggingface.co/); await next.close()
})
test('429 Retry-After is bounded and request cancellation never returns stale', async () => {
  const sleeps = []; let calls = 0
  const client = await createHfClient({ network: { fetch: async () => ++calls === 1 ? new Response(null, { status: 429, headers: { 'Retry-After': '999' } }) : json([]) }, sleep: async ms => { sleeps.push(ms) } })
  await client.search(); assert.deepEqual(sleeps, [5000]); assert.equal(calls, 2)
  const abort = new AbortController(); abort.abort()
  await assert.rejects(client.search({}, { signal: abort.signal })); await client.close()
})
test('official pagination Link yields only its opaque cursor and the next search stays on mirror', async () => {
  const calls = []
  const client = await createHfClient({ network: { fetch: async address => { calls.push(address); return json([], { Link: '<https://huggingface.co/api/models?search=qwen&cursor=opaque_cursor>; rel="next"' }) } } })
  const page = await client.search({ q: 'qwen' }); assert.equal(page.nextCursor, 'opaque_cursor')
  await client.search({ q: 'qwen', cursor: page.nextCursor })
  assert.ok(calls.every(address => new URL(address).hostname === 'hf-mirror.com')); await client.close()
})
test('optional token stays in Authorization and memory, and redirects strip it', async t => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'market-token-'))
  t.after(async () => { assert.match(path.basename(dataDir), /^market-token-/); await fs.rm(dataDir, { recursive: true, force: true }) })
  for (const host of ['cdn-lfs.hf.co', 'us.aws.cdn.hf.co', 'cas-bridge.xethub.hf.co', 'transfer.xethub.hf.co', 'region.transfer.xethub.hf.co']) {
    const calls = []; let now = Date.now(), redirect = false
    const client = await createHfClient({ dataDir, secureDirectory: directory, clock: () => now, origins: ['https://hf-mirror.com'], retries: 0,
      secrets: { get: key => { assert.equal(key, HF_TOKEN_KEY); return 'hf_fixture_private' } },
      network: { fetch: async (url, init) => {
        calls.push({ url, init })
        return redirect && new URL(url).hostname === 'hf-mirror.com'
          ? new Response(null, { status: 302, headers: { location: `https://${host}/readme?signature=fixture` } })
          : json({ id: 'a/b' }, { ETag: '"v1"' })
      } } })
    try {
      await client.detail('a/b'); now += CACHE_TTL.detail + 1; redirect = true
      assert.equal((await client.detail('a/b')).data.id, 'a/b'); assert.equal(calls.length, 3)
      assert.equal(calls[1].init.headers.Authorization, 'Bearer hf_fixture_private')
      assert.equal(calls[1].init.headers['If-None-Match'], '"v1"')
      assert.equal(new URL(calls[2].url).hostname, host)
      assert.equal(calls[2].init.headers.Authorization, undefined)
      assert.equal(calls[2].init.headers['If-None-Match'], undefined)
      assert.ok(calls.every(row => !row.url.includes('hf_fixture_private')))
      assert.deepEqual(await fs.readdir(dataDir), [])
    } finally { await client.close() }
  }
})
test('host policy, malformed IDs, response limits, malicious redirects and timeouts fail closed', async () => {
  const deniedHosts = ['evil.test', 'evil.hf.co', 'evil.xethub.hf.co.evil.test', 'notxethub.hf.co', 'xethub.hf.co', 'us.aws.cdn.hf.co.evil.test', 'other.aws.cdn.hf.co']
  for (const url of ['https://hf-mirror.com.evil.test/a', 'http://hf-mirror.com/a', 'https://a@hf-mirror.com/a', 'https://hf-mirror.com:444/a', ...deniedHosts.map(host => `https://${host}/a`)]) assert.throws(() => hfUrl(url))
  for (const id of ['../a', 'a/b/c', 'a/b..c', 'a%2fb']) assert.throws(() => repoId(id))
  const make = response => createHfClient({ origins: ['https://hf-mirror.com'], retries: 0, network: { fetch: async () => response() } })
  for (const host of deniedHosts) {
    const calls = []
    const redirect = await createHfClient({ origins: ['https://hf-mirror.com'], retries: 0, network: { fetch: async url => {
      calls.push(url); return new Response(null, { status: 302, headers: { Location: `https://${host}/a` } })
    } } })
    try { await assert.rejects(redirect.detail('a/b'), { code: 'HF_REDIRECT_DENIED' }); assert.equal(calls.length, 1) }
    finally { await redirect.close() }
  }
  const oversized = await make(() => new Response(' '.repeat(2 * 1024 ** 2 + 1)))
  await assert.rejects(oversized.detail('a/b'), { code: 'HF_RESPONSE_TOO_LARGE' }); await oversized.close()
  const readme = await make(() => new Response('x'.repeat(README_BYTES + 200)))
  const result = await readme.readme('a/b'); assert.equal(result.data.length, README_BYTES); assert.equal(result.truncated, true); await readme.close()
  const timeout = await createHfClient({ origins: ['https://hf-mirror.com'], timeoutMs: 10, retries: 0, network: { fetch: (_, init) => new Promise((resolve, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true })) } })
  const keep = setTimeout(() => {}, 100)
  try { await assert.rejects(timeout.detail('a/b'), { code: 'HF_UNAVAILABLE' }) } finally { clearTimeout(keep); await timeout.close() }
})
