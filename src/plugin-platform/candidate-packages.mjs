// Host-private F07 -> shipped F06 verifier -> F08 -> actual F02 integration.
// No install source, trust anchor, permission grant or migration comes from RPC.
import path from 'node:path'
import { exactObject, requireThat } from '../agent-runtime/core/guards.mjs'
import { openSources } from './sources/index.mjs'
import { openInstallStore } from './install/index.mjs'
import { checkAbort } from './install/errors.mjs'
import { verifyArtifact, artifactVerifierBinding } from './artifacts/index.mjs'
import { BUILTIN_AUTHORITY, BUILTIN_SOURCE_ID, builtinUpgrade, builtinUpgradeCandidates } from './builtin-catalog.mjs'

const request = value => {
  exactObject(value, ['id', 'version', 'sourceId', 'artifactDigest'])
  return value
}
const optionsOf = (params, signal) => ({ signal, ...(params.timeoutMs === undefined ? {} : { timeoutMs: params.timeoutMs }) })
export async function openCandidatePackages({ directory, runtime, configuration, identityPolicy, lifecycle, onChanged = () => {} }) {
  requireThat(configuration && typeof configuration.authorize === 'function' && configuration.catalog && typeof configuration.catalog === 'object', 'CANDIDATE_INSTALL_AUTHORITY_REQUIRED')
  exactObject(configuration.catalog, ['sources', 'trust', 'grants', 'network', 'environment', 'limits'])
  const { signal } = configuration
  checkAbort(signal)
  const sources = await openSources({ ...configuration.catalog, directory: path.join(directory, 'native-sources'), identityPolicy })
  const plans = new Map()
  let store, closed = false, cleanupRequired = false
  try {
    configuration.onStartup?.({ phase: 'installation-restore' })
    store = await openInstallStore({ directory: path.join(directory, 'native-installation'), sources, runtime, verifyArtifact,
      authorize: configuration.authorize, preflight: configuration.preflight, migrations: configuration.migrations, onPhase: configuration.onPhase, signal,
    })
    const snapshot = store.snapshot()
    let requests = snapshot.revision === 0 ? configuration.initialRequests : []
    const upgrade = builtinUpgrade(configuration)
    if (snapshot.revision > 0 && upgrade?.directory === path.resolve(directory)) {
      const installed = snapshot.active.trae
      const pin = snapshot.settings.trae?.pin
      const candidate = builtinUpgradeCandidates(upgrade).find(row => row.artifactDigest === installed?.artifactDigest)
      // Never replace an overlay, reinstall an uninstalled package or undo a
      // rollback. The builtin slot advances only when the transaction commits.
      if (candidate && installed?.origin === 'builtin' &&
          installed.provenance.sourceId === BUILTIN_SOURCE_ID && installed.provenance.authority === BUILTIN_AUTHORITY &&
          snapshot.builtins.trae?.artifactDigest === candidate.artifactDigest && (!pin || pin === upgrade.request.version)) {
        requests = [upgrade.request]
      }
    }
    if (requests?.length) {
      configuration.onStartup?.({ phase: 'installation-plan', total: requests.length })
      // First-run bootstrap installs the whole built-in bundle (22 packages,
      // digest + SDK verification each). The public RPC keeps the 60s default;
      // this trusted, one-time bootstrap gets the store's full 300s ceiling so
      // a slow disk or antivirus scan cannot turn a valid install into
      // INSTALL_CANCELLED before the product can boot.
      const bootstrap = { timeoutMs: 300_000, signal }
      await store.apply(await store.plan(requests, bootstrap), bootstrap)
    }
    checkAbort(signal)
    configuration.onStartup?.({ phase: 'credentials' })
    const view = row => ({ id: row.id, version: row.version, enabled: row.enabled, origin: row.origin, artifactDigest: row.artifactDigest, runtimeContentSha256: row.runtimeContentSha256,
      dataVersion: row.dataVersion, sourceId: row.provenance.sourceId, authority: row.provenance.authority, trust: row.provenance.trust })
    const status = () => {
      const snapshot = store.snapshot()
      return { enabled: true, revision: snapshot.revision, recoveryRequired: snapshot.recoveryRequired || cleanupRequired, packages: Object.values(snapshot.active).map(view),
        retained: Object.values(snapshot.retained).map(view), settings: snapshot.settings, verifier: artifactVerifierBinding(), sources: sources.status() }
    }
    async function mutation(operation, signal) {
      requireThat(!cleanupRequired, 'CANDIDATE_INSTALL_RECOVERY_NOT_READY')
      return lifecycle.write(async () => {
        try { return await operation() }
        finally {
          try { await onChanged(store.snapshot()) }
          catch { cleanupRequired = true; requireThat(false, 'CANDIDATE_INSTALL_RECOVERY_NOT_READY') }
        }
      }, { signal })
    }
    async function dispatch({ method, params }, { signal } = {}) {
      requireThat(!closed, 'CANDIDATE_CLOSED')
      if (method === 'packages.status') { exactObject(params, []); return status() }
      if (method === 'packages.history') { exactObject(params, ['id']); return store.history(params.id).map(view) }
      if (method === 'sources.status') { exactObject(params, []); return sources.status() }
      if (method === 'sources.list') { exactObject(params, ['query', 'sourceId', 'cursor', 'limit', 'force', 'offline']); return sources.list({ ...params, signal }) }
      if (method === 'sources.versions') { exactObject(params, ['id', 'sourceId', 'force', 'offline']); return sources.versions({ ...params, signal }) }
      if (method === 'sources.refresh') { exactObject(params, ['force', 'offline']); return sources.refresh({ ...params, signal }) }
      if (method === 'packages.plan') {
        exactObject(params, ['requests', 'channel', 'timeoutMs'])
        requireThat(Array.isArray(params.requests) && params.requests.length > 0 && params.requests.length <= 64, 'CANDIDATE_INVALID_PARAMS')
        const plan = await store.plan(params.requests.map(request), { ...optionsOf(params, signal), channel: params.channel })
        plans.set(plan.id, plan)
        return plan
      }
      if (method === 'packages.apply') {
        exactObject(params, ['planId', 'timeoutMs'])
        const plan = plans.get(params.planId); requireThat(plan, 'INSTALL_PLAN_INVALID')
        return mutation(async () => {
          try { await store.apply(plan, optionsOf(params, signal)); return status() }
          finally { plans.delete(params.planId) }
        }, signal)
      }
      if (method === 'packages.install') {
        exactObject(params, ['request', 'timeoutMs']); request(params.request)
        return mutation(async () => { await store.install(params.request, optionsOf(params, signal)); return status() }, signal)
      }
      if (method === 'packages.update') {
        exactObject(params, ['ids', 'timeoutMs'])
        return mutation(async () => { await store.update(params.ids, optionsOf(params, signal)); return status() }, signal)
      }
      if (method === 'packages.rollback') {
        exactObject(params, ['id', 'artifactDigest', 'timeoutMs'])
        return mutation(async () => { await store.rollback(params.id, { ...optionsOf(params, signal), artifactDigest: params.artifactDigest }); return status() }, signal)
      }
      if (method === 'packages.disable' || method === 'packages.enable') {
        exactObject(params, ['id'])
        return mutation(async () => { await store[method.split('.')[1]](params.id); return status() }, signal)
      }
      if (method === 'packages.uninstall') {
        exactObject(params, ['id', 'data'])
        return mutation(async () => { await store.uninstall(params.id, { data: params.data }); return status() }, signal)
      }
      if (method === 'packages.pin' || method === 'packages.channel') {
        exactObject(params, ['id', method === 'packages.pin' ? 'version' : 'channel'])
        return mutation(async () => { if (method === 'packages.pin') await store.pin(params.id, params.version); else await store.setChannel(params.id, params.channel); return status() }, signal)
      }
      requireThat(false, 'CANDIDATE_METHOD_NOT_READY')
    }
    return { dispatch, status, credentialEpochs: () => structuredClone(store.snapshot().credentialEpochs ?? {}), assertUsable() { requireThat(!closed && !cleanupRequired && !store.snapshot().recoveryRequired, 'CANDIDATE_INSTALL_RECOVERY_NOT_READY') }, async close() { if (closed) return; closed = true; plans.clear(); await store.close(); sources.close() } }
  } catch (error) { await store?.close(); sources.close(); throw error }
}
