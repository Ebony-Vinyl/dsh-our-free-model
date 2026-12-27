// The market's native package operations, shared by both hosts.
//
// For a new install, a row carrying `nativeArtifact` goes to the native
// store and a legacy row goes to the VM installer. For an installed package,
// the local records still determine where to send operations if the market
// index is offline or changes.
//
// Both the plugin host (`index.js`, `/api/our-free-model`) and the
// standalone console (`packages/standalone/management.mjs`, `/api/management`)
// serve this market, so the decision lives here rather than in either router.

function statusUnavailable() {
  const code = 'NATIVE_STATUS_UNAVAILABLE'
  return Object.assign(new Error(code), { code })
}

// The store returns its snapshot on both status reads and mutations. A missing
// roster cannot prove that an installed package is absent or was removed.
function checkedPackages(status) {
  if (status?.recoveryRequired === true) throw Object.assign(new Error('CANDIDATE_INSTALL_RECOVERY_NOT_READY'), { code: 'CANDIDATE_INSTALL_RECOVERY_NOT_READY' })
  if (status?.enabled !== true || !Array.isArray(status.packages)) throw statusUnavailable()
  const ids = new Set()
  for (const row of status.packages) {
    if (typeof row?.id !== 'string' || !row.id || typeof row.version !== 'string' || !row.version
      || typeof row.enabled !== 'boolean' || ids.has(row.id)) throw statusUnavailable()
    ids.add(row.id)
  }
  return status.packages
}

/**
 * The market's view of the native installation store.
 *
 * `available: false` is the honest answer when no store is mounted, and it is
 * what separates "this host cannot install native packages yet" from "this
 * package failed". Reading the store is the same `packages.status` dispatch the
 * install path uses, so a store that answers here is one that can be planned
 * against.
 */
export async function nativeMarketStatus(candidatePromise, { timeoutMs = 5_000, bootMs = 1_500 } = {}) {
  if (!candidatePromise) return { available: false, packages: [] }
  try {
    // The store installs its built-ins on first boot, which is minutes of
    // downloading. The market page must not wait for that: it is a read of the
    // shelf, and a shelf that renders without the store still renders. Racing
    // the boot is what keeps a first paint at page speed instead of at install
    // speed — an unopened store reports `starting`, not an error.
    //
    // The timer is deliberately not `unref`ed. An unref'd timer does not hold
    // the event loop, so when the boot promise is the only other pending work
    // the race never settles at all — the page would hang instead of seeing
    // `starting`, which is the exact failure this bound exists to prevent.
    const booted = await Promise.race([
      candidatePromise.then(candidate => ({ candidate }), error => ({ error })),
      new Promise(resolve => setTimeout(() => resolve({ pending: true }), bootMs)),
    ])
    if (booted.pending === true) return { available: false, starting: true, packages: [] }
    if (booted.error !== undefined) throw booted.error
    const status = await booted.candidate.dispatch({ method: 'packages.status', params: {} }, { signal: AbortSignal.timeout(timeoutMs) })
    if (status?.enabled === false) return { available: false, revision: status.revision, packages: [] }
    const packages = checkedPackages(status)
    return {
      available: true,
      revision: status.revision,
      packages: packages.map(({ id, version, enabled }) => ({ id, version, enabled })),
    }
  } catch (error) {
    // A store that cannot answer is not installable; say so rather than letting
    // the page offer a button whose call is certain to fail.
    return { available: false, packages: [], error: /^[A-Z][A-Z0-9_]{1,100}$/.test(error?.code) ? error.code : 'NATIVE_STATUS_UNAVAILABLE' }
  }
}

/**
 * The market row for `id`, but only when it is a native one.
 *
 * The distinction is `nativeArtifact`, which the registry parser sets only for
 * entries read from a native index. Legacy rows carry no such marker and keep
 * going to the VM installer.
 */
export function nativeMarketRow(extensions, id) {
  if (typeof id !== 'string' || id === '') return undefined
  const row = extensions.registryView()?.plugins?.find(plugin => plugin.id === id)
  return row !== undefined && row.nativeArtifact !== undefined ? row : undefined
}

/** Find which local store should handle an installed card's mutation. */
export async function isNativeMarketInstallation(extensions, candidatePromise, id) {
  // Both clients show the legacy card if both stores have the same ID. Keep
  // its actions on that record so one card cannot remove the other install.
  if (extensions.hasLegacyInstallation(id)) return false

  const status = await nativeMarketStatus(candidatePromise)
  if (status.available) return status.packages.some(record => record.id === id)

  const code = status.error ?? (status.starting ? 'NATIVE_CANDIDATE_STARTING' : 'NATIVE_CANDIDATE_NOT_ENABLED')
  throw Object.assign(new Error(code), { code })
}

/**
 * Install one native market row through the plugin-platform store.
 *
 * The plan pins `artifactDigest`, so the store installs exactly the bytes the
 * signed index described rather than whatever the mirror serves next. Planning
 * is not skipped in favour of `packages.install`: the plan is what resolves
 * dependencies and rejects a digest that drifted between the index read and the
 * artifact fetch.
 */
export async function installNativeMarketRow(candidatePromise, row, { version, timeoutMs = 120_000 } = {}) {
  if (!candidatePromise) throw Object.assign(new Error('NATIVE_CANDIDATE_NOT_ENABLED'), { code: 'NATIVE_CANDIDATE_NOT_ENABLED' })
  const candidate = await candidatePromise
  const explicitVersion = typeof version === 'string' && version !== ''
  const wanted = explicitVersion ? version : row.version
  // A historical version's digest lives on `versions[]`; the row's own digest
  // describes only its newest release. Never pair an unlisted version string
  // with the newest artifact digest.
  const chosen = (row.versions ?? []).find(item => item.version === wanted)
  if (explicitVersion && wanted !== row.version && chosen === undefined) {
    const code = 'INSTALL_NATIVE_VERSION_NOT_FOUND'
    throw Object.assign(new Error(`${code}: "${wanted}" is not offered for "${row.id}"`), { code })
  }
  const artifactDigest = wanted === row.version ? (row.artifactDigest ?? chosen?.sha256) : chosen?.sha256
  if (typeof artifactDigest !== 'string' || !/^[0-9a-f]{64}$/.test(artifactDigest)) {
    throw Object.assign(new Error('INSTALL_NATIVE_ARTIFACT_REQUIRED'), { code: 'INSTALL_NATIVE_ARTIFACT_REQUIRED' })
  }
  // Built-in packages record provenance.sourceId = 'builtin-bundle'; a market
  // install targets the signed official native source so upgrading a built-in
  // installs an overlay instead of re-resolving against the static bundle.
  const sourceId = typeof row.nativeArtifact?.sourceId === 'string' && row.nativeArtifact.sourceId !== ''
    ? row.nativeArtifact.sourceId
    : 'official'
  const request = { id: row.id, version: wanted, sourceId, artifactDigest }
  const plan = await candidate.dispatch({ method: 'packages.plan', params: { requests: [request] } }, { signal: AbortSignal.timeout(timeoutMs) })
  const status = await candidate.dispatch({ method: 'packages.apply', params: { planId: plan.id } }, { signal: AbortSignal.timeout(timeoutMs) })
  const installed = checkedPackages(status).find(item => item.id === row.id)
  if (!installed || installed.version !== wanted ||
      installed.artifactDigest !== undefined && installed.artifactDigest !== artifactDigest) throw statusUnavailable()
  return {
    id: row.id,
    version: installed.version,
    enabled: installed.enabled,
    artifactDigest: installed.artifactDigest ?? artifactDigest,
    state: installed.enabled ? 'running' : 'stopped',
  }
}

/**
 * Remove one native market row from the store.
 *
 * The marketplace's 卸载 button used to call the VM installer for every row,
 * which answers `extension "x" is not installed` for a package the store owns —
 * the one place the package actually lives. `data: 'retain'` keeps the
 * package's stored data, which is what a user expects from uninstalling a
 * plugin they may reinstall.
 */
export async function uninstallNativeMarketRow(candidatePromise, id, { timeoutMs = 60_000 } = {}) {
  if (!candidatePromise) throw Object.assign(new Error('NATIVE_CANDIDATE_NOT_ENABLED'), { code: 'NATIVE_CANDIDATE_NOT_ENABLED' })
  const candidate = await candidatePromise
  const status = await candidate.dispatch({ method: 'packages.uninstall', params: { id, data: 'retain' } }, { signal: AbortSignal.timeout(timeoutMs) })
  return { id, removed: checkedPackages(status).every(row => row.id !== id) }
}

/**
 * Enable or disable one native market row.
 *
 * Same split as uninstall: the store owns the enabled bit for its packages, so
 * the market's switch has to write there instead of into the VM installer's
 * lock, which has never heard of the package.
 */
export async function setNativeMarketEnabled(candidatePromise, id, enabled, { timeoutMs = 60_000 } = {}) {
  if (!candidatePromise) throw Object.assign(new Error('NATIVE_CANDIDATE_NOT_ENABLED'), { code: 'NATIVE_CANDIDATE_NOT_ENABLED' })
  const candidate = await candidatePromise
  const status = await candidate.dispatch({ method: enabled === true ? 'packages.enable' : 'packages.disable', params: { id } }, { signal: AbortSignal.timeout(timeoutMs) })
  const row = checkedPackages(status).find(item => item.id === id)
  if (!row || row.enabled !== (enabled === true)) throw statusUnavailable()
  return { id, enabled: row.enabled, version: row.version }
}
