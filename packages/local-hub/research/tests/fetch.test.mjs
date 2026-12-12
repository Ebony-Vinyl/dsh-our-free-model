import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { LocalHubError } from '../../contracts.mjs'
import { MAX_PAGE_BYTES, createPinnedResearchLookup, createResearchFetcher, isPublicResearchAddress, normalizeResearchHosts, readResearchResponse, researchRedirect, resolveResearchUrl, validateResearchUrl } from '../fetch.mjs'

const failure = reason => error => error instanceof LocalHubError && error.details?.reason === reason

test('rejects private, loopback, link-local and alternate IP representations', async () => {
  for (const host of ['127.0.0.1', '127.1', '2130706433', '0x7f000001', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.1.1', '[::1]', '[fc00::]', '[fd00::1]', '[fe80::1]', '[::ffff:127.0.0.1]', '[2002:7f00:1::]']) {
    assert.throws(() => validateResearchUrl(`https://${host}/`), failure('RESEARCH_PRIVATE_ADDRESS'), host)
  }
  for (const address of ['0.0.0.0', '224.0.0.1', '198.18.0.1', '192.0.2.1', '2001:db8::1', '::', '::ffff:10.1.1.1']) assert.equal(isPublicResearchAddress(address), false, address)
  for (const address of ['8.8.8.8', '1.1.1.1', '2606:4700:4700::1111']) assert.equal(isPublicResearchAddress(address), true, address)
  await assert.rejects(resolveResearchUrl('https://10.0.0.1', { allowedHosts: ['10.0.0.1'] }), failure('RESEARCH_PRIVATE_ADDRESS'))
})

test('requires HTTPS, rejects URL credentials and matches hosts exactly', async () => {
  const allowedHosts = normalizeResearchHosts(['Example.COM'])
  assert.equal(validateResearchUrl('https://EXAMPLE.com/path#fragment', { allowedHosts }).href, 'https://example.com/path')
  for (const address of ['http://example.com', 'file:///a', 'ftp://example.com']) assert.throws(() => validateResearchUrl(address), failure('RESEARCH_HTTPS_REQUIRED'))
  assert.throws(() => validateResearchUrl('https://user@example.com'), failure('RESEARCH_CREDENTIALS_DENIED'))
  for (const address of ['https://evil-example.com', 'https://sub.example.com', 'https://example.com.evil.com']) assert.throws(() => validateResearchUrl(address, { allowedHosts }), failure('RESEARCH_HOST_DENIED'))
  assert.throws(() => normalizeResearchHosts(['*.example.com']), failure('RESEARCH_INVALID_HOSTS'))
  const fetchPage = createResearchFetcher({ allowedHosts })
  await assert.rejects(fetchPage({ url: 'http://example.com' }), failure('RESEARCH_HTTPS_REQUIRED'))
  await assert.rejects(createResearchFetcher()({ url: 'https://example.com' }), failure('RESEARCH_HOSTS_NOT_INJECTED'))
})

test('redirect rules retain HTTPS and the exact origin', () => {
  const policy = { allowedHosts: ['example.com', 'evil-example.com'] }
  assert.equal(researchRedirect('https://example.com/a', '/b', policy), 'https://example.com/b')
  for (const address of ['https://evil-example.com/b', 'https://sub.example.com', 'http://example.com', 'https://example.com:444/b', 'https://127.0.0.1']) assert.throws(() => researchRedirect('https://example.com/a', address, policy), failure('RESEARCH_REDIRECT_CROSS_ORIGIN'))
})

test('DNS results reject every private address and pin the validated IP without another resolution', () => {
  for (const address of ['127.0.0.1', '10.1.1.1', '::1', 'fc00::1']) assert.throws(() => createPinnedResearchLookup([{ address: '8.8.8.8', family: 4 }, { address, family: address.includes(':') ? 6 : 4 }]), failure('RESEARCH_PRIVATE_ADDRESS'))
  const addresses = [{ address: '8.8.8.8', family: 4 }]
  const pinned = createPinnedResearchLookup(addresses)
  addresses[0].address = '127.0.0.1'
  pinned('example.com', {}, (error, address, family) => { assert.equal(error, null); assert.equal(address, '8.8.8.8'); assert.equal(family, 4) })
  pinned('example.com', { all: true }, (error, values) => { assert.equal(error, null); assert.deepEqual(values, [{ address: '8.8.8.8', family: 4 }]) })
})

test('real HTTP responses exercise redirects, byte limits, MIME policy and body reading', async t => {
  const received = []
  const server = createServer((req, res) => {
    received.push({ method: req.method, headers: req.headers })
    if (req.url === '/cross') { res.writeHead(302, { location: 'https://evil-example.com/article' }); return res.end() }
    if (req.url === '/same') { res.writeHead(302, { location: '/article' }); return res.end() }
    if (req.url === '/declared-large') { res.writeHead(200, { 'content-type': 'text/html', 'content-length': MAX_PAGE_BYTES + 1 }); return res.end('too large') }
    if (req.url === '/stream-large') { res.writeHead(200, { 'content-type': 'text/plain' }); return res.end(Buffer.alloc(MAX_PAGE_BYTES + 1, 97)) }
    if (req.url === '/binary') { res.writeHead(200, { 'content-type': 'application/octet-stream' }); return res.end('binary') }
    if (req.url === '/compressed') { res.writeHead(200, { 'content-type': 'text/html', 'content-encoding': 'gzip' }); return res.end() }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'set-cookie': 'discard=yes' })
    res.end('<html><title>Evidence</title><p>Relevant source content.</p></html>')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) })
  const base = `http://127.0.0.1:${server.address().port}`
  const read = async path => readResearchResponse(await fetch(`${base}${path}`, { redirect: 'manual' }), { url: 'https://example.com/start', allowedHosts: ['example.com', 'evil-example.com'] })
  await assert.rejects(read('/cross'), failure('RESEARCH_REDIRECT_CROSS_ORIGIN'))
  assert.deepEqual(await read('/same'), { redirect: 'https://example.com/article' })
  for (const path of ['/declared-large', '/stream-large']) await assert.rejects(read(path), error => error instanceof LocalHubError && error.code === 'LH_BODY_TOO_LARGE')
  await assert.rejects(read('/binary'), failure('RESEARCH_CONTENT_TYPE_DENIED'))
  await assert.rejects(read('/compressed'), failure('RESEARCH_ENCODING_DENIED'))
  const page = await read('/article')
  assert.equal(page.bytes, Buffer.byteLength(page.text))
  assert.match(page.text, /Relevant source content/)
  assert.equal(page.contentType, 'text/html')
  assert.ok(received.every(value => value.method === 'GET' && value.headers.cookie === undefined && value.headers.authorization === undefined))
})
