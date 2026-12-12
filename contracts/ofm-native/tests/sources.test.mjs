import test from 'node:test'
import assert from 'node:assert/strict'
import { gzipSync } from 'node:zlib'
import { sha256 } from '../common.mjs'
import { fetchPublicJson, npmLock } from '../freeze-sources.mjs'
import { tarMembers } from '../community-source.mjs'
import { verifyNpmIntegrity } from '../community-source.mjs'
import crypto from 'node:crypto'

test('public metadata capture preserves response bytes, identity and digest', async () => {
  const body = '{"name":"fixture","version":"1.0.0"}\n'
  const result = await fetchPublicJson('https://example.test/package', { fetcher: async () => new Response(body) })
  assert.equal(result.capture.sha256, sha256(body))
  assert.equal(result.capture.bytes, Buffer.byteLength(body))
  assert.equal(result.data.version, '1.0.0')
})
test('public metadata rejects HTTP, credentials, malformed JSON, failed fetch and oversized bodies', async () => {
  for (const url of ['http://example.test', 'https://user:secret@example.test']) await assert.rejects(fetchPublicJson(url), /credential-free HTTPS/)
  await assert.rejects(fetchPublicJson('https://example.test', { fetcher: async () => new Response('x') }))
  await assert.rejects(fetchPublicJson('https://example.test', { fetcher: async () => new Response('{}', { status: 404 }) }), /HTTP_404/)
  await assert.rejects(fetchPublicJson('https://example.test', { fetcher: async () => new Response('{"large":true}'), maxBytes: 2 }), /TOO_LARGE/)
})
test('npm resolution locks exact metadata but cannot claim archive or behavior verification', () => {
  const row = { name: 'fixture', version: '1.2.3', gitHead: 'a'.repeat(40), dist: { tarball: 'https://registry.npmjs.org/fixture/-/fixture-1.2.3.tgz', integrity: 'sha512-YWJj' } }
  const lock = npmLock('fixture', { data: row, capture: { sha256: 'b'.repeat(64) } }, 'latest')
  assert.equal(lock.version, '1.2.3')
  assert.equal(lock.archiveVerification, 'NOT_RUN')
  for (const invalid of [{ ...row, name: 'other' }, { ...row, version: '^1.0' }, { ...row, dist: { ...row.dist, integrity: '' } }, { ...row, dist: { ...row.dist, tarball: 'http://insecure.test/a' } }]) assert.throws(() => npmLock('fixture', { data: invalid, capture: {} }, 'latest'))
})
test('npm archive verification rejects changed bytes and does not use weaker hash to bypass strongest integrity', () => {
  const bytes = Buffer.from('fixture archive')
  const sha512 = crypto.createHash('sha512').update(bytes).digest('base64')
  assert.doesNotThrow(() => verifyNpmIntegrity(bytes, `sha512-${sha512}`))
  assert.throws(() => verifyNpmIntegrity(Buffer.from('changed'), `sha512-${sha512}`), /MISMATCH/)
  assert.throws(() => verifyNpmIntegrity(bytes, 'sha1-YWJj'), /UNSUPPORTED/)
  const sha256 = crypto.createHash('sha256').update(bytes).digest('base64')
  assert.throws(() => verifyNpmIntegrity(bytes, `sha256-${sha256} sha512-YWJj`), /MISMATCH/)
})
function archive(name, body, mutate) {
  const header = Buffer.alloc(512)
  header.write(name, 0)
  header.write('0000644\0', 100); header.write('0000000\0', 108); header.write('0000000\0', 116)
  header.write(Buffer.byteLength(body).toString(8).padStart(11, '0') + '\0', 124)
  header.fill(32, 148, 156); header.write('0', 156); header.write('ustar\0', 257)
  const checksum = header.reduce((sum, byte) => sum + byte, 0)
  header.write(checksum.toString(8).padStart(6, '0') + '\0 ', 148)
  if (mutate) mutate(header)
  return gzipSync(Buffer.concat([header, Buffer.from(body), Buffer.alloc((512 - Buffer.byteLength(body) % 512) % 512), Buffer.alloc(1024)]))
}
test('research archive reader is non-extracting and validates member size, checksum and paths', () => {
  assert.equal(tarMembers(archive('root/packages/example/package.json', '{}')).get('root/packages/example/package.json').toString(), '{}')
  assert.throws(() => tarMembers(archive('../escape', '{}')), /UNSAFE_MEMBER/)
  assert.throws(() => tarMembers(archive('root/file', '{}', header => header[2] = 0)), /CHECKSUM/)
  assert.throws(() => tarMembers(gzipSync(Buffer.alloc(1024))), /EMPTY_TAR/)
})
