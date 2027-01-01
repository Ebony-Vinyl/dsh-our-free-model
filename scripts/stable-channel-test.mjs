// Local-only. No keys or published records from the real repository are used.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DEFAULT_MANIFEST_SOURCES, PluginUpdater, parseManifest, signManifest, stableStringify } from '../src/updater.js'

const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519')
const verifyKey = publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
const digest = data => crypto.createHash('sha256').update(data).digest('hex')
const domain = 'OFM stable release v1\n'
function release(sequence = 3, version = '4.0.0', commit = 'a'.repeat(40)) {
  const contents = { 'package.json': JSON.stringify({ version, type: 'module' }), 'index.js': 'export const version = ' + JSON.stringify(version) }
  const manifest = parseManifest({ version, files: Object.entries(contents).map(([path, bytes]) =>
    ({ path, size: Buffer.byteLength(bytes), sha256: digest(bytes) })) })
  manifest.signature = signManifest(manifest, privateKey)
  const bytes = JSON.stringify(manifest)
  const pointer = { version, sequence, tag: 'v' + version, commit, manifestSha256: digest(bytes) }
  pointer.signature = crypto.sign(null, Buffer.from(domain + stableStringify(pointer)), privateKey).toString('base64')
  return { bytes, pointer, contents }
}
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stable-channel-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const pkgDir = path.join(root, 'pkg')
  fs.mkdirSync(pkgDir)
  fs.writeFileSync(path.join(pkgDir, 'index.js'), 'export const old = 1')
  fs.writeFileSync(path.join(pkgDir, 'package.json'), '{"type":"module","version":"3.1.0"}')
  const env = { ...release(), calls: [], dataDir: path.join(root, 'data') }
  env.updater = () => new PluginUpdater({ pkgDir, dataDir: env.dataDir, settings: () => ({}),
    manifestPublicKey: verifyKey,
    fetchImpl: async (raw, options) => {
      const url = new URL(raw)
      assert.equal(options.redirect, 'error')
      env.calls.push(url)
      if (env.host && url.hostname !== env.host) return new Response(null, { status: 503 })
      if (url.pathname.endsWith('channels/stable.json')) return Response.json(env.pointer)
      const name = url.pathname.split(env.pointer.commit + '/')[1]
      if (name === 'feed/manifest.json') return new Response(env.bytes)
      return name && Object.hasOwn(env.contents, name) ? new Response(env.contents[name]) : new Response(null, { status: 404 })
    } })
  return env
}
test('no default path resolves main, master or the Release API', () => {
  assert.equal(DEFAULT_MANIFEST_SOURCES.length, 6)
  assert.match(DEFAULT_MANIFEST_SOURCES[0], /releases\/latest$/)
  for (const source of DEFAULT_MANIFEST_SOURCES.slice(1)) assert.match(source, /channels\/stable\.json$/)
})
for (const host of ['raw.githubusercontent.com', 'cdn.jsdelivr.net', 'gcore.jsdelivr.net', 'gh-proxy.com', 'v4.gh-proxy.org']) {
  test('signed pointer pins all bytes via ' + host, async t => {
    const env = fixture(t)
    env.host = host
    const updater = env.updater()
    assert.equal((await updater.check()).available, true)
    const result = await updater.apply({ activate: async () => ({ ok: true, version: env.pointer.version }) })
    assert.equal(result.version, env.pointer.version)
    assert.equal(env.calls.filter(u => u.hostname === host && u.pathname.endsWith('channels/stable.json')).length, 2)
    assert.ok(env.calls.every(u => u.hostname === 'api.github.com'
      || u.pathname.endsWith('channels/stable.json') || u.pathname.includes(env.pointer.commit + '/')))
    assert.ok(env.calls.some(u => u.pathname.endsWith('/index.js') && u.hostname === host))
  })
}
test('an older, properly signed pointer cannot be replayed across restarts or after a broken download', async t => {
  const env = fixture(t)
  env.bytes += ' '
  await assert.rejects(env.updater().check(), /manifest digest/)
  Object.assign(env, release(2, '3.9.0'))
  await assert.rejects(env.updater().check(), /replay/)
  Object.assign(env, release(3, '4.0.0', 'b'.repeat(40)))
  await assert.rejects(env.updater().check(), /conflict/)
  Object.assign(env, release(4, '4.0.0', 'c'.repeat(40)))
  await assert.rejects(env.updater().check(), /version/)
  Object.assign(env, release(4, '3.9.0'))
  await assert.rejects(env.updater().check(), /version/)
  Object.assign(env, release(4, '4.0.1'))
  assert.equal((await env.updater().check()).latest, '4.0.1')
})
test('the inner signature, version and base remain mandatory even with an authentic outer envelope', async t => {
  const env = fixture(t)
  for (const change of [{ signature: '' }, { version: '4.0.1' }, { base: '../../' }]) {
    const bad = { ...JSON.parse(env.bytes), ...change }
    if (change.signature === undefined) bad.signature = signManifest(bad, privateKey)
    env.bytes = JSON.stringify(bad)
    const pointer = { ...release().pointer }
    // Use a fresh history each time so an earlier observation cannot mask a verifier failure.
    delete pointer.signature
    pointer.manifestSha256 = digest(env.bytes)
    pointer.signature = crypto.sign(null, Buffer.from(domain + stableStringify(pointer)), privateKey).toString('base64')
    const current = fixture(t)
    Object.assign(current, { bytes: env.bytes, pointer })
    await assert.rejects(current.updater().check(), /version, base or signature/)
  }
})
test('a newer observation during staging stops the obsolete swap', async t => {
  const env = fixture(t)
  const writer = env.updater()
  await assert.rejects(writer.apply({ beforeInstall: async () => {
    Object.assign(env, release(4, '4.1.0'))
    await env.updater().check()
  } }), /replay/)
  assert.equal(writer.currentVersion(), '3.1.0')
})
test('OS metadata and non-record files do not block updates or reset the replay floor', async t => {
  const env = fixture(t)
  const dir = path.join(env.dataDir, 'stable-releases')
  await env.updater().check()
  for (const name of ['.DS_Store', 'Thumbs.db', 'desktop.ini', '01.json', 'draft.json', 'pending.tmp']) {
    fs.writeFileSync(path.join(dir, name), 'unrelated')
  }
  Object.assign(env, release(4, '4.1.0'))
  assert.equal((await env.updater().check()).latest, '4.1.0')
  Object.assign(env, release(3, '4.0.0'))
  await assert.rejects(env.updater().check(), /replay/)
  assert.equal(fs.readFileSync(path.join(dir, '.DS_Store'), 'utf8'), 'unrelated')
})
test('a corrupt high-water record never resets the floor', async t => {
  const env = fixture(t)
  await env.updater().check()
  fs.writeFileSync(path.join(env.dataDir, 'stable-releases/0.json'), '{}')
  Object.assign(env, release(2, '3.9.0'))
  await assert.rejects(env.updater().check(), /stable pointer/)
})
test('invalid signatures, loose fields, moving refs and prerelease versions cannot authorize updates', async t => {
  const env = fixture(t)
  for (const pointer of [{ ...env.pointer, sequence: 40 }, { ...env.pointer, unknown: true },
    release(0).pointer, release(3, '4.0.0-beta').pointer, release(3, '4.0.0', 'main').pointer]) {
    env.pointer = pointer
    await assert.rejects(env.updater().check(), /stable pointer/)
  }
  assert.ok(env.calls.every(u => u.hostname === 'api.github.com' || u.pathname.endsWith('channels/stable.json')))
  Object.assign(env, release(1, '2.0.0'))
  await assert.rejects(env.updater().check(), /installed/)
})
