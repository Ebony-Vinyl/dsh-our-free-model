import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { readProductionBundle, defaultProductionBundleRoot } from '../production-bundle.mjs'
import { createProductionNativeCandidate } from '../production.mjs'
import { createExtensionRuntime } from '../../extensions.js'
import { CANDIDATE_CAPABILITIES, prepareCandidateDirectory, openCandidateHost } from '../candidate.mjs'
import { updateProductionBundle } from '../../../scripts/sync-ofm-native.mjs'

const accountRef = { packageId: 'trae', providerId: 'trae-cn', accountId: 'offline-account' }
const credentialRef = { id: 'offline-credential', revision: 1 }
const failures = [[401, 'TRAE_AUTH_EXPIRED'], [1005, 'TRAE_QUOTA_1005'], [4008, 'TRAE_QUOTA_4008'], [4011, 'TRAE_RATE_LIMIT_4011'], [4001, 'TRAE_UPSTREAM_4001']]
const rootUrl = new URL('../../../', import.meta.url)
const bundleRoot = process.env.OFM_TRAE_TEST_BUNDLE_ROOT || defaultProductionBundleRoot()
const extensionsRoot = process.env.OFM_EXTENSIONS_ROOT || fileURLToPath(new URL('../../../../ofm-extensions/', import.meta.url))
const catalog = { function_configs: [{ function: 'solo_coder', config_info_list: [{ config_name: 'offline-model', display_config: { max_mode: true }, context_window_tokens: { dev: 200000, max: 1000000 }, model_detail_list: [{ model_name: 'offline-model__dev', max_tokens: 32000 }] }] }] }
function workspace() { return fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-trae-bundle-test-')) }
function removeWorkspace(root) {
  assert.equal(path.dirname(root), path.resolve(os.tmpdir()))
  assert.match(path.basename(root), /^ofm-trae-bundle-test-/)
  fs.rmSync(root, { recursive: true, force: true })
}

test('default native archive validates and repacks identical bytes without extension sources', () => {
  const loaded = readProductionBundle(bundleRoot), root = workspace()
  try {
    // Archive form: active.json + bundle-<digest>.json.gz. An expanded
    // `vendor/ofm-native/bundles/` build cache would report every package file
    // instead, so this test expects the clean-checkout archive layout.
    assert.equal(loaded.files.length, 2)
    fs.copyFileSync(path.join(bundleRoot, 'active.json'), path.join(root, 'active.json'))
    fs.copyFileSync(path.join(bundleRoot, `bundle-${loaded.digest}.json.gz`), path.join(root, `bundle-${loaded.digest}.json.gz`))
    assert.equal(readProductionBundle(root).digest, loaded.digest)
    const corrupt = path.join(root, 'corrupt'); fs.mkdirSync(corrupt)
    fs.copyFileSync(path.join(root, 'active.json'), path.join(corrupt, 'active.json'))
    fs.writeFileSync(path.join(corrupt, `bundle-${loaded.digest}.json.gz`), 'invalid archive')
    assert.throws(() => readProductionBundle(corrupt))
  } finally { removeWorkspace(root) }
})

test('default product loader installs TRAE and preserves device, Max metadata and upstream failures', { timeout: 240000 }, async () => {
  const loaded = readProductionBundle(bundleRoot), row = loaded.packages.find(row => row.id === 'trae'), root = workspace()
  let options, candidate, extensions
  try {
    options = await createProductionNativeCandidate({ bundleRoot, packageIds: ['trae'], dataDir: path.join(root, 'native'), logger: {} })
    const provider = options.trustedProviders.find(row => row.providerId === 'trae-cn')
    assert.equal(provider.artifactDigest, row.checked.descriptor.digest)
    const signed = await provider.signers['trae-ide']({ url: 'https://trae-api-cn.mchost.guru/api/agent/v3/llm_utils_chat', body: Buffer.from('{"session_id":"offline"}') }, { accountRef, credential: { secrets: { providerId: 'trae-cn', accessToken: 'offline-access', userId: 'offline-user', deviceId: '1234567890123456', machineId: 'a'.repeat(32) } } })
    assert.match(signed.headers['x-device-id'], /^\d{15}$/)
    assert.match(signed.headers['x-machine-id'], /^[a-f0-9]{64}$/)
    for (const [upstreamCode, code] of failures) {
      const failure = provider.onHttpFailure({ status: upstreamCode === 401 ? 401 : 403, diagnostic: { code: upstreamCode, message: 'offline-secret' } })
      assert.equal(failure.code, code)
      assert.equal(failure.details.upstreamCode, upstreamCode)
      assert.doesNotMatch(JSON.stringify(failure), /offline-secret/)
      const bytes = async function* () { yield new TextEncoder().encode(`event: error\ndata: ${JSON.stringify({ code: upstreamCode, message: 'offline-secret' })}\n\n`) }
      await assert.rejects(async () => { for await (const chunk of provider.services.responseTransforms['trae-solo'](bytes())) assert.ok(chunk) }, error => error.code === code && error.details.upstreamCode === upstreamCode && !error.message.includes('offline-secret'))
    }
    const protocol = await import(pathToFileURL(path.join(row.root, 'files/protocol.mjs')).href)
    for (const traeMaxContext of [false, true]) {
      const model = protocol.parseModels(catalog, accountRef, protocol.selectOrigins('trae-cn'), 1000, { traeMaxContext })[0]
      assert.equal(model.contextWindow, traeMaxContext ? 1000000 : 200000)
      assert.deepEqual(model.extensions.contextWindowTokens, { dev: 200000, max: 1000000 })
      assert.equal(model.extensions.maxMode, true)
      const prepared = protocol.prepare({ requestId: 'offline', kind: 'chat', modelId: model.id, accountRef, input: { messages: [{ role: 'user', content: 'offline' }] }, extensions: { ofmCredentialRef: credentialRef, ofmModelMetadata: model.extensions, traeMaxContext } })
      assert.equal(prepared.body.context_window_size, traeMaxContext ? model.contextWindow : undefined)
      assert.equal(prepared.body.model_selection_strategy, traeMaxContext ? 'max' : undefined)
    }
    const crossChannel = protocol.parseModels({
      function_configs: [
        { function: 'solo_work_lite', config_info_list: [{ config_name: 'cross-channel', display_config: { max_mode: false }, context_window_tokens: { dev: 116000 } }] },
        { function: 'solo_agent', config_info_list: [{ config_name: 'cross-channel', display_config: { max_mode: true }, context_window_tokens: { dev: 200000, max: 1000000 } }] },
      ],
    }, accountRef, protocol.selectOrigins('trae-cn'), 1000, { traeMaxContext: true })[0]
    assert.equal(crossChannel.contextWindow, 1000000)
    const crossPrepared = protocol.prepare({ requestId: 'offline', kind: 'chat', modelId: crossChannel.id, accountRef, input: { messages: [{ role: 'user', content: 'offline' }] }, extensions: { ofmCredentialRef: credentialRef, ofmModelMetadata: crossChannel.extensions, traeMaxContext: true } })
    assert.equal(crossPrepared.body.function, 'solo_agent')
    assert.equal(crossPrepared.body.context_window_size, 1000000)
    options.installation.initialRequests = options.installation.initialRequests.filter(row => row.id === 'trae')
    const directory = path.join(root, 'candidate')
    prepareCandidateDirectory(directory, options)
    const version = JSON.parse(fs.readFileSync(new URL('package.json', rootUrl))).version
    extensions = createExtensionRuntime({ dataDir: path.join(root, 'host'), hostVersion: version, nativeHost: CANDIDATE_CAPABILITIES })
    candidate = await openCandidateHost({ directory, options, extensions, ready: extensions.init(), hostVersion: version })
    const status = await candidate.dispatch({ method: 'packages.status', params: {} })
    assert.equal(status.enabled, true)
    assert.deepEqual(status.packages.map(row => row.id), ['trae'])
    assert.equal(status.packages[0].artifactDigest, row.checked.descriptor.digest)
    assert.deepEqual(candidate.providerScopes().map(row => row.providerId).sort(), ['trae-cn', 'trae-global'])
  } finally { await candidate?.close(); await extensions?.native.shutdown(); await options?.close(); removeWorkspace(root) }
})

test('bundle update builds only TRAE, retains every other artifact and leaves active bytes on a rejected update', { skip: !fs.existsSync(path.join(extensionsRoot, 'scripts/artifact-lib/index.mjs')), timeout: 240000 }, async () => {
  const root = workspace(), before = readProductionBundle(bundleRoot)
  try {
    const isolated = path.join(root, 'extensions'), destination = path.join(root, 'bundle')
    for (const relative of ['scripts/artifact-lib', 'sdk', 'packages/trae']) {
      const target = path.join(isolated, relative)
      fs.mkdirSync(path.dirname(target), { recursive: true })
      fs.cpSync(path.join(extensionsRoot, relative), target, { recursive: true })
    }
    fs.appendFileSync(path.join(isolated, 'packages/trae/NOTICE'), '\nOffline bundle selection fixture.\n')
    const result = await updateProductionBundle({ extensionsRoot: isolated, destination, sourceRoot: bundleRoot, packageIds: ['trae'] })
    const after = readProductionBundle(destination)
    assert.deepEqual(result.updatedPackages, ['trae'])
    assert.equal(after.packages.length, before.packages.length)
    for (const previous of before.packages) {
      const updated = after.packages.find(row => row.id === previous.id)
      if (previous.id === 'trae') assert.notEqual(updated.checked.descriptor.digest, previous.checked.descriptor.digest)
      else {
        assert.deepEqual(updated.checked.descriptorBytes, previous.checked.descriptorBytes)
        assert.deepEqual(updated.checked.resources, previous.checked.resources)
      }
    }
    const active = fs.readFileSync(path.join(destination, 'active.json'))
    const archive = fs.readFileSync(result.archiveFile)
    const check = packageIds => updateProductionBundle({ extensionsRoot: isolated, destination, packageIds, check: true })
    const verified = await check(['trae'])
    assert.equal(verified.status, 'CHECKED')
    assert.equal(verified.digest, after.digest)
    await assert.rejects(check(['unknown-provider']), /INVALID_BUNDLE_PACKAGE_UPDATE_SELECTION/)
    await assert.rejects(check(['trae', 'trae']), /INVALID_BUNDLE_PACKAGE_UPDATE_SELECTION/)

    // Semantically equivalent SDK metadata with different bytes still changes the lock digest.
    const sdkPath = path.join(isolated, 'sdk/sdk.lock.json')
    const sdk = fs.readFileSync(sdkPath)
    fs.appendFileSync(sdkPath, '\n')
    await assert.rejects(check(['trae']), /PROFILE_OR_SDK_LOCK_MISMATCH/)
    fs.writeFileSync(sdkPath, sdk)

    fs.appendFileSync(path.join(isolated, 'packages/trae/NOTICE'), '\nChanged after locking.\n')
    const cli = spawnSync(process.execPath, [
      fileURLToPath(new URL('scripts/sync-ofm-native.mjs', rootUrl)), '--update-package', 'trae', '--check',
      '--extensions-root', isolated, '--out', destination,
    ], { encoding: 'utf8', windowsHide: true, timeout: 60_000 })
    assert.equal(cli.status, 1, cli.error?.message || cli.stdout)
    assert.match(cli.stderr, /BUNDLE_PACKAGE_SOURCE_MISMATCH:trae/)
    assert.deepEqual(fs.readFileSync(path.join(destination, 'active.json')), active)
    assert.deepEqual(fs.readFileSync(result.archiveFile), archive)
    assert.deepEqual(fs.readdirSync(destination).sort(), after.files)

    fs.appendFileSync(path.join(isolated, 'packages/trae/ofm-build.json'), 'invalid')
    await assert.rejects(updateProductionBundle({ extensionsRoot: isolated, destination, packageIds: ['trae'] }))
    assert.deepEqual(fs.readFileSync(path.join(destination, 'active.json')), active)
    assert.equal(readProductionBundle(destination).digest, after.digest)
    assert.ok(fs.existsSync(result.archiveFile))
  } finally { removeWorkspace(root) }
})
