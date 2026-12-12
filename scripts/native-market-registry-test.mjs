// The marketplace has to read the native index, not only the legacy shelf.
//
// At 280d2a4 registrySources() returned four registry.json URLs, so the default
// market carried 17 legacy rows and zero native packages even though the store
// could install them. This drives the real runtime against two signed documents
// served from a loopback fetch stub: native first, legacy merged behind it, and
// the legacy shelf still served when the native index is unreachable.
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const repoRoot = fileURLToPath(new URL('..', import.meta.url))
const { buildPackage, jsonBytes, sha256 } = await import(
  pathToFileURL(path.join(repoRoot, 'src/plugin-platform/artifacts/consumer/scripts/artifact-lib/index.mjs')).href,
)
const { stableStringify } = await import(pathToFileURL(path.join(repoRoot, 'src/canonical-json.js')).href)

let failures = 0
const check = (name, actual, expected) => {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  if (!ok) failures++
  console.log((ok ? 'ok  ' : 'FAIL') + ' ' + name + (ok ? '' : '\n       got      ' + String(JSON.stringify(actual)).slice(0, 300) + '\n       expected ' + String(JSON.stringify(expected)).slice(0, 300)))
}

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-native-market-registry-'))
const artifactsRoot = path.join(scratch, 'artifacts')
const packageDirectory = path.join(scratch, 'fixture-native')
fs.mkdirSync(packageDirectory, { recursive: true })

const manifest = {
  schemaVersion: 3, providerApi: 3, id: 'fixture-native', version: '1.0.0',
  name: 'Fixture Native', description: 'A native market fixture.', author: 'OFM', license: 'MIT',
  main: 'main.mjs', files: ['main.mjs', 'host.mjs'],
  permissions: { network: [], secrets: [], storage: false },
  contributes: { tools: [{ id: 'fixture-tool', name: 'Fixture Tool', description: 'A fixture tool.', inputSchema: {}, permissions: [], accountRequired: false, idempotent: true }] },
}
const buildSpec = {
  schemaVersion: 1,
  files: ['main.mjs', 'host.mjs', 'ofm-plugin.json', 'ofm-build.json', 'LICENSE'],
  licenseFiles: ['LICENSE'], noticeFiles: [],
}
fs.writeFileSync(path.join(packageDirectory, 'ofm-plugin.json'), JSON.stringify(manifest))
fs.writeFileSync(path.join(packageDirectory, 'ofm-build.json'), JSON.stringify(buildSpec))
fs.writeFileSync(path.join(packageDirectory, 'LICENSE'), 'MIT fixture only\n')
fs.writeFileSync(path.join(packageDirectory, 'main.mjs'), 'export function createPlugin() { return {} }\n')
fs.writeFileSync(path.join(packageDirectory, 'host.mjs'), 'export function createFixtureHost() { return {} }\n')

const built = buildPackage({ sourceDirectory: packageDirectory, artifactsRoot })
const descriptor = JSON.parse(fs.readFileSync(path.join(built.path, 'artifact.json'), 'utf8'))
const descriptorBytes = jsonBytes(descriptor)
const rawManifest = JSON.parse(fs.readFileSync(path.join(built.path, 'files/ofm-plugin.json'), 'utf8'))
const base = descriptor.id + '/' + descriptor.version
const nativeVersion = {
  version: descriptor.version,
  artifactPath: base,
  artifactDigest: descriptor.digest,
  artifactDescriptor: {
    path: base + '/artifact.json',
    bytes: descriptorBytes.length,
    sha256: sha256(descriptorBytes),
  },
  runtimeContentSha256: descriptor.runtimeContentSha256,
  manifestSchemaVersion: rawManifest.schemaVersion,
  manifest: rawManifest,
  sdk: descriptor.sdk,
  dependencies: { ...descriptor.dependencies, lock: descriptor.sdk.lockSha256 },
  license: descriptor.license,
  licenseFiles: descriptor.licenseFiles,
  noticeFiles: descriptor.noticeFiles,
  files: descriptor.files.map(file => ({
    path: file.path, bytes: file.bytes, sha256: file.sha256, role: file.role,
    artifactPath: base + '/files/' + file.path,
  })),
}
const nativeDocument = {
  format: 'ofm-native-registry/1',
  generatedAt: '2026-12-07T00:00:00.000Z',
  sdk: descriptor.sdk,
  packages: [{ id: descriptor.id, versions: [nativeVersion] }],
}

const legacySource = 'export default { onRequest() { return null } }\n'
const legacyDocument = {
  schemaVersion: 1,
  generatedAt: '2026-12-07T00:00:00.000Z',
  plugins: [
    {
      schemaVersion: 1, id: 'fixture-native', version: '0.9.0', type: 'enhancement',
      name: 'Fixture Native (legacy row)', description: 'A duplicate id from the legacy shelf.', author: 'test', license: 'MIT',
      permissions: { network: [], secrets: [], storage: false }, hooks: ['onRequest'],
      main: { url: 'https://raw.githubusercontent.com/Ebony-Vinyl/ofm-extensions/main/packages/fixture-native/main.mjs', size: Buffer.byteLength(legacySource), sha256: sha256(Buffer.from(legacySource)) },
    },
    {
      schemaVersion: 1, id: 'fixture-legacy', version: '1.0.0', type: 'enhancement',
      name: 'Fixture Legacy', description: 'A legacy-only row.', author: 'test', license: 'MIT',
      permissions: { network: [], secrets: [], storage: false }, hooks: ['onRequest'],
      main: { url: 'https://raw.githubusercontent.com/Ebony-Vinyl/ofm-extensions/main/packages/fixture-legacy/main.mjs', size: Buffer.byteLength(legacySource), sha256: sha256(Buffer.from(legacySource)) },
    },
  ],
}

const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519')
const publicKeySpki = publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
const sign = document => crypto.sign(null, Buffer.from(stableStringify(document)), privateKey).toString('base64')
const nativeSignature = sign(nativeDocument)
const legacySignature = sign(legacyDocument)
process.env.OFM_EXTENSIONS_PUBLIC_KEY = publicKeySpki

const requested = []
let mode = 'both'
globalThis.fetch = async input => {
  const url = String(input)
  requested.push(url)
  const name = url.split('/').at(-1)
  // Only the first mirror answers; the rest is what a partial outage looks
  // like. Serving all four would make "wins" order-dependent noise.
  const official = new URL(url).hostname === 'raw.githubusercontent.com'
  const nativeServed = mode === 'both' || mode === 'native-only'
  const legacyServed = mode === 'both' || mode === 'legacy-only'
  if (name === 'native-registry.json' && nativeServed && official) return new Response(JSON.stringify(nativeDocument), { status: 200 })
  if (name === 'native-registry.sig' && nativeServed && official) return new Response(nativeSignature, { status: 200 })
  if (name === 'registry.json' && legacyServed && official) return new Response(JSON.stringify(legacyDocument), { status: 200 })
  if (name === 'registry.sig' && legacyServed && official) return new Response(legacySignature, { status: 200 })
  return new Response('not found', { status: 404 })
}

const { createExtensionRuntime, marketRegistrySources } = await import(pathToFileURL(path.join(repoRoot, 'src/extensions.js')).href + '?native-market-registry')
const { CANDIDATE_CAPABILITIES } = await import(pathToFileURL(path.join(repoRoot, 'src/plugin-platform/dist/host.mjs')).href)

function runtimeAt(name) {
  const dataDir = path.join(scratch, name)
  fs.mkdirSync(dataDir, { recursive: true })
  return createExtensionRuntime({
    dataDir, hostVersion: '3.0.0', nativeHost: CANDIDATE_CAPABILITIES,
    logger: { warn: () => {}, info: () => {} },
  })
}

const sources = marketRegistrySources()
check('the market reads eight documents, native before legacy', {
  count: sources.length,
  nativeFirst: sources[0].endsWith('/native-registry.json'),
  legacyLast: sources.at(-1).endsWith('/registry.json'),
  artifactsNotAnIndex: sources.every(url => !url.includes('/artifacts/')),
}, { count: 8, nativeFirst: true, legacyLast: true, artifactsNotAnIndex: true })

{
  mode = 'both'
  requested.length = 0
  const runtime = runtimeAt('both')
  try {
    await runtime.refreshRegistry({ force: true })
    const rows = runtime.registryView().plugins
    const nativeRow = rows.find(row => row.id === 'fixture-native')
    check('both signed indexes merge into one shelf with the native row winning the duplicate id', {
      rows: rows.length,
      nativeArtifact: rows.filter(row => row.nativeArtifact !== undefined).length,
      duplicateIsNative: nativeRow?.nativeArtifact !== undefined,
      duplicateVersion: nativeRow?.version,
      legacyOnly: rows.some(row => row.id === 'fixture-legacy'),
    }, { rows: 2, nativeArtifact: 1, duplicateIsNative: true, duplicateVersion: '1.0.0', legacyOnly: true })
    check('the native row keeps the descriptor digest the store plans against', nativeRow?.artifactDigest, descriptor.digest)
    check('the native index is requested first', requested[0].endsWith('/native-registry.json'), true)
    check('the legacy document is requested as well', requested.some(url => url.endsWith('/registry.json')), true)
  } finally { await runtime.dispose() }
}

{
  mode = 'legacy-only'
  const runtime = runtimeAt('legacy-only')
  try {
    await runtime.refreshRegistry({ force: true })
    const view = runtime.registryView()
    check('an unreachable native index falls back to the legacy shelf without an error', {
      rows: view.plugins.length,
      nativeArtifact: view.plugins.filter(row => row.nativeArtifact !== undefined).length,
      sources: runtime.registryMeta().sources.length,
      source: runtime.registryMeta().source.endsWith('/registry.json'),
    }, { rows: 2, nativeArtifact: 0, sources: 1, source: true })
  } finally { await runtime.dispose() }
}

{
  mode = 'native-only'
  const runtime = runtimeAt('native-only')
  try {
    await runtime.refreshRegistry({ force: true })
    const view = runtime.registryView()
    check('a native-only read still serves native rows when the legacy shelf is down', {
      rows: view.plugins.length,
      nativeArtifact: view.plugins.filter(row => row.nativeArtifact !== undefined).length,
    }, { rows: 1, nativeArtifact: 1 })
  } finally { await runtime.dispose() }
}

{
  mode = 'neither'
  const runtime = runtimeAt('neither')
  try {
    await runtime.refreshRegistry({ force: true })
    const view = runtime.registryView()
    check('both indexes down still serves the bundled legacy shelf', {
      nonEmpty: view.plugins.length > 0,
      source: runtime.registryMeta().source,
    }, { nonEmpty: true, source: 'bundled' })
  } finally { await runtime.dispose() }
}

fs.rmSync(scratch, { recursive: true, force: true })
if (failures > 0) {
  console.error(String(failures) + ' check(s) failed')
  process.exitCode = 1
}
