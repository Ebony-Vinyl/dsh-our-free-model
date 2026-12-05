// governance: not-registered Native worker installation and restore integration; needs a dedicated host run with VM modules enabled.
// Mechanism and actual extension-entry policy checks, using explicit local fixtures.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createExtensionRuntime, parseRegistry } from '../../extensions.js'
import { parsePluginManifest } from '../../plugins.js'
import { NativeRuntime } from '../runtime.mjs'
import { inspectPackage, contentHash } from '../loader.mjs'
import { minimalManifest } from '../../../packages/plugin-sdk/src/vectors.mjs'

const host = { manifestVersions: [3], providerApis: [3], providerApiVersion: '3.0.0', hostVersion: '2.9.1', platform: `${process.platform}-${process.arch}`, contributionKinds: ['providers'], operationKinds: ['chat'], capabilities: [], runtimeDependencies: [] }
function workspace(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-policy-fixture-')), close = []
  t.after(async () => {
    await Promise.all(close.map(fn => fn()))
    assert.equal(path.dirname(fs.realpathSync(root)).toLowerCase(), fs.realpathSync(os.tmpdir()).toLowerCase())
    assert.match(path.basename(root), /^ofm-policy-fixture-/)
    fs.rmSync(root, { recursive: true, force: true })
  })
  return { root, runtime(options = {}) { const runtime = new NativeRuntime({ host, ...options }); close.push(() => runtime.shutdown()); return runtime },
    legacy() { const runtime = createExtensionRuntime({ dataDir: path.join(root, 'data'), logger: { warn() {} } }); close.push(() => runtime.dispose()); return runtime } }
}
function nativeSource(root, id = 'workbuddy') {
  const directory = path.join(root, id); fs.mkdirSync(directory)
  const source = 'throw new Error("excluded factory must never execute"); export function createPlugin() {}\n'
  fs.writeFileSync(path.join(directory, 'main.mjs'), source)
  const manifest = structuredClone(minimalManifest)
  manifest.id = id; manifest.permissions = { network: [], secrets: [], storage: false }; manifest.contributes.providers[0].id = id
  return { root: directory, manifest, files: { 'main.mjs': contentHash(source) } }
}
function page(root, id = 'legacy-safe') {
  const directory = path.join(root, 'local'); fs.mkdirSync(directory)
  const raw = { schemaVersion: 2, id, apiVersion: '^2', kind: 'page', version: '1.0.0', name: 'Local fixture', main: '', files: ['page.html'], contributes: { pages: [{ id: 'help', title: 'Help', entry: 'page.html' }] } }
  fs.writeFileSync(path.join(directory, 'page.html'), '<!doctype html><p>fixture</p>')
  const save = () => fs.writeFileSync(path.join(directory, 'ofm-plugin.json'), JSON.stringify(raw))
  save(); return { raw, directory, save }
}

test('native install rejects excluded and mixed factories before registration or activation', async t => {
  const space = workspace(t), runtime = space.runtime(), source = nativeSource(space.root)
  await assert.rejects(runtime.install(source), { code: 'PACKAGE_ADMISSION_EXCLUDED' })
  source.manifest.id = 'neutral-mixed'
  source.manifest.contributes.providers.push({ ...source.manifest.contributes.providers[0], id: 'raccoon' })
  await assert.rejects(runtime.install(source), error => {
    assert.equal(error.code, 'PACKAGE_ADMISSION_FILTER_REQUIRED')
    assert.equal(error.assessment.allowed[0].id, 'raccoon')
    return true
  })
  assert.equal(runtime.stats().installed, 0); assert.equal(runtime.stats().workersCreated, 0)
})

test('native restore preserves denied old data disabled and allows cleanup without executing it', async t => {
  const space = workspace(t), runtime = space.runtime({ host: { ...host, providerApis: [] } }), source = nativeSource(space.root)
  const descriptor = inspectPackage(source).descriptor
  await runtime.restore({ contract: 'ofm-native-mechanism/1', packages: [{ ...descriptor, enabled: true }] })
  assert.equal(runtime.describe('workbuddy').state, 'disabled')
  assert.equal(runtime.describe('workbuddy').policyBlocked, 'EXCLUDED')
  assert.equal(runtime.registry.list().length, 0)
  assert.throws(() => runtime.enable('workbuddy'), { code: 'PACKAGE_ADMISSION_EXCLUDED' })
  await runtime.disable('workbuddy'); await runtime.uninstall('workbuddy')
  assert.equal(runtime.stats().installed, 0); assert.equal(runtime.stats().workersCreated, 0)
})

test('local imports reject raw aliases and mixed contributions before writing package data', async t => {
  const space = workspace(t), runtime = space.legacy(), source = page(space.root)
  await runtime.init()
  source.raw.aliases = ['magpie-wpt']; source.save()
  await assert.rejects(runtime.installLocal({ path: source.directory, acknowledgeUnsigned: true }), { code: 'PACKAGE_ADMISSION_REVIEW_REQUIRED' })
  delete source.raw.aliases
  source.raw.contributes.pages.push({ id: 'codebuddy', title: 'Old', entry: 'page.html' }); source.save()
  await assert.rejects(runtime.installLocal({ path: source.directory, acknowledgeUnsigned: true }), error => {
    assert.equal(error.code, 'PACKAGE_ADMISSION_FILTER_REQUIRED'); assert.equal(error.assessment.allowed[0].id, 'help'); return true
  })
  assert.deepEqual(runtime.listInstalled(), [])
  assert.equal(fs.existsSync(path.join(space.root, 'data/extensions/packages')), false)
})

test('legacy installed data stays visible for disable and cleanup while page tokens are revoked immediately', async t => {
  const space = workspace(t), runtime = space.legacy(), source = page(space.root)
  await runtime.init(); await runtime.installLocal({ path: source.directory, acknowledgeUnsigned: true })
  const issued = runtime.pages()[0], token = issued.url.split('/')[5]
  assert.ok(runtime.pageAsset(token, 'page.html'))
  const lockFile = path.join(space.root, 'data/extensions/installed.json'), lock = JSON.parse(fs.readFileSync(lockFile))
  lock.extensions[source.raw.id].admissionManifest.aliases = ['xiaoyiwork']
  fs.writeFileSync(lockFile, JSON.stringify(lock))
  assert.equal(runtime.pageAsset(token, 'page.html'), null)
  assert.deepEqual(runtime.pages(), [])
  await assert.rejects(runtime.pageRpc(source.raw.id, 'help', 'plugin.info'), { code: 'PACKAGE_ADMISSION_REVIEW_REQUIRED' })
  const record = runtime.listInstalled()[0]
  assert.equal(record.id, source.raw.id); assert.equal(record.enabled, false); assert.equal(record.configuredEnabled, true)
  await assert.rejects(runtime.setEnabled(source.raw.id, true), { code: 'PACKAGE_ADMISSION_REVIEW_REQUIRED' })
  await runtime.setEnabled(source.raw.id, false)
  await runtime.uninstall(source.raw.id)
  assert.deepEqual(runtime.listInstalled(), [])
})

test('catalog excludes forbidden identities while allowing descriptive mentions', () => {
  const main = { path: 'main.mjs', url: 'https://raw.githubusercontent.com/Ebony-Vinyl/ofm-extensions/main/packages/fixture/main.mjs', size: 20, sha256: 'a'.repeat(64) }
  const entry = { id: 'neutral', version: '1.0.0', type: 'channel', main }
  const view = parseRegistry({ plugins: [{ ...entry, id: 'workbuddy' }, { ...entry, aliases: ['wbkit'] }, { ...entry, description: 'WorkBuddy migration help' }] })
  assert.deepEqual(view.plugins.map(row => row.manifest.id), ['neutral'])
  // Parsing an old manifest remains available to export/migrate/cleanup tools.
  assert.equal(parsePluginManifest({ ...entry, id: 'workbuddy' }).id, 'workbuddy')
})
