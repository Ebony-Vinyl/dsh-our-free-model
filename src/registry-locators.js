export const DEFAULT_EXTENSIONS_REPO = 'Ebony-Vinyl/ofm-extensions'

export function registryBases(repository = DEFAULT_EXTENSIONS_REPO) {
  return [
    `https://raw.githubusercontent.com/${repository}/main/`,
    `https://cdn.jsdelivr.net/gh/${repository}@main/`,
    `https://gcore.jsdelivr.net/gh/${repository}@main/`,
    `https://gh-proxy.com/https://raw.githubusercontent.com/${repository}/main/`,
  ]
}

export function registryMirrors(repository = DEFAULT_EXTENSIONS_REPO) {
  return registryBases(repository).map(base => ({ indexUrl: `${base}registry.json`, signatureUrl: `${base}registry.sig`, artifactBaseUrl: base }))
}

/**
 * The artifact-bound native index for the same mirrors.
 *
 * Native rows carry file paths relative to `artifacts/`, unlike a legacy row
 * that carries absolute per-file URLs, so this index cannot share the legacy
 * artifact base: pointing it at the repository root turns every download into a
 * 404 the installer reports as a bare ARTIFACT_UNAVAILABLE.
 */
export function nativeRegistryMirrors(repository = DEFAULT_EXTENSIONS_REPO) {
  return registryBases(repository).map(base => ({
    indexUrl: `${base}native-registry.json`,
    signatureUrl: `${base}native-registry.sig`,
    artifactBaseUrl: `${base}artifacts/`,
  }))
}

/** Native first, legacy second: the market merges what it can read. */
export function marketRegistryMirrors(repository = DEFAULT_EXTENSIONS_REPO) {
  return [...nativeRegistryMirrors(repository), ...registryMirrors(repository)]
}

export const OFFICIAL_REGISTRY_BASES = Object.freeze(registryBases())
export const OFFICIAL_REGISTRY_MIRRORS = Object.freeze(registryMirrors().map(Object.freeze))
export const OFFICIAL_MARKET_REGISTRY_MIRRORS = Object.freeze(marketRegistryMirrors().map(Object.freeze))
export const DEFAULT_REGISTRY_URL = OFFICIAL_REGISTRY_MIRRORS[0].indexUrl
