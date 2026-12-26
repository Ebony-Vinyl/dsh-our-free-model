/** Targeted signed-loopback mechanism checks; not live-market acceptance. */
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { once } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import { stableStringify } from '../src/updater.js'

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-version-management-'))
const files = new Map()
let damaged = ''
let holdDownload
let document
let signature
const requests = []
const server = http.createServer(async (req, res) => {
  requests.push(req.url)
  if (req.url === '/registry.json') return res.end(JSON.stringify(document))
  if (req.url === '/registry.sig') return res.end(signature)
  if (holdDownload) await holdDownload
  const body = files.get(req.url)
  if (!body) { res.writeHead(404); return res.end() }
  res.end(req.url === damaged ? 'tampered' : body)
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const origin = `http://127.0.0.1:${server.address().port}`
const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519')
const manifest = (id, version, extra = {}) => ({
  schemaVersion: 1, id, name: id, version, type: 'enhancement', main: 'main.mjs',
  permissions: { network: [], secrets: ['apiKey'], storage: true }, hooks: ['onRequest'],
  config: [{ key: 'region', type: 'text', label: 'Region', default: 'us' }], ...extra,
})
const file = (id, version) => {
  const comment = id === 'version-other' ? '// 已安装 📦\n' : ''
  const body = `${comment}export default { onRequest(ctx, body) { return { ...body, version: '${version}' } } }\n`
  const url = `/${id}/${version}/main.mjs`
  files.set(url, body)
  // Old registries measured decoded text. Current entries use UTF-8 bytes.
  const size = version === '2.0.0' ? Buffer.byteLength(body) : body.length
  return { path: 'main.mjs', url: origin + url, size, sha256: crypto.createHash('sha256').update(body).digest('hex') }
}
const entries = ['version-demo', 'version-other'].map(id => ({
  ...manifest(id, '2.0.0'), main: file(id, '2.0.0'),
  versions: ['1.5.0', '1.0.0', '0.5.0'].map(version => ({
    version, manifest: manifest(id, version, version === '0.5.0' ? { minHost: '99.0.0' } : {}),
    files: [file(id, version)], publishedAt: '2026-11-01T00:00:00Z',
  })),
}))
const unicodeEntry = entries.find(entry => entry.id === 'version-other')
unicodeEntry.versions.find(entry => entry.version === '1.5.0').files[0].size += 1
document = { schemaVersion: 1, generatedAt: '2026-11-28T00:00:00Z', plugins: entries }
signature = crypto.sign(null, Buffer.from(stableStringify(document)), privateKey).toString('base64')
process.env.OFM_EXTENSIONS_REGISTRY = origin + '/registry.json'
process.env.OFM_EXTENSIONS_PUBLIC_KEY = publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
process.env.OFM_TEST_UPSTREAM = '1'
const { createExtensionRuntime } = await import('../src/extensions.js')
const runtimes = []
const runtime = name => {
  const dir = path.join(dataDir, name)
  const value = createExtensionRuntime({ dataDir: dir, hostVersion: '2.8.1', logger: { warn() {} } })
  runtimes.push(value)
  return { value, dir, lock: path.join(dir, 'extensions', 'installed.json') }
}
after(async () => {
  for (const value of runtimes) await value.dispose()
  await new Promise(resolve => server.close(resolve))
  fs.rmSync(dataDir, { recursive: true, force: true })
})

test('signed Unicode sources support byte-sized installs and character-sized rollback', async () => {
  const { value, dir } = runtime('unicode')
  const installed = version => fs.readFileSync(path.join(dir, 'extensions', 'packages', 'version-other', version, 'main.mjs'))
  const expected = version => Buffer.from(files.get(`/version-other/${version}/main.mjs`))
  await value.install('version-other')
  assert.deepEqual(installed('2.0.0'), expected('2.0.0'))
  await assert.rejects(value.rollback('version-other', '1.5.0'), /registry signed/)
  assert.equal(value.listInstalled()[0].version, '2.0.0')
  await value.rollback('version-other', '1.0.0')
  assert.deepEqual(installed('1.0.0'), expected('1.0.0'))
})

test('pin blocks implicit, explicit and stale bulk installs before downloading', async () => {
  const { value } = runtime('pin')
  await value.install('version-demo', { version: '1.0.0' })
  value.setPinnedVersion('version-demo', '1.0.0')
  const before = requests.length
  await assert.rejects(value.install('version-demo'), /pinned.*1\.0\.0/i)
  await assert.rejects(value.install('version-demo', { version: '2.0.0' }), /pinned.*1\.0\.0/i)
  assert.equal(requests.length, before)
  assert.deepEqual(value.updatesAvailable(), [])
  assert.equal(value.registryView().plugins[0].updateAvailable, false)
  value.setPinnedVersion('version-demo', null)
  assert.equal(value.registryView().plugins[0].updateAvailable, true)
  assert.equal((await value.install('version-demo')).version, '2.0.0')
})

test('reinstall preserves pin and only installed versions can be pinned', async () => {
  const { value, dir } = runtime('persist')
  await value.install('version-demo')
  assert.throws(() => value.setPinnedVersion('version-demo', '1.0.0'), /installed version/i)
  value.setPinnedVersion('version-demo', '2.0.0')
  assert.equal((await value.install('version-demo')).pinnedVersion, '2.0.0')
  const restored = createExtensionRuntime({ dataDir: dir, hostVersion: '2.8.1', logger: { warn() {} } })
  runtimes.push(restored)
  assert.equal(restored.listInstalled()[0].pinnedVersion, '2.0.0')
})

test('history includes current and signed latest, with compatibility and rollback flags', async () => {
  const { value } = runtime('history')
  await value.install('version-demo', { version: '1.0.0' })
  const history = value.installedHistory('version-demo')
  assert.deepEqual(history.map(row => row.version), ['2.0.0', '1.5.0', '1.0.0', '0.5.0'])
  assert.equal(history.find(row => row.version === '2.0.0').rollbackAvailable, false)
  assert.equal(history.find(row => row.version === '0.5.0').installable, false)
  assert.equal(value.registryView().plugins[0].versions[0].version, '2.0.0')
})

test('rollback switches signed bytes and pin together, keeping configuration and enabled state', async () => {
  const { value } = runtime('rollback')
  await value.install('version-demo')
  await value.saveConfig('version-demo', { region: 'eu' })
  await value.saveSecret('version-demo', 'apiKey', 'version-secret')
  value.setPinnedVersion('version-demo', '2.0.0')
  const result = await value.rollback('version-demo', '1.0.0')
  assert.equal(result.version, '1.0.0')
  assert.equal(result.pinnedVersion, '1.0.0')
  assert.equal(result.values.region, 'eu')
  assert.equal(result.enabled, false)
  assert.equal(result.secrets[0].hasValue, true)
  assert.equal(value.installedHistory('version-demo').find(row => row.version === '1.0.0').current, true)
  await assert.rejects(value.rollback('version-demo', '2.0.0'), /older/i)
  await assert.rejects(value.rollback('version-demo', '1.0.0'), /older/i)
})

test('failed rollback leaves installed bytes, pin and configuration unchanged and can retry', async () => {
  const { value, lock } = runtime('failure')
  await value.install('version-demo')
  value.setPinnedVersion('version-demo', '2.0.0')
  const before = fs.readFileSync(lock, 'utf8')
  damaged = '/version-demo/1.0.0/main.mjs'
  try { await assert.rejects(value.rollback('version-demo', '1.0.0'), /signed digest/i) }
  finally { damaged = '' }
  assert.equal(fs.readFileSync(lock, 'utf8'), before)
  assert.equal((await value.rollback('version-demo', '1.0.0')).pinnedVersion, '1.0.0')
})

test('a legacy timestamp starts one new window that survives restart and expires on time', async t => {
  const { value, lock } = runtime('legacy-stamp')
  await value.install('version-demo', { version: '1.0.0' })
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const saved = JSON.parse(fs.readFileSync(lock, 'utf8'))
  saved.extensions['version-demo'].updateSeen = now - 3 * 3_600_000
  fs.writeFileSync(lock, JSON.stringify(saved))
  const [fresh] = value.updatesAvailable()
  assert.equal(fresh.ready, false)
  assert.equal(fresh.seenAt, now)
  assert.equal(JSON.parse(fs.readFileSync(lock, 'utf8')).extensions['version-demo'].updateSeenVersion, '2.0.0')
  await value.dispose()
  const { value: restored } = runtime('legacy-stamp')
  await restored.refreshRegistry()
  now += 2 * 3_600_000 - 1
  const [waiting] = restored.updatesAvailable()
  assert.equal(waiting.seenAt, fresh.seenAt)
  assert.equal(waiting.soakRemainingMs, 1)
  assert.equal(waiting.ready, false)
  now++
  assert.equal(restored.updatesAvailable()[0].ready, true)
  await restored.setEnabled('version-demo', true)
  assert.deepEqual((await restored.autoUpdate()).installed, [{ id: 'version-demo', from: '1.0.0', to: '2.0.0' }])
})

test('a clock correction cannot strand a version behind a future timestamp', async t => {
  const { value } = runtime('future-stamp')
  await value.install('version-demo', { version: '1.0.0' })
  const [first] = value.updatesAvailable()
  const now = first.seenAt - 24 * 3_600_000
  t.mock.method(Date, 'now', () => now)
  const [corrected] = value.updatesAvailable()
  assert.equal(corrected.seenAt, now)
  assert.equal(corrected.soakRemainingMs, 2 * 3_600_000)
})

test('automatic update excludes pinned packages even after soak and updates the unpinned peer', async t => {
  const { value } = runtime('auto')
  for (const id of ['version-demo', 'version-other']) {
    await value.install(id, { version: '1.0.0' })
    await value.setEnabled(id, true)
  }
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  assert.deepEqual(value.updatesAvailable().map(row => row.to), ['2.0.0', '2.0.0'])
  value.setPinnedVersion('version-demo', '1.0.0')
  now += 3 * 3_600_000
  const result = await value.autoUpdate()
  assert.deepEqual(result.installed.map(row => row.id), ['version-other'])
  assert.deepEqual(result.failed, [])
  assert.equal(value.listInstalled().find(row => row.id === 'version-demo').version, '1.0.0')
  value.setPinnedVersion('version-demo', null)
  assert.equal(value.updatesAvailable()[0].seenAt, now)
})

test('unpinning while an automatic download is in flight invalidates its observation', { timeout: 5000 }, async t => {
  const { value } = runtime('auto-race')
  await value.install('version-demo', { version: '1.0.0' })
  await value.setEnabled('version-demo', true)
  const [offer] = value.updatesAvailable()
  t.mock.method(Date, 'now', () => offer.seenAt + 3 * 3_600_000)
  let release
  holdDownload = new Promise(resolve => { release = resolve })
  const downloading = once(server, 'request', { signal: t.signal })
  const pending = value.autoUpdate()
  try {
    const [request] = await downloading
    assert.equal(request.url, '/version-demo/2.0.0/main.mjs')
    value.setPinnedVersion('version-demo', '1.0.0')
    value.setPinnedVersion('version-demo', null)
  } finally { holdDownload = undefined; release() }
  const result = await pending
  assert.deepEqual(result.installed, [])
  assert.match(result.failed[0].reason, /observation changed/)
  assert.equal(value.listInstalled()[0].version, '1.0.0')
  assert.equal(value.updatesAvailable()[0].ready, false)
})

test('pin changes during a download are checked before update commit', async () => {
  const { value } = runtime('race')
  await value.install('version-demo', { version: '1.0.0' })
  let release
  holdDownload = new Promise(resolve => { release = resolve })
  const before = requests.length
  const pending = value.install('version-demo')
  try {
    while (requests.length === before) await new Promise(resolve => setTimeout(resolve, 5))
    value.setPinnedVersion('version-demo', '1.0.0')
  } finally { holdDownload = undefined; release() }
  await assert.rejects(pending, /pinned.*1\.0\.0/i)
  assert.equal(value.listInstalled()[0].version, '1.0.0')
  assert.equal(value.listInstalled()[0].pinnedVersion, '1.0.0')
})

test('developer local reinstall cannot replace or erase an existing pin', async () => {
  const { value, dir } = runtime('local-pin')
  await value.install('version-demo')
  value.setPinnedVersion('version-demo', '2.0.0')
  const local = path.join(dir, 'local-source')
  fs.mkdirSync(local)
  fs.writeFileSync(path.join(local, 'main.mjs'), files.get('/version-demo/1.0.0/main.mjs'))
  const writeManifest = version => fs.writeFileSync(path.join(local, 'ofm-plugin.json'), JSON.stringify({ ...manifest('version-demo', version), files: ['main.mjs'] }))
  writeManifest('1.0.0')
  await assert.rejects(value.installLocal({ path: local, acknowledgeUnsigned: true }), /pinned.*2\.0\.0/i)
  writeManifest('2.0.0')
  assert.equal((await value.installLocal({ path: local, acknowledgeUnsigned: true })).pinnedVersion, '2.0.0')
})

test('standalone session routes persist pin and rollback and reject pinned installs', async () => {
  const { startStandalone } = await import('../packages/standalone/service.mjs')
  const service = await startStandalone({ dataDir: path.join(dataDir, 'http'), port: 0, refresh: false, nativeCandidate: false, logger: { warn() {}, info() {} } })
  try {
    let cookie = ''
    const request = async (suffix, body) => {
      const response = await fetch(service.url + '/api/management' + suffix, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { origin: service.url, cookie, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
      if (response.headers.get('set-cookie')) cookie = response.headers.get('set-cookie').split(';')[0]
      return { status: response.status, body: await response.json() }
    }
    const bootstrapToken = new URLSearchParams(new URL(service.managementUrl).hash.slice(1)).get('login')
    assert.equal((await request('/session', { bootstrapToken })).status, 200)
    assert.equal((await request('/plugins/install', { id: 'version-demo' })).status, 200)
    assert.equal((await request('/plugins/pin', { id: 'version-demo', version: '2.0.0' })).body.record.pinnedVersion, '2.0.0')
    const rollback = await request('/plugins/rollback', { id: 'version-demo', version: '1.0.0' })
    assert.equal(rollback.status, 200)
    assert.equal(rollback.body.record.pinnedVersion, '1.0.0')
    assert.equal((await request('/plugins/install', { id: 'version-demo' })).status, 400)
    const history = await request('/plugins/history?id=version-demo')
    assert.equal(history.body.versions.find(row => row.version === '1.0.0').current, true)
    assert.equal((await request('/plugins')).body.installed.find(row => row.id === 'version-demo').pinnedVersion, '1.0.0')
    assert.equal((await request('/plugins/pin', { id: 'version-demo', version: null })).status, 200)
    assert.equal((await request('/plugins/install', { id: 'version-demo' })).body.record.version, '2.0.0')
  } finally { await service.close() }
})
