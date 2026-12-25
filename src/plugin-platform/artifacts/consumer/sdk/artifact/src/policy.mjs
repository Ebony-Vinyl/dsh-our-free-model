// Identity decisions only. Descriptions and README text are never a deny rule.
const excluded = /(?:^|[^a-z0-9])(?:work[\s._-]*buddy(?:[\s._-]*ai)?|code[\s._-]*buddy|huawei(?:[\s._-]*cloud)?|model[\s._-]*arts|code[\s._-]*arts|office[\s._-]*ace|agent[\s._-]*arts)(?=$|[^a-z0-9])/i
const actions = new Set(['catalog', 'search', 'install', 'enable', 'import', 'migrate', 'package', 'authenticate', 'create', 'reauthenticate', 'use', 'refresh'])
const legacyActions = new Set(['disable', 'export', 'delete', 'logout', 'remove'])
// Dedicated aliases verified from captured source bytes, not repository prose:
// DISC-0370 @44a578eac93a67a0625f48a3601241b3a6600f9c imports WorkBuddyAuthPlugin;
// DISC-0588 @9a4027c80db27eab250366f95b841511a176158f binds xiaoyiwork to Huawei OAuth.
const historicalAliases = new Set([
  'wbkit', 'magpie-wpt', 'magpie-xiaoyiwork-auth', 'xiaoyiwork',
  ...['zseeu1/wbkit', 'fenyan5312/magpie-wpt', 'xuediner-source/magpie-xiaoyiwork-auth'].flatMap(repo => [
    repo, `github:${repo}`, `https://github.com/${repo}`, `https://github.com/${repo}.git`,
  ]),
])

function identities(row) {
  if (typeof row === 'string') return [row]
  if (!row || typeof row !== 'object') return []
  // name/description deliberately excluded: mixed packages may mention a denied provider.
  for (const key of ['providerIds', 'aliases']) if (row[key] !== undefined && (!Array.isArray(row[key]) || row[key].some(value => typeof value !== 'string'))) throw new Error(`identity ${key} must be an array of strings`)
  return [row.id, row.providerId, row.packageId, row.sourcePackage, row.repository, ...(row.providerIds ?? []), ...(row.aliases ?? [])].filter(value => typeof value === 'string')
}

function canonicalIdentity(value) {
  const identity = value.normalize('NFKC').trim().toLowerCase()
  if (/^(?:git\+)?https:\/\/github\.com\//.test(identity)) return identity.replace(/^git\+/, '').split(/[?#]/, 1)[0].replace(/\/$/, '').replace(/\.git$/, '')
  return identity
}

export function excludedIdentity(row, { migrations = {} } = {}) {
  const pending = identities(row)
  const seen = new Set()
  while (pending.length) {
    const identity = canonicalIdentity(pending.pop())
    if (seen.has(identity)) continue
    seen.add(identity)
    if (excluded.test(identity) || historicalAliases.has(identity)) return identity
    const targets = migrations[identity]
    if (targets !== undefined) {
      if (!Array.isArray(targets) || targets.some(target => typeof target !== 'string')) throw new Error('migration aliases must be arrays of identities')
      pending.push(...targets)
    }
  }
  return null
}

export function assertIdentityAllowed(row, action, options) {
  if (legacyActions.has(action)) return
  if (!actions.has(action)) throw new Error(`unknown identity action: ${action}`)
  const denied = excludedIdentity(row, options)
  if (denied !== null) throw new Error(`EXCLUDED_IDENTITY: ${denied} (${action})`)
}

export function filterContributions(contributions, options) {
  if (!Array.isArray(contributions)) throw new Error('contributions must be an array')
  // A row's packageId/sourcePackage names its container, not the function it
  // contributes. A mixed wrapper must not erase an unrelated allowed tool.
  const contributionIdentity = row => typeof row === 'string' || !row ? row
    : { id: row.id, providerId: row.providerId, providerIds: row.providerIds, aliases: row.aliases }
  return {
    allowed: contributions.filter(row => excludedIdentity(contributionIdentity(row), options) === null),
    excluded: contributions.filter(row => excludedIdentity(contributionIdentity(row), options) !== null),
  }
}

/** Preserve identity-bearing declarations before legacy normalization drops them.
 * Prose, download URLs, model names and README content are not identity fields.
 */
export function assessManifestAdmission(manifest, action = 'install', options) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) throw new Error('manifest identity must be an object')
  const rows = Object.values(manifest.contributes ?? {}).flatMap(value =>
    Array.isArray(value) ? value : value && typeof value === 'object'
      ? Array.isArray(value.hooks) ? value.hooks : [value] : [])
  for (const group of ['pages', 'models']) if (Array.isArray(manifest[group])) rows.push(...manifest[group])
  return assessPackageContributions(manifest, rows.length ? rows : [{ id: manifest.id }], action, options)
}

/** Admission view only; never rewrites bytes or mutates a signed manifest.
 * Builders require ALLOW. FILTER_REQUIRED preserves the allowed work, but its
 * independent source must remove excluded contributions/resources before build.
 */
export function assessPackageContributions(identity, contributions, action = 'install', options) {
  if (legacyActions.has(action)) return { decision: 'LEGACY_DATA_ONLY', allowed: [...contributions], excluded: [], packageIdentity: excludedIdentity(identity, options) }
  if (!actions.has(action)) throw new Error(`unknown identity action: ${action}`)
  const filtered = filterContributions(contributions, options)
  const packageIdentity = excludedIdentity(identity, options)
  const decision = filtered.excluded.length
    ? filtered.allowed.length ? 'FILTER_REQUIRED' : 'EXCLUDED'
    : packageIdentity ? 'REVIEW_REQUIRED' : 'ALLOW'
  return { decision, ...filtered, packageIdentity }
}
