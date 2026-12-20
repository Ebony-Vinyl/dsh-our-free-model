// Host-private F07 -> shipped F06 verifier -> F08 -> actual F02 integration.
// No install source, trust anchor, permission grant or migration comes from RPC.
import path from 'node:path'
import { exactObject, requireThat, fault } from '../agent-runtime/core/guards.mjs'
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
function packageDependencies(row) {
  const value = row?.manifest?.extensions?.['ofm.install']?.packageDependencies
  return Array.isArray(value) ? value.map(dep => dep?.id).filter(id => typeof id === 'string' && id) : []
}
function disableOrder(ids, active) {
  const pending = new Set(ids.filter(id => active[id]?.enabled === true))
  const order = []
  while (pending.size) {
    const dependedOn = new Set()
    for (const id of pending) for (const dep of packageDependencies(active[id])) if (pending.has(dep)) dependedOn.add(dep)
    const ready = [...pending].filter(id => !dependedOn.has(id)).sort()
    if (!ready.length) { order.push(...[...pending].sort()); break }
    for (const id of ready) { order.push(id); pending.delete(id) }
  }
  return order
}
export async function openCandidatePackages({ directory, runtime, configuration, identityPolicy, lifecycle, onChanged = () => {}, initializePackage = async () => {} }) {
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
      // First-run bootstrap installs the whole built-in bundle (digest + SDK
      // verification each). The public RPC keeps the 60s default;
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
    async function initializeEnabledChanges(before, after, onlyId) {
      const targets = Object.values(after.active).filter(row => row.enabled
        && (onlyId !== undefined
          ? row.id === onlyId
          : !(before.active[row.id]?.enabled === true && before.active[row.id]?.artifactDigest === row.artifactDigest)))
      let initializeError
      for (const row of targets) {
        try {
          await initializePackage(row.id, row.artifactDigest)
        } catch (error) {
          initializeError = error
          break
        }
      }
      if (!initializeError) return
      const current = store.snapshot()
      const rollbackErrors = []
      for (const id of disableOrder(targets.map(row => row.id), current.active)) {
        if (store.snapshot().active[id]?.enabled !== true) continue
        try {
          await store.disable(id)
        } catch (error) {
          rollbackErrors.push(error)
        }
      }
      if (rollbackErrors.length) {
        cleanupRequired = true
        throw Object.assign(fault('CANDIDATE_INSTALL_RECOVERY_NOT_READY'), { cause: rollbackErrors[0], initializeError })
      }
      throw initializeError
    }
    async function mutation(operation, signal, { initialize = 'changed', initializeId } = {}) {
      requireThat(!cleanupRequired, 'CANDIDATE_INSTALL_RECOVERY_NOT_READY')
      return lifecycle.write(async () => {
        const before = store.snapshot()
        try {
          const result = await operation()
          try { await onChanged(store.snapshot()) }
          catch (error) { cleanupRequired = true; throw error }
          if (initialize === 'force') await initializeEnabledChanges(before, store.snapshot(), initializeId)
          else if (initialize === 'changed') await initializeEnabledChanges(before, store.snapshot())
          return result
        }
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
      if (method === 'packages.disable') {
        exactObject(params, ['id'])
        return mutation(async () => { await store.disable(params.id); return status() }, signal)
      }
      if (method === 'packages.enable') {
        exactObject(params, ['id'])
        return mutation(async () => {
          await store.enable(params.id)
          return status()
        }, signal, { initialize: 'force', initializeId: params.id })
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
