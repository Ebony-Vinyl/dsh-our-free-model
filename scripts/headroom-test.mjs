/**
 * Headroom: the external-compression saver, against a real local proxy.
 *
 * Headroom is the one saver this plugin does not implement in-process — it
 * POSTs the transcript to an external `/v1/compress` service and puts whatever
 * comes back into the request. That makes its contract unusually important and
 * unusually hard to trust: the service is somebody else's code, speaking a
 * shape only it defines, and every answer it gives is about to be sent upstream
 * as if this plugin had built it.
 *
 * So the suite runs a real HTTP server that speaks the contract and then lies
 * in every specific way a proxy can lie — wrong count, reordered roles, missing
 * text, non-JSON, HTTP 500, silence — and asserts that in *every* one of those
 * cases the payload comes back exactly as it went in. Fail-open is not a
 * courtesy here; it is the difference between "the compressor is down" and
 * "every turn on this machine is corrupt".
 *
 * Run: node scripts/headroom-test.mjs
 */
import assert from 'node:assert/strict'
import http from 'node:http'

let failures = 0
const check = (name, fn) => {
  try {
    fn()
    console.log(`ok   ${name}`)
  } catch (error) {
    failures += 1
    console.log(`FAIL ${name} — ${error?.message ?? error}`)
  }
}
const checkAsync = async (name, fn) => {
  try {
    await fn()
    console.log(`ok   ${name}`)
  } catch (error) {
    failures += 1
    console.log(`FAIL ${name} — ${error?.message ?? error}`)
  }
}

const { compressWithHeadroom, buildCompressEndpoint, probeHeadroom, isHeadroomPhantomSavings, formatHeadroomLog, formatHeadroomSizeLog } = await import('../src/token-saver/headroom.js')

/**
 * A stand-in proxy. `behaviour` decides what one /v1/compress POST gets back;
 * every request body is recorded so a test can assert on exactly what was sent.
 */
async function serveProxy(behaviour) {
  const seen = []
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', row => chunks.push(row))
    req.on('end', () => {
      let body = {}
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') } catch { /* the proxy's problem to report */ }
      seen.push({ path: req.url, body })
      const verdict = typeof behaviour === 'function' ? behaviour(body, seen.length) : behaviour
      if (verdict === 'socket') {
        req.destroy()
        res.destroy()
        return
      }
      const send = () => {
        res.writeHead(verdict.status ?? 200, { 'content-type': verdict.contentType ?? 'application/json' })
        res.end(verdict.body ?? '')
      }
      if (verdict.delayMs !== undefined) setTimeout(send, verdict.delayMs).unref?.()
      else send()
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  server.unref()
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    seen,
    close: () => new Promise(resolve => server.close(resolve)),
  }
}

/** A well-behaved proxy: echoes the transcript back with a token report. */
const honest = body => ({
  body: JSON.stringify({
    messages: body.messages.map(message => ({ ...message, content: `${message.content} [compressed]` })),
    stats: { tokens_before: 1000, tokens_after: 400, tokens_saved: 600 },
  }),
})

// ── the endpoint builder ─────────────────────────────────────────────────────
check('the endpoint builder appends /v1/compress to a bare base', () => assert.equal(buildCompressEndpoint('http://localhost:8787'), 'http://localhost:8787/v1/compress'))
check('it folds a trailing slash and keeps a query', () => assert.equal(buildCompressEndpoint('http://localhost:8787/?a=1'), 'http://localhost:8787/v1/compress?a=1'))
check('it survives a path and a fragment', () => assert.equal(buildCompressEndpoint('http://localhost:8787/api/#frag'), 'http://localhost:8787/api/v1/compress'))
check('an empty URL builds nothing', () => assert.equal(buildCompressEndpoint(''), ''))
check('non-HTTP proxy schemes are rejected', () => assert.equal(buildCompressEndpoint('ftp://localhost:8787'), ''))
check('credential-bearing proxy URLs are rejected', () =>
  assert.equal(buildCompressEndpoint('http://user:secret@localhost:8787'), ''))

// ── the chat wire: the direct path ───────────────────────────────────────────
await checkAsync('the chat wire sends its messages and installs the answer', async () => {
  const proxy = await serveProxy(honest)
  const payload = { model: 'm', messages: [{ role: 'user', content: 'hello' }, { role: 'assistant', content: 'hi' }] }
  const stats = await compressWithHeadroom(payload, { wire: 'chat', enabled: true, url: proxy.base, model: 'm' })
  assert.equal(stats.stats.tokens_saved, 600)
  assert.equal(payload.messages[0].content, 'hello [compressed]')
  assert.equal(proxy.seen[0].body.messages.length, 2)
  assert.equal(proxy.seen[0].body.model, 'm')
  await proxy.close()
})

await checkAsync('the chat wire rejects a proxy that changes count, order, fields or content', async () => {
  const cases = [
    ['empty array', () => [], /message count/],
    ['reordered roles', body => [...body.messages].reverse(), /order/],
    ['extra fields', body => body.messages.map(message => ({ ...message, injected: true })), /unsupported message fields/],
    ['emptied content', body => body.messages.map(message => ({ ...message, content: '' })), /emptied or invented/],
  ]
  for (const [name, mutate, reason] of cases) {
    const proxy = await serveProxy(body => ({
      body: JSON.stringify({ messages: mutate(body), stats: { tokens_saved: 99 } }),
    }))
    const payload = { messages: [{ role: 'user', content: 'first' }, { role: 'assistant', content: 'second' }] }
    const before = JSON.stringify(payload)
    const diagnostics = {}
    const stats = await compressWithHeadroom(payload, { wire: 'chat', enabled: true, url: proxy.base, model: 'm', diagnostics })
    assert.equal(stats, null, name)
    assert.equal(JSON.stringify(payload), before, name)
    assert.match(diagnostics.reason, reason, name)
    await proxy.close()
  }
})

await checkAsync('the chat wire skips tool-bearing messages without calling the proxy', async () => {
  const proxy = await serveProxy(honest)
  const payload = { messages: [
    { role: 'user', content: 'check this' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'call-1', type: 'function', function: { name: 'read', arguments: '{}' } }] },
  ] }
  const before = JSON.stringify(payload)
  const diagnostics = {}
  const stats = await compressWithHeadroom(payload, { wire: 'chat', enabled: true, url: proxy.base, model: 'm', diagnostics })
  assert.equal(stats, null)
  assert.equal(JSON.stringify(payload), before)
  assert.equal(proxy.seen.length, 0)
  assert.match(diagnostics.reason, /not safe to compress/)
  await proxy.close()
})

await checkAsync('compressUserMessages rides the config block, and only then', async () => {
  const proxy = await serveProxy(honest)
  const payload = { messages: [{ role: 'user', content: 'a' }] }
  await compressWithHeadroom(payload, { wire: 'chat', enabled: true, url: proxy.base, model: 'm', compressUserMessages: true })
  assert.deepEqual(proxy.seen[0].body.config, { compress_user_messages: true })
  await compressWithHeadroom({ messages: [{ role: 'user', content: 'a' }] }, { wire: 'chat', enabled: true, url: proxy.base, model: 'm' })
  assert.equal(proxy.seen[1].body.config, undefined)
  await proxy.close()
})

// ── the responses wire: projection with a hard skip ──────────────────────────
await checkAsync('the responses wire projects text items and writes them back', async () => {
  const proxy = await serveProxy(honest)
  const payload = { input: [
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'one' }] },
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'two' }] },
    { type: 'message', role: 'user', content: 'three' },
    { type: 'message', role: 'system', content: 'system instructions' },
  ] }
  const stats = await compressWithHeadroom(payload, { wire: 'responses', enabled: true, url: proxy.base, model: 'm' })
  assert.ok(stats)
  assert.equal(payload.input[0].content[0].text, 'one [compressed]')
  assert.equal(payload.input[1].content[0].type, 'output_text', 'the item keeps its own text-part type')
  assert.equal(payload.input[2].content, 'three [compressed]', 'a string stays a string')
  assert.equal(payload.input[3].content, 'system instructions [compressed]', 'a system item keeps its role and text')
  await proxy.close()
})

await checkAsync('a refusal block keeps even the adjacent plain text out of the proxy', async () => {
  const proxy = await serveProxy(honest)
  const payload = { input: [
    { type: 'message', role: 'user', content: 'plain' },
    { type: 'message', role: 'assistant', content: [
      { type: 'output_text', text: 'answer' },
      { type: 'refusal', refusal: 'no' },
    ] },
  ] }
  const before = structuredClone(payload)
  try {
    const stats = await compressWithHeadroom(payload, { wire: 'responses', enabled: true, url: proxy.base, model: 'm' })
    assert.equal(stats, null)
    assert.deepEqual(payload, before)
    assert.equal(proxy.seen.length, 0)
  } finally {
    await proxy.close()
  }
})

await checkAsync('a responses payload with tool or reasoning items is skipped whole', async () => {
  const proxy = await serveProxy(honest)
  const payload = { input: [
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'one' }] },
    { type: 'function_call', call_id: 'c1', name: 'bash', arguments: '{}' },
  ] }
  const diagnostics = {}
  const stats = await compressWithHeadroom(payload, { wire: 'responses', enabled: true, url: proxy.base, model: 'm', diagnostics })
  assert.equal(stats, null)
  assert.match(diagnostics.reason, /not safe to compress/)
  assert.equal(payload.input[0].content[0].text, 'one', 'nothing was written')
  assert.equal(proxy.seen.length, 0, 'and the proxy was never called')
  await proxy.close()
})

await checkAsync('a responses payload with image content is skipped whole', async () => {
  const proxy = await serveProxy(honest)
  const payload = { input: [
    { type: 'message', role: 'user', content: [
      { type: 'input_text', text: 'inspect this image' },
      { type: 'input_image', image_url: 'data:image/png;base64,AAAA' },
    ] },
  ] }
  const before = JSON.stringify(payload)
  const diagnostics = {}
  const stats = await compressWithHeadroom(payload, { wire: 'responses', enabled: true, url: proxy.base, model: 'm', diagnostics })
  assert.equal(stats, null)
  assert.equal(JSON.stringify(payload), before)
  assert.match(diagnostics.reason, /not safe to compress/)
  assert.equal(proxy.seen.length, 0)
  await proxy.close()
})

// ── the messages wire: structure is never rebuilt ────────────────────────────
const claudePayload = () => ({
  model: 'm',
  system: 'be brief',
  messages: [
    { role: 'user', content: [{ type: 'text', text: 'what changed?' }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: 'a very long diff' }] }] },
    { role: 'assistant', content: [{ type: 'text', text: 'short answer' }, { type: 'tool_use', id: 't2', name: 'bash', input: {} }] },
  ],
})

await checkAsync('the messages wire compresses text slots and leaves tool blocks untouched', async () => {
  const proxy = await serveProxy(honest)
  const payload = claudePayload()
  const stats = await compressWithHeadroom(payload, { wire: 'messages', enabled: true, url: proxy.base, model: 'm' })
  assert.ok(stats)
  // system + 3 messages projected; the tool_result and mixed messages hold their place
  assert.equal(proxy.seen[0].body.messages.length, 4)
  assert.equal(proxy.seen[0].body.messages[0].role, 'system')
  assert.equal(payload.system, 'be brief [compressed]')
  assert.equal(payload.messages[0].content[0].text, 'what changed? [compressed]')
  assert.equal(payload.messages[1].content[0].type, 'tool_result', 'the tool result block survived')
  assert.equal(payload.messages[1].content[0].content[0].text, 'a very long diff')
  assert.equal(payload.messages[2].content[1].type, 'tool_use', 'the tool_use block survived')
  // A message mixing text with a tool call is projected read-only: its text is
  // usually the short bit, and writing back into a block array that also carries
  // a tool call is the one place this pass could damage structure. Left alone.
  assert.equal(payload.messages[2].content[0].text, 'short answer')
  await proxy.close()
})

await checkAsync('a count mismatch abandons the whole write-back', async () => {
  const proxy = await serveProxy({
    body: JSON.stringify({ messages: [{ role: 'user', content: 'only one' }], stats: { tokens_saved: 99 } }),
  })
  const payload = claudePayload()
  const before = JSON.stringify(payload)
  const diagnostics = {}
  const stats = await compressWithHeadroom(payload, { wire: 'messages', enabled: true, url: proxy.base, model: 'm', diagnostics })
  assert.equal(stats, null)
  assert.equal(JSON.stringify(payload), before, 'the payload is byte-identical to what went in')
  assert.match(diagnostics.reason, /message count/)
  await proxy.close()
})

await checkAsync('a reordered proxy answer abandons the whole write-back', async () => {
  const proxy = await serveProxy(body => ({
    body: JSON.stringify({ messages: [...body.messages].reverse(), stats: { tokens_saved: 99 } }),
  }))
  const payload = claudePayload()
  const before = JSON.stringify(payload)
  const stats = await compressWithHeadroom(payload, { wire: 'messages', enabled: true, url: proxy.base, model: 'm' })
  assert.equal(stats, null)
  assert.equal(JSON.stringify(payload), before)
  await proxy.close()
})

await checkAsync('a later messages-wire mismatch leaves even the system prompt untouched', async () => {
  const proxy = await serveProxy(body => {
    const messages = body.messages.map(row => ({ ...row }))
    messages[0].content = 'compressed system'
    messages[1].content = ''
    return { body: JSON.stringify({ messages, stats: { tokens_saved: 99 } }) }
  })
  const payload = claudePayload()
  const before = JSON.stringify(payload)
  const diagnostics = {}
  const stats = await compressWithHeadroom(payload, { wire: 'messages', enabled: true, url: proxy.base, model: 'm', diagnostics })
  assert.equal(stats, null)
  assert.equal(JSON.stringify(payload), before)
  assert.match(diagnostics.reason, /missing text content/)
  await proxy.close()
})

await checkAsync('a later responses-wire mismatch does not partially rewrite input', async () => {
  const proxy = await serveProxy(body => {
    const messages = body.messages.map(row => ({ ...row }))
    messages[0].content = 'first compressed'
    messages[1] = { role: 'user', content: 'wrong role' }
    return { body: JSON.stringify({ messages, stats: { tokens_saved: 99 } }) }
  })
  const payload = { input: [
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'one' }] },
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'two' }] },
  ] }
  const before = JSON.stringify(payload)
  const stats = await compressWithHeadroom(payload, { wire: 'responses', enabled: true, url: proxy.base, model: 'm' })
  assert.equal(stats, null)
  assert.equal(JSON.stringify(payload), before)
  await proxy.close()
})

await checkAsync('a dropped system prompt abandons the write-back', async () => {
  const proxy = await serveProxy(body => ({
    body: JSON.stringify({ messages: body.messages.slice(1), stats: { tokens_saved: 99 } }),
  }))
  const payload = claudePayload()
  const before = JSON.stringify(payload)
  const stats = await compressWithHeadroom(payload, { wire: 'messages', enabled: true, url: proxy.base, model: 'm' })
  assert.equal(stats, null)
  assert.equal(JSON.stringify(payload), before)
  await proxy.close()
})

// ── fail-open: every way a proxy can misbehave ───────────────────────────────
await checkAsync('an unreachable proxy fails open with a reason', async () => {
  // Port 1 on loopback is reserved and refuses; nothing is listening there.
  const diagnostics = {}
  const payload = { messages: [{ role: 'user', content: 'a' }] }
  const stats = await compressWithHeadroom(payload, { wire: 'chat', enabled: true, url: 'http://127.0.0.1:1', model: 'm', diagnostics, timeoutMs: 800 })
  assert.equal(stats, null)
  assert.match(diagnostics.reason, /request failed/)
  assert.equal(payload.messages[0].content, 'a')
})

await checkAsync('an HTTP 500 fails open and leaves the payload alone', async () => {
  const proxy = await serveProxy({ status: 500, body: 'boom' })
  const payload = { messages: [{ role: 'user', content: 'a' }] }
  const diagnostics = {}
  const stats = await compressWithHeadroom(payload, { wire: 'chat', enabled: true, url: proxy.base, model: 'm', diagnostics })
  assert.equal(stats, null)
  assert.match(diagnostics.reason, /HTTP 500/)
  assert.equal(payload.messages[0].content, 'a')
  await proxy.close()
})

await checkAsync('a non-JSON answer fails open', async () => {
  const proxy = await serveProxy({ body: '<html>overloaded</html>', contentType: 'text/html' })
  const diagnostics = {}
  const stats = await compressWithHeadroom({ messages: [{ role: 'user', content: 'a' }] }, { wire: 'chat', enabled: true, url: proxy.base, model: 'm', diagnostics })
  assert.equal(stats, null)
  assert.match(diagnostics.reason, /not JSON/)
  await proxy.close()
})

await checkAsync('a response without messages[] fails open', async () => {
  const proxy = await serveProxy({ body: JSON.stringify({ ok: true }) })
  const diagnostics = {}
  const stats = await compressWithHeadroom({ messages: [{ role: 'user', content: 'a' }] }, { wire: 'chat', enabled: true, url: proxy.base, model: 'm', diagnostics })
  assert.equal(stats, null)
  assert.match(diagnostics.reason, /messages\[\]/)
  await proxy.close()
})

await checkAsync('a socket that dies mid-request fails open', async () => {
  const proxy = await serveProxy('socket')
  const payload = { messages: [{ role: 'user', content: 'a' }] }
  const stats = await compressWithHeadroom(payload, { wire: 'chat', enabled: true, url: proxy.base, model: 'm', timeoutMs: 1500 })
  assert.equal(stats, null)
  assert.equal(payload.messages[0].content, 'a')
  await proxy.close()
})

await checkAsync('a proxy slower than the timeout fails open, fast', async () => {
  const proxy = await serveProxy(body => ({ status: 200, body: honest(body).body, delayMs: 1500 }))
  const started = Date.now()
  const diagnostics = {}
  const stats = await compressWithHeadroom({ messages: [{ role: 'user', content: 'a' }] }, { wire: 'chat', enabled: true, url: proxy.base, model: 'm', timeoutMs: 300, diagnostics })
  const elapsed = Date.now() - started
  assert.equal(stats, null)
  assert.match(diagnostics.reason, /request failed/)
  assert.ok(elapsed < 2000, `a 300ms budget must not turn into a ${elapsed}ms wait`)
  await proxy.close()
})

await checkAsync('a redirect is never followed with the transcript', async () => {
  const targetRequests = []
  const target = http.createServer((req, res) => {
    targetRequests.push(req.url)
    req.resume()
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{"messages":[]}')
  })
  await new Promise(resolve => target.listen(0, '127.0.0.1', resolve))
  target.unref()
  const redirect = http.createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      res.writeHead(307, { location: `http://127.0.0.1:${target.address().port}/sink` })
      res.end()
    })
  })
  await new Promise(resolve => redirect.listen(0, '127.0.0.1', resolve))
  redirect.unref()
  const base = `http://127.0.0.1:${redirect.address().port}`
  const payload = { messages: [{ role: 'user', content: 'secret transcript' }] }
  const diagnostics = {}
  const stats = await compressWithHeadroom(payload, { wire: 'chat', enabled: true, url: base, model: 'm', diagnostics })
  assert.equal(stats, null)
  assert.equal(targetRequests.length, 0, 'cross-origin redirect target received no transcript')
  assert.equal(payload.messages[0].content, 'secret transcript')
  assert.match(diagnostics.reason, /request failed/)
  const probe = await probeHeadroom(base)
  assert.equal(probe.ok, false, 'probe also refuses redirects')
  assert.equal(targetRequests.length, 0)
  await new Promise(resolve => redirect.close(resolve))
  await new Promise(resolve => target.close(resolve))
})

// ── the off switches ─────────────────────────────────────────────────────────
await checkAsync('disabled by config, or no URL, means no call and a named reason', async () => {
  const proxy = await serveProxy(honest)
  // One diagnostics object per call: the first reason a pass records is the one
  // it keeps, so a shared object would only ever report the first switch.
  const offDiag = {}
  assert.equal(await compressWithHeadroom({ messages: [] }, { wire: 'chat', enabled: false, url: proxy.base, diagnostics: offDiag }), null)
  assert.equal(offDiag.reason, 'disabled')
  const noUrlDiag = {}
  assert.equal(await compressWithHeadroom({ messages: [] }, { wire: 'chat', enabled: true, url: '', diagnostics: noUrlDiag }), null)
  assert.equal(noUrlDiag.reason, 'missing proxy URL')
  assert.equal(proxy.seen.length, 0, 'neither reached the network')
  await proxy.close()
})

await checkAsync('an unknown wire and an empty body are refused, not guessed at', async () => {
  const proxy = await serveProxy(honest)
  const wireDiag = {}
  assert.equal(await compressWithHeadroom({ messages: [] }, { wire: 'kiro', enabled: true, url: proxy.base, diagnostics: wireDiag }), null)
  assert.match(wireDiag.reason, /unsupported wire/)
  const emptyDiag = {}
  assert.equal(await compressWithHeadroom({}, { wire: 'chat', enabled: true, url: proxy.base, diagnostics: emptyDiag }), null)
  assert.match(emptyDiag.reason, /no messages/)
  await proxy.close()
})

// ── the caller's abort ───────────────────────────────────────────────────────
await checkAsync('the caller aborting ends the compression attempt', async () => {
  // Slow on purpose: a local proxy answers faster than the abort can be
  // scheduled, and the test is about the abort, not about winning a race.
  const proxy = await serveProxy(body => ({ status: 200, body: honest(body).body, delayMs: 1500 }))
  const controller = new AbortController()
  const run = compressWithHeadroom({ messages: [{ role: 'user', content: 'a' }] }, {
    wire: 'chat', enabled: true, url: proxy.base, model: 'm', signal: controller.signal, timeoutMs: 5000,
  })
  setTimeout(() => controller.abort(new Error('client walked away')), 30)
  const stats = await run
  assert.equal(stats, null)
  await proxy.close()
})

// ── reporting ────────────────────────────────────────────────────────────────
check('the phantom test: a big reported delta over an unchanged body is phantom', () => {
  const diagnostics = { before: { bodyBytes: 10000 }, after: { bodyBytes: 9800 } }
  assert.equal(isHeadroomPhantomSavings({ tokens_saved: 5000 }, diagnostics), true)
})
check('a real shrink is not phantom', () => {
  const diagnostics = { before: { bodyBytes: 10000 }, after: { bodyBytes: 4000 } }
  assert.equal(isHeadroomPhantomSavings({ tokens_saved: 5000 }, diagnostics), false)
})
check('no reported saving is never phantom, whatever the bytes say', () => {
  assert.equal(isHeadroomPhantomSavings({ tokens_saved: 0 }, { before: { bodyBytes: 100 }, after: { bodyBytes: 100 } }), false)
})
check('the log lines carry the numbers and mask nothing they need to', () => {
  assert.equal(formatHeadroomLog({ tokens_before: 1000, tokens_after: 400, tokens_saved: 600 }), 'reported token delta=600 before=1000 after=400 (60.0%)')
  const size = formatHeadroomSizeLog({ before: { bodyBytes: 1000, messageBytes: 900, toolSchemaBytes: 0, toolHistoryBytes: 500 }, after: { bodyBytes: 400, messageBytes: 300, toolSchemaBytes: 0, toolHistoryBytes: 100 } })
  assert.match(size, /body=1000B→400B/)
  assert.match(size, /effective=60\.0%/)
})

await checkAsync('the probe answers about the service, not about a payload', async () => {
  const proxy = await serveProxy(honest)
  const good = await probeHeadroom(proxy.base)
  assert.equal(good.ok, true)
  assert.ok(good.message.includes('600'), `the probe reports the ping's own saving, got ${good.message}`)
  const bad = await probeHeadroom('http://127.0.0.1:1')
  assert.equal(bad.ok, false)
  const none = await probeHeadroom('')
  assert.equal(none.ok, false)
  assert.match(none.message, /no proxy URL/)
  await proxy.close()
})

await checkAsync('credential-bearing URLs never leak through probe errors', async () => {
  const result = await probeHeadroom('http://alice:super-secret@127.0.0.1:1')
  assert.equal(result.ok, false)
  assert.equal(JSON.stringify(result).includes('alice'), false)
  assert.equal(JSON.stringify(result).includes('super-secret'), false)
})

console.log(failures === 0
  ? '\nheadroom-test: the proxy contract is honoured, and every way it can lie fails open'
  : `\nheadroom-test: ${failures} check(s) failed`)
process.exit(failures === 0 ? 0 : 1)
