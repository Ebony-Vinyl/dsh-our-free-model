// F25 early host path. Only explicitly labelled mechanism fixtures are admitted
// until the signed installation store and the real profile are integrated.
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { assertContract, assertIdentityAllowed, accountKey, OPERATION_KINDS } from '../../packages/plugin-sdk/src/index.mjs'
import { requireAdmission, platformError } from './capabilities.mjs'
import { openAuthAuthority } from './auth/index.mjs'
import { createTransport } from './transport/index.mjs'
import { openProviderState } from './provider-state.mjs'
import { createCandidateAgentServices } from './candidate-agent.mjs'
import { openCandidateOperations } from './candidate-operations.mjs'
import { RESOURCE_RESPONSE } from './candidate-operations.mjs'
import { createCandidateLifecycle } from './candidate-lifecycle.mjs'
import { bounded } from '../agent-runtime/core/guards.mjs'
import { writeAtomic } from './install/disk.mjs'
import { builtinUpgrade, builtinUpgradeCandidates } from './builtin-catalog.mjs'

const pendingBindings = new WeakMap()

const canonical = value => Array.isArray(value) ? `[${value.map(canonical).join(',')}]` : value && typeof value === 'object'
  ? `{${Object.keys(value).sort().filter(key => value[key] !== undefined).map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}` : JSON.stringify(value)
const digest = value => crypto.createHash('sha256').update(canonical(value)).digest('hex')
const idPattern = /^[a-z][a-z0-9-]{1,63}$/
const trustedJsonFailurePolicy = 'trusted-json-error-classifier'

function validateReadResult(method, result, providerId, ref) {
  if (method === 'usage.read') {
    assertContract('UsageSnapshot', result)
    if (accountKey(result.accountRef) !== accountKey(ref)) throw platformError('CANDIDATE_ACCOUNT_SCOPE_DENIED')
    return result
  }
  if (!Array.isArray(result)) throw platformError('CANDIDATE_INVALID_MODELS')
  for (const model of result) {
    assertContract('ModelDescriptor', model)
    if (model.providerId !== providerId || model.accountRef && accountKey(model.accountRef) !== accountKey(ref)) throw platformError('CANDIDATE_ACCOUNT_SCOPE_DENIED')
  }
  return result
}

function endpointProfile(registration, endpointId) {
  const profiles = registration?.requestProfiles
  if (!profiles || typeof profiles !== 'object' || Array.isArray(profiles)) throw platformError('CANDIDATE_ENDPOINT_PROFILE_NOT_READY')
  const profile = profiles[endpointId]
  if (!profile || typeof profile !== 'object' || Array.isArray(profile)) throw platformError('CANDIDATE_ENDPOINT_PROFILE_NOT_READY')
  if (typeof profile.origin !== 'string' || typeof profile.path !== 'string' || typeof profile.method !== 'string') throw platformError('CANDIDATE_ENDPOINT_PROFILE_INVALID')
  let target
  try { target = new URL(profile.path, profile.origin) } catch { throw platformError('CANDIDATE_ENDPOINT_PROFILE_INVALID') }
  if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password || target.hash || !['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(profile.method) || target.search) throw platformError('CANDIDATE_ENDPOINT_PROFILE_INVALID')
  if (profile.queryKeys !== undefined && (!Array.isArray(profile.queryKeys) || profile.queryKeys.some(key => typeof key !== 'string' || !key || key.length > 128) || new Set(profile.queryKeys).size !== profile.queryKeys.length)) throw platformError('CANDIDATE_ENDPOINT_PROFILE_INVALID')
  if (profile.recoveryStatuses !== undefined && (!Array.isArray(profile.recoveryStatuses) || profile.recoveryStatuses.length > 16 || profile.recoveryStatuses.some(status => !Number.isInteger(status) || status < 400 || status > 599))) throw platformError('CANDIDATE_ENDPOINT_PROFILE_INVALID')
  if (profile.httpVersion !== undefined && !['1.1', '2'].includes(profile.httpVersion)) throw platformError('CANDIDATE_ENDPOINT_PROFILE_INVALID')
  return { ...profile, target }
}

function profileHeaders(profile, workerHeaders = {}, dynamicValues = {}) {
  const source = workerHeaders && typeof workerHeaders === 'object' && !Array.isArray(workerHeaders) ? workerHeaders : {}
  const lowered = Object.fromEntries(Object.entries(source).map(([key, value]) => [key.toLowerCase(), value]))
  const result = {}
  const putFixed = values => {
    for (const [name, value] of Object.entries(values ?? {})) {
      if (typeof value !== 'string') throw platformError('CANDIDATE_ENDPOINT_HEADER_INVALID')
      const requested = lowered[name.toLowerCase()]
      if (requested !== undefined && requested !== value) throw platformError('CANDIDATE_ENDPOINT_HEADER_MISMATCH')
      result[name.toLowerCase()] = value
    }
  }
  putFixed(profile.staticHeaders)
  putFixed(profile.fixedHeaders)
  const rules = profile.headers && typeof profile.headers === 'object' && !Array.isArray(profile.headers) ? profile.headers : {}
  for (const [rawName, rule] of Object.entries(rules)) {
    const name = rawName.toLowerCase(), value = lowered[name]
    if (rule?.const !== undefined) {
      if (value !== undefined && value !== rule.const) throw platformError('CANDIDATE_ENDPOINT_HEADER_MISMATCH')
      result[name] = rule.const
    } else if (Array.isArray(rule?.enum)) {
      if (value !== undefined && !rule.enum.includes(value)) throw platformError('CANDIDATE_ENDPOINT_HEADER_MISMATCH')
      if (value !== undefined) result[name] = value
    } else if (value !== undefined) result[name] = value
  }
  const dynamic = profile.dynamicHeaders && typeof profile.dynamicHeaders === 'object' && !Array.isArray(profile.dynamicHeaders) ? profile.dynamicHeaders : {}
  for (const [rawName, field] of Object.entries(dynamic)) {
    const name = rawName.toLowerCase(), value = dynamicValues[field]
    if (!/^[!#$%&'*+.^_`|~0-9a-z-]+$/.test(name) || typeof field !== 'string' || !field) throw platformError('CANDIDATE_ENDPOINT_PROFILE_INVALID')
    if (value === undefined) throw platformError('CANDIDATE_ENDPOINT_DYNAMIC_VALUE_MISSING')
    if (typeof value !== 'string' || !value || value.length > 256 || /[\r\n\u0000]/.test(value)) throw platformError('CANDIDATE_ENDPOINT_DYNAMIC_VALUE_INVALID')
    if (lowered[name] !== undefined && lowered[name] !== value) throw platformError('CANDIDATE_ENDPOINT_HEADER_MISMATCH')
    result[name] = value
  }
  for (const [name, value] of Object.entries(result)) if (typeof value !== 'string') throw platformError('CANDIDATE_ENDPOINT_HEADER_INVALID')
  return result
}

function profileBindings(registration, profile) {
  if (Array.isArray(profile.credentialBindings)) return structuredClone(profile.credentialBindings)
  const configured = registration?.credentialBindings
  if (profile.credentialBinding && configured && !Array.isArray(configured) && configured[profile.credentialBinding]) return [structuredClone(configured[profile.credentialBinding])]
  if (Array.isArray(configured)) return structuredClone(configured)
  return []
}

function matchesProfilePath(profile, pathname) {
  const parts = pathname.split('/'), template = profile.path.split('/'), rules = profile.pathParams ?? {}
  if (parts.length !== template.length) return false
  const used = new Set()
  for (let i = 0; i < template.length; i++) {
    const match = /^\{([A-Za-z][A-Za-z0-9]*)\}$/.exec(template[i])
    if (!match) { if (parts[i] !== template[i]) return false; continue }
    const rule = rules[match[1]], value = parts[i]
    if (!rule || typeof rule.pattern !== 'string' || !/^[A-Za-z0-9_-]{1,256}$/.test(value) || !new RegExp(`^(?:${rule.pattern})$`).test(value)) return false
    used.add(match[1])
  }
  return Object.keys(rules).every(key => used.has(key))
}

function profileRequest(registration, raw, { dynamicValues } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw platformError('CANDIDATE_ENDPOINT_PROFILE_INVALID')
  let requested
  try { requested = new URL(raw.url) } catch { throw platformError('CANDIDATE_ENDPOINT_PROFILE_INVALID') }
  const profiles = registration?.requestProfiles
  if (!profiles || typeof profiles !== 'object' || Array.isArray(profiles)) throw platformError('CANDIDATE_ENDPOINT_PROFILE_NOT_READY')
  const pathMatches = [], validMatches = []
  for (const endpointId of Object.keys(profiles)) {
    const profile = endpointProfile(registration, endpointId)
    if (requested.origin !== profile.target.origin || !matchesProfilePath(profile, requested.pathname) || raw.method !== profile.method) continue
    pathMatches.push({ endpointId, profile })
    const allowedQuery = new Set(profile.queryKeys ?? []), seenQuery = new Set()
    let valid = true
    for (const [key, value] of requested.searchParams) {
      if ((!allowedQuery.has(key) && !Object.hasOwn(profile.queryValues ?? {}, key)) || seenQuery.has(key) || !value || value.length > 4096 || /[\u0000-\u001f\u007f]/.test(value) || Object.hasOwn(profile.queryValues ?? {}, key) && String(profile.queryValues[key]) !== value) { valid = false; break }
      seenQuery.add(key)
    }
    if (Object.entries(profile.queryValues ?? {}).some(([key, value]) => requested.searchParams.get(key) !== String(value))) valid = false
    if (valid) validMatches.push({ endpointId, profile })
  }
  if (!validMatches.length) throw platformError(pathMatches.length ? 'CANDIDATE_ENDPOINT_QUERY_MISMATCH' : 'CANDIDATE_ENDPOINT_PROFILE_MISMATCH')
  if (validMatches.length !== 1) throw platformError('CANDIDATE_ENDPOINT_PROFILE_AMBIGUOUS')
  const { endpointId, profile } = validMatches[0], target = new URL(requested.pathname, profile.target.origin)
  for (const [key, value] of requested.searchParams) target.searchParams.set(key, value)
  // Endpoint selection is derived from the trusted profile set and exact URL,
  // never from undeclared package-controlled PreparedRequest metadata.
  const { extensions: _extensions, ...request } = raw
  const prepared = { ...request, url: target.href, method: profile.method, headers: profileHeaders(profile, raw.headers, dynamicValues) }
  return { prepared, endpointId, profile, credentialBindings: profileBindings(registration, profile), requirements: profile.signerId ? { signer: registration?.signerIds?.[profile.signerId] ?? profile.signerId } : undefined }
}
export const CANDIDATE_CAPABILITIES = Object.freeze({
  manifestVersions: [3], providerApis: [3], providerApiVersion: '3.0.0',
  contributionKinds: ['providers', 'channels', 'tools', 'hooks', 'enhancements', 'pages', 'panels', 'menus', 'agents'], operationKinds: OPERATION_KINDS,
  capabilities: ['private-provider-services', 'usage.read'], runtimeDependencies: [], platform: `${process.platform}-${process.arch}`,
})

/**
 * Called before either production host creates settings or reads credentials.
 *
 * A candidate is populated exactly one way: a fixed snapshot restored into the
 * runtime, or an installation store that mounts packages itself. The two cannot
 * be combined, because the store asserts an empty runtime on open and would
 * otherwise disagree with the restored set about who owns each mount.
 *
 * Product hosts use the installation store. That is what makes `packages.*`
 * reachable: install, update, rollback and uninstall are store operations, and a
 * snapshot-restored runtime has no store to route them to.
 */
export function prepareCandidateDirectory(directory, options) {
  const hasSnapshot = options?.snapshot?.contract === 'ofm-native-mechanism/1' && Array.isArray(options.snapshot.packages)
  const hasInstallation = options?.installation && typeof options.installation === 'object' && !Array.isArray(options.installation)
  if (!options || !['mechanism-fixtures', 'product'].includes(options.purpose) || !idPattern.test(options.id ?? '') || Number(!!hasSnapshot) + Number(!!hasInstallation) !== 1 || options.snapshot !== undefined && !hasSnapshot) throw platformError('INVALID_NATIVE_CANDIDATE')
  if (!path.isAbsolute(directory)) throw platformError('CANDIDATE_ABSOLUTE_DIRECTORY_REQUIRED')
  const root = path.resolve(directory), marker = path.join(root, '.ofm-native-candidate.json')
  const binding = { format: 'ofm-native-candidate/1', id: options.id, purpose: options.purpose, ...(hasSnapshot ? { snapshotSha256: digest(options.snapshot) } : { installationSha256: digest({ catalog: options.installation.catalog, initialRequests: options.installation.initialRequests ?? [] }) }) }
  let cursor = root
  while (path.dirname(cursor) !== cursor) {
    if (fs.existsSync(cursor) && fs.lstatSync(cursor).isSymbolicLink()) throw platformError('CANDIDATE_DIRECTORY_UNSAFE')
    cursor = path.dirname(cursor)
  }
  if (fs.existsSync(root)) {
    if (!fs.lstatSync(root).isDirectory() || fs.lstatSync(root).isSymbolicLink()) throw platformError('CANDIDATE_DIRECTORY_UNSAFE')
    if (fs.existsSync(marker)) {
      if (!fs.lstatSync(marker).isFile() || fs.lstatSync(marker).isSymbolicLink() || fs.statSync(marker).size > 4096) throw platformError('CANDIDATE_DIRECTORY_UNSAFE')
      const previous = JSON.parse(fs.readFileSync(marker, 'utf8'))
      if (canonical(previous) !== canonical(binding)) {
        const upgrade = builtinUpgrade(options.installation)
        const compatible = upgrade && options.purpose === 'product' && options.id === `production-${process.platform}-${process.arch}`
          && upgrade.directory === root && digest(upgrade.current) === binding.installationSha256
          ? builtinUpgradeCandidates(upgrade).find(candidate =>
            canonical(previous) === canonical({ ...binding, installationSha256: digest(candidate.previous) }))
          : undefined
        if (!compatible) {
          throw platformError('CANDIDATE_DIRECTORY_BINDING_MISMATCH')
        }
        pendingBindings.set(options.installation, { root, previous, binding })
      }
      return binding
    }
    if (fs.readdirSync(root).length) throw platformError('CANDIDATE_REQUIRES_EMPTY_ISOLATED_DIRECTORY')
  }
  // Existing ancestors cannot redirect fixture data into a user's live store.
  fs.mkdirSync(root, { recursive: true, mode: 0o700 })
  fs.writeFileSync(marker, JSON.stringify(binding) + '\n', { flag: 'wx', mode: 0o600 })
  return binding
}

/** Trusted in-process options only; never deserialize adapters from UI input. */
export async function openCandidateHost({ directory, options, extensions, ready, hostVersion, identityPolicy = {} }) {
  if (!['mechanism-fixtures', 'product'].includes(options?.purpose) || !extensions?.native) throw platformError('NATIVE_CANDIDATE_NOT_READY')
  await ready
  const runtime = extensions.native, providers = new Map(), lifecycle = createCandidateLifecycle({ drainTimeoutMs: options.drainTimeoutMs })
  const packageBindings = new Map()
  let hookPackageIds = []
  const hookPackagesOf = installed => installed
    .filter(item => item.enabled && options.permissionGrants?.[item.manifest.id]?.includes('hooks') &&
      packageBindings.get(item.manifest.id)?.artifactDigest === item.artifactDigest)
    .map(item => item.manifest.id)
  let authority, transport, providerState, agentServices, operationServices, packageServices
  try {
  providerState = await openProviderState({ directory: path.join(directory, 'native-provider-state') })
  if (options.installation) {
    const { openCandidatePackages } = await import('./candidate-packages.mjs')
    packageServices = await openCandidatePackages({ directory, runtime, configuration: options.installation, identityPolicy, lifecycle,
      onChanged: async snapshot => {
        await authority?.reconcilePackagePurges(snapshot.credentialEpochs ?? {})
        await providerState?.reconcilePackagePurges(snapshot.credentialEpochs ?? {})
        const installed = runtime.listInstalled()
        hookPackageIds = hookPackagesOf(installed)
        transport?.replaceAllowedOrigins([...new Set(installed.filter(item => item.enabled).flatMap(item => item.manifest.permissions.network))].filter(origin => /^https?:/.test(origin)))
      },
      initializePackage: async (packageId, artifactDigest) => {
        const result = await options.initialize?.({ packageIds: [packageId], artifactDigest, isPackageEnabled: id => id === packageId && runtime.describe(id).enabled })
        if (result && Array.isArray(result.matchedPackageIds) && !result.matchedPackageIds.includes(packageId)) {
          throw Object.assign(new Error('NATIVE_PACKAGE_INITIALIZER_UNAVAILABLE'), { code: 'NATIVE_PACKAGE_INITIALIZER_UNAVAILABLE' })
        }
      },
    })
    const pending = pendingBindings.get(options.installation)
    if (pending) {
      if (pending.root !== path.resolve(directory)) throw platformError('CANDIDATE_DIRECTORY_BINDING_MISMATCH')
      const name = '.ofm-native-candidate.json'
      const previous = JSON.parse(fs.readFileSync(path.join(pending.root, name), 'utf8'))
      if (canonical(previous) !== canonical(pending.previous)) throw platformError('CANDIDATE_DIRECTORY_BINDING_MISMATCH')
      const staged = `candidate-${crypto.randomUUID()}.json`
      await writeAtomic(pending.root, staged, pending.binding)
      try { await fs.promises.rename(path.join(pending.root, staged), path.join(pending.root, name)) }
      finally { await fs.promises.unlink(path.join(pending.root, staged)).catch(() => {}) }
      pendingBindings.delete(options.installation)
    }
    await options.reconcileBuiltins?.(runtime.listInstalled())
  }
  for (const item of runtime.listInstalled()) for (const kind of ['providers', 'channels']) for (const row of item.manifest.contributes[kind] ?? []) {
    providers.set(JSON.stringify([item.manifest.id, row.id]), { kind, descriptor: row })
  }
  const grantedOrigins = packageId => [...new Set((options.trustedProviders ?? []).filter(row => row.packageId === packageId).flatMap(row => row.networkGrants ?? []))]
  for (const origin of (options.trustedProviders ?? []).flatMap(row => row.networkGrants ?? [])) {
    let url; try { url = new URL(origin) } catch { throw platformError('CANDIDATE_NETWORK_GRANT_INVALID') }
    if (url.protocol !== 'https:' || url.origin !== origin) throw platformError('CANDIDATE_NETWORK_GRANT_INVALID')
  }
  // WebSocket origins belong to their dedicated private port, not the HTTP
  // transport's origin set. A valid WSS contribution must not break startup.
  const initialPackages = runtime.listInstalled()
  const origins = [...new Set(initialPackages.flatMap(item => [...item.manifest.permissions.network, ...grantedOrigins(item.manifest.id)]))].filter(origin => /^https?:/.test(origin))
  const authBindings = new Map((options.trustedProviders ?? []).map(item => [JSON.stringify([item.packageId, item.providerId]), item.artifactDigest]))
  if (authBindings.size !== (options.trustedProviders ?? []).length) throw platformError('CANDIDATE_ADAPTER_IDENTITY_MISMATCH')
  for (const registration of options.trustedPackages ?? []) {
    const installed = runtime.describe(registration.packageId)
    if (packageBindings.has(registration.packageId) || !registration.artifactDigest || installed.artifactDigest !== registration.artifactDigest) throw platformError('CANDIDATE_ADAPTER_IDENTITY_MISMATCH')
    packageBindings.set(registration.packageId, registration)
  }
  hookPackageIds = hookPackagesOf(initialPackages)
    const signers = { ...(options.signers ?? {}) }, scopedSignerIds = new Map()
    for (const registration of options.trustedProviders ?? []) {
      const local = new Map(), identity = JSON.stringify([registration.packageId, registration.providerId])
      for (const [id, signer] of Object.entries(registration.signers ?? {})) {
        // One host factory serves every providerId in its package, so the same
        // local signer name legitimately appears in each provider's entry.
        if (typeof signer !== 'function') throw platformError('CANDIDATE_SIGNER_IDENTITY_MISMATCH')
        const scopedId = `ofm:${registration.packageId}:${registration.providerId}:${id}`
        if (Object.hasOwn(signers, scopedId)) throw platformError('CANDIDATE_SIGNER_IDENTITY_MISMATCH')
        signers[scopedId] = (draft, context) => signer(draft, { ...context, packageId: registration.packageId, providerId: registration.providerId })
        local.set(id, scopedId)
      }
      scopedSignerIds.set(identity, local)
    }
    transport = createTransport({ allowedOrigins: origins, environment: options.environment ?? process.env,
      withCredential: (...args) => authority.withCredential(...args), resolveNetwork: options.resolveNetwork,
      signers, network: options.network,
    })
    authority = await openAuthAuthority({ directory: path.join(directory, 'native-auth'), policy: (scope, action) => {
      packageServices?.assertUsable()
      if (action === 'package-secrets') {
        const installed = runtime.describe(scope.packageId)
        requireAdmission(installed.manifest, 'use', identityPolicy)
        return installed.enabled && packageBindings.get(scope.packageId)?.artifactDigest === installed.artifactDigest && installed.manifest.permissions.secrets.includes(scope.secretName)
      }
      assertIdentityAllowed(scope, action, identityPolicy)
      const installed = runtime.describe(scope.packageId)
      const key = JSON.stringify([scope.packageId, scope.providerId])
      if (!installed.enabled || !authBindings.has(key) || authBindings.get(key) !== installed.artifactDigest) return false
      requireAdmission(installed.manifest, action, identityPolicy)
      return true
    },
      host: { network: { request: (...args) => transport.request(...args) }, ...(options.authHost ?? {}) },
    })
    if (packageServices) {
      const epochs = packageServices.credentialEpochs()
      await authority.reconcilePackagePurges(epochs)
      await providerState.reconcilePackagePurges(epochs)
    }
    options.bindAuthAuthority?.(authority)
    // Package initialization may restore private encrypted state and derive its
    // request profiles. Bind the existing authority before doing either.
    await options.initialize?.({ isPackageEnabled: packageId => runtime.describe(packageId).enabled })
    const bindings = new Map(), registrations = new Map(), authRegistrations = new Set()
    for (const registration of options.trustedProviders ?? []) {
      const { packageId, providerId, artifactDigest, adapter, credentialBindings, callbackUris, requirements, requestProfiles, services } = registration
      const installed = runtime.describe(packageId), provider = providers.get(JSON.stringify([packageId, providerId]))
      if (!provider || !artifactDigest || installed.artifactDigest !== artifactDigest) throw platformError('CANDIDATE_ADAPTER_IDENTITY_MISMATCH')
      // Account-free tools have discovery metadata but no sign-in flow.
      // Preserve their bound services without manufacturing an auth adapter.
      if (!(installed.manifest.kind === 'tool' && adapter == null && provider.descriptor.authMethods.length === 0)) {
        requireAdmission(installed.manifest, 'authenticate', identityPolicy)
        authority.registerProvider({ packageId, providerId, methods: provider.descriptor.authMethods, adapter, callbackUris, requirements })
        authRegistrations.add(JSON.stringify([packageId, providerId]))
      }
      bindings.set(JSON.stringify([packageId, providerId]), structuredClone(credentialBindings ?? []))
      registrations.set(JSON.stringify([packageId, providerId]), { ...registration, requestProfiles: requestProfiles ? structuredClone(requestProfiles) : undefined, signerIds: Object.fromEntries(scopedSignerIds.get(JSON.stringify([packageId, providerId])) ?? []), services })
    }
    let closed = false
    const failures = []
    const recordFailure = code => {
      if (!/^[A-Z][A-Z0-9_]{1,100}$/.test(code)) return
      failures.push({ code, occurredAt: Date.now() })
      if (failures.length > 64) failures.shift()
    }
    const check = (packageId, providerId, action = 'use', registering = false) => {
      if (closed) throw platformError('CANDIDATE_CLOSED')
      packageServices?.assertUsable()
      assertContract('AccountRef', { packageId, providerId, accountId: 'scope' })
      assertIdentityAllowed({ packageId, providerId }, action, identityPolicy)
      const installed = runtime.describe(packageId)
      const matches = ['providers', 'channels'].flatMap(kind => (installed.manifest.contributes[kind] ?? []).filter(row => row.id === providerId).map(descriptor => ({ kind, descriptor })))
      if (matches.length !== 1 || !installed.enabled && !registering) throw platformError('CANDIDATE_PROVIDER_UNAVAILABLE')
      requireAdmission(installed.manifest, action, identityPolicy)
      return { ...matches[0], installed }
    }
    const account = (ref, packageId, providerId) => {
      assertContract('AccountRef', ref)
      if (ref.packageId !== packageId || ref.providerId !== providerId) throw platformError('CANDIDATE_ACCOUNT_SCOPE_DENIED')
      return ref
    }
    const session = async (params, packageId, providerId) => {
      const value = await authority.auth.get(params.transactionId)
      if (value.packageId !== packageId || value.providerId !== providerId) throw platformError('CANDIDATE_SESSION_SCOPE_DENIED')
      return params
    }
    const checkAccount = ref => {
      check(ref.packageId, ref.providerId)
      const summary = authority.accounts.get(ref)
      if (!summary.enabled || !summary.credential || summary.state !== 'ready') throw platformError('CANDIDATE_ACCOUNT_UNAVAILABLE')
      return summary
    }
    const transportOptions = (ref, summary) => ({ packageId: ref.packageId, permissions: { ...runtime.describe(ref.packageId).manifest.permissions, network: [...new Set([...runtime.describe(ref.packageId).manifest.permissions.network, ...grantedOrigins(ref.packageId)])] }, accountRef: ref,
      expectedRevision: summary.revision, credentialBindings: bindings.get(JSON.stringify([ref.packageId, ref.providerId])),
    })
    const privatePlan = (ref, plan) => {
      const registration = registrations.get(JSON.stringify([ref.packageId, ref.providerId]))
      // Only the reviewed in-process host can extend these profiles, for
      // example after resolving an exact signed asset URL. Worker requests
      // continue to use the immutable registration snapshot below.
      const profiles = registration?.services?.requestProfiles ?? registration?.requestProfiles
      return profileRequest({ ...registration, requestProfiles: profiles }, plan)
    }
    const serviceContext = (ref, summary, signal) => {
      const registration = registrations.get(JSON.stringify([ref.packageId, ref.providerId]))
      const services = registration?.services
      if (!services || typeof services !== 'object') return null
      const installed = runtime.describe(ref.packageId)
      const state = providerState.bind(ref, { signal })
      const base = transportOptions(ref, summary)
      const privateRequest = (method, plan, options = {}) => {
        const trusted = privatePlan(ref, plan)
        if (plan.credentialRef && canonical(plan.credentialRef) !== canonical(summary.credential)) throw platformError('CANDIDATE_REQUEST_BINDING_MISMATCH')
        return transport[method]({ ...trusted.prepared, ...(trusted.credentialBindings.length || trusted.requirements?.signer ? { credentialRef: structuredClone(summary.credential) } : {}) }, {
          ...options, ...base, credentialBindings: trusted.credentialBindings, requirements: trusted.requirements, trustedHttpVersion: trusted.profile.httpVersion ?? '1.1', trustedPrivateQuery: trusted.profile.privateQuery === true, trustedRedirectMode: undefined, signal: options.signal ?? signal,
        })
      }
      return { packageId: ref.packageId, providerId: ref.providerId, accountRef: structuredClone(ref), credentialRef: structuredClone(summary.credential), expectedRevision: summary.revision,
        artifactDigest: installed.artifactDigest, signal, state,
        transport: { requestJson: (plan, options) => privateRequest('requestJson', plan, options), requestStream: (plan, options) => privateRequest('request', plan, options), execute: (plan, options) => privateRequest('execute', plan, options) } }
    }
    const trustedRequest = (prepared, ref, envelope) => {
      const registration = registrations.get(JSON.stringify([ref.packageId, ref.providerId]))
      const lineage = envelope?.input?.context
      return profileRequest(registration, prepared, { dynamicValues: {
        sessionId: envelope?.sessionId ?? lineage?.sessionId,
        turnId: envelope?.turnId ?? lineage?.turnId,
      } })
    }
    for (const registration of packageBindings.values()) {
      const { packageId, artifactDigest, services = {} } = registration
      const kinds = [
        ...(typeof services.hooks?.handle === 'function' ? ['hooks', 'enhancements'] : []),
        ...(typeof services.pages?.rpc === 'function' ? ['pages', 'panels'] : []),
        ...(typeof services.tools?.call === 'function' ? ['tools'] : []),
      ]
      if (!kinds.length) continue
      runtime.bindHostContributions({ packageId, artifactDigest, kinds, invoke: async ({ kind, id, method, input, accountRef, signal, hostContext }) => {
        packageServices?.assertUsable()
        const context = { ...(hostContext ?? {}), signal }
        if (['hooks', 'enhancements'].includes(kind) && method === 'handle' && typeof services.hooks?.handle === 'function') return services.hooks.handle(input, context, { id })
        if (['pages', 'panels'].includes(kind) && typeof services.pages?.rpc === 'function') return services.pages.rpc({ pageId: id, method, input }, context)
        if (kind === 'tools' && method === 'call' && typeof services.tools?.call === 'function') {
          const summary = accountRef ? await prepareAccount(accountRef, signal, 'tools.call') : null
          return services.tools.call({ toolId: id, input: input.input }, { ...context, ...(summary ? serviceContext(accountRef, summary, signal) : {}) })
        }
        throw platformError('CANDIDATE_CONTRIBUTION_NOT_READY')
      } })
    }
    async function prepareAccount(ref, signal, operation = 'request.execute') {
      check(ref.packageId, ref.providerId)
      const summary = authority.accounts.get(ref)
      if (!summary.enabled || !summary.credential || !['ready', 'expired'].includes(summary.state)) throw platformError('CANDIDATE_ACCOUNT_UNAVAILABLE')
      const host = registrations.get(JSON.stringify([ref.packageId, ref.providerId]))?.services
      const beforeRequest = host?.beforeRequest ?? host?.services?.beforeRequest
      if (typeof beforeRequest === 'function') {
        try { await beforeRequest({ accountRef: structuredClone(ref) }, { ...serviceContext(ref, summary, signal), operation }) }
        catch (error) {
          // A concurrent refresh can commit while this caller checks the old
          // revision. Each wait keeps its own cancellation ownership.
          if (error?.code !== 'AUTH_REVISION_CONFLICT' || authority.accounts.get(ref).revision === summary.revision) throw error
        }
      }
      if (signal?.aborted) throw platformError('CANCELLED')
      return checkAccount(ref)
    }
    async function executeRequest(request, { signal } = {}) {
      assertContract('RequestEnvelope', request)
      const { kind, descriptor, installed } = check(request.accountRef.packageId, request.accountRef.providerId)
      if (!descriptor.operationKinds.includes(request.kind)) throw platformError('CANDIDATE_OPERATION_NOT_READY')
      if (!['chat', 'responses', 'messages'].includes(request.kind)) return operationServices.dispatch({ method: 'operations.execute', packageId: request.accountRef.packageId, providerId: request.accountRef.providerId, params: { request } }, { signal })
      const summary = await prepareAccount(request.accountRef, signal)
      const hostExecute = registrations.get(JSON.stringify([request.accountRef.packageId, request.accountRef.providerId]))?.services?.services?.execute
      if (typeof hostExecute === 'function') {
        const source = await hostExecute(structuredClone(request), serviceContext(request.accountRef, summary, signal))
        if (!source || typeof source[Symbol.asyncIterator] !== 'function') throw platformError('CANDIDATE_EXECUTE_STREAM_INVALID')
        return (async function* () {
          let sequence = 0
          try {
            for await (const event of source) {
              if (signal?.aborted) throw platformError('CANCELLED')
              checkAccount(request.accountRef)
              assertContract('ExecuteEvent', event)
              if (event.requestId !== request.requestId || event.sequence !== sequence++) throw platformError('CANDIDATE_EXECUTE_BINDING_MISMATCH')
              if (event.type === 'usage' && canonical(event.usage.accountRef) !== canonical(request.accountRef)) throw platformError('CANDIDATE_ACCOUNT_SCOPE_DENIED')
              if (event.type === 'error') {
                const code = /^[A-Z][A-Z0-9_]{1,100}$/.test(event.error.code) ? event.error.code : 'CANDIDATE_EXECUTE_FAILED'
                const status = event.error.details?.status
                yield { ...event, error: { code, message: code, stage: 'request', retryable: event.error.retryable === true, requestId: request.requestId, ...(Number.isInteger(status) && status >= 400 && status <= 599 ? { details: { status } } : {}) } }
              } else yield event
            }
          } finally { await source.return?.() }
        })()
      }
      const services = registrations.get(JSON.stringify([request.accountRef.packageId, request.accountRef.providerId]))?.services
      const prepareStream = async (envelope, currentSummary, activeSignal = signal) => {
        const input = { ...envelope, extensions: { ...(envelope.extensions ?? {}), ofmCredentialRef: currentSummary.credential } }
        const prepared = await runtime.invoke({ packageId: envelope.accountRef.packageId, kind, id: envelope.accountRef.providerId, method: 'request.prepare', input, accountRef: envelope.accountRef, signal: activeSignal })
        assertContract('PreparedRequest', prepared)
        if (prepared.requestId !== envelope.requestId || canonical(prepared.credentialRef) !== canonical(currentSummary.credential)) throw platformError('CANDIDATE_REQUEST_BINDING_MISMATCH')
        const trusted = trustedRequest(prepared, envelope.accountRef, envelope)
        const recovery = typeof services?.onRequestFailure === 'function' && trusted.profile.recoveryStatuses?.length ? services.onRequestFailure : null
        let failure
        const classify = trusted.profile.responsePolicy === trustedJsonFailurePolicy && typeof services?.onHttpFailure === 'function'
        const trustedHttpFailure = classify || recovery ? { endpointId: trusted.endpointId, allowText: !!recovery, classify: value => {
          if (recovery && trusted.profile.recoveryStatuses.includes(value.status)) failure = { status: value.status, headers: structuredClone(value.headers), diagnostic: structuredClone(value.diagnostic) }
          return classify ? services.onHttpFailure(value) : { code: 'HTTP_STATUS' }
        } } : undefined
        const transform = services?.responseTransforms?.[trusted.profile.responseTransformId]
        if (trusted.profile.responseTransformId && typeof transform !== 'function') throw platformError('CANDIDATE_RESPONSE_TRANSFORM_NOT_READY')
        const stream = transport.execute(trusted.prepared, { ...transportOptions(envelope.accountRef, currentSummary), credentialBindings: trusted.credentialBindings, requirements: trusted.requirements,
          ...(trustedHttpFailure ? { trustedHttpFailure } : {}), ...(transform ? { trustedResponseTransform: { transform, requestId: envelope.requestId, responseProtocol: trusted.prepared.responseProtocol, model: envelope.modelId } } : {}),
          ...(recovery ? { retry: { maxAttempts: 1 } } : {}), signal: activeSignal, timeoutMs: envelope.timeoutMs })
        return { stream, recovery, failure: () => failure }
      }
      const first = await prepareStream(request, summary)
      if (!first.recovery) return first.stream
      let activeRun = first
      const recoveryController = new AbortController(), cancel = () => { recoveryController.abort(); activeRun.stream.cancel?.() }
      signal?.addEventListener('abort', cancel, { once: true }); if (signal?.aborted) cancel()
      const cleanup = () => signal?.removeEventListener('abort', cancel)
      const iterator = (async function* () {
        let run = first, envelope = request, currentSummary = summary
        try {
        for (let attempt = 0; ; attempt++) {
          let visible = false, decision
          try {
            for await (const event of run.stream) {
              if (event.type === 'error' && !visible && attempt === 0 && run.failure()) {
                // Close the failed credential lease before a package renews it.
                await run.stream.return()
                decision = await bounded(activeSignal => run.recovery({ ...run.failure(), request: structuredClone(envelope) }, serviceContext(envelope.accountRef, currentSummary, activeSignal)), { signal: recoveryController.signal, timeoutMs: Math.min(envelope.timeoutMs ?? 30000, 120000) })
                if (decision?.retry === true) {
                  if (Object.keys(decision).some(key => !['retry', 'input'].includes(key))) throw platformError('CANDIDATE_RECOVERY_INVALID')
                  assertContract('JsonValue', decision.input ?? envelope.input)
                  break
                }
              }
              visible = true; yield event
            }
          } finally { await run.stream.return() }
          if (decision?.retry !== true) return
          if (recoveryController.signal.aborted) throw platformError('CANCELLED')
          currentSummary = checkAccount(request.accountRef)
          envelope = { ...envelope, input: structuredClone(decision.input ?? envelope.input) }
          run = await prepareStream(envelope, currentSummary, recoveryController.signal); activeRun = run
        }
        } finally { cleanup() }
      })()
      return { [Symbol.asyncIterator]() { return this }, next: (...args) => iterator.next(...args), return: (...args) => { cancel(); cleanup(); return iterator.return(...args) }, throw: error => { cancel(); cleanup(); return iterator.throw(error) }, cancel }
    }
    agentServices = createCandidateAgentServices({ runtime, permissionGrants: options.permissionGrants,
      checkPackage: packageId => {
        if (closed) throw platformError('CANDIDATE_CLOSED')
        packageServices?.assertUsable()
        const installed = runtime.describe(packageId)
        if (!installed.enabled) throw platformError('CANDIDATE_PROVIDER_UNAVAILABLE')
        requireAdmission(installed.manifest, 'use', identityPolicy)
        return installed
      }, checkAccount, execute: executeRequest,
    })
    operationServices = await openCandidateOperations({ directory: path.join(directory, 'native-operations'), runtime, transport, tools: agentServices.tools,
      registrations: options.trustedOperations, permissionGrants: options.permissionGrants, trustedMcp: options.trustedMcp,
      checkProvider: check, checkAccount, transportOptions, prepareAccount, serviceContext, prepareRequest: privatePlan,
    })
    const status = () => ({ id: options.id, purpose: options.purpose, hostVersion, acceptance: options.purpose === 'product' ? 'PRODUCT_PATH' : 'FIXTURES_ONLY',
      packages: runtime.listInstalled().map(item => ({ id: item.manifest.id, version: item.manifest.version, state: item.state, artifactDigest: item.artifactDigest, runtimeContentSha256: item.runtimeContentSha256 })),
      runtime: runtime.stats(), auth: authority.health(), transport: transport.capabilities(), agent: agentServices.status(), operations: operationServices.status(), failures: structuredClone(failures), lifecycle: lifecycle.status(), packagesManager: packageServices?.status() ?? { enabled: false },
      pending: options.purpose === 'product'
        ? [...(!packageServices ? ['signed-installation-store'] : []), 'live-auth-adapter-rebinding', 'isolated-page-bridge', 'agent-persistence', 'helpers', 'MCP-source-baseline', 'all-platform-installers', 'real-upstream-acceptance']
        : [...(!packageServices ? ['signed-installation-store'] : []), 'real-profile', 'live-auth-adapter-rebinding', 'isolated-page-bridge', 'agent-persistence', 'helpers', 'MCP-source-baseline', 'all-platform-installers', 'real-upstream-acceptance'],
    })
    async function business({ method, packageId, providerId, params = {} }, { signal } = {}) {
      if (closed) throw platformError('CANDIDATE_CLOSED')
      assertContract('JsonValue', params)
      if (!params || typeof params !== 'object' || Array.isArray(params)) throw platformError('CANDIDATE_INVALID_PARAMS')
      if (method === 'channels.list') {
        const channels = []
        for (const item of runtime.listInstalled()) for (const descriptor of [...(item.manifest.contributes.providers ?? []), ...(item.manifest.contributes.channels ?? [])]) {
          const scope = { packageId: item.manifest.id, providerId: descriptor.id }
          const accounts = authority.accounts.list(scope)
          const snapshot = { ...scope, packageVersion: item.manifest.version, state: !item.enabled ? 'disabled' : accounts.some(row => row.enabled && row.state === 'ready') ? 'ready' : 'pending', accounts, models: [], usage: [], actions: structuredClone(descriptor.actions ?? []), dependencies: structuredClone(item.manifest.runtimeDependencies ?? []), source: structuredClone(descriptor.evidence ?? { version: item.manifest.version, source: 'OFM installed artifact', verifiedAt: null, evidenceRef: null }) }
          assertContract('ChannelSnapshot', snapshot)
          // A package can contribute a provider with no sign-in flow (for example
          // an account-free tool). Only providers actually registered with the
          // auth authority can describe methods; asking for the others would
          // fail the whole channel list with AUTH_PROVIDER_UNKNOWN.
          // `kind` and `name` are directory decorations the console needs, not
          // part of the strict ChannelSnapshot contract: keep them outside the
          // asserted snapshot so additionalProperties stays enforced.
          channels.push({ ...snapshot, ...(typeof item.manifest.kind === 'string' ? { kind: item.manifest.kind } : {}), name: descriptor.name, authMethods: authRegistrations.has(JSON.stringify([scope.packageId, scope.providerId])) ? authority.auth.methods(scope) : [] })
        }
        return { channels }
      }
      if (/^(tools\.|pages\.|agents\.)/.test(method ?? '')) return agentServices.dispatch({ method, packageId, providerId, params }, { signal })
      if (/^(operations\.|resources\.)/.test(method ?? '')) return operationServices.dispatch({ method, packageId, providerId, params }, { signal })
      assertContract('AccountRef', { packageId, providerId, accountId: 'scope' })
      const scope = { packageId, providerId }
      // These methods retain old metadata and cleanup access after exclusion or
      // uninstall. They cannot acquire or re-enable a private credential.
      if (method === 'accounts.list') return authority.accounts.list(scope)
      if (['accounts.logout', 'accounts.remove'].includes(method)) return authority.accounts[method.split('.')[1]](account(params.accountRef, packageId, providerId), { expectedRevision: params.expectedRevision })
      if (method === 'accounts.update' && params.patch?.enabled !== true) return authority.accounts.update(account(params.accountRef, packageId, providerId), params.patch)
      if (method === 'auth.cancel') return authority.auth.cancel(await session(params, packageId, providerId))
      const { kind, descriptor, installed } = check(packageId, providerId, method === 'auth.begin' ? 'authenticate' : 'use')
      if (method === 'auth.methods') return authority.auth.methods(scope)
      if (method === 'imports.select') {
        if (!['desktop', 'cli'].includes(params.kind) || !params.value || typeof params.value !== 'object' || Array.isArray(params.value) || Object.keys(params).some(key => !['kind', 'value'].includes(key)) || typeof options.selectImport !== 'function') throw platformError('CANDIDATE_IMPORT_SELECTION_INVALID')
        check(packageId, providerId, 'authenticate')
        return options.selectImport({ packageId, kind: params.kind, value: params.value })
      }
      if (method === 'auth.begin') {
        if (params.accountRef) account(params.accountRef, packageId, providerId)
        return authority.auth.begin({ ...params, ...scope }, { signal })
      }
      if (method === 'auth.step') return authority.auth.step(await session(params, packageId, providerId), { signal })
      if (method === 'auth.get') return authority.auth.get((await session(params, packageId, providerId)).transactionId)
      if (method === 'auth.presentation') {
        if (Object.keys(params).some(key => !['transactionId', 'nonce', 'callbackUri'].includes(key))) throw platformError('CANDIDATE_INVALID_PARAMS')
        await session(params, packageId, providerId)
        return authority.withPresentation(params, value => {
          if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
          const result = {}, url = value.url ?? value.verificationUrl ?? value.authorizationUrl
          if (typeof url === 'string' && url.length <= 8192) {
            let parsed
            try { parsed = new URL(url) } catch { throw platformError('CANDIDATE_PRESENTATION_URL_DENIED') }
            if (parsed.protocol !== 'https:' || parsed.username || parsed.password || !installed.manifest.permissions.network.includes(parsed.origin)) throw platformError('CANDIDATE_PRESENTATION_URL_DENIED')
            result.url = parsed.href
          }
          for (const key of ['userCode', 'message']) if (typeof value[key] === 'string' && value[key].length <= 4096 && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value[key])) result[key] = value[key]
          if (value.inputSchema && typeof value.inputSchema === 'object' && !Array.isArray(value.inputSchema) && JSON.stringify(value.inputSchema).length <= 16384) result.inputSchema = structuredClone(value.inputSchema)
          if (Array.isArray(value.inputFormats) && value.inputFormats.length <= 16 && value.inputFormats.every(row => typeof row === 'string' && /^[a-z0-9-]{1,64}$/.test(row))) result.inputFormats = [...value.inputFormats]
          const interval = value.pollIntervalMs ?? value.pollAfterMs
          if (Number.isSafeInteger(interval) && interval >= 0 && interval <= 600000) result.pollIntervalMs = interval
          if (Number.isSafeInteger(value.expiresAt) && value.expiresAt > 0) result.expiresAt = value.expiresAt
          return result
        })
      }
      if (method === 'accounts.update') return authority.accounts.update(account(params.accountRef, packageId, providerId), params.patch)
      if (method === 'accounts.refresh') return authority.refresh(account(params.accountRef, packageId, providerId), { expectedRevision: params.expectedRevision, signal })
      if (method === 'request.execute') {
        const request = params.request
        assertContract('RequestEnvelope', request); account(request.accountRef, packageId, providerId)
        return executeRequest(request, { signal })
      }
      if (method === 'actions.invoke') {
        assertContract('ActionInvocation', params)
        const ref = account(params.accountRef, packageId, providerId), summary = await prepareAccount(ref, signal, method)
        const registration = registrations.get(JSON.stringify([packageId, providerId]))
        const invoke = registration?.services?.services?.actions?.invoke
        if (typeof invoke !== 'function') throw platformError('CANDIDATE_ACTIONS_NOT_READY')
        const context = serviceContext(ref, summary, signal)
        const result = await invoke(params, context)
        assertContract('ActionInvocation', result)
        if (accountKey(result.accountRef) !== accountKey(ref) || result.requestId !== params.requestId || result.actionId !== params.actionId || result.idempotencyKey !== params.idempotencyKey) throw platformError('CANDIDATE_ACCOUNT_SCOPE_DENIED')
        return result
      }
      if (method === 'models.list' || method === 'models.refresh' || method === 'usage.read') {
        const ref = account(params.accountRef, packageId, providerId)
        const summary = await prepareAccount(ref, signal, method), context = serviceContext(ref, summary, signal)
        const services = registrations.get(JSON.stringify([packageId, providerId]))?.services
        const serviceMethod = services?.services?.read?.methods?.[method]
        const result = context && typeof serviceMethod === 'function'
          ? await serviceMethod(params, context)
          : await runtime.invoke({ packageId, kind, id: providerId, method, input: params, accountRef: ref, signal })
        return validateReadResult(method, result, providerId, ref)
      }
      throw platformError('CANDIDATE_METHOD_NOT_READY')
    }
    const changeListeners = new Set()
    const closeListeners = new Set()
    async function dispatch(input, context = {}) {
      if (closed) throw platformError('CANDIDATE_CLOSED')
      const value = { ...input, params: input.params ?? {} }
      assertContract('JsonValue', value.params)
      if (/^(packages\.|sources\.)/.test(value.method ?? '')) {
        if (!packageServices) throw platformError('CANDIDATE_INSTALL_NOT_READY')
        return packageServices.dispatch(value, context)
      }
      const result = await lifecycle.read(() => business(value, context), {
        streamOf: result => result?.[RESOURCE_RESPONSE] ? result.response.body : null,
        wrapValue: (result, stream) => result?.[RESOURCE_RESPONSE] ? { ...result, response: { ...result.response, body: stream } } : stream,
      })
      if (/^(auth\.(begin|step)|accounts\.(update|refresh|logout|remove))$/.test(value.method ?? '')) await Promise.allSettled([...changeListeners].map(listener => Promise.resolve().then(listener)))
      return result
    }
    const applyHooks = (event, context = {}) => lifecycle.read(async () => {
      if (!hookPackageIds.length) return { event, cancelled: false, outcomes: [] }
      return agentServices.hooks.dispatch(event, { scope: { packageIds: hookPackageIds, permissions: ['hooks'] }, signal: context.signal, hostContext: { ...context, hostDerived: true } })
    })
    // Live provider scopes. The product host installs through the store, so the
    // provider set changes while the process is up; a caller that captured it at
    // boot would keep asking about packages that are no longer mounted.
    const providerScopes = () => runtime.listInstalled()
      .filter(item => item.enabled)
      .flatMap(item => (item.manifest.contributes.providers ?? []).map(descriptor => ({ packageId: item.manifest.id, providerId: descriptor.id })))
    return { status, dispatch, applyHooks, providerScopes, onChanged(listener) { changeListeners.add(listener); return () => changeListeners.delete(listener) }, onClose(listener) { closeListeners.add(listener); return () => closeListeners.delete(listener) }, recordFailure, serveMcp: (...args) => lifecycle.read(() => { packageServices?.assertUsable(); return operationServices.serveMcp(...args) }), async close() {
      if (closed) return; closed = true; lifecycle.close()
      await Promise.allSettled([...closeListeners].map(listener => Promise.resolve().then(listener))); closeListeners.clear()
      await agentServices.close(); await operationServices.close(); await transport.shutdown(); await authority.close(); await packageServices?.close(); await providerState.close()
    } }
    } catch (error) { lifecycle.close(); await operationServices?.close(); await agentServices?.close(); await transport?.shutdown(); await authority?.close(); await packageServices?.close(); await providerState?.close(); throw error }
}
