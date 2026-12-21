/** Product seam only: inert signed fixture bytes; no official release or executable is fetched. */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { createOptionalWorkbench } from '../product.mjs'
import { LATEST_URL, OFFICIAL_REPOSITORY, assetName } from '../source.mjs'

const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const errorCode = code => error => error.code === code && error.message === code
function workspace(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-optional-product-'))
  const hosts = []
  t.after(async () => {
    for (const host of hosts) await host.close()
    assert.equal(path.dirname(directory).toLowerCase(), path.resolve(os.tmpdir()).toLowerCase())
    assert.ok(path.basename(directory).startsWith('ofm-optional-product-'))
    fs.rmSync(directory, { recursive: true, force: true })
  })
  return { directory, open(options = {}) { const host = createOptionalWorkbench({ dataDir: directory, ...options }); hosts.push(host); return host } }
}

test('constructing and closing an unused product adapter does no IO; malformed public input cannot open storage', async t => {
  const env = workspace(t), host = env.open()
  assert.deepEqual(fs.readdirSync(env.directory), [])
  await assert.rejects(host.dispatch('check', {}), errorCode('MAGPIE_EXPLICIT_DOWNLOAD_REQUIRED'))
  await assert.rejects(host.dispatch('check', { action: 'download', url: 'https://untrusted.invalid' }), errorCode('MAGPIE_INVALID_INPUT'))
  await assert.rejects(host.dispatch('download', { action: 'download', planId: '../path' }), errorCode('MAGPIE_PLAN_INVALID'))
  for (const action of ['toString', 'constructor', '__proto__', 'withConnection', 'snapshot', 'close', null, {}]) {
    await assert.rejects(host.dispatch(action), errorCode('MAGPIE_INVALID_INPUT'))
  }
  await assert.rejects(host.withConnection({}), errorCode('MAGPIE_INVALID_INPUT'))
  assert.deepEqual(fs.readdirSync(env.directory), [])
  await host.close()
  assert.deepEqual(fs.readdirSync(env.directory), [])
  await assert.rejects(host.snapshot(), errorCode('MAGPIE_CLOSED'))
})

test('status is local-only; download stays bytes-only without reviewed trust and restart never auto-enables it', { timeout: 30000 }, async t => {
  const env = workspace(t), requests = [], binary = Buffer.from('Inert optional-product fixture; never execute.\n')
  const filename = assetName('win32-x64'), base = 'https://github.com/yetone/magpie-releases/releases/download/v9.8.7/'
  const sums = Buffer.from(`${digest(binary)}  ${filename}\n`), pair = generateKeyPairSync('ed25519')
  const signature = Buffer.from(sign(null, Buffer.concat([Buffer.from('magpie release 9.8.7\n'), sums]), pair.privateKey).toString('base64') + '\n')
  const files = new Map([[filename, binary], ['SHA256SUMS', sums], ['SHA256SUMS.sig', signature]])
  const metadata = Buffer.from(JSON.stringify({ id: 9001, tag_name: 'v9.8.7', draft: false, prerelease: false, assets: [...files].map(([name, bytes], index) => ({ id: index + 1, name, size: bytes.length, digest: `sha256:${digest(bytes)}`, browser_download_url: base + name })) }))
  const request = async url => {
    requests.push(url)
    const bytes = url === LATEST_URL ? metadata : files.get(url.slice(base.length))
    assert.ok(bytes)
    return { status: 200, headers: new Headers({ 'content-length': String(bytes.length) }), body: (async function* () { yield bytes })(), cancel() {} }
  }
  let launches = 0
  // Opt out of the pinned anchor to exercise the bytes-only state for a
  // release signed by a key the host does not trust.
  const managerOptions = { platform: 'win32-x64', request, trustedKeys: [], launcher: { async start() { launches++; throw new Error('fixture must never launch') } } }
  const host = env.open({ managerOptions })
  const empty = await host.snapshot()
  assert.equal(empty.status.state, 'uninstalled'); assert.equal(empty.readiness.reason, 'MAGPIE_NOT_INSTALLED')
  let connected = false
  await assert.rejects(host.withConnection(() => { connected = true }), errorCode('MAGPIE_NOT_READY'))
  assert.equal(connected, false)
  assert.equal(requests.length, 0)
  const checked = await host.dispatch('check', { action: 'download' })
  assert.equal(requests.length, 1); assert.equal(checked.plan.tag, 'v9.8.7')
  const downloaded = await host.dispatch('download', { action: 'download', planId: checked.plan.planId })
  assert.equal(downloaded.status.installed, 1); assert.equal(downloaded.status.ready, false)
  assert.equal(downloaded.versions[0].readiness, 'READY_BYTES_ONLY')
  assert.equal(downloaded.readiness.reason, 'MAGPIE_SIGNATURE_TRUST_MISSING')
  assert.ok(!JSON.stringify(downloaded).includes(env.directory))
  assert.equal(launches, 0)
  await assert.rejects(host.dispatch('enable', { version: downloaded.versions[0].id }), errorCode('MAGPIE_SIGNATURE_TRUST_MISSING'))
  assert.equal(launches, 0)
  await host.close()
  const restored = env.open({ managerOptions }), requestCount = requests.length
  const status = await restored.snapshot()
  assert.equal(requests.length, requestCount); assert.equal(status.status.enabled, false); assert.equal(status.status.ready, false)
  assert.equal(status.versions[0].id, downloaded.versions[0].id)
  const removed = await restored.dispatch('remove', { version: status.versions[0].id, purgeData: false })
  assert.equal(removed.result.dataRetained, true)
  assert.equal(removed.status.installed, 0)
})

test('an additional trusted key can verify a fixture, and enable stops at the launcher seam', { timeout: 30000 }, async t => {
  const env = workspace(t), binary = Buffer.from('Inert optional-product fixture for an extra anchor; never execute.\n')
  const filename = assetName('win32-x64'), base = 'https://github.com/yetone/magpie-releases/releases/download/v9.8.8/'
  const sums = Buffer.from(`${digest(binary)}  ${filename}\n`)
  // Inject an extra key to exercise verification of a separately reviewed release.
  const pair = generateKeyPairSync('ed25519')
  const signature = Buffer.from(sign(null, Buffer.concat([Buffer.from('magpie release 9.8.8\n'), sums]), pair.privateKey).toString('base64') + '\n')
  const files = new Map([[filename, binary], ['SHA256SUMS', sums], ['SHA256SUMS.sig', signature]])
  const metadata = Buffer.from(JSON.stringify({ id: 9002, tag_name: 'v9.8.8', draft: false, prerelease: false, assets: [...files].map(([name, bytes], index) => ({ id: index + 1, name, size: bytes.length, digest: `sha256:${digest(bytes)}`, browser_download_url: base + name })) }))
  const request = async url => {
    const bytes = url === LATEST_URL ? metadata : files.get(url.slice(base.length))
    assert.ok(bytes)
    return { status: 200, headers: new Headers({ 'content-length': String(bytes.length) }), body: (async function* () { yield bytes })(), cancel() {} }
  }
  let launches = 0
  const managerOptions = {
    platform: 'win32-x64', request,
    trustedKeys: [{ id: 'fixture-anchor', publicKey: pair.publicKey.export({ type: 'spki', format: 'pem' }), source: 'Ephemeral fixture key for the extra-anchor seam test.' }],
    launcher: { async start() { launches++; throw new Error('fixture must never launch') } },
  }
  const host = env.open({ managerOptions })
  const checked = await host.dispatch('check', { action: 'download' })
  const downloaded = await host.dispatch('download', { action: 'download', planId: checked.plan.planId })
  assert.equal(downloaded.versions[0].signature.state, 'VERIFIED', 'injected key verifies alongside the pin')
  assert.equal(downloaded.readiness.reason, 'MAGPIE_DISABLED', 'verification passed; the bytes are verified and simply not enabled')
  // Enable now gets past signature verification and reaches the launcher seam
  // (the fixture launcher throws, which the host surfaces as LAUNCH_FAILED).
  await assert.rejects(host.dispatch('enable', { version: downloaded.versions[0].id }), errorCode('MAGPIE_LAUNCH_FAILED'))
  assert.equal(launches, 1, 'enable reached the launcher seam instead of failing at signature trust')
  await host.close()
  // The pin alone compiles and is a real Ed25519 anchor.
  const { compileTrustedKeys } = await import('../source.mjs')
  const { PINNED_MAGPIE_TRUSTED_KEYS } = await import('../product.mjs')
  const compiled = compileTrustedKeys(PINNED_MAGPIE_TRUSTED_KEYS)
  assert.equal(compiled.length, 1)
  assert.equal(compiled[0].key.asymmetricKeyType, 'ed25519')
})

test('default trust verifies the official release before requesting the executable (#1168)', async t => {
  const readFixture = name => fs.readFileSync(new URL(`./fixtures/v0.1.6123/${name}`, import.meta.url))
  const officialRelease = JSON.parse(readFixture('release.json'))
  const sums = readFixture('SHA256SUMS')
  const signature = readFixture('SHA256SUMS.sig')
  const filename = assetName('win32-x64')
  for (const tag of [officialRelease.tag_name, 'v0.1.6124']) {
    await t.test(tag, async subtest => {
      const base = `${OFFICIAL_REPOSITORY}/releases/download/${tag}/`
      const metadata = { ...officialRelease, tag_name: tag,
        assets: officialRelease.assets.map(row => ({ ...row, browser_download_url: base + row.name })) }
      const visited = []
      const request = async url => {
        visited.push(url)
        if (url === base + filename) return new Response(null, { status: 404 })
        if (url === LATEST_URL) return new Response(JSON.stringify(metadata))
        if (url === base + 'SHA256SUMS') return new Response(sums)
        assert.equal(url, base + 'SHA256SUMS.sig')
        return new Response(signature)
      }
      const host = workspace(subtest).open({ managerOptions: { platform: 'win32-x64', request } })
      const checked = await host.dispatch('check', { action: 'download' })
      const download = host.dispatch('download', { action: 'download', planId: checked.plan.planId })

      const expected = [LATEST_URL, base + 'SHA256SUMS', base + 'SHA256SUMS.sig']
      if (tag === officialRelease.tag_name) {
        await assert.rejects(download, errorCode('MAGPIE_HTTP_FAILED'), 'verification must reach the stubbed request')
        expected.push(base + filename)
      } else {
        // A missing pin also allows bytes-only downloads. The same signature for
        // a different version must fail before a request for the binary.
        await assert.rejects(download, errorCode('MAGPIE_SIGNATURE_INVALID'), 'default trust must check the signed version')
      }
      assert.deepEqual(visited, expected)
      assert.equal((await host.snapshot()).status.installed, 0)
    })
  }
})

test('only a well-formed array can explicitly configure workbench trust', async t => {
  const { open, directory } = workspace(t)
  const invalid = [null, false, {}, 'signing-key', [null], [42], Array(1),
    [{ id: 'invalid-key', source: 'test fixture', publicKey: 'invalid PEM' }]]
  for (const trustedKeys of invalid) {
    const host = open({ managerOptions: { trustedKeys } })
    await assert.rejects(host.snapshot(), errorCode('MAGPIE_TRUST_INVALID'))
  }
  assert.deepEqual(fs.readdirSync(directory), [], 'trust is validated before opening storage')
})

test('Windows deployment: only a complete reviewed runtime reaches the private native launcher', async () => {
  const { prepareWindowsLauncher } = await import('../deployment.mjs')
  const manifest = { platform: 'win32-x64', executable: 'C:/runtime/node.exe', version: '22.24.0', sha256: 'a'.repeat(64), size: 512,
    license: { spdx: 'MIT', kind: 'host-reviewed', source: 'https://nodejs.org/license', path: 'C:/runtime/LICENSE', sha256: 'b'.repeat(64), size: 55 } }
  let options
  const warnings = [], logger = { warn: value => warnings.push(value) }, launcher = { start() { assert.fail('construction cannot start Magpie') } }
  const make = async value => { options = value; return launcher }
  const call = (spec, platform = 'win32-x64', factory = make) => prepareWindowsLauncher(spec, 'C:/managed', logger, factory, platform)
  assert.equal(await call(undefined), undefined)
  assert.equal(await call(manifest, 'linux-x64'), undefined)
  assert.deepEqual(warnings, [])
  for (const bad of [null, { ...manifest, executable: 'node.exe' }, { ...manifest, platform: 'win32-arm64' },
    { ...manifest, version: undefined }, { ...manifest, size: 0 }, { ...manifest, sha256: undefined },
    { ...manifest, license: { ...manifest.license, sha256: 'invalid' } }, { ...manifest, license: { ...manifest.license, source: 'http://nodejs.org' } },
    { ...manifest, license: { ...manifest.license, kind: 'fixture-notice' } }]) {
    assert.equal(await call(bad), undefined)
  }
  assert.equal(options, undefined)
  assert.equal(await call(manifest), launcher)
  assert.equal(options.nodeRuntime.sha256, manifest.sha256)
  assert.equal(options.nodeRuntime.license.sha256, manifest.license.sha256)
  assert.equal(options.purpose, 'production')
  const subject = { packageId: 'ofm-workbench' }
  const request = { dependency: { id: 'ofm-workbench-launcher' }, hostOperations: [], permissions: { process: true, files: 'session', ports: 'loopback', network: [] } }
  assert.equal(options.policy(subject, 'use'), true)
  assert.equal(options.policy(subject, 'install'), false)
  assert.equal(options.authorize(subject, request), true)
  assert.equal(options.authorize({ packageId: 'other' }, request), false)
  assert.equal(options.authorize(subject, { ...request, permissions: { ...request.permissions, network: ['outside.invalid'] } }), false)
  assert.equal(options.authorize(subject, { ...request, hostOperations: ['other'] }), false)
  assert.equal(options.authorize(subject, { operation: 'workbench.launch', loopback: true, platform: manifest.platform, nodeLicense: 'host-reviewed' }), true)
  assert.equal(options.authorize(subject, { operation: 'workbench.launch', loopback: false, platform: manifest.platform, nodeLicense: 'host-reviewed' }), false)
  assert.equal(await call(manifest, 'win32-x64', async () => { throw new Error('private-location-fixture') }), undefined)
  assert.ok(warnings.every(warning => !warning.includes('private-location-fixture')))
})

test('optional Windows deployment: construction and disposal never prepare or start the workbench', async t => {
  const env = workspace(t)
  const host = env.open({ nodeRuntime: { get platform() { throw new Error('eager deployment read') } } })
  assert.deepEqual(fs.readdirSync(env.directory), [])
  await host.close()
  assert.deepEqual(fs.readdirSync(env.directory), [])
})

test('Windows product: a broken deployment leaves local status usable and reports one warning on first access, not at startup', { skip: process.platform !== 'win32' }, async t => {
  const env = workspace(t), warnings = [], platform = process.platform + '-' + process.arch
  const absent = { platform, version: '22.24.0', executable: path.join(env.directory, 'unavailable-node.exe'), sha256: 'a'.repeat(64), size: 100,
    license: { spdx: 'MIT', kind: 'host-reviewed', source: 'https://nodejs.org/license', path: path.join(env.directory, 'LICENSE'), size: 12, sha256: 'b'.repeat(64) } }
  const host = env.open({ nodeRuntime: absent, logger: { warn: row => warnings.push(row) } })
  assert.deepEqual(warnings, [])
  assert.deepEqual(fs.readdirSync(env.directory), [])
  const [one, two] = await Promise.all([host.snapshot(), host.snapshot()])
  assert.equal(one.status.state, 'uninstalled')
  assert.equal(two.readiness.reason, 'MAGPIE_NOT_INSTALLED')
  assert.equal(warnings.length, 1)
  assert.ok(!warnings[0].includes(env.directory))
  await host.close()
})
