import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { minimalManifest } from '../../packages/plugin-sdk/src/vectors.mjs'
import { NativeRuntime } from '../../src/plugin-platform/runtime.mjs'
import { CANDIDATE_CAPABILITIES, openCandidateHost, prepareCandidateDirectory } from '../../src/plugin-platform/candidate.mjs'
import { createNativeProductModels } from '../../src/plugin-platform/product-models.mjs'

const repo = fileURLToPath(new URL('../../', import.meta.url))
const extensionsRoot = path.resolve(process.env.OFM_EXTENSIONS_ROOT ?? path.join(repo, '../ofm-extensions'))
const temporaryParent = fs.realpathSync(os.tmpdir())
const root = fs.mkdtempSync(path.join(temporaryParent, 'ofm-rebind-probe-'))
const cleanups = []
const bootstrapId = 'fixture-rebind-existing', installedId = 'fixture-rebind-new'
const hostVersion = '2.9.1'

async function errorCode(operation, expected) {
  let observed
  try { await operation() } catch (error) { observed = error.code }
  assert.equal(observed, expected)
  return observed
}

async function probe() {
  const { buildPackage, verifyArtifact } = await import(pathToFileURL(path.join(extensionsRoot, 'scripts/artifact-lib/index.mjs')).href)
  const { buildNativeRegistry, nativeRegistrySigningBytes } = await import(pathToFileURL(path.join(extensionsRoot, 'scripts/artifact-lib/native-registry.mjs')).href)
  const artifactsRoot = path.join(root, 'artifacts')
  const build = (id, version) => {
    const sourceDirectory = path.join(root, 'sources', version, id)
    fs.mkdirSync(sourceDirectory, { recursive: true })
    const manifest = structuredClone(minimalManifest)
    manifest.id = id; manifest.version = version
    manifest.permissions = { network: [], secrets: [], storage: false }
    manifest.contributes.providers = [{ id, name: 'Synthetic rebind probe', operationKinds: ['chat'], authMethods: [{ id: 'key', label: 'Synthetic key', kind: 'api-key', inputSchema: {}, resumable: false }] }]
    const model = { id: `model-${version}`, providerId: id, operationKinds: ['chat'], contextWindow: null, maxOutput: null, source: { version, source: 'OFM synthetic local probe', verifiedAt: null } }
    const files = {
      'main.mjs': `export function createPlugin(ctx){return {providers:{[ctx.packageId]:{echo(){return ctx.version},'models.list'(){return ${JSON.stringify([model])}}}}}}`,
      'ofm-plugin.json': JSON.stringify(manifest),
      LICENSE: 'MIT License - synthetic rebind probe only.\n',
    }
    files['ofm-build.json'] = JSON.stringify({ schemaVersion: 1, files: [...Object.keys(files), 'ofm-build.json'], licenseFiles: ['LICENSE'], noticeFiles: [] })
    for (const [name, bytes] of Object.entries(files)) fs.writeFileSync(path.join(sourceDirectory, name), bytes)
    const built = buildPackage({ sourceDirectory, artifactsRoot })
    return { ...built, checked: verifyArtifact(built.path), model }
  }
  const original = build(bootstrapId, '1.0.0'), upgraded = build(bootstrapId, '2.0.0'), added = build(installedId, '1.0.0')
  const indexFile = path.join(root, 'index.json'), signatureFile = path.join(root, 'index.sig')
  const { document } = buildNativeRegistry({ artifactsRoot, outputFile: indexFile })
  const keys = crypto.generateKeyPairSync('ed25519')
  fs.writeFileSync(signatureFile, crypto.sign(null, nativeRegistrySigningBytes(document), keys.privateKey).toString('base64'))
  const baseUrl = pathToFileURL(root + path.sep).href
  const approvals = [], digests = new Set([original.digest, upgraded.digest, added.digest])
  const options = {
    id: 'synthetic-rebind-probe', purpose: 'mechanism-fixtures', environment: {},
    installation: {
      catalog: {
        sources: [{ id: 'probe-source', authority: 'probe-authority', priority: 10, format: 'native', kind: 'local', mirrors: [{ id: 'probe-mirror', indexUrl: pathToFileURL(indexFile).href, signatureUrl: pathToFileURL(signatureFile).href, artifactBaseUrl: pathToFileURL(artifactsRoot + path.sep).href, allowedUrls: [baseUrl] }] }],
        trust: { authorities: [{ id: 'probe-authority', keys: [{ id: 'probe-key', spki: keys.publicKey.export({ format: 'der', type: 'spki' }).toString('base64') }] }] },
        grants: [{ sourceId: 'probe-source', enabled: true }], environment: {}, network: { proxy: null },
      },
      initialRequests: [{ id: bootstrapId, version: '1.0.0', builtin: true }],
      authorize: async ({ resolution }) => {
        const approved = resolution.provenance.trust === 'SIGNED_AUTHORITY' && digests.has(resolution.artifactDigest)
        approvals.push({ id: resolution.id, version: resolution.version, approved })
        return approved
      },
    },
    trustedProviders: [{ packageId: bootstrapId, providerId: bootstrapId, artifactDigest: original.digest,
      adapter: { begin: async () => ({ state: 'completed', credential: { secrets: { key: 'synthetic-rebind-key' } } }), step: async () => ({ state: 'waiting' }) },
      services: { services: {
        read: { methods: { 'models.list': async () => [original.model] } },
        async *execute(request) {
          yield { requestId: request.requestId, sequence: 0, type: 'text', payload: { text: 'synthetic-host-v1' } }
          yield { requestId: request.requestId, sequence: 1, type: 'finish', reason: 'stop' }
        },
      } },
    }],
  }
  const directory = path.join(root, 'candidate')
  prepareCandidateDirectory(directory, options)
  const runtime = new NativeRuntime({ host: { ...CANDIDATE_CAPABILITIES, hostVersion } })
  cleanups.push(() => runtime.shutdown())
  const candidate = await openCandidateHost({ directory, options, extensions: { native: runtime }, ready: Promise.resolve(), hostVersion })
  cleanups.push(() => candidate.close())
  const scope = id => ({ packageId: id, providerId: id })
  const rpc = (id, method, params = {}) => candidate.dispatch({ ...scope(id), method, params })
  const catalogQueries = []
  let changedEvents = 0
  cleanups.push(candidate.onChanged(() => { changedEvents++ }))
  const models = createNativeProductModels({ snapshot: { packages: [{ manifest: original.checked.runtime.manifest }] }, logger: { warn() {} }, candidate: {
    onChanged: listener => candidate.onChanged(listener),
    dispatch(input, context) { if (input.method === 'accounts.list') catalogQueries.push(input.packageId); return candidate.dispatch(input, context) },
  } })
  cleanups.push(() => models.close())
  const login = await rpc(bootstrapId, 'auth.begin', { methodId: 'key' })
  await models.refresh()
  assert.equal(models.catalog().length, 1)
  assert.equal((await models.complete({ model: models.catalog()[0].id, messages: [] })).text, 'synthetic-host-v1')
  const startup = { installedPackages: runtime.listInstalled().length, registeredProviders: candidate.status().auth.registeredProviders, catalogModels: models.catalog().length, completion: 'synthetic-host-v1' }

  const beforeInstall = changedEvents
  const installed = await rpc(installedId, 'packages.install', { request: { id: installedId, version: '1.0.0' } })
  const newPackage = installed.packages.find(row => row.id === installedId)
  assert.equal(newPackage.artifactDigest, added.digest)
  assert.equal(newPackage.trust, 'SIGNED_AUTHORITY')
  assert.equal(runtime.describe(installedId).enabled, true)
  assert.equal(await runtime.invoke({ packageId: installedId, kind: 'providers', id: installedId, method: 'echo' }), '1.0.0')
  assert.equal((await runtime.invoke({ packageId: installedId, kind: 'providers', id: installedId, method: 'models.list' }))[0].id, added.model.id)
  const channel = (await candidate.dispatch({ method: 'channels.list', params: {} })).channels.find(row => row.packageId === installedId)
  assert.deepEqual(channel.authMethods, [])
  const unboundAccount = { ...scope(installedId), accountId: 'synthetic-unbound' }
  const afterInstall = {
    version: newPackage.version, trust: newPackage.trust, verifiedDigestMatches: true, workerVersion: '1.0.0', workerModels: 1,
    auth: await errorCode(() => rpc(installedId, 'auth.begin', { methodId: 'key' }), 'AUTH_PROVIDER_UNKNOWN'),
    models: await errorCode(() => rpc(installedId, 'models.list', { accountRef: unboundAccount }), 'AUTH_ACCOUNT_NOT_FOUND'),
    request: await errorCode(() => rpc(installedId, 'request.execute', { request: { requestId: 'new-package-request', kind: 'chat', accountRef: unboundAccount, input: {} } }), 'AUTH_ACCOUNT_NOT_FOUND'),
    packageChangeEvents: changedEvents - beforeInstall,
  }
  assert.equal(afterInstall.packageChangeEvents, 0)
  catalogQueries.length = 0
  await models.refresh()
  afterInstall.catalogScopes = [...new Set(catalogQueries)]
  afterInstall.newPackageInCatalog = models.catalog().some(row => row.packageId === installedId)
  assert.deepEqual(afterInstall.catalogScopes, [bootstrapId])
  assert.equal(afterInstall.newPackageInCatalog, false)
  assert.equal(candidate.status().auth.registeredProviders, 1)

  const updated = await rpc(bootstrapId, 'packages.install', { request: { id: bootstrapId, version: '2.0.0' } })
  assert.equal(updated.packages.find(row => row.id === bootstrapId).artifactDigest, upgraded.digest)
  assert.equal(await runtime.invoke({ packageId: bootstrapId, kind: 'providers', id: bootstrapId, method: 'echo' }), '2.0.0')
  const methods = await rpc(bootstrapId, 'auth.methods')
  assert.equal(methods[0].available, false)
  assert.equal(methods[0].reason, 'AUTH_POLICY_DENIED')
  const request = { requestId: 'upgraded-package-request', kind: 'chat', accountRef: login.accountRef, input: {} }
  const afterUpgrade = {
    workerVersion: '2.0.0', verifiedDigestMatches: true, authMethodAvailable: methods[0].available, authMethodReason: methods[0].reason,
    auth: await errorCode(() => rpc(bootstrapId, 'auth.begin', { methodId: 'key' }), 'AUTH_POLICY_DENIED'),
    models: await errorCode(() => rpc(bootstrapId, 'models.list', { accountRef: login.accountRef }), 'CANDIDATE_ACCOUNT_UNAVAILABLE'),
    request: await errorCode(() => rpc(bootstrapId, 'request.execute', { request }), 'CANDIDATE_ACCOUNT_UNAVAILABLE'),
  }
  await models.refresh()
  afterUpgrade.catalogModels = models.catalog().length
  assert.equal(afterUpgrade.catalogModels, 0)

  await rpc(bootstrapId, 'packages.rollback', { id: bootstrapId })
  await models.refresh()
  assert.equal((await models.complete({ model: models.catalog()[0].id, messages: [] })).text, 'synthetic-host-v1')
  await rpc(bootstrapId, 'packages.disable', { id: bootstrapId })
  await errorCode(() => rpc(bootstrapId, 'auth.begin', { methodId: 'key' }), 'CANDIDATE_PROVIDER_UNAVAILABLE')
  await rpc(bootstrapId, 'packages.enable', { id: bootstrapId })
  const reenabled = await rpc(bootstrapId, 'auth.begin', { methodId: 'key' })
  assert.equal(reenabled.state, 'completed')
  assert.ok(approvals.some(row => row.id === installedId && row.approved))
  assert.ok(approvals.some(row => row.id === bootstrapId && row.version === '2.0.0' && row.approved))
  return { result: 'REPRODUCED', transport: 'signed local file source; no network', startup, afterInstall, afterUpgrade,
    positiveControls: { rollbackRestoresCompletion: true, sameDigestDisableEnableAuthenticates: true },
    boundary: 'Installation approval does not approve an in-process host adapter; old-digest denial remains correct. No new binding is synthesized by this probe.' }
}

let result
try { result = await probe() }
catch (error) { process.exitCode = 1; result = { result: 'PROBE_FAILED', code: error.code ?? error.name, frames: error.stack?.split('\n').filter(line => /^\s+at /.test(line)).slice(0, 3).map(line => line.trim()) } }
finally {
  const failures = []
  for (const cleanup of cleanups.reverse()) try { await cleanup() } catch (error) { failures.push(error.code ?? error.name) }
  try {
    const target = fs.realpathSync(root)
    assert.equal(path.dirname(target), temporaryParent)
    assert.ok(path.basename(target).startsWith('ofm-rebind-probe-'))
    fs.rmSync(target, { recursive: true, force: true, maxRetries: 10, retryDelay: 40 })
  } catch (error) { failures.push(error.code ?? error.name) }
  if (failures.length) { process.exitCode = 1; result = { ...result, cleanupFailures: failures } }
  else result = { ...result, temporaryDirectoryRemoved: true }
}
console.log(JSON.stringify(result, null, 2))
