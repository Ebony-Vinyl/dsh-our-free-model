/**
 * X-Forwarded-For must not be a caller-chosen rate-limit key — offline.
 *
 * `X-Forwarded-For` is append-only: each proxy appends the peer it saw, so only
 * the *rightmost* entry was written by the proxy in front of this process.
 * The gateway's per-IP rate limiter, its per-IP concurrency ceiling, the
 * analytics rows and the GitHub device-code limiter all keyed off the
 * *leftmost* entry, which is entirely caller-supplied — `nginx`'s documented
 * `$proxy_add_x_forwarded_for` copies the incoming header and appends
 * `$remote_addr`, so a caller could send `X-Forwarded-For: <fresh value>` on
 * every request and get a brand-new bucket each time, defeating the limiter
 * that protects the relay's upstream capacity and the shared OAuth app quota.
 *
 * Both directions are pinned here:
 *
 * 1. a caller-chosen prefix does not change the bucket (the fix), and
 * 2. distinct *proxied* clients still do get distinct buckets (no over-correction
 *    that would collapse every client behind one proxy into a single bucket).
 *
 * Everything is loopback: no network, no quota.
 *
 * Run: node scripts/gateway-forwarded-ip-test.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'

let checks = 0
let failures = 0
const check = (name, body) => {
  checks++
  try {
    body()
    console.log(`ok   ${name}`)
  } catch (error) {
    failures++
    console.error(`FAIL ${name}: ${error?.message ?? error}`)
  }
}

process.env.OUR_FREE_MODEL_BASE ??= 'http://127.0.0.1:9'
const { forwardedClientIp, isTrustedProxyPeer } = await import('../worker/auth-github.mjs')

/** A minimal IncomingMessage stand-in: only the two fields the helper reads. */
const req = (forwarded, remoteAddress = '203.0.113.9') => ({
  headers: forwarded === undefined ? {} : { 'x-forwarded-for': forwarded },
  socket: { remoteAddress },
})

// The documented deployment fronts the gateway with nginx on 127.0.0.1, so
// that peer is the one allowed to name the caller.
const proxied = (forwarded, remoteAddress = '127.0.0.1') => req(forwarded, remoteAddress)

check('取最右一跳：调用方自带的左段不参与判定（伪造不生效）', () => {
  assert.equal(forwardedClientIp(proxied('1.1.1.1, 198.51.100.7')), '198.51.100.7')
  assert.equal(forwardedClientIp(proxied('9.9.9.9, 8.8.8.8, 198.51.100.7')), '198.51.100.7')
})

check('直连（无转发头）落到 socket 地址', () => {
  assert.equal(forwardedClientIp(req(undefined, '127.0.0.1')), '127.0.0.1')
  assert.equal(forwardedClientIp(req('', '10.1.2.3')), '10.1.2.3')
})

check('IPv6 的 [addr]:port 与裸地址都能解析', () => {
  assert.equal(forwardedClientIp(proxied('2001:db8::1')), '2001:db8::1')
  assert.equal(forwardedClientIp(proxied('[2001:db8::2]:443')), '2001:db8::2')
  assert.equal(forwardedClientIp(proxied('198.51.100.7:5555')), '198.51.100.7')
})

check('无法解析的最右跳回落到 socket，而不是变成一个全新桶', () => {
  assert.equal(forwardedClientIp(proxied('1.1.1.1, not-an-address', '127.0.0.1')), '127.0.0.1')
  assert.equal(forwardedClientIp(proxied(',,,', '127.0.0.1')), '127.0.0.1')
})

check('不同真实客户端（不同最右跳）仍各自成桶', () => {
  assert.notEqual(
    forwardedClientIp(proxied('203.0.113.1, 198.51.100.7')),
    forwardedClientIp(proxied('203.0.113.1, 198.51.100.8')),
  )
})

check('非可信对端自带转发头不起作用：桶仍是 socket 地址', () => {
  // A direct caller on a routable peer (HOST misconfigured) can send anything;
  // its own address is the only fact this process observed.
  assert.equal(forwardedClientIp(req('198.51.100.7', '203.0.113.9')), '203.0.113.9')
  assert.equal(forwardedClientIp(req('1.2.3.4, 5.6.7.8', '198.51.100.50')), '198.51.100.50')
  // …and rotating that header per request cannot mint fresh buckets.
  assert.equal(
    forwardedClientIp(req('1.1.1.1', '203.0.113.9')),
    forwardedClientIp(req('2.2.2.2', '203.0.113.9')),
  )
})

check('回环的每种写法都算可信代理（IPv4 / IPv6 / IPv4-mapped）', () => {
  for (const peer of ['127.0.0.1', '127.9.9.9', '::1', '::ffff:127.0.0.1']) {
    assert.equal(isTrustedProxyPeer(peer), true, peer)
  }
  for (const peer of ['', '203.0.113.9', '10.0.0.1', 'not-an-address']) {
    assert.equal(isTrustedProxyPeer(peer), false, peer)
  }
})

check('GATEWAY_TRUSTED_PROXIES 能让另一台主机上的代理被信任', () => {
  const saved = process.env.GATEWAY_TRUSTED_PROXIES
  process.env.GATEWAY_TRUSTED_PROXIES = ' 10.8.0.2 , 10.8.0.3 '
  try {
    assert.equal(forwardedClientIp(req('198.51.100.7', '10.8.0.2')), '198.51.100.7')
    assert.equal(forwardedClientIp(req('198.51.100.7', '10.8.0.9')), '10.8.0.9')
  } finally {
    if (saved === undefined) delete process.env.GATEWAY_TRUSTED_PROXIES
    else process.env.GATEWAY_TRUSTED_PROXIES = saved
  }
})

// ── end to end: the limiter must actually hold ──────────────────────────────
// The shipped limiter is exercised through the real server so the assertion is
// about behaviour, not about the helper.

const SIGNING = 'gateway-forwarded-ip-signing-secret-0123456789'
const MODEL = 'deepseek-ai/deepseek-v4.1-flash'
const CHAT_PATH = '/eac/v1/chat/completions'

const relay = http.createServer((req, res) => {
  let body = ''
  req.on('data', chunk => { body += chunk })
  req.on('end', () => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ data: [{ id: MODEL }] }))
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(`data: ${JSON.stringify({ id: 'cmpl', model: MODEL, choices: [{ delta: { content: 'OK' } }] })}\n\n`)
    res.write('data: [DONE]\n\n')
    res.end()
  })
})
await new Promise(resolve => relay.listen(0, '127.0.0.1', resolve))
const relayPort = relay.address().port

const { createGatewayServer } = await import('../worker/gateway-node.mjs')
const { signSealedRequest } = await import('../src/eac.js')
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-forwarded-ip-'))
const server = createGatewayServer({
  UPSTREAM_URL: `http://127.0.0.1:${relayPort}/v1`,
  UPSTREAM_API_KEY: 'sk-relay-test',
  SIGNING_SECRETS: SIGNING,
  MOUNT_PREFIX: '/eac',
  POOL_SIZE: '10',
  USER_STORE_PATH: path.join(dir, 'users.json'),
  STATS_PATH: path.join(dir, 'stats.json'),
  // The per-IP minute limiter is the one under test; the rest stay out of the way.
  RATE_LIMIT_PER_MINUTE: '2',
  RATE_LIMIT_PER_DAY: '0',
  CONCURRENCY_PER_IP: '0',
  SSE_PRELUDE_SECONDS: '0',
  LOG_SALT: 'forwarded-ip-test-salt',
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const base = `http://127.0.0.1:${server.address().port}/eac`

const chatBody = JSON.stringify({ model: MODEL, messages: [{ role: 'user', content: 'hi' }], stream: true })
const call = (forwarded, extra = {}) => fetch(`${base}/v1/chat/completions`, {
  method: 'POST',
  headers: {
    'content-type': 'application/json',
    accept: 'text/event-stream',
    ...(forwarded === undefined ? {} : { 'x-forwarded-for': forwarded }),
    ...extra,
    ...signSealedRequest(SIGNING, { method: 'POST', path: CHAT_PATH, body: chatBody }),
  },
  body: chatBody,
})

try {
  // Two allowed turns for this bucket, then the third is refused. A caller that
  // rotates the leftmost entry must still be refused — that is the whole point.
  const statuses = []
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    // Every request claims a different caller-chosen prefix and the same
    // proxy-appended (rightmost) hop.
    statuses.push((await call(`${attempt}.${attempt}.${attempt}.${attempt}, 198.51.100.7`)).status)
  }
  check('伪造 X-Forwarded-For 左段无法绕过每 IP 限流', () => {
    assert.equal(statuses[0], 200, `first turn got ${statuses[0]}`)
    assert.equal(statuses[1], 200, `second turn got ${statuses[1]}`)
    assert.equal(statuses[2], 429, `rotating caller prefix must not reset the bucket (got ${statuses[2]})`)
    assert.equal(statuses[3], 429, `rotating caller prefix must not reset the bucket (got ${statuses[3]})`)
  })

  // A different client *behind the same proxy* is a different bucket.
  const other = await call('1.1.1.1, 198.51.100.8')
  check('不同真实客户端仍各有独立额度（最右跳不同 → 新桶）', () => {
    assert.equal(other.status, 200, `a second real client got ${other.status}`)
  })

  // Caller-supplied `cf-connecting-ip` must not survive: the host derives that
  // header itself, so honouring the caller's copy was a second, independent way
  // to pick a bucket — and it needed no `X-Forwarded-For` at all.
  const spoofedHeader = []
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    spoofedHeader.push((await call(undefined, { 'cf-connecting-ip': `10.9.9.${attempt}` })).status)
  }
  check('调用方自带的 cf-connecting-ip 被网关覆盖，不能自选桶', () => {
    assert.equal(spoofedHeader[0], 200, `first turn got ${spoofedHeader[0]}`)
    assert.equal(spoofedHeader[1], 200, `second turn got ${spoofedHeader[1]}`)
    assert.equal(spoofedHeader[2], 429, `a rotating cf-connecting-ip must not reset the bucket (got ${spoofedHeader[2]})`)
  })
} finally {
  await new Promise(resolve => server.close(resolve))
  await new Promise(resolve => relay.close(resolve))
  fs.rmSync(dir, { recursive: true, force: true })
}

console.log(failures === 0 ? '\nall gateway forwarded-ip checks passed' : `\n${failures} gateway forwarded-ip check(s) failed`)
process.exitCode = failures === 0 ? 0 : 1
