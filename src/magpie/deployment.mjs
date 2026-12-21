// Trusted DSH deployment input only. The public workbench commands do not accept this manifest.
import path from 'node:path'
import { createWorkbenchLauncher } from './launcher.mjs'

const file = (name, item) => typeof name === 'string' && /^[A-Za-z]:[\\/]/.test(name)
  && !name.includes('\0') && typeof item?.sha256 === 'string' && /^[a-f0-9]{64}$/.test(item.sha256) && Number.isSafeInteger(item.size) && item.size > 0
const approvedSource = value => {
  if (typeof value !== 'string' || value.length > 500) return false
  try { const url = new URL(value); return url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash } catch { return false }
}
const packageScope = subject => subject?.packageId === 'ofm-workbench' && !subject.accountId && !subject.providerId
const empty = items => Array.isArray(items) && items.length === 0

/** Only the existing reviewed production launcher opens/hashes bytes. Expected digests are provided by the deployment, never derived from the files being trusted. */
export async function prepareWindowsLauncher(spec, directory, logger, make = createWorkbenchLauncher, platform = process.platform + '-' + process.arch) {
  if (!['win32-x64', 'win32-arm64'].includes(platform) || spec === undefined) return undefined
  const license = spec?.license
  if (spec?.platform !== platform || typeof spec.version !== 'string' || !/^\d+\.\d+\.\d+$/.test(spec?.version) || !file(spec?.executable, spec)
      || license?.spdx !== 'MIT' || license.kind !== 'host-reviewed' || !file(license.path, license) || !approvedSource(license.source)) {
    logger?.warn?.('our-free-model: invalid magpieNodeRuntime deployment manifest; Windows workbench launcher unavailable')
    return undefined
  }
  const nodeRuntime = { platform, version: spec.version, executable: path.win32.normalize(spec.executable), size: spec.size, sha256: spec.sha256,
    license: { spdx: 'MIT', kind: 'host-reviewed', source: license.source, path: path.win32.normalize(license.path), size: license.size, sha256: license.sha256 } }
  try {
    return await make({ directory, nodeRuntime, purpose: 'production',
      policy: (subject, operation) => packageScope(subject) && operation === 'use',
      authorize: (subject, request) => {
        if (!packageScope(subject) || !request) return false
        if (request.operation === 'workbench.launch') return request.platform === platform && request.loopback === true && request.nodeLicense === 'host-reviewed'
        return !request.operation && request.dependency?.id === 'ofm-workbench-launcher' && request.permissions?.process === true
          && request.permissions.files === 'session' && request.permissions.ports === 'loopback'
          && empty(request.permissions.network) && empty(request.hostOperations)
      } })
  } catch {
    logger?.warn?.('our-free-model: could not prepare reviewed Magpie runtime; Windows workbench launcher unavailable')
    return undefined
  }
}
