/**
 * Regression suite for issue #1241: every non-2xx or early-exit fetch response
 * must cancel or consume its body so Node 24's bundled undici never leaves a
 * paused parser hanging when the remote socket closes (`assert(!this.paused)`).
 *
 * Run: node scripts/response-body-cleanup-test.mjs
 */
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { downloadManifest, stageRelease, signManifest, parseManifest } from '../src/updater.js'
import { fetchFeed } from '../src/feed.js'
import { createPickStats } from '../src/picks.js'
import { detectEgress } from '../src/probe.js'
import { laneProxyEcho } from '../src/egress.js'
import { createMagpieModels } from '../src/magpie-models.js'
import { readSeries, readPerf } from '../src/model-test.js'
import { compressWithHeadroom, probeHeadroom } from '../src/token-saver/headroom.js'
import { createEacLoginPoller } from '../src/eac-login.js'
import { createExtensionRuntime } from '../src/extensions.js'
import { fetchKiloListing } from '../src/kilo.js'
import { createWorkbenchProxy } from '../src/magpie/host-proxy.mjs'
import { createStandaloneEac } from '../packages/standalone/eac.mjs'

let failures = 0
async function check(name, fn) {
  try {
    await fn()
    console.log(`ok   ${name}`)
  } catch (error) {
    failures += 1
    console.log(`FAIL ${name} — ${error?.message ?? error}`)
  }
}

/**
 * Create a real Web Response backed by a ReadableStream that records whether
 * its body was either fully consumed or cancelled.
 */
function makeTracker() {
  const records = []
  function makeResponse(status, body = 'x'.repeat(8192), headers = {}) {
    const record = { status, consumed: false, cancelled: false }
    records.push(record)
    const encoded = typeof body === 'string' ? Buffer.from(body, 'utf8') : Buffer.from(body)
    const stream = new ReadableStream({
      pull(controller) {
        record.consumed = true
        if (encoded.length > 0) controller.enqueue(encoded)
        controller.close()
      },
      cancel() { record.cancelled = true },
    }, { highWaterMark: 0 })
    // Fetch's Response constructor rejects null-body statuses (e.g. 304) with a
    // non-null stream, while undici can still attach a stream to the response.
    if (status === 204 || status === 205 || status === 304) {
      return {
        ok: false,
        status,
        headers: new Headers(headers),
        body: stream,
        async text() { record.consumed = true; return '' },
        async json() { record.consumed = true; return null },
        async arrayBuffer() { record.consumed = true; return new ArrayBuffer(0) },
      }
    }
    const response = new Response(stream, { status, headers })
    // Track text()/json()/arrayBuffer() consumption via body reader lock or cancel.
    const originalText = response.text.bind(response)
    response.text = async () => { record.consumed = true; return originalText() }
    const originalJson = response.json.bind(response)
    response.json = async () => { record.consumed = true; return originalJson() }
    const originalArrayBuffer = response.arrayBuffer.bind(response)
    response.arrayBuffer = async () => { record.consumed = true; return originalArrayBuffer() }
    return response
  }
  function assertAllClosed(label) {
    assert.ok(records.length > 0, `${label}: expected at least one tracked response`)
    const leaked = records.filter(row => !row.consumed && !row.cancelled)
    assert.equal(leaked.length, 0, `${label}: ${leaked.length}/${records.length} response body(ies) left unconsumed and uncancelled (statuses: ${leaked.map(r => r.status).join(', ')})`)
  }
  return { records, makeResponse, assertAllClosed }
}

async function withGlobalFetch(impl, fn) {
  const original = globalThis.fetch
  globalThis.fetch = impl
  try { return await fn() } finally { globalThis.fetch = original }
}

await check('updater: downloadManifest cancels bodies across api/refs/feed resolvers and manifest HTTP errors', async () => {
  const tracker = makeTracker()
  const fetchImpl = async url => {
    if (String(url).includes('api.github.com')) return tracker.makeResponse(403, 'rate limited', { 'x-ratelimit-remaining': '0' })
    if (String(url).includes('info/refs')) return tracker.makeResponse(429, 'too many requests')
    if (String(url).includes('.atom')) return tracker.makeResponse(503, 'service unavailable')
    return tracker.makeResponse(404, 'not found')
  }
  await assert.rejects(() => downloadManifest([
    'https://raw.githubusercontent.com/Ebony-Vinyl/dsh-our-free-model/main/feed/manifest.json',
    'https://127.0.0.1/custom/manifest.json',
  ], { fetchImpl, timeoutMs: 3000 }))
  assert.equal(tracker.records.length, 4)
  tracker.assertAllClosed('updater.downloadManifest')
})

await check('updater: stageRelease cancels non-2xx file response bodies', async () => {
  const tracker = makeTracker()
  const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-body-stage-'))
  try {
    const keys = crypto.generateKeyPairSync('ed25519')
    const draft = {
      version: '9.9.9',
      base: '../',
      files: [{ path: 'package.json', size: 10, sha256: '0'.repeat(64) }],
    }
    const manifest = parseManifest({ ...draft, signature: signManifest(parseManifest(draft), keys.privateKey) })
    await assert.rejects(() => stageRelease({
      manifest,
      manifestUrl: 'https://127.0.0.1/feed/manifest.json',
      stageDir,
      fetchImpl: async () => tracker.makeResponse(403, 'forbidden'),
    }))
    tracker.assertAllClosed('updater.stageRelease')
  } finally {
    fs.rmSync(stageDir, { recursive: true, force: true })
  }
})

await check('feed: fetchFeed cancels non-2xx response bodies', async () => {
  const tracker = makeTracker()
  await assert.rejects(() => fetchFeed(
    ['https://example.invalid/a.json', 'https://example.invalid/b.json'],
    { fetchImpl: async () => tracker.makeResponse(502, 'bad gateway') },
  ))
  assert.equal(tracker.records.length, 2)
  tracker.assertAllClosed('feed.fetchFeed')
})

await check('picks: createPickStats cancels non-2xx GitHub API response bodies', async () => {
  const tracker = makeTracker()
  const picks = createPickStats({
    repos: [{ id: 'demo', repo: 'owner/demo' }],
    fetchImpl: async () => tracker.makeResponse(403, 'rate limit exceeded'),
  })
  const view = await picks.refresh()
  assert.equal(view.repos[0].stale, true)
  tracker.assertAllClosed('picks.refresh')
})

await check('probe: detectEgress cancels non-2xx echo response bodies', async () => {
  const tracker = makeTracker()
  const result = await withGlobalFetch(async () => tracker.makeResponse(403, 'blocked'), () => detectEgress({ timeoutMs: 2000 }))
  assert.equal(result, undefined)
  tracker.assertAllClosed('probe.detectEgress')
})

await check('egress: laneProxyEcho cancels non-2xx echo response bodies', async () => {
  const tracker = makeTracker()
  await withGlobalFetch(async () => tracker.makeResponse(502, 'bad gateway'), async () => {
    await assert.rejects(() => laneProxyEcho({ timeoutMs: 2000, proxy: '' }), /HTTP 502/)
  })
  tracker.assertAllClosed('egress.laneProxyEcho')
})

await check('magpie-models: refresh cancels non-2xx catalog response bodies', async () => {
  const tracker = makeTracker()
  const models = createMagpieModels({
    engine: {
      status: () => ({ state: 'ready' }),
      gateway: () => ({ url: 'http://127.0.0.1:9', key: 'k' }),
    },
    fetchImpl: async () => tracker.makeResponse(503, 'starting'),
  })
  try {
    await assert.rejects(() => models.refresh(), /Model catalog unavailable/)
    tracker.assertAllClosed('magpie-models.refresh')
  } finally {
    models.close()
  }
})

await check('model-test: readSeries and readPerf cancel non-2xx response bodies', async () => {
  const tracker = makeTracker()
  const fetchImpl = async () => tracker.makeResponse(500, 'internal error')
  assert.equal(await readSeries({ root: 'https://example.invalid', modelId: 'm1', fetch: fetchImpl }), null)
  assert.deepEqual(await readPerf({ root: 'https://example.invalid', fetch: fetchImpl }), { models: {} })
  assert.equal(tracker.records.length, 2)
  tracker.assertAllClosed('model-test')
})

await check('token-saver/headroom: compressWithHeadroom and probeHeadroom cancel non-2xx response bodies', async () => {
  const tracker = makeTracker()
  await withGlobalFetch(async () => tracker.makeResponse(502, 'proxy error'), async () => {
    const diagnostics = {}
    await compressWithHeadroom(
      { model: 'm', messages: Array.from({ length: 6 }, (_, i) => ({ role: i % 2 === 0 ? 'user' : 'assistant', content: 'hello '.repeat(120) })) },
      { enabled: true, url: 'http://127.0.0.1:9', minTokens: 1, diagnostics },
    )
    const probe = await probeHeadroom('http://127.0.0.1:9', { timeoutMs: 2000 })
    assert.equal(probe.ok, false)
  })
  assert.equal(tracker.records.length, 2)
  tracker.assertAllClosed('headroom')
})

await check('eac-login: poll cancels non-2xx response bodies (both 400 and 500)', async () => {
  const tracker = makeTracker()
  let code = 400
  const poller = createEacLoginPoller({
    credentialOf: () => ({ mode: 'worker', base: 'https://example.invalid/eac/v1' }),
    fetch: async () => tracker.makeResponse(code, 'error'),
    readUser: () => null,
    writeUser: () => null,
    onSaved: () => {},
  })
  const plainLink = 'plain_link_1234567890'
  const r1 = await poller.poll(plainLink)
  assert.equal(r1.error, 'gateway-http-400')
  code = 500
  const r2 = await poller.poll(plainLink)
  assert.equal(r2.error, 'gateway-http-500')
  assert.equal(tracker.records.length, 2)
  tracker.assertAllClosed('eac-login.poll')
})

await check('extensions: readRegistry cancels both responses on non-2xx, parse failure, and one-sided fetch rejection', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-ext-body-'))
  const oldEnv = process.env.OFM_EXTENSIONS_REGISTRY
  try {
    process.env.OFM_EXTENSIONS_REGISTRY = 'https://registry.example.invalid/registry.json'
    // Case 1: registry 403, signature 200 -> both must be cancelled.
    {
      const tracker = makeTracker()
      const rt = createExtensionRuntime({ dataDir, hostVersion: '3.1.0', logger: { info() {}, warn() {} } })
      await withGlobalFetch(async url => {
        if (String(url).endsWith('.sig')) return tracker.makeResponse(200, 'sig-bytes')
        return tracker.makeResponse(403, 'forbidden')
      }, () => rt.refreshRegistry())
      await rt.dispose()
      assert.equal(tracker.records.length, 2)
      tracker.assertAllClosed('extensions.readRegistry(403)')
    }
    // Case 2: registry 200 with invalid JSON, signature 200 -> signature must still be cancelled.
    {
      const tracker = makeTracker()
      const rt = createExtensionRuntime({ dataDir, hostVersion: '3.1.0', logger: { info() {}, warn() {} } })
      await withGlobalFetch(async url => {
        if (String(url).endsWith('.sig')) return tracker.makeResponse(200, 'sig-bytes')
        return tracker.makeResponse(200, 'not-json{{{')
      }, () => rt.refreshRegistry())
      await rt.dispose()
      assert.equal(tracker.records.length, 2)
      tracker.assertAllClosed('extensions.readRegistry(bad-json)')
    }
    // Case 3: registry rejects with network error while signature resolves 200 -> signature must still be cancelled.
    {
      const tracker = makeTracker()
      const rt = createExtensionRuntime({ dataDir, hostVersion: '3.1.0', logger: { info() {}, warn() {} } })
      await withGlobalFetch(async url => {
        if (String(url).endsWith('.sig')) return tracker.makeResponse(200, 'sig-bytes')
        throw new TypeError('fetch failed')
      }, () => rt.refreshRegistry())
      await rt.dispose()
      assert.equal(tracker.records.length, 1)
      tracker.assertAllClosed('extensions.readRegistry(one-sided-reject)')
    }
  } finally {
    if (oldEnv === undefined) delete process.env.OFM_EXTENSIONS_REGISTRY
    else process.env.OFM_EXTENSIONS_REGISTRY = oldEnv
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
})

await check('kilo: fetchKiloListing cancels 304 response body on cache hit', async () => {
  const tracker = makeTracker()
  let call = 0
  await withGlobalFetch(async () => {
    call += 1
    if (call === 1) return tracker.makeResponse(200, JSON.stringify({ data: [{ id: 'm1' }] }), { etag: '"v1"' })
    return tracker.makeResponse(304, '')
  }, async () => {
    const first = await fetchKiloListing({ timeoutMs: 2000 })
    assert.equal(first.data[0].id, 'm1')
    const cached = await fetchKiloListing({ timeoutMs: 2000 })
    assert.equal(cached.data[0].id, 'm1')
  })
  assert.equal(tracker.records.length, 2)
  tracker.assertAllClosed('kilo.fetchKiloListing(304)')
})

await check('magpie/host-proxy: cancels response body when status or content-type is rejected', async () => {
  const tracker = makeTracker()
  const cookie = `magpie_web_12345=${'a'.repeat(64)}`
  const proxy = createWorkbenchProxy({
    connection: { origin: 'http://127.0.0.1:12345', headersFor: () => ({ cookie }) },
  })
  try {
    let status = 500
    let headers = { 'content-type': 'text/html' }
    await withGlobalFetch(async () => tracker.makeResponse(status, 'error page', headers), async () => {
      await assert.rejects(() => proxy.dispatch({ method: 'workbench.summary' }), error => error.code === 'MAGPIE_PROXY_UPSTREAM_STATUS')
      status = 200
      headers = { 'content-type': 'text/plain' }
      await assert.rejects(() => proxy.dispatch({ method: 'workbench.summary' }), error => error.code === 'MAGPIE_PROXY_RESPONSE_INVALID')
    })
    assert.equal(tracker.records.length, 2)
    tracker.assertAllClosed('magpie/host-proxy')
  } finally {
    await proxy.close()
  }
})

await check('standalone/eac: logout cancels unconsumed gateway logout response body', async () => {
  const tracker = makeTracker()
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-eac-logout-'))
  try {
    fs.writeFileSync(path.join(dataDir, 'eac-user.json'), JSON.stringify({ token: 'tok', login: 'user', avatar: '', savedAt: Date.now() }))
    const eac = createStandaloneEac({
      dataDir,
      credentialOf: () => ({ mode: 'worker', base: 'https://example.invalid/eac/v1' }),
      fetch: async () => tracker.makeResponse(200, '{"ok":true}'),
    })
    try {
      const res = await eac.logout()
      assert.equal(res.ok, true)
      tracker.assertAllClosed('standalone/eac.logout')
    } finally {
      eac.dispose()
    }
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
})

await check('cleanup preserves a reader, completed data and the original failure', async () => {
  const { discardResponseBody } = await import('../src/response-body.js')
  const active = new Response('still streaming')
  const reader = active.body.getReader()
  discardResponseBody(active)
  assert.equal(new TextDecoder().decode((await reader.read()).value), 'still streaming')
  assert.equal((await reader.read()).done, true)
  reader.releaseLock()
  let cancelled = 0
  active.body.cancel = () => { cancelled++ }
  discardResponseBody(active)
  assert.equal(cancelled, 0)
  for (const cancel of [
    () => { throw new Error('already closed') },
    () => Promise.reject(new Error('already closed')),
    () => new Promise(() => {}),
  ]) {
    const result = await readPerf({ root: 'https://example.invalid', fetch: async () => ({ ok: false, body: { cancel } }) })
    assert.deepEqual(result, { models: {} })
  }
})

await check('real-undici: repeated large non-2xx responses with connection close consume or cancel every body', async () => {
  const bigBody = Buffer.from('E'.repeat(128 * 1024), 'utf8')
  const server = http.createServer((req, res) => {
    res.writeHead(403, {
      'content-type': 'text/plain',
      'content-length': String(bigBody.length),
      connection: 'close',
    })
    res.end(bigBody)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  const baseUrl = `http://127.0.0.1:${port}`
  const nativeFetch = globalThis.fetch
  const replies = []
  try {
    await withGlobalFetch(async (...args) => {
      const reply = await nativeFetch(...args)
      replies.push(reply)
      return reply
    }, async () => {
      for (let i = 0; i < 6; i += 1) {
        await assert.rejects(() => fetchFeed([`${baseUrl}/feed-${i}.json`], { timeoutMs: 2000 }))
        assert.equal(await readSeries({ root: baseUrl, modelId: 'demo', fetch: globalThis.fetch, timeoutMs: 2000 }), null)
        assert.deepEqual(await readPerf({ root: baseUrl, fetch: globalThis.fetch, timeoutMs: 2000 }), { models: {} })
        const probe = await probeHeadroom(baseUrl, { timeoutMs: 2000 })
        assert.equal(probe.ok, false)
      }
    })
    assert.equal(replies.length, 24)
    assert.equal(replies.filter(reply => !reply.bodyUsed).length, 0, 'unreleased native responses')
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
})

if (failures === 0) console.log('response-body-cleanup-test: OK')
else { console.error(`response-body-cleanup-test: ${failures} failure(s)`); process.exit(1) }
