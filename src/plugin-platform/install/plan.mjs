import { randomUUID } from 'node:crypto'
import { parseVersion, compareVersions } from '../../semver.js'
import { assertContract, satisfiesProviderApiRange } from '../../../packages/plugin-sdk/src/index.mjs'
import { requireAdmission, requireCompatible } from '../capabilities.mjs'
import { packageId, exactVersion, HASH } from './paths.mjs'
import { fail, checkAbort, waitFor } from './errors.mjs'

export function metadata(manifest) {
  const value = Object.hasOwn(manifest.extensions ?? {}, 'ofm.install') ? manifest.extensions['ofm.install'] : {}
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !['packageDependencies', 'dataVersion', 'migrationId'].includes(key))) fail('INSTALL_INVALID_METADATA')
  const dependencies = value.packageDependencies === undefined ? [] : value.packageDependencies
  if (!Array.isArray(dependencies) || dependencies.length > 64) fail('INSTALL_INVALID_METADATA')
  const seen = new Set()
  for (const dep of dependencies) {
    if (!dep || Object.keys(dep).some(key => !['id', 'range', 'sourceId', 'artifactDigest'].includes(key))) fail('INSTALL_INVALID_METADATA')
    packageId(dep.id); if (seen.has(dep.id) || typeof dep.range !== 'string' || !dep.range || dep.range.length > 128 || (dep.sourceId !== undefined && (typeof dep.sourceId !== 'string' || !dep.sourceId)) || (dep.artifactDigest !== undefined && !HASH.test(dep.artifactDigest))) fail('INSTALL_INVALID_METADATA')
    seen.add(dep.id)
  }
  const dataVersion = value.dataVersion === undefined ? 1 : value.dataVersion
  if (!Number.isSafeInteger(dataVersion) || dataVersion < 1 || (value.migrationId !== undefined && (typeof value.migrationId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value.migrationId)))) fail('INSTALL_INVALID_METADATA')
  return { packageDependencies: structuredClone(dependencies), dataVersion, migrationId: value.migrationId ?? null }
}
const matches = (range, version) => range === version || satisfiesProviderApiRange(range, version)
export function validateResolution(resolution, runtime) {
  if (!resolution || resolution.format !== 'native' || resolution.nativeSupported !== true || !HASH.test(resolution.artifactDigest) || typeof resolution.lockId !== 'string' || typeof resolution.provenance?.sourceId !== 'string') fail('INSTALL_NATIVE_ARTIFACT_REQUIRED')
  packageId(resolution.id); exactVersion(resolution.version)
  assertContract('ManifestV3', resolution.manifest)
  if (resolution.manifest.id !== resolution.id || resolution.manifest.version !== resolution.version) fail('INSTALL_IDENTITY_MISMATCH')
  requireAdmission(resolution.manifest, 'install', runtime.identityPolicy)
  requireCompatible(resolution.manifest, runtime.host)
  metadata(resolution.manifest)
}

export async function resolvePlan({ sources, runtime, state, requests, signal, channel }) {
  if (!Array.isArray(requests) || !requests.length || requests.length > 64) fail('INSTALL_INVALID_INPUT')
  const roots = new Map()
  for (const request of requests) {
    if (!request || Object.keys(request).some(key => !['id', 'version', 'sourceId', 'artifactDigest', 'builtin'].includes(key))) fail('INSTALL_INVALID_INPUT')
    packageId(request.id); if (roots.has(request.id)) fail('INSTALL_DEPENDENCY_CONFLICT')
    if (request.version !== undefined) exactVersion(request.version)
    if ((request.sourceId !== undefined && (typeof request.sourceId !== 'string' || !request.sourceId || request.sourceId.length > 128)) || (request.builtin !== undefined && typeof request.builtin !== 'boolean')) fail('INSTALL_INVALID_INPUT')
    if (request.artifactDigest !== undefined && !HASH.test(request.artifactDigest)) fail('INSTALL_INVALID_INPUT')
    const pinned = state.settings[request.id]?.pin
    if (pinned && request.version && pinned !== request.version) fail('INSTALL_PINNED')
    roots.set(request.id, { ...structuredClone(request), version: request.version ?? pinned, sourceId: request.sourceId ?? state.active[request.id]?.provenance.sourceId })
  }
  const pool = new Map(); let searches = 0
  async function candidates(id, demands) {
    const sourceIds = new Set(demands.map(row => row.sourceId).filter(Boolean)); if (sourceIds.size > 1) fail('INSTALL_SOURCE_CONFLICT')
    let sourceId = [...sourceIds][0] ?? state.active[id]?.provenance.sourceId
    if (!sourceId) {
      const winner = await waitFor(Promise.resolve().then(() => sources.resolve({ id, signal })), signal)
      sourceId = winner.provenance.sourceId; sources.release?.(winner.lockId)
    }
    const key = JSON.stringify([id, sourceId])
    if (!pool.has(key)) {
      const result = await waitFor(Promise.resolve().then(() => sources.versions({ id, sourceId, signal })), signal)
      if (!Array.isArray(result.items) || result.items.length > 256) fail('INSTALL_SOURCE_INVALID')
      pool.set(key, result.items.filter(row => row.id === id && row.provenance?.sourceId === sourceId && parseVersion(row.version)).sort((a, b) => compareVersions(b.version, a.version)))
    }
    const selectedChannel = channel ?? state.settings[id]?.channel ?? 'stable', pin = state.settings[id]?.pin
    return pool.get(key).filter(row => (selectedChannel === 'preview' || !parseVersion(row.version).pre) && (!pin || row.version === pin) && demands.every(want => (!want.version || row.version === want.version) && (!want.range || matches(want.range, row.version)) && (!want.artifactDigest || row.artifactDigest === want.artifactDigest)))
  }
  function demandsFor(selected) {
    const demands = new Map([...roots].map(([id, row]) => [id, [row]]))
    const add = (dep, parentSource) => {
      const row = { ...dep, sourceId: dep.sourceId ?? state.active[dep.id]?.provenance.sourceId ?? parentSource }
      demands.set(dep.id, [...(demands.get(dep.id) ?? []), row])
    }
    for (const row of selected.values()) for (const dep of metadata(row.manifest).packageDependencies) add(dep, row.provenance.sourceId)
    // Unchanged consumers constrain versions too: an update cannot silently break them.
    for (const [id, row] of Object.entries(state.active)) if (!roots.has(id) && !selected.has(id)) for (const dep of metadata(row.manifest).packageDependencies) if (roots.has(dep.id) || selected.has(dep.id)) add(dep, row.provenance.sourceId)
    return demands
  }
  async function search(selected) {
    checkAbort(signal); if (++searches > 1024 || selected.size > 64) fail('INSTALL_RESOLUTION_LIMIT')
    const demands = demandsFor(selected)
    for (const [id, row] of selected) if (!(await candidates(id, demands.get(id) ?? [])).some(item => item.version === row.version && item.artifactDigest === row.artifactDigest && item.provenance.sourceId === row.provenance.sourceId)) return null
    const unresolved = [...demands.keys()].find(id => !selected.has(id))
    if (!unresolved) return selected
    for (const candidate of await candidates(unresolved, demands.get(unresolved))) {
      try { validateResolution({ ...candidate, lockId: 'metadata-precheck' }, runtime) } catch { continue }
      const answer = await search(new Map([...selected, [unresolved, candidate]])); if (answer) return answer
    }
    return null
  }
  const selected = await search(new Map()); if (!selected) fail('INSTALL_DEPENDENCY_CONFLICT')
  const ordered = [], visited = new Set(), visiting = new Set()
  function visit(id) {
    if (visiting.has(id)) fail('INSTALL_DEPENDENCY_CYCLE')
    if (visited.has(id)) return
    visiting.add(id); for (const dep of metadata(selected.get(id).manifest).packageDependencies) visit(dep.id); visiting.delete(id); visited.add(id); ordered.push(id)
  }
  for (const id of selected.keys()) visit(id)
  const resolutions = []
  try {
    for (const id of ordered) {
      const choice = selected.get(id), resolution = await waitFor(Promise.resolve().then(() => sources.resolve({ id, version: choice.version, sourceId: choice.provenance.sourceId, artifactDigest: choice.artifactDigest, signal })), signal)
      resolutions.push({ resolution, builtin: roots.get(id)?.builtin === true }); validateResolution(resolution, runtime)
    }
    return { id: randomUUID(), baseRevision: state.revision, requests: [...roots.values()], items: resolutions }
  } catch (error) { for (const row of resolutions) sources.release?.(row.resolution.lockId); throw error }
}
