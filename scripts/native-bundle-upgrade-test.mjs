/**
 * Real d722 -> d997 built-in bundle upgrade through the product host.
 *
 * Proves the shipped upgrade path keeps the user's explicit uninstall, adds
 * packages introduced by the new bundle, and exposes the wider channel set.
 * It does not log in to any provider.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createProductionNativeCandidate } from '../src/plugin-platform/production.mjs'
import { prepareCandidateDirectory, openCandidateHost, CANDIDATE_CAPABILITIES } from '../src/plugin-platform/candidate.mjs'
import { createExtensionRuntime } from '../src/extensions.js'

const root = fileURLToPath(new URL('../', import.meta.url))
const oldDigest = 'd7225cb12364a0695aa8f09bb558cc1fb8604d985576c8f1a4f136f3634f42be'
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-bundle-upgrade-'))
const dataDir = path.join(scratch, 'native-product')
const oldRoot = path.join(scratch, 'old-bundle')
const logger = { info() {}, warn() {} }

async function boot(bundleRoot) {
  const options = await createProductionNativeCandidate({ dataDir, ...(bundleRoot ? { bundleRoot } : {}), logger })
  prepareCandidateDirectory(dataDir, options)
  const extensions = createExtensionRuntime({ dataDir, hostVersion: '2.9.1', nativeHost: CANDIDATE_CAPABILITIES, nativeSnapshot: options.snapshot })
  const candidate = await openCandidateHost({ directory: dataDir, options, extensions, ready: extensions.init(), hostVersion: '2.9.1' })
  const status = await candidate.dispatch({ method: 'packages.status', params: {} })
  const channels = await candidate.dispatch({ method: 'channels.list', params: {} })
  return { options, extensions, candidate, status, channels }
}

try {
  fs.mkdirSync(oldRoot, { recursive: true })
  fs.writeFileSync(path.join(oldRoot, 'active.json'), JSON.stringify({ bundleDigest: oldDigest, format: 'ofm-native-active/1' }) + '\n')
  fs.copyFileSync(path.join(root, 'vendor/ofm-native', `bundle-${oldDigest}.json.gz`), path.join(oldRoot, `bundle-${oldDigest}.json.gz`))

  const old = await boot(oldRoot)
  assert.equal(old.status.packages.length, 22)
  assert.ok(old.status.packages.some(row => row.id === 'zed'))
  await old.candidate.dispatch({ method: 'packages.uninstall', params: { id: 'zed', data: 'retain' } })
  await old.candidate.close(); await old.options.close(); await old.extensions.dispose()

  const next = await boot()
  const ids = new Set(next.status.packages.map(row => row.id))
  const expected = process.platform === 'linux' ? 60 : 61
  assert.equal(next.status.packages.length, expected, `the ${expected + 1}-package bundle minus the explicitly uninstalled package`)
  assert.ok(ids.has('warp'), 'a package introduced by the wider bundle is installed')
  assert.ok(!ids.has('zed'), 'an explicit uninstall is not undone by the bundle upgrade')
  assert.ok(next.channels.channels.length > 100, 'the wider native channel set is projected')
  await next.candidate.close(); await next.options.close(); await next.extensions.dispose()
  console.log(`native bundle upgrade: ${next.status.packages.length} active packages, ${next.channels.channels.length} channels, uninstall preserved`)
} finally {
  assert.equal(path.dirname(scratch), path.resolve(os.tmpdir()))
  fs.rmSync(scratch, { recursive: true, force: true })
}
