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

export const OFFICIAL_REGISTRY_BASES = Object.freeze(registryBases())
export const OFFICIAL_REGISTRY_MIRRORS = Object.freeze(registryMirrors().map(Object.freeze))
export const DEFAULT_REGISTRY_URL = OFFICIAL_REGISTRY_MIRRORS[0].indexUrl
