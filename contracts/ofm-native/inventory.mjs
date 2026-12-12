import fs from 'node:fs'
import path from 'node:path'
import { gunzipSync } from 'node:zlib'
import { canonical, digest, inside, jsonBytes, readJson, requireValue, sha256, unique, writeJson } from './common.mjs'
import { excludedIdentity } from './policy.mjs'
import { generateCases } from './evidence.mjs'
import { compareSnapshotWithPlan } from './snapshot-diff.mjs'

export const CONTROL_PACK = '\u5de5\u7a0b\u63a7\u5236/OFM-MARKET-01'
export const SCOPE_PATH = 'catalog/ofm-market-01/scope.json'
export const SCOPE_LOCK_PATH = 'contracts/ofm-native/scope.lock.json'
export const MAP_FILES = ['builtin-20.json', 'discovery-map.json', 'evidence.schema.json', 'models-catalog-map.json', 'native-accounts.json', 'native-presets.json', 'partners-map.json', 'platform-matrix.json', 'policy.json', 'registry-map.json', 'summary.json', 'task-map.json']

export function loadPlan(hostRoot) {
  const root = inside(hostRoot, CONTROL_PACK)
  const maps = Object.fromEntries(MAP_FILES.map(file => [file, readJson(inside(root, `inventories/${file}`))]))
  return { root, maps, captures: readJson(inside(root, 'references/capture-log.json')) }
}

export function validateDag(tasks) {
  requireValue(Array.isArray(tasks) && tasks.length > 0, 'task map is empty')
  unique(tasks.map(task => task.id), 'task IDs')
  const byId = new Map(tasks.map(task => [task.id, task]))
  const visiting = new Set(), done = new Set()
  function visit(id) {
    requireValue(byId.has(id), `missing dependency ${id}`)
    requireValue(!visiting.has(id), `dependency cycle at ${id}`)
    if (done.has(id)) return
    visiting.add(id)
    for (const dep of byId.get(id).dependsOn) visit(dep)
    visiting.delete(id)
    done.add(id)
  }
  for (const task of tasks) visit(task.id)
  return byId
}

export function verifyReferences(plan) {
  requireValue(plan.captures.length > 0, 'missing reference captures')
  const results = []
  for (const capture of plan.captures) {
    const stored = fs.readFileSync(inside(plan.root, `references/${capture.file}`))
    const compressed = capture.compression?.startsWith('gzip')
    const response = compressed ? gunzipSync(stored, { maxOutputLength: 64 * 1024 * 1024 }) : stored
    requireValue(sha256(stored) === (capture.storedSha256 ?? capture.sha256), `stored reference digest mismatch: ${capture.file}`)
    requireValue(sha256(response) === (capture.responseSha256 ?? capture.sha256), `response reference digest mismatch: ${capture.file}`)
    requireValue(response.length === capture.bytes, `reference size mismatch: ${capture.file}`)
    requireValue(capture.status === 'CAPTURED' && capture.httpStatus === 200, 'unsuccessful reference capture')
    results.push({ url: capture.url, sha256: sha256(response), bytes: response.length, fetchedAt: capture.fetchedAt })
  }
  return results
}

export function validatePlan(plan) {
  const maps = plan.maps
  const tasks = maps['task-map.json'], byId = validateDag(tasks)
  const registry = maps['registry-map.json']
  requireValue(registry.length > 0, 'empty registry map')
  unique(registry.map(row => row.sourcePackage), 'source packages')
  const admitted = registry.filter(row => row.decision === 'IMPLEMENT')
  unique(admitted.map(row => row.targetPackageId), 'target packages')
  for (const row of registry) {
    if (row.decision === 'EXCLUDED_FAMILY') {
      requireValue(excludedIdentity({ sourcePackage: row.sourcePackage }) !== null, `unjustified package exclusion ${row.sourcePackage}`)
      requireValue(row.taskId === null && row.distribution === 'excluded', 'excluded package must not be installable')
    } else {
      requireValue(row.decision === 'IMPLEMENT', `unknown registry disposition: ${row.sourcePackage}`)
      requireValue(byId.has(row.taskId), `package without task: ${row.sourcePackage}`)
      requireValue(excludedIdentity(row) === null, `excluded family admitted: ${row.sourcePackage}`)
      requireValue(row.providerIds.every(id => excludedIdentity(id) === null), `excluded provider admitted: ${row.sourcePackage}`)
      const task = byId.get(row.taskId)
      requireValue(task.selector.endsWith(`--package ${row.targetPackageId}`), `task/package mismatch ${row.taskId}`)
    }
  }
  for (const task of tasks) requireValue(fs.existsSync(inside(plan.root, `tasks/${task.id}.md`)), `missing task sheet: ${task.id}`)
  const builtin = maps['builtin-20.json'].packages
  unique(builtin.map(row => row.targetPackageId), 'builtin packages')
  requireValue(builtin.length === 20, 'builtin profile must contain exactly 20 packages')
  for (const mandatory of ['autoclaw', 'raccoon', 'sensenova']) requireValue(builtin.some(row => row.targetPackageId === mandatory), `missing builtin ${mandatory}`)
  for (const row of builtin) {
    const original = admitted.find(item => item.targetPackageId === row.targetPackageId)
    requireValue(original?.kind === 'provider' && original.distribution === 'bundled-and-market', `invalid builtin ${row.targetPackageId}`)
    requireValue(row.sourcePackage === original.sourcePackage, `builtin source identity mismatch: ${row.targetPackageId}`)
    requireValue(canonical(row.providerIds) === canonical(original.providerIds), `builtin variants changed: ${row.targetPackageId}`)
  }
  for (const row of admitted) requireValue((row.distribution === 'bundled-and-market') === builtin.some(item => item.targetPackageId === row.targetPackageId), `profile distribution mismatch: ${row.targetPackageId}`)
  const presets = maps['native-presets.json'], allowedPresets = presets.filter(row => row.decision === 'IMPLEMENT')
  unique(presets.map(row => row.id), 'preset IDs')
  for (const row of allowedPresets) requireValue(byId.has(row.taskId) && excludedIdentity(row) === null, `invalid preset ${row.id}`)
  for (const name of ['native-accounts.json', 'partners-map.json', 'models-catalog-map.json', 'discovery-map.json']) {
    requireValue(maps[name].length > 0, `empty ${name}`)
    for (const row of maps[name]) if (row.taskId) requireValue(byId.has(row.taskId), `missing mapping task in ${name}`)
  }
  for (const row of maps['native-accounts.json']) requireValue(excludedIdentity(row) === null, `excluded native account: ${row.id}`)
  for (const row of maps['models-catalog-map.json']) requireValue(excludedIdentity(row) === null || row.decision.startsWith('EXCLUDED'), `excluded model catalog admitted: ${row.id}`)
  // Extracted native metadata is immutable until its source extraction is replaced
  // with captured, independently reproducible source evidence.
  for (const name of ['native-presets.json', 'native-accounts.json', 'partners-map.json']) {
    requireValue(canonical(maps[name]) === canonical(readJson(inside(plan.root, `inventories/${name}`))), `native source extraction changed without re-freezing: ${name}`)
  }
  unique(maps['discovery-map.json'].map(row => row.recordId), 'discovery records')
  const sourceRegistry = readJson(inside(plan.root, 'references/upstream-registry.json')).plugins
  requireValue(canonical(sourceRegistry.map(row => row.package).sort()) === canonical(registry.map(row => row.sourcePackage).sort()), 'registry source/map difference')
  for (const source of sourceRegistry) {
    const row = registry.find(item => item.sourcePackage === source.package)
    requireValue(canonical(source.providers ?? []) === canonical(row.providerIds), `source provider variants lost: ${source.package}`)
  }
  const sourceDiscovery = JSON.parse(gunzipSync(fs.readFileSync(inside(plan.root, 'references/upstream-tagged-dist.json.gz')))).plugins
  requireValue(canonical(sourceDiscovery.map(row => [row.repo, row.package]).sort()) === canonical(maps['discovery-map.json'].map(row => [row.repo, row.package]).sort()), 'discovery source/map difference')
  const models = JSON.parse(gunzipSync(fs.readFileSync(inside(plan.root, 'references/upstream-models-dev.json.gz'))))
  requireValue(canonical(Object.keys(models).sort()) === canonical(maps['models-catalog-map.json'].map(row => row.id).sort()), 'model catalog source/map difference')
  const modelCount = Object.values(models).reduce((sum, row) => sum + Object.keys(row.models ?? {}).length, 0)
  const counts = {
    tasks: tasks.length, registry: registry.length, admitted: admitted.length,
    providerPackages: admitted.filter(row => row.kind === 'provider').length,
    providerIds: new Set(admitted.flatMap(row => row.providerIds)).size,
    otherPackages: admitted.filter(row => row.kind !== 'provider').length,
    builtinPackages: builtin.length, builtinProviderIds: new Set(builtin.flatMap(row => row.providerIds)).size,
    presets: presets.length, admittedPresets: allowedPresets.length,
    nativeAccounts: maps['native-accounts.json'].length, partners: maps['partners-map.json'].length,
    discoveryRecords: sourceDiscovery.length, discoveryPackageNames: new Set(sourceDiscovery.map(row => row.package)).size,
    catalogProviders: Object.keys(models).length, catalogModels: modelCount, platformRows: maps['platform-matrix.json'].rows.length,
  }
  const expected = maps['summary.json']
  for (const [key, value] of Object.entries({ registry: expected.registry.raw, admitted: expected.registry.allowed, providerPackages: expected.registry.providerPackages, providerIds: expected.registry.providerIds, otherPackages: expected.registry.nonProviderPackages, admittedPresets: expected.nativePresets.allowed, discoveryRecords: expected.discovery.repositoryRecords, catalogModels: expected.modelsDev.models })) requireValue(counts[key] === value, `snapshot summary mismatch: ${key}`)
  for (const id of admitted.map(row => row.taskId).concat(['N01', 'N02', 'N03', 'N04', 'N05', 'N06', 'D01', 'F24', 'F25', 'F26'])) requireValue(byId.get('F16').dependsOn.includes(id), `F16 omits dependency ${id}`)
  const references = verifyReferences(plan)
  return { counts, references }
}

export function scopeDocument(plan) {
  const { counts, references } = validatePlan(plan)
  return { schemaVersion: 1, controlPack: 'OFM-MARKET-01', purpose: 'scope-and-acceptance-only; not an installable registry', counts, references, inventories: plan.maps }
}

export function syncScope(hostRoot, extensionsRoot) {
  const doc = scopeDocument(loadPlan(hostRoot))
  const target = inside(extensionsRoot, SCOPE_PATH)
  writeJson(target, doc)
  writeJson(inside(hostRoot, SCOPE_LOCK_PATH), { schemaVersion: 1, controlPack: 'OFM-MARKET-01', path: SCOPE_PATH, sha256: sha256(jsonBytes(doc)), scopeDigest: digest(doc) })
  return doc
}

export function checkScopeSync(hostRoot, extensionsRoot, plan) {
  const expected = scopeDocument(plan)
  const lock = readJson(inside(hostRoot, SCOPE_LOCK_PATH))
  const actual = fs.readFileSync(inside(extensionsRoot, SCOPE_PATH))
  requireValue(lock.path === SCOPE_PATH && lock.sha256 === sha256(actual), 'two-repository scope digest mismatch')
  requireValue(lock.scopeDigest === digest(expected) && actual.equals(Buffer.from(jsonBytes(expected))), 'scope snapshot is stale; run --sync-scope')
  return lock.scopeDigest
}

export function validateDiscoveryDisposition(row, plan, sources) {
  requireValue(['IMPLEMENT', 'DUPLICATE', 'FALSE_POSITIVE', 'EXCLUDED_FAMILY_IDENTITY', 'RETIRED'].includes(row.decision), 'discovery disposition is not frozen')
  if (row.decision === 'EXCLUDED_FAMILY_IDENTITY') {
    requireValue(excludedIdentity(row.package) !== null || excludedIdentity(row.repo) !== null, 'excluded identity chain is not established')
    requireValue(row.taskId === null, 'excluded record must have no executable task')
    return
  }
  if (row.decision === 'IMPLEMENT') {
    const task = plan.maps['task-map.json'].find(task => task.id === row.taskId)
    requireValue(task && task.id !== 'D01' && task.selector.includes('--package '), 'discovered contribution needs its own package implementation task')
    requireValue(typeof row.targetPackageId === 'string' && task.selector.endsWith(`--package ${row.targetPackageId}`), 'discovery task/package mismatch')
    requireValue(Array.isArray(row.contributions) && row.contributions.length > 0, 'discovered contribution mapping is empty')
    throw new Error('discovered source/contribution coverage verifier is not implemented; a task assignment is not source proof')
  }
  if (row.decision === 'DUPLICATE') {
    const reference = row.duplicateOf
    requireValue(reference && typeof reference === 'object' && !Array.isArray(reference), 'duplicate target reference is missing')
    const target = plan.maps['registry-map.json'].find(item => item.taskId === reference.taskId && item.targetPackageId === reference.packageId && item.decision === 'IMPLEMENT')
    requireValue(target, 'duplicate target is not an admitted package task')
    const source = sources?.packages?.find(item => item.packageId === target.targetPackageId && item.taskId === target.taskId)
    requireValue(source && row.package === source.sourcePackage && row.versionHint === source.version && row.sourceCommit === source.commit, 'duplicate source package/version/commit mismatch')
    requireValue(reference.sourceTreeSha256 === source.sourceTreeSha256 && /^[a-f0-9]{64}$/.test(reference.sourceTreeSha256), 'duplicate source tree is not bound')
    const normalizeRepo = value => String(value ?? '').replace(/^git\+/, '').replace(/^https:\/\/github\.com\//, '').replace(/\.git$/, '').replace(/\/$/, '').toLowerCase()
    requireValue(typeof reference.repository === 'string' && normalizeRepo(row.repo) === normalizeRepo(reference.repository), 'duplicate repository correspondence is missing')
    // A copied declaration is not yet a verified source-to-repository match.
    // D01 must supply the archive/commit correspondence verifier before closure.
    throw new Error('duplicate archive/repository correspondence verifier is not implemented')
  }
  throw new Error(`${row.decision} needs a source-specific disposition verifier; an arbitrary hashed file cannot establish it`)
}

export function validatePlatformDisposition(row, expectedPackages) {
  requireValue(['FROZEN_SUPPORTED', 'FROZEN_NOT_APPLICABLE'].includes(row.decision), 'platform disposition is not frozen')
  for (const field of ['existingOfmSupport', 'magpieBaselineSupport']) {
    const support = row[field]
    requireValue(support && typeof support === 'object' && ['SUPPORTED', 'UNSUPPORTED'].includes(support.status), `platform ${field} has no frozen support evidence`)
    requireValue(support.os === row.os && support.arch === row.arch && support.entrypoint === row.entrypoint, `platform ${field} subject mismatch`)
    requireValue(Array.isArray(support.evidence) && support.evidence.length > 0, `platform ${field} evidence is empty`)
  }
  const dependencies = row.providerDependencySupport
  requireValue(dependencies?.status === 'FROZEN' && Array.isArray(dependencies.packages), 'per-package platform dependencies are not frozen')
  requireValue(canonical([...new Set(dependencies.packages.map(item => item.packageId))].sort()) === canonical([...expectedPackages].sort()), 'platform dependency coverage is incomplete')
  for (const item of dependencies.packages) requireValue(['SUPPORTED', 'UNSUPPORTED'].includes(item.status) && Array.isArray(item.helpers) && Array.isArray(item.evidence) && item.evidence.length > 0, 'package/helper platform support evidence is incomplete')
  if (row.decision === 'FROZEN_NOT_APPLICABLE') requireValue(row.existingOfmSupport.status === 'UNSUPPORTED' && row.magpieBaselineSupport.status === 'UNSUPPORTED', 'a supported platform cannot be dismissed as not applicable')
  // Semantic platform proof must come from F00/F22's supported-asset/build and
  // baseline verifier. Until wired, neither arbitrary JSON nor a status word
  // may close a platform. This is explicitly unfinished, never a fixture PASS.
  throw new Error('platform asset/build/baseline evidence verifier is not implemented')
}

export function unresolvedInventory(plan, extensionsRoot) {
  const issues = []
  const add = (code, identity, detail, taskId = 'F00') => issues.push({ code, identity, taskId, detail })
  let sources
  try {
    sources = readJson(inside(extensionsRoot, 'catalog/ofm-market-01/sources.lock.json'))
    requireValue(sources.scopeDigest === digest(plan.maps), 'source lock scope mismatch')
  } catch (error) { add('SOURCE_IDENTITIES_NOT_LOCKED', 'sources.lock.json', error.message) }
  for (const row of plan.maps['registry-map.json'].filter(row => row.decision === 'IMPLEMENT')) {
    const source = sources?.packages?.find(item => item.packageId === row.targetPackageId && item.sourcePackage === row.sourcePackage && item.taskId === row.taskId)
    if (!source?.archiveSha256 || !source?.sourceTreeSha256 || !['SOURCE_LOCKED', 'SOURCE_LOCKED_COMMIT_UNVERIFIED', 'SOURCE_COMMIT_NOT_LOCKED'].includes(source.status)) add('SOURCE_ARCHIVE_NOT_VERIFIED', row.targetPackageId, 'Exact source archive and content hashes must be verified.', row.taskId)
    if (!source || source.status !== 'SOURCE_LOCKED') add('SOURCE_COMMIT_NOT_VERIFIED', row.targetPackageId, 'Original repository commit and archive correspondence remain to be verified.', row.taskId)
    if (source?.dependencyClosureStatus !== 'VERIFIED') add('SOURCE_DEPENDENCY_CLOSURE_NOT_VERIFIED', row.targetPackageId, 'Runtime and transitive dependency identity/integrity remains required.', row.taskId)
    const file = inside(extensionsRoot, `catalog/ofm-market-01/capabilities/${row.targetPackageId}.json`)
    if (!fs.existsSync(file)) add('CAPABILITIES_NOT_FROZEN', row.targetPackageId, 'Exact source identity, endpoints/tools, auth, models, operations, options, persistence, entrypoints and oracles are required.', row.taskId)
    else {
      try {
        const matrix = readJson(file)
        requireValue(matrix.packageId === row.targetPackageId && matrix.taskId === row.taskId && matrix.source.package === row.sourcePackage, 'capability source mapping mismatch')
        const cases = generateCases(matrix)
        for (const provider of row.providerIds) requireValue(cases.some(item => item.provider === provider), `missing provider cases: ${provider}`)
      } catch (error) { add('CAPABILITIES_NOT_FROZEN', row.targetPackageId, error.message, row.taskId) }
    }
  }
  for (const name of ['native-presets', 'native-accounts']) for (const row of plan.maps[`${name}.json`].filter(row => row.decision !== 'EXCLUDED_FAMILY')) {
    const file = inside(extensionsRoot, `catalog/ofm-market-01/${name}/${row.id}.json`)
    if (!fs.existsSync(file)) add('NATIVE_CAPABILITIES_NOT_FROZEN', `${name}/${row.id}`, 'Native region/auth/protocol/operation baseline not frozen.', row.taskId)
    else {
      try {
        const matrix = readJson(file)
        requireValue(matrix.packageId === row.id && matrix.taskId === row.taskId, 'native capability identity mismatch')
        const cases = generateCases(matrix)
        requireValue(cases.some(item => item.provider === row.id), 'native provider identity missing')
        for (const region of row.regions ?? []) requireValue(cases.some(item => item.region === region), `native region missing: ${region}`)
      }
      catch (error) { add('NATIVE_CAPABILITIES_NOT_FROZEN', `${name}/${row.id}`, error.message, row.taskId) }
    }
  }
  const hasSourceEvidence = row => Array.isArray(row.sourceEvidence) && row.sourceEvidence.length > 0 && row.sourceEvidence.every(item => {
    try { return /^[a-f0-9]{64}$/.test(item.sha256) && sha256(fs.readFileSync(inside(extensionsRoot, item.path))) === item.sha256 } catch { return false }
  })
  for (const row of plan.maps['discovery-map.json']) {
    try {
      validateDiscoveryDisposition(row, plan, sources)
      requireValue(/^[a-f0-9]{40}$/.test(row.sourceCommit ?? '') && hasSourceEvidence(row), 'exact source commit and verifiable source evidence required')
    } catch (error) { add('DISCOVERY_NOT_CLOSED', row.recordId, `${row.repo}: ${error.message}`, 'D01') }
  }
  for (const row of plan.maps['models-catalog-map.json']) if (!row.decision.startsWith('EXCLUDED') && (!['CALLABLE_CHANNEL', 'CATALOG_ONLY', 'DUPLICATE'].includes(row.decision) || !hasSourceEvidence(row))) add('CATALOG_NOT_CLASSIFIED', row.id, row.decision, 'N06')
  for (const row of plan.maps['partners-map.json']) if (row.identityStatus !== 'FROZEN' || !hasSourceEvidence(row)) add('PARTNER_NOT_DEDUPLICATED', row.id, row.identityStatus, 'N06')
  const expectedPackages = plan.maps['registry-map.json'].filter(row => row.decision === 'IMPLEMENT').map(row => row.targetPackageId)
  for (const row of plan.maps['platform-matrix.json'].rows) {
    try {
      validatePlatformDisposition(row, expectedPackages)
      requireValue(hasSourceEvidence(row), 'platform evidence bytes have not been verified')
    } catch (error) { add('PLATFORM_NOT_FROZEN', `${row.os}/${row.arch}/${row.entrypoint}`, error.message) }
  }
  try {
    const root = inside(extensionsRoot, 'catalog/ofm-market-01/source-captures')
    const pointer = readJson(inside(root, 'latest.json'))
    const file = inside(root, pointer.file)
    requireValue(sha256(fs.readFileSync(file)) === pointer.sha256, 'source refresh manifest digest mismatch')
    const scan = readJson(file)
    const requiredKinds = ['registry', 'discovery', 'models', 'partners', 'stats', 'official-stable']
    requireValue(scan.results.length === requiredKinds.length && requiredKinds.every(kind => scan.results.filter(row => row.kind === kind).length === 1), 'source refresh omits or duplicates sources')
    requireValue(/^[a-f0-9]{40}$/.test(scan.commit ?? '') && /^[a-f0-9]{40}$/.test(scan.discoveryCommit ?? ''), 'source refresh commits must be exact')
    const expectedUrls = {
      registry: `https://raw.githubusercontent.com/magpie-community/plugins/${scan.commit}/registry.json`,
      discovery: `https://raw.githubusercontent.com/magpie-community/plugins/${scan.discoveryCommit}/tagged.json`,
      models: 'https://models.dev/api.json', partners: 'https://usemagpie.ai/api/partners',
      stats: 'https://usemagpie.ai/api/plugins/stats', 'official-stable': 'https://api.github.com/repos/yetone/magpie-releases/releases/latest',
    }
    if (scan.commit !== plan.maps['summary.json'].pluginsCommit) add('SOURCE_REVISION_REVIEW_REQUIRED', 'community-source', 'Current upstream code commit differs from the planned research baseline; compare exact package trees before candidate freezing.')
    for (const row of scan.results) {
      requireValue(row.url === expectedUrls[row.kind], `source refresh origin/commit mismatch: ${row.kind}`)
      if (row.status !== 'CAPTURED') add('SOURCE_REFRESH_INCOMPLETE', row.kind, row.reason)
      else {
        const stored = fs.readFileSync(inside(root, row.file))
        requireValue(sha256(stored) === row.storedSha256, `source refresh bytes changed: ${row.kind}`)
        const body = gunzipSync(stored, { maxOutputLength: 64 * 1024 * 1024 })
        requireValue(body.length === row.bytes && sha256(body) === row.sha256, `source refresh response digest changed: ${row.kind}`)
        if (row.kind !== 'official-stable') {
          const actual = compareSnapshotWithPlan(plan, row.kind, JSON.parse(body))
          // Recompute from bytes so a missing or forged differences array never
          // turns a newly discovered provider into an empty comparison.
          requireValue(['added', 'removed', 'changed'].every(key => canonical(actual[key]) === canonical(row[key])), `source refresh differences missing or changed: ${row.kind}`)
          if (actual.added.length || actual.removed.length || actual.changed.length) add('SOURCE_REFRESH_DIFFERENCES_NOT_CLOSED', row.kind, 'New, removed or changed source contributions must be classified and mapped.')
        }
      }
    }
  } catch (error) { add('SOURCE_REFRESH_INCOMPLETE', 'latest.json', error.message) }
  return issues
}
