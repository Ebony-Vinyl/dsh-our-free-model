/**
 * `createClientIpResolver` must not hand the bucket key back to the caller.
 *
 * The resolver itself (hops from the right, trusted peers only) is #970's and
 * is covered by `eac-auth-test` / `feedback-server-test`. This file pins the two
 * additions this PR makes on top of it, both of which are about *how a hop is
 * read* rather than which hop is chosen:
 *
 * 1. **Authority form.** A proxy may forward `[v6]:port` / `v4:port` instead of
 *    a bare address. Rejecting those would push every request behind such a
 *    proxy onto the socket address (one bucket for the whole world); naively
 *    stripping `:\d+` would instead cut into a bare IPv6 literal
 *    (`2001:db8::1` → `2001:db8:`) and drop a legitimate hop.
 * 2. **Malformed hop.** A hop that does not parse must fall back to the socket
 *    address, not become a key of its own — otherwise a caller mints a fresh
 *    bucket per request by sending one garbage entry per request.
 *
 * Everything is in-process: no sockets, no network.
 *
 * Run: node scripts/gateway-forwarded-ip-test.mjs
 */
import assert from 'node:assert/strict'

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

const { createClientIpResolver } = await import('../worker/auth-github.mjs')

/** A minimal IncomingMessage stand-in: only the fields the resolver reads. */
const req = (forwarded, remoteAddress = '203.0.113.9') => ({
  headers: forwarded === undefined ? {} : { 'x-forwarded-for': forwarded },
  socket: { remoteAddress },
})

/** The documented deployment fronts the gateway with nginx on 127.0.0.1. */
const proxied = (forwarded, remoteAddress = '127.0.0.1') => req(forwarded, remoteAddress)

const resolve = createClientIpResolver({})

check('the proxy-written hop is the one used', () => {
  assert.equal(resolve(proxied('1.1.1.1, 198.51.100.7')), '198.51.100.7')
})

check('a caller-supplied prefix cannot shift the bucket', () => {
  const first = resolve(proxied('203.0.113.1, 198.51.100.7'))
  const second = resolve(proxied('203.0.113.2, 198.51.100.7'))
  assert.equal(first, second, 'two different forged prefixes must land in one bucket')
})

check('distinct proxied clients still get distinct buckets', () => {
  assert.notEqual(resolve(proxied('198.51.100.7')), resolve(proxied('198.51.100.8')))
})

console.log('\n=== authority form (`[v6]:port` / `v4:port`) ===')

check('a bracketed IPv6 hop keeps the address and drops the port', () => {
  assert.equal(resolve(proxied('[2001:db8::2]:443')), '2001:db8::2')
})

check('a ported IPv4 hop drops the port', () => {
  assert.equal(resolve(proxied('198.51.100.7:5555')), '198.51.100.7')
})

check('a bare IPv6 hop is not mistaken for a ported one', () => {
  // The regression this guards: `last.replace(/:\d+$/, '')` on `2001:db8::1`
  // yields `2001:db8:`, which fails to parse and used to fall back to the
  // socket — silently collapsing every IPv6 client into the proxy's bucket.
  assert.equal(resolve(proxied('2001:db8::1')), '2001:db8::1')
})

check('a bare IPv6 hop in a longer chain survives too', () => {
  assert.equal(resolve(proxied('1.1.1.1, 2001:db8::1')), '2001:db8::1')
})

console.log('\n=== malformed hops fall back to the socket ===')

check('a non-address hop is not a bucket key', () => {
  assert.equal(resolve(proxied('1.1.1.1, not-an-address')), '127.0.0.1')
})

check('an empty header is not a bucket key', () => {
  assert.equal(resolve(proxied(',,,')), '127.0.0.1')
})

check('a missing header uses the socket', () => {
  assert.equal(resolve(req(undefined, '127.0.0.1')), '127.0.0.1')
})

check('a port-only tail is not a bucket key', () => {
  assert.equal(resolve(proxied('1.1.1.1, :443')), '127.0.0.1')
})

check('a bracketed non-address is not a bucket key', () => {
  assert.equal(resolve(proxied('[not-an-address]:443')), '127.0.0.1')
})

console.log('\n=== an untrusted peer never gets to name itself ===')

check('forwarded headers from a non-proxy peer are ignored', () => {
  assert.equal(resolve(req('198.51.100.7', '203.0.113.9')), '203.0.113.9')
})

check('every request from that peer lands in one bucket however it spells the header', () => {
  assert.equal(
    resolve(req('1.1.1.1', '203.0.113.9')),
    resolve(req('2.2.2.2', '203.0.113.9')),
  )
})

check('TRUSTED_PROXIES lets a proxy on another host be trusted', () => {
  const saved = process.env.TRUSTED_PROXIES
  const scoped = createClientIpResolver({ TRUSTED_PROXIES: ' 10.8.0.2 , 10.8.0.3 ' })
  try {
    assert.equal(scoped(req('198.51.100.7', '10.8.0.2')), '198.51.100.7')
    assert.equal(scoped(req('198.51.100.7', '10.8.0.9')), '10.8.0.9')
  } finally {
    if (saved === undefined) delete process.env.TRUSTED_PROXIES
    else process.env.TRUSTED_PROXIES = saved
  }
})

check('TRUST_PROXY_HOPS=2 reaches past a second proxy', () => {
  const twoHops = createClientIpResolver({ TRUST_PROXY_HOPS: '2' })
  // CF appends the real client, nginx appends the CF edge: two proxies written.
  assert.equal(twoHops(proxied('1.1.1.1, 198.51.100.7, 198.51.100.8')), '198.51.100.7')
})

console.log(`\n${failures === 0 ? 'ok' : 'FAIL'} ${failures === 0 ? 'all forwarded-ip checks passed' : `${failures} check(s) failed`}`)
process.exit(failures === 0 ? 0 : 1)
