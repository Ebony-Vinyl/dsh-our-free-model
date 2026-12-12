// governance: not-registered Imports sibling ofm-extensions artifact/registry builders and builds that checkout's tools-calc source package.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { parseRegistry, verifyRegistrySignature } from '../../extensions.js'
import { uninstallNativeMarketRow, setNativeMarketEnabled } from '../../native-market.js'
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
