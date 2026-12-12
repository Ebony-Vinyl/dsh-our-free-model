// governance: not-registered Builds every production factory from sibling ofm-extensions sources and starts a standalone host per package with platform/ACL checks.
// Offline composition acceptance: actual source artifacts, actual host factories,
// real owner startup. No external application/configuration or account is used.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createProductionNativeCandidate, PRODUCTION_PACKAGE_FACTORIES, PRODUCTION_HOSTLESS_PACKAGES } from '../production.mjs'
import { startStandalone } from '../../../packages/standalone/service.mjs'

const extensionsRoot = fileURLToPath(new URL('../../../../ofm-extensions/', import.meta.url))
for (const id of [...Object.keys(PRODUCTION_PACKAGE_FACTORIES), ...PRODUCTION_HOSTLESS_PACKAGES]) test(`production assembly and platform startup: ${id}`, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-production-assembly-'))
  let candidate, service
  try {
    candidate = await createProductionNativeCandidate({ extensionsRoot, packageIds: [id], dataDir: path.join(root, 'native-product'), logger: {} })
    assert.ok(candidate)
    const manifest = JSON.parse(fs.readFileSync(path.join(extensionsRoot, 'packages', id, 'ofm-plugin.json')))
    const platform = `${process.platform}-${process.arch}`
    if (manifest.platforms?.length && !manifest.platforms.some(value => value === platform || value === process.platform)) {
      await assert.rejects(startStandalone({ dataDir: root, port: 0, refresh: false, nativeCandidate: candidate, logger: {} }), /PLATFORM_UNSUPPORTED/)
      t.diagnostic(`Factory constructed; ${platform} is outside declared platforms: ${manifest.platforms.join(',')}`)
      return
    }
    service = await startStandalone({ dataDir: root, port: 0, refresh: false, nativeCandidate: candidate, logger: {} })
    assert.equal((await fetch(`${service.url}/api/management/native/status`)).status, 401)
  } finally { await service?.close(); await candidate?.close(); fs.rmSync(root, { recursive: true, force: true }) }
})
