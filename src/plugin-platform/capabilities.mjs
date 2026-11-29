import { normalizeManifestV3, negotiateManifest, CONTRIBUTION_KINDS, assessManifestAdmission } from '../../packages/plugin-sdk/src/index.mjs'

export function platformError(code, message = code) {
  const error = new Error(message)
  error.code = code
  return error
}

/** No signed bytes are rewritten to hide excluded handlers in a mixed factory. */
export function requireAdmission(manifest, action = 'install', options) {
  const assessment = assessManifestAdmission(manifest, action, options)
  if (!['ALLOW', 'LEGACY_DATA_ONLY'].includes(assessment.decision)) {
    const error = platformError(`PACKAGE_ADMISSION_${assessment.decision}`)
    error.assessment = assessment
    throw error
  }
  return assessment
}

export function requireCompatible(manifest, host) {
  const normalized = normalizeManifestV3(manifest)
  const negotiation = negotiateManifest(normalized, host)
  if (!negotiation.compatible) throw platformError('HOST_CAPABILITY_REQUIRED', JSON.stringify(negotiation.reasons))
  return normalized
}

/** Descriptors are visible without executing the package. No method is inferred. */
export class ContributionRegistry {
  #packages = new Map()

  stage(manifest) {
    const entries = []
    for (const kind of Object.keys(manifest.contributes)) if (!CONTRIBUTION_KINDS.includes(kind)) throw platformError('UNSUPPORTED_CONTRIBUTION_KIND', kind)
    for (const kind of CONTRIBUTION_KINDS) for (const descriptor of manifest.contributes[kind] ?? []) {
      entries.push({ packageId: manifest.id, version: manifest.version, kind, id: descriptor.id, descriptor: structuredClone(descriptor) })
    }
    return entries
  }

  replace(packageId, entries) {
    if (entries.some(row => row.packageId !== packageId)) throw platformError('CONTRIBUTION_PACKAGE_MISMATCH')
    this.#packages.set(packageId, structuredClone(entries))
  }

  remove(packageId) { this.#packages.delete(packageId) }
  has(packageId, kind, id) { return (this.#packages.get(packageId) ?? []).some(row => row.kind === kind && row.id === id) }
  list({ packageId, kind } = {}) {
    return structuredClone([...this.#packages.values()].flat().filter(row => (!packageId || row.packageId === packageId) && (!kind || row.kind === kind)))
  }
}
