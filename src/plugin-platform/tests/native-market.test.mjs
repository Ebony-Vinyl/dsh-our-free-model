// governance: not-registered Imports sibling ofm-extensions artifact/registry builders and builds that checkout's tools-calc source package.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath, pathToFileURL } from 'node:url'
import http from 'node:http'
import { parseRegistry, verifyRegistrySignature } from '../../extensions.js'
import { installNativeMarketRow, uninstallNativeMarketRow, setNativeMarketEnabled } from '../../native-market.js'
import { openSources } from '../sources/index.mjs'
import { openInstallStore } from '../install/index.mjs'
import { NativeRuntime } from '../runtime.mjs'
import { CANDIDATE_CAPABILITIES } from '../candidate.mjs'
import { verifyArtifact } from '../artifacts/index.mjs'
import { buildPackage } from '../../../../ofm-extensions/scripts/artifact-lib/index.mjs'
import { buildNativeRegistry, nativeRegistrySigningBytes } from '../../../../ofm-extensions/scripts/artifact-lib/native-registry.mjs'

test('legacy marketplace projects a real native index after all native digest checks and preserves its signature bytes', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-native-market-'))
  try {
    const artifactsRoot = path.join(root, 'artifacts')
    const built = buildPackage({ sourceDirectory: fileURLToPath(new URL('../../../../ofm-extensions/packages/tools-calc', import.meta.url)), artifactsRoot })
    const { document } = buildNativeRegistry({ artifactsRoot, outputFile: path.join(root, 'registry.json') })
    const original = JSON.stringify(document), view = parseRegistry(document)
    assert.equal(view.format, 'ofm-native-registry/1')
    assert.equal(view.plugins.length, 1)
    const entry = view.plugins[0]
    assert.equal(entry.manifest.id, 'tools-calc')
    assert.equal(entry.manifest.apiCompatible, false, 'the legacy installer must not execute API3 packages')
    assert.equal(entry.artifactDigest, built.digest)
    assert.equal(entry.nativeArtifact.descriptor.digest, built.digest)
    assert.equal(entry.files.some(file => file.path === 'main.mjs'), true)
    assert.ok(entry.files.every(file => file.url.startsWith('https://raw.githubusercontent.com/Ebony-Vinyl/ofm-extensions/main/artifacts/')))
    const keys = crypto.generateKeyPairSync('ed25519')
    const signature = crypto.sign(null, nativeRegistrySigningBytes(document), keys.privateKey).toString('base64')
    assert.equal(verifyRegistrySignature(document, signature, keys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64')), true)
    assert.equal(JSON.stringify(document), original)
    const tampered = structuredClone(document)
    tampered.packages[0].versions[0].files[0].sha256 = 'a'.repeat(64)
    assert.throws(() => parseRegistry(tampered), /DIGEST|DESCRIPTOR/)
    assert.throws(() => parseRegistry(document, { artifactBaseUrl: 'https://unapproved.invalid/' }), /accepted mirror/)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('market uninstall and toggle dispatch to the store that owns the package', async () => {
  // The marketplace's 卸载/停用 used to reach the VM installer for every row,
  // which answers "extension is not installed" for a package the store owns.
  const calls = []
  const candidate = {
    async dispatch(request) {
      calls.push(request)
      if (request.method === 'packages.uninstall') return { enabled: true, revision: 2, packages: [{ id: 'other', version: '1.0.0', enabled: true }] }
      return { enabled: true, revision: 3, packages: [{ id: 'agent-x', version: '1.0.0', enabled: request.method === 'packages.enable' }] }
    },
  }
  const ready = Promise.resolve(candidate)
  assert.deepEqual(await uninstallNativeMarketRow(ready, 'agent-x'), { id: 'agent-x', removed: true })
  assert.deepEqual(await setNativeMarketEnabled(ready, 'agent-x', false), { id: 'agent-x', enabled: false, version: '1.0.0' })
  assert.deepEqual(await setNativeMarketEnabled(ready, 'agent-x', true), { id: 'agent-x', enabled: true, version: '1.0.0' })
  assert.deepEqual(calls.map(call => [call.method, call.params]), [
    ['packages.uninstall', { id: 'agent-x', data: 'retain' }],
    ['packages.disable', { id: 'agent-x' }],
    ['packages.enable', { id: 'agent-x' }],
  ])
  await assert.rejects(uninstallNativeMarketRow(undefined, 'agent-x'), error => error.code === 'NATIVE_CANDIDATE_NOT_ENABLED')
})

test('market install upgrades a builtin package from official source and uninstall restores the builtin baseline', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-native-builtin-upgrade-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const makeVer = (version, label) => {
    const src = path.join(root, 'src', label, 'fixture-builtin')
    const art = path.join(root, 'art', label)
    fs.mkdirSync(src, { recursive: true })
    const manifest = {
      schemaVersion: 3, providerApi: 3, id: 'fixture-builtin', version,
      name: 'Fixture Builtin', description: 'Builtin upgrade test.', author: 'OFM', license: 'MIT',
      main: 'main.mjs', files: ['main.mjs'],
      permissions: { network: [], secrets: [], storage: false },
      contributes: { tools: [{ id: 'fixture-tool', name: 'Tool', description: 'Tool', inputSchema: {}, permissions: [], accountRequired: false, idempotent: true }] },
    }
    const build = { schemaVersion: 1, files: ['main.mjs', 'ofm-plugin.json', 'ofm-build.json', 'LICENSE'], licenseFiles: ['LICENSE'], noticeFiles: [] }
    fs.writeFileSync(path.join(src, 'ofm-plugin.json'), JSON.stringify(manifest))
    fs.writeFileSync(path.join(src, 'ofm-build.json'), JSON.stringify(build))
    fs.writeFileSync(path.join(src, 'LICENSE'), 'MIT fixture\n')
    fs.writeFileSync(path.join(src, 'main.mjs'), `export function createPlugin() { return { tools: { 'fixture-tool': { run() { return ${JSON.stringify(label)} } } } } }\n`)
    return { art, built: buildPackage({ sourceDirectory: src, artifactsRoot: art }) }
  }
  const v1 = makeVer('0.1.0', 'v1')
  const v2 = makeVer('0.1.1', 'v2')
  const builtinIdx = path.join(root, 'builtin-index.json')
  buildNativeRegistry({ artifactsRoot: v1.art, outputFile: builtinIdx })
  const { document: marketDoc } = buildNativeRegistry({ artifactsRoot: v2.art, outputFile: path.join(root, 'market-index.json') })
  const keys = crypto.generateKeyPairSync('ed25519')
  const spki = keys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
  const sig = crypto.sign(null, nativeRegistrySigningBytes(marketDoc), keys.privateKey).toString('base64')

  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url, 'http://127.0.0.1').pathname
    if (pathname === '/native-registry.json') { res.end(JSON.stringify(marketDoc)); return }
    if (pathname === '/native-registry.sig') { res.end(sig); return }
    if (pathname.startsWith('/artifacts/')) {
      const file = path.join(v2.art, ...pathname.slice('/artifacts/'.length).split('/'))
      if (fs.existsSync(file) && fs.lstatSync(file).isFile()) { res.end(fs.readFileSync(file)); return }
    }
    res.writeHead(404); res.end()
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  server.unref()
  const base = `http://127.0.0.1:${server.address().port}`
  const builtinBase = pathToFileURL(v1.art + path.sep).href
  const builtinIdxBase = pathToFileURL(root + path.sep).href
  const sources = await openSources({
    directory: path.join(root, 'sources'),
    sources: [
      { id: 'builtin-bundle', authority: 'ofm-bundled', priority: 100, kind: 'local', format: 'native',
        mirrors: [{ id: 'bundle-mirror', indexUrl: pathToFileURL(builtinIdx).href, artifactBaseUrl: builtinBase, allowedUrls: [builtinBase, builtinIdxBase] }] },
      { id: 'official', authority: 'ofm-official', priority: 100, kind: 'url', format: 'native',
        mirrors: [{ id: 'mirror-native-0', indexUrl: `${base}/native-registry.json`, signatureUrl: `${base}/native-registry.sig`, artifactBaseUrl: `${base}/artifacts/`, allowedUrls: [`${base}/`] }] },
    ],
    trust: { authorities: [{ id: 'ofm-official', keys: [{ id: 'key-1', spki }] }] },
    grants: [{ sourceId: 'builtin-bundle', enabled: true, unsignedLocal: true }, { sourceId: 'official', enabled: true }],
    network: { allowLoopback: true }, environment: {}, limits: { timeoutMs: 5000 },
  })
  const runtime = new NativeRuntime({ host: CANDIDATE_CAPABILITIES })
  const store = await openInstallStore({ directory: path.join(root, 'store'), sources, runtime, verifyArtifact })
  t.after(async () => {
    await store.close()?.catch?.(() => {})
    await runtime.shutdown()?.catch?.(() => {})
    await Promise.resolve(sources.close()).catch(() => {})
    await new Promise(resolve => { server.closeAllConnections(); server.close(resolve) })
  })

  await store.install({ id: 'fixture-builtin', version: '0.1.0', sourceId: 'builtin-bundle', builtin: true })
  assert.equal(store.snapshot().active['fixture-builtin'].provenance.sourceId, 'builtin-bundle')
  assert.equal(store.snapshot().active['fixture-builtin'].origin, 'builtin')

  const plans = new Map()
  const candidate = {
    async dispatch({ method, params }) {
      if (method === 'packages.status') {
        return { enabled: true, packages: Object.values(store.snapshot().active).map(r => ({ id: r.id, version: r.version, enabled: r.enabled, artifactDigest: r.artifactDigest })) }
      }
      if (method === 'packages.plan') {
        const plan = await store.plan(params.requests)
        plans.set(plan.id, plan)
        return plan
      }
      if (method === 'packages.apply') {
        await store.apply(plans.get(params.planId))
        return { enabled: true, packages: Object.values(store.snapshot().active).map(r => ({ id: r.id, version: r.version, enabled: r.enabled, artifactDigest: r.artifactDigest })) }
      }
      if (method === 'packages.uninstall') {
        await store.uninstall(params.id, { data: params.data })
        return { enabled: true, packages: Object.values(store.snapshot().active).map(r => ({ id: r.id, version: r.version, enabled: r.enabled, artifactDigest: r.artifactDigest })) }
      }
      throw new Error(`unexpected ${method}`)
    },
  }

  const marketView = parseRegistry(marketDoc, { host: CANDIDATE_CAPABILITIES })
  const row = { ...marketView.plugins[0], id: 'fixture-builtin' }
  const upgraded = await installNativeMarketRow(Promise.resolve(candidate), row)
  assert.equal(upgraded.version, '0.1.1')
  assert.equal(store.snapshot().active['fixture-builtin'].origin, 'overlay')
  assert.equal(store.snapshot().active['fixture-builtin'].provenance.sourceId, 'official')

  const uninstalled = await uninstallNativeMarketRow(Promise.resolve(candidate), 'fixture-builtin')
  assert.equal(uninstalled.removed, false, 'builtin baseline stays active after overlay uninstall')
  assert.equal(store.snapshot().active['fixture-builtin'].origin, 'builtin')
  assert.equal(store.snapshot().active['fixture-builtin'].version, '0.1.0')
  assert.equal(store.snapshot().active['fixture-builtin'].provenance.sourceId, 'builtin-bundle')
})
