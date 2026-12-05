import { checkedUrl, authorize } from './transport.mjs'
import { exact, ID, VERSION, HASH, need, objectHash, publicKey } from './security.mjs'

export const OFFICIAL_AUTHORITY = 'ofm-official'
export const OFFICIAL_PUBLIC_KEY = 'MCowBQYDK2VwAyEA7jxuBMdejAlGd9EnkxEpqKpAnxT8vr3sdVBFHxssy/U='
export function officialTrust() { return { authorities: [{ id: OFFICIAL_AUTHORITY, keys: [{ id: 'registry-ed25519-1', spki: OFFICIAL_PUBLIC_KEY }] }] } }
export function officialSources() {
  const bases = [
    'https://raw.githubusercontent.com/Ebony-Vinyl/ofm-extensions/main/',
    'https://cdn.jsdelivr.net/gh/Ebony-Vinyl/ofm-extensions@main/',
    'https://gcore.jsdelivr.net/gh/Ebony-Vinyl/ofm-extensions@main/',
    'https://gh-proxy.com/https://raw.githubusercontent.com/Ebony-Vinyl/ofm-extensions/main/',
  ]
  // The native index first: it is the artifact-bound catalogue, so every entry
  // carries its own file digests, runtime digest and SDK lock, and an install
  // is planned against bytes this host verifies rather than against a single
  // document-level signature. The legacy registry stays as a second source so a
  // host that meets an un-regenerated repository still resolves a shelf.
  // Mirror ids must satisfy `ID` (first character a letter), so the ordinal
  // cannot lead: `0-native` is rejected by parseSources at construction time.
  //
  // The two formats carry their file locations differently and therefore cannot
  // share an artifact base. A legacy row holds absolute per-file `url`s, so its
  // base is only the index's own directory. A native row holds `artifactPath`
  // values relative to the artifacts root (`<id>/<version>/files/...`), so its
  // base has to be `<repo>/artifacts/`. Pointing the native source at the repo
  // root makes every artifact request a 404 that the installer reports as a bare
  // ARTIFACT_UNAVAILABLE.
  const mirror = (base, index, name, indexName, artifactBase = base) => ({
    id: `mirror-${name}-${index}`, indexUrl: `${base}${indexName}.json`, signatureUrl: `${base}${indexName}.sig`, artifactBaseUrl: artifactBase, allowedUrls: bases,
  })
  return [
    { id: 'official', authority: OFFICIAL_AUTHORITY, priority: 100, kind: 'url', format: 'native',
      mirrors: bases.map((base, index) => mirror(base, index, 'native', 'native-registry', `${base}artifacts/`)) },
    { id: 'official-legacy', authority: OFFICIAL_AUTHORITY, priority: 90, kind: 'url', format: 'legacy',
      mirrors: bases.map((base, index) => mirror(base, index, 'legacy', 'registry')) },
  ]
}
export function parseTrust(input = officialTrust()) {
  exact(input, ['authorities']); need(Array.isArray(input.authorities) && input.authorities.length <= 64, 'INVALID_TRUST')
  const result = new Map()
  for (const row of input.authorities) {
    exact(row, ['id', 'keys']); need(ID.test(row.id) && !result.has(row.id) && Array.isArray(row.keys) && row.keys.length > 0 && row.keys.length <= 16, 'INVALID_TRUST')
    const ids = new Set()
    result.set(row.id, row.keys.map(key => { exact(key, ['id', 'spki']); need(ID.test(key.id) && !ids.has(key.id), 'INVALID_TRUST'); ids.add(key.id); return { id: key.id, key: publicKey(key.spki), fingerprint: objectHash(key.spki) } }))
  }
  return result
}
export function parseGrant(input) {
  exact(input, ['sourceId', 'enabled', 'unsignedLocal'])
  need(ID.test(input.sourceId) && typeof input.enabled === 'boolean' && (input.unsignedLocal === undefined || typeof input.unsignedLocal === 'boolean'), 'INVALID_SOURCE_GRANT')
  return structuredClone(input)
}
export function parseSources(input = officialSources()) {
  need(Array.isArray(input) && input.length > 0 && input.length <= 64, 'INVALID_SOURCES')
  const ids = new Set()
  return input.map(raw => {
    exact(raw, ['id', 'authority', 'priority', 'kind', 'format', 'locator', 'mirrors'])
    need(ID.test(raw.id) && ID.test(raw.authority) && !ids.has(raw.id), 'INVALID_SOURCE_ID'); ids.add(raw.id)
    need(Number.isSafeInteger(raw.priority) && Math.abs(raw.priority) <= 100000 && ['url', 'github', 'git', 'npm', 'archive', 'local'].includes(raw.kind) && ['native', 'legacy'].includes(raw.format), 'INVALID_SOURCE_CONFIG')
    const source = structuredClone(raw)
    if (['github', 'git'].includes(source.kind)) {
      exact(source.locator, ['repository', 'commit']); need(typeof source.locator.repository === 'string' && checkedUrl(source.locator.repository).protocol === 'https:' && /^[a-f0-9]{40}$/.test(source.locator.commit), 'IMMUTABLE_SOURCE_REFERENCE_REQUIRED')
    } else if (source.kind === 'npm') {
      exact(source.locator, ['name', 'version', 'integrity']); need(typeof source.locator.name === 'string' && /^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/.test(source.locator.name) && VERSION.test(source.locator.version) && /^sha(?:256|384|512)-[A-Za-z0-9+/]+={0,2}$/.test(source.locator.integrity), 'IMMUTABLE_SOURCE_REFERENCE_REQUIRED')
      const [algorithm, encoded] = source.locator.integrity.split('-'), bytes = Buffer.from(encoded, 'base64')
      need(bytes.length === Number(algorithm.slice(3)) / 8 && bytes.toString('base64') === encoded, 'IMMUTABLE_SOURCE_REFERENCE_REQUIRED')
    } else if (source.kind === 'archive') {
      exact(source.locator, ['url', 'sha256']); checkedUrl(source.locator.url); need(HASH.test(source.locator.sha256), 'IMMUTABLE_SOURCE_REFERENCE_REQUIRED')
    } else need(source.locator === undefined, 'UNEXPECTED_SOURCE_LOCATOR')
    need(Array.isArray(source.mirrors) && source.mirrors.length > 0 && source.mirrors.length <= 8, 'INVALID_MIRRORS')
    const mirrorIds = new Set()
    source.mirrors = source.mirrors.map(mirror => {
      exact(mirror, ['id', 'indexUrl', 'signatureUrl', 'artifactBaseUrl', 'allowedUrls'])
      need(ID.test(mirror.id) && !mirrorIds.has(mirror.id), 'INVALID_MIRROR_ID'); mirrorIds.add(mirror.id)
      need(Array.isArray(mirror.allowedUrls) && mirror.allowedUrls.length > 0 && mirror.allowedUrls.length <= 16, 'INVALID_SOURCE_URL_GRANT')
      const result = { ...mirror, allowedUrls: mirror.allowedUrls.map(checkedUrl) }
      for (const value of [mirror.indexUrl, mirror.artifactBaseUrl, mirror.signatureUrl].filter(value => value !== undefined)) authorize(value, result, source)
      need(checkedUrl(mirror.artifactBaseUrl).pathname.endsWith('/'), 'ARTIFACT_BASE_DIRECTORY_REQUIRED')
      need(mirror.signatureUrl !== undefined || source.kind === 'local', 'SIGNATURE_REQUIRED')
      if (source.kind === 'local') need([mirror.indexUrl, mirror.artifactBaseUrl, mirror.signatureUrl].filter(Boolean).every(value => checkedUrl(value).protocol === 'file:'), 'LOCAL_SOURCE_REQUIRED')
      return result
    })
    source.fingerprint = objectHash({ ...raw, mirrors: raw.mirrors })
    return source
  }).sort((a, b) => b.priority - a.priority || a.id.localeCompare(b.id))
}
