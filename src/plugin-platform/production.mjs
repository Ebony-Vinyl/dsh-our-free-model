// Production native candidate assembly. This is the narrow host-owned seam
// between the extension repository's package code and the OFM runtime. It
// deliberately builds immutable artifacts first, then binds each package's
// trusted host service to that artifact digest.
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { CANDIDATE_CAPABILITIES } from './candidate.mjs'
import { createProductionAuthPorts } from './production-auth.mjs'
import { openExternal } from '../open-external.js'
import { prepareBuiltinCatalog } from './builtin-catalog-async.mjs'
import { registerBuiltinUpgrade, builtinUpgrade, builtinUpgradeCandidates } from './builtin-catalog.mjs'
import { verifyArtifact } from './artifacts/index.mjs'
import { setImmediate as yieldThread } from 'node:timers/promises'
import { createProductionProcessPorts, validateProcessAccount } from './production-process.mjs'
import { productionFactoryOptions, powerContextHost } from './production-ports.mjs'

const PACKAGE_FACTORIES = Object.freeze({
  v0: 'createV0HostServices',
  atomcode: 'createAtomCodeHostServices',
  gumloop: 'createGumloopHostServices',
  raccoon: 'createRaccoonHostServices',
  autoclaw: 'createAutoClawHostServices',
  zcode: 'createZcodeHostServices',
  agnes: 'createAgnesHostServices',
  copilot: 'createCopilotHostServices',
  joycode: 'createJoyCodeHostServices',
  'zen-free': 'createZenFreeHostServices',
  trae: 'createTraeHostServices',
  'gemini-web': 'createGeminiWebHostServices',
  'kimi-work': 'createKimiWorkHostServices',
  'middleware-nowledge-mem': 'createNowledgeMemHostServices',
  qoder: 'createQoderHostServices',
  'tools-search1api': 'createSearch1APIHostServices',
  kiro: 'createKiroHostServices',
  'agy-cli': 'createAgyCliHostServices',
  'middleware-aelios': 'createAeliosHostServices',
  'middleware-respire-memory': 'createRespireMemoryHostServices',
  grok: 'createGrokHostServices',
  zed: 'createZedHostServices',
  cursor: 'createCursorHostServices',
  factory: 'createFactoryHostServices',
  commandcode: 'createCommandCodeHostServices',
  'page-usage': 'createUsageHostServices',
  'page-usage-tree': 'createUsageTreeHostServices',
  'middleware-param-override': 'createParamOverrideHostServices',
  'middleware-model-map': 'createModelMapHostServices',
  minimax: 'createMiniMaxHostServices',
  warp: 'createWarpHostServices',
  'agent-agy': 'createAgyHostServices',
  'agent-aider': 'createAiderHostServices',
  'agent-bub': 'createBubHostServices',
  'agent-chatcut': 'createChatcutHostServices',
  'agent-citebox': 'createCiteboxHostServices',
  'agent-cowork': 'createCoworkHostServices',
  'agent-deepzora': 'createDeepzoraHostServices',
  'agent-eta': 'createEtaHostServices',
  'agent-junie': 'createJunieHostServices',
  'agent-kaku': 'createKakuHostServices',
  'agent-kilo': 'createKiloHostServices',
  'agent-kimi-desktop': 'createKimiDesktopHostServices',
  'agent-lorca': 'createLorcaHostServices',
  'agent-meowcode': 'createMeowcodeHostServices',
  'agent-minimax-design': 'createMinimaxDesignHostServices',
  'agent-nanobot': 'createNanobotHostServices',
  'agent-nowledge-mem': 'createNowledgeMemHostServices',
  'agent-opencodereview': 'createOpenCodeReviewHostServices',
  'agent-pi-desktop': 'createPiDesktopHostServices',
  'agent-pig': 'createPigHostServices',
  'agent-pine': 'createPineHostServices',
  'agent-plugin-pink': 'createPinkHostServices',
  'agent-reasonix-desktop': 'createReasonixDesktopHostServices',
  'agent-rhino9-ai': 'createRhino9AiHostServices',
  'agent-tianshu-harness': 'createTianshuHarnessHostServices',
  'agent-type4me': 'createType4MeHostServices',
  'agent-uebox': 'createUeboxHostServices',
  'agent-vetta': 'createVettaHostServices',
  'agent-wave': 'createWaveHostServices',
  'agent-wisp-science': 'createWispScienceHostServices',
  'agent-wispterm': 'createWisptermHostServices',
  'agent-zycode': 'createZycodeHostServices',
  'agnes-code': 'createAgnesCodeHostServices',
  astudio: 'createAStudioHostServices',
  'aws-bedrock-sso': 'createAwsBedrockSsoHostServices',
  'aws-quick': 'createAwsQuickHostServices',
  bailucode: 'createBailucodeHostServices',
  catpaw: 'createCatPawHostServices',
  cline: 'createClineHostServices',
  'cloudflare-workers-ai': 'createCloudflareWorkersAiHostServices',
  deepaicode: 'createDeepAICodeHostServices',
  devin: 'createDevinHostServices',
  'doubao-work': 'createDoubaoWorkHostServices',
  'gcp-ai': 'createGcpAiHostServices',
  inkstone: 'createInkstoneHostServices',
  junie: 'createJunieHostServices',
  lobsterai: 'createLobsterAIHostServices',
  loomy: 'createLoomyHostServices',
  'magnific-api': 'createMagnificHostServices',
  mclaw: 'createMclawHostServices',
  'middleware-agentcompass': 'createMiddlewareAgentcompassHostServices',
  'middleware-antigravity-cloak': 'createAntigravityCloakHostServices',
  'middleware-codex-history': 'createCodexHistoryHostServices',
  'middleware-company-guard': 'createMiddlewareCompanyGuardHostServices',
  'middleware-deja': 'createDejaHostServices',
  'middleware-empty-reply': 'createEmptyReplyHostServices',
  'middleware-fovea': 'createMiddlewareFoveaHostServices',
  'middleware-history-trim': 'createHistoryTrimHostServices',
  'middleware-hooks-mail-watch': 'createMiddlewareHooksMailWatchHostServices',
  'middleware-notify': 'createMiddlewareNotifyHostServices',
  'middleware-output-strategy': 'createMiddlewareOutputStrategyHostServices',
  'middleware-plugin': 'createOpenVikingHostServices',
  'middleware-privacy-gate': 'createPrivacyGateHostServices',
  'middleware-required-array': 'createRequiredArrayHostServices',
  'middleware-reserve': 'createMiddlewareReserveHostServices',
  'middleware-review-rules': 'createReviewRulesHostServices',
  'middleware-system-prompt': 'createSystemPromptHostServices',
  'middleware-think-tags': 'createMiddlewareThinkTagsHostServices',
  'middleware-word-guard': 'createMiddlewareWordGuardHostServices',
  mimo: 'createMimoHostServices',
  'minimax-design': 'createMiniMaxDesignHostServices',
  muse: 'createMuseHostServices',
  nous: 'createNousHostServices',
  'openai-decisions': 'createOpenaiDecisionsHostServices',
  opendesign: 'createOpenDesignHostServices',
  orcaterm: 'createOrcaTermHostServices',
  'page-agent-console': 'createAgentConsoleHostServices',
  'page-agent-office': 'createHostServices',
  'page-amp-usage': 'createHostServices',
  'page-chat': 'createHostServices',
  'page-context': 'createContextHostServices',
  'page-dafeiyu': 'createDafeiyuHostServices',
  'page-day-card': 'createHostServices',
  'page-feishu-sidebar': 'createHostServices',
  'page-fingerprint': 'createHostServices',
  'page-free-tokens': 'createFreeTokensHostServices',
  'page-harnessweight': 'createHarnessWeightHostServices',
  'page-model-quota': 'createModelQuotaHostServices',
  'page-usage-board': 'createUsageBoardHostServices',
  'page-window-warmup': 'createWindowWarmupHostServices',
  'plugin-codar': 'createCodarHostServices',
  'providers-hub': 'createProvidersHubHostServices',
  river: 'createRiverHostServices',
  'sap-aicore': 'createSapAICoreHostServices',
  sensenova: 'createSenseNovaHostServices',
  tabbit: 'createTabbitHostServices',
  teleagent: 'createTeleagentHostServices',
  'tools-calc': 'createCalcHostServices',
  'tools-comfyui-link': 'createComfyUILinkHostServices',
  'tools-goanyapi': 'createGoAnyAPIHostServices',
  'tools-layerfs': 'createLayerFSHostServices',
  'tools-search-mix': 'createSearchMixHostServices',
  'tools-specstream': 'createSpecStreamHostServices',
  'tools-websearch': 'createWebsearchHostServices',
  'xfyun-maas': 'createXfyunMaasHostServices',
})
export const PRODUCTION_PACKAGE_FACTORIES = PACKAGE_FACTORIES
export const PRODUCTION_HOSTLESS_PACKAGES = Object.freeze(['middleware-powercontext'])
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const digest = value => crypto.createHash('sha256').update(value).digest('hex')
const clone = value => structuredClone(value)

export function defaultExtensionsRoot() {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'ofm-extensions')
}

function statePort(file) {
  let values = new Map()
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (!record(raw) || raw.version !== 1 || !record(raw.values)) throw new Error('invalid production state document')
    for (const [key, row] of Object.entries(raw.values)) {
      if (!record(row) || !Number.isSafeInteger(row.revision) || row.revision < 1 || !Object.hasOwn(row, 'value')) throw new Error('invalid production state row')
      values.set(key, row)
    }
  } catch (cause) {
    if (cause.code !== 'ENOENT') throw Object.assign(new Error('HOST_STATE_CORRUPT', { cause }), { code: 'HOST_STATE_CORRUPT' })
  }
  const persist = draft => {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const next = { version: 1, values: Object.fromEntries(draft) }
    const temp = `${file}.tmp`
    try {
      fs.writeFileSync(temp, JSON.stringify(next), { mode: 0o600 }); fs.renameSync(temp, file)
    } finally {
      try { fs.unlinkSync(temp) } catch {}
    }
  }
  const leases = new Map()
  return {
    async read(key) { const row = values.get(String(key)); return clone({ revision: row?.revision ?? 0, value: row?.value ?? null }) },
    async compareAndSwap(key, revision, value) {
      const id = String(key), row = values.get(id), current = row?.revision ?? 0
      if (current !== revision) { const error = new Error('HOST_STATE_REVISION_CONFLICT'); error.code = 'HOST_STATE_REVISION_CONFLICT'; throw error }
      const next = { revision: current + 1, value: clone(value) }, draft = new Map(values)
      draft.set(id, next); persist(draft); values = draft; return clone(next)
    },
    async withActionLease(key, operation) {
      const id = String(key); while (leases.has(id)) await leases.get(id)
      let release; const wait = new Promise(resolve => { release = resolve }); leases.set(id, wait)
      try { return await operation() } finally { leases.delete(id); release() }
    },
  }
}

function randomBytes(size) { return crypto.randomBytes(size) }
function hash(value, { algorithm = 'sha256' } = {}) {
  if (!['sha256', 'md5'].includes(algorithm)) throw new TypeError('unsupported native digest algorithm')
  return crypto.createHash(algorithm).update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex')
}

/** Idempotent per-package host initialization for the lifetime of this process. */
export function createProductionInitializer(entries) {
  const completed = new WeakSet(), pending = new WeakMap()
  return async function initialize({ isPackageEnabled = () => true, packageIds, artifactDigest } = {}) {
    const wanted = packageIds === undefined ? undefined : new Set(packageIds)
    const matchedPackageIds = []
    for (const entry of [...entries]) {
      if (wanted && !wanted.has(entry.packageId)) continue
      if (artifactDigest !== undefined && entry.artifactDigest !== artifactDigest) continue
      matchedPackageIds.push(entry.packageId)
      if (completed.has(entry) || !isPackageEnabled(entry.packageId)) continue
      let running = pending.get(entry)
      if (!running) {
        running = Promise.resolve().then(() => entry.initialize())
          .then(() => { completed.add(entry) })
          .finally(() => { pending.delete(entry) })
        pending.set(entry, running)
      }
      await running
    }
    return { matchedPackageIds: [...new Set(matchedPackageIds)] }
  }
}

/** Build a product candidate and bind each package to constrained host ports. */
export async function createProductionNativeCandidate({ extensionsRoot, bundleRoot, dataDir, packageIds, configuration = {}, networkGrants = {}, auth = {}, helpers = {}, hostPorts = {}, requestOrigin = 'unknown', usageReadModel, logger = console, onPhase, signal } = {}) {
  await yieldThread()
  signal?.throwIfAborted()
  if (extensionsRoot !== undefined && (typeof extensionsRoot !== 'string' || !path.isAbsolute(extensionsRoot))) throw new TypeError('extensionsRoot must be absolute')
  if (typeof dataDir !== 'string' || !path.isAbsolute(dataDir)) throw new TypeError('dataDir must be absolute')
  if (!record(hostPorts)) throw new TypeError('hostPorts must be a trusted host integration object')
  if (!record(networkGrants) || Object.entries(networkGrants).some(([id, values]) => (!Object.hasOwn(PACKAGE_FACTORIES, id) && !PRODUCTION_HOSTLESS_PACKAGES.includes(id)) || !Array.isArray(values) || values.length > 64 || values.some(value => { try { const url = new URL(value); return url.protocol !== 'https:' || url.origin !== value } catch { return true } }))) throw new Error('NATIVE_NETWORK_GRANT_INVALID')
  // The candidate directory itself must remain an isolated empty root until
  // the host writes its binding marker. Immutable build artifacts and the
  // provider state live beside it, never inside that marker directory.
  const artifactsRoot = path.join(path.dirname(dataDir), `${path.basename(dataDir)}-artifacts`)
  const sourceState = statePort(path.join(path.dirname(dataDir), `${path.basename(dataDir)}-state.json`))
  let selected, builtinSource
  if (extensionsRoot) {
    const root = path.resolve(extensionsRoot)
    const { buildPackage, verifyArtifact } = await import(pathToFileURL(path.join(root, 'scripts', 'artifact-lib', 'index.mjs')).href)
    selected = (packageIds ?? [...Object.keys(PACKAGE_FACTORIES), ...PRODUCTION_HOSTLESS_PACKAGES]).map(id => {
      if (!PACKAGE_FACTORIES[id] && !PRODUCTION_HOSTLESS_PACKAGES.includes(id)) throw new Error(`unknown trusted production factory: ${id}`)
      const built = buildPackage({ sourceDirectory: path.join(root, 'packages', id), artifactsRoot })
      return { id, root: built.path, checked: verifyArtifact(built.path) }
    })
  } else {
    // The shipped bundle is an install source, not just a file tree to read. The
    // store installs the built-ins from it and keeps owning them afterwards, so
    // update/rollback/uninstall work on the same records as a market install.
    // The staged tree sits beside the candidate directory: the candidate root
    // itself must stay empty until the host writes its binding marker.
    builtinSource = await prepareBuiltinCatalog({ bundleRoot, directory: `${artifactsRoot}-builtin` }, { onPhase, signal })
    const wanted = packageIds ? new Set(packageIds) : undefined
    selected = builtinSource.packages.filter(row => !wanted || wanted.has(row.id))
    if (wanted && wanted.size !== selected.length) throw new Error('NATIVE_BUNDLE_PACKAGE_NOT_FOUND')
  }
  const snapshotPackages = [], trustedProviders = [], trustedPackages = [], trustedOperations = [], permissionGrants = {}, cleanups = [], cleanupsByPackage = new Map(), initializers = [], importSelections = new Map()
  const builtinArtifacts = new Map()
  if (builtinSource) for (const row of selected) builtinArtifacts.set(row.id, row.checked.descriptor.digest)
  let credentialAuthority
  const withCredential = (...args) => {
    if (!credentialAuthority) throw Object.assign(new Error('NATIVE_AUTHORITY_NOT_READY'), { code: 'NATIVE_AUTHORITY_NOT_READY' })
    return credentialAuthority.withCredential(...args)
  }
  const refreshAccount = (...args) => {
    if (!credentialAuthority) throw Object.assign(new Error('NATIVE_AUTHORITY_NOT_READY'), { code: 'NATIVE_AUTHORITY_NOT_READY' })
    return credentialAuthority.refresh(...args)
  }
  let bound = 0
  async function bindPackage({ id: packageId, root, checked }) {
    signal?.throwIfAborted()
    onPhase?.({ phase: 'host-bindings', completed: bound++, total: selected.length })
    if (!PACKAGE_FACTORIES[packageId] && !PRODUCTION_HOSTLESS_PACKAGES.includes(packageId)) throw new Error(`unknown trusted production factory: ${packageId}`)
    snapshotPackages.push({ root: path.join(root, 'files'), manifest: checked.runtime.manifest, files: checked.runtime.files, runtimeContentSha256: checked.descriptor.runtimeContentSha256, artifactDigest: checked.descriptor.digest, enabled: true })
    const hostless = PRODUCTION_HOSTLESS_PACKAGES.includes(packageId)
    const hostModule = await import(pathToFileURL(path.join(root, 'files', hostless ? 'protocol.mjs' : 'host.mjs')).href)
    const factory = hostless ? options => powerContextHost(hostModule, { ...options, origin: requestOrigin, service: hostPorts[packageId]?.powerContext }) : hostModule[PACKAGE_FACTORIES[packageId]]
    if (typeof factory !== 'function') throw new Error(`missing trusted host factory for ${packageId}`)
    let host
    const grants = [...new Set(networkGrants[packageId] ?? [])]
    const manifest = { ...checked.runtime.manifest, permissions: { ...checked.runtime.manifest.permissions, network: [...new Set([...checked.runtime.manifest.permissions.network, ...grants])] } }
    const selectedImports = { desktop: { ...(auth.selectedImports?.[packageId]?.desktop ?? {}) }, cli: { ...(auth.selectedImports?.[packageId]?.cli ?? {}) } }
    importSelections.set(packageId, selectedImports)
    const authPorts = createProductionAuthPorts({ ...auth, selectedImports, packageId, manifest, host: () => host, withCredential, refreshAccount })
    const cleanup = async () => { await authPorts.close(); await host?.close?.() }
    cleanups.push(cleanup)
    cleanupsByPackage.set(packageId, cleanup)
    const settingsKey = `package:${packageId}:settings`
    const processPorts = createProductionProcessPorts({ manager: helpers.manager, profiles: helpers.profiles?.[packageId], packageId, artifactDigest: checked.descriptor.digest, manifest, validateScope: input => validateProcessAccount(credentialAuthority, packageId, input) })
    const defaults = Object.fromEntries((manifest.config ?? []).filter(row => Object.hasOwn(row, 'default')).map(row => [row.key, row.default]))
    const commonPorts = { configuration: { ...defaults, ...(configuration[packageId] ?? {}) }, authPorts,
      processPorts, state: sourceState, clock: () => Date.now(), random: randomBytes, hash,
      usageReadModel: { query: (...args) => { if (typeof usageReadModel?.query !== 'function' || !manifest.requires?.includes('usage.read')) throw Object.assign(new Error('USAGE_READ_MODEL_UNAVAILABLE'), { code: 'USAGE_READ_MODEL_UNAVAILABLE' }); return usageReadModel.query(...args) } },
      settings: { read: () => sourceState.read(settingsKey), compareAndSwap: (revision, value) => sourceState.compareAndSwap(settingsKey, revision, value) },
      packageSecrets: {
        withValue: (name, operation, options) => {
          if (!credentialAuthority) throw Object.assign(new Error('NATIVE_AUTHORITY_NOT_READY'), { code: 'NATIVE_AUTHORITY_NOT_READY' })
          return credentialAuthority.withPackageSecret(packageId, name, operation, options)
        },
        set: (name, value) => {
          if (!credentialAuthority) throw Object.assign(new Error('NATIVE_AUTHORITY_NOT_READY'), { code: 'NATIVE_AUTHORITY_NOT_READY' })
          return credentialAuthority.setPackageSecret(packageId, name, value)
        },
      }, approvedOrigins: [...manifest.permissions.network],
    }
    host = await factory(hostless ? commonPorts : productionFactoryOptions({ packageId, manifest, common: commonPorts,
      transportOptions: { network: auth.network, environment: auth.environment, resolveNetwork: auth.resolveNetwork },
      directory: path.join(path.dirname(dataDir), `${path.basename(dataDir)}-ports`, packageId), integrations: hostPorts, helpers }))
    initializers.push({ packageId, artifactDigest: checked.descriptor.digest, initialize: async () => {
      await host.initialize?.()
      if ((host.requiredNetworkOrigins ?? []).some(origin => !manifest.permissions.network.includes(origin))) throw new Error('NATIVE_NETWORK_GRANT_REQUIRED')
    } })
    const providerIds = (checked.runtime.manifest.contributes.providers ?? []).map(row => row.id)
    trustedPackages.push({ packageId, artifactDigest: checked.descriptor.digest, services: host.services })
    const contributions = manifest.contributes
    permissionGrants[packageId] = [...new Set([
      ...((contributions.hooks?.length || contributions.enhancements?.length) ? ['hooks'] : []),
      ...['pages', 'panels', 'menus'].filter(kind => contributions[kind]?.length),
      ...[...(contributions.pages ?? []), ...(contributions.panels ?? [])].flatMap(row => row.rpcMethods.map(method => `rpc:${method}`)),
      ...(contributions.tools ?? []).flatMap(row => row.permissions),
      ...(host.operations ? ['operations', 'resources'] : []),
    ])]
    for (const providerId of providerIds) {
      trustedProviders.push({ packageId, providerId, artifactDigest: checked.descriptor.digest, adapter: host.adapter, credentialBindings: host.credentialBindings, requestProfiles: host.requestProfiles, signers: host.signers, services: host, onHttpFailure: host.onHttpFailure, callbackUris: host.callbackUris, requirements: host.requirements, networkGrants: grants })
      if (host.operations) trustedOperations.push({ packageId, providerId, artifactDigest: checked.descriptor.digest, ...host.operations })
    }
  }
  try {
    for (const item of selected) await bindPackage(item)
    if (snapshotPackages.length === 0 && !builtinSource) throw new Error('NATIVE_PRODUCTION_PACKAGES_EMPTY')
  } catch (error) { for (const close of cleanups.reverse()) await close().catch(() => {}); throw error }
  logger.info?.(`our-free-model: prepared ${(builtinSource?.packages ?? snapshotPackages).length} native production package(s)`)
  const installation = builtinSource && registerBuiltinUpgrade({
    catalog: builtinSource.catalog,
    initialRequests: builtinSource.initialRequests,
    authorize: () => true,
    signal,
    onPhase: row => onPhase?.({ phase: `installation-${row.phase}`, total: builtinSource.initialRequests.length }),
    onStartup: onPhase,
  }, builtinSource, path.resolve(dataDir))
  const initialize = createProductionInitializer(initializers)
  return {
    id: `production-${process.platform}-${process.arch}`,
    purpose: 'product',
    environment: {},
    // Built-ins from the shipped bundle are installed by the store, so the same
    // `packages.*` surface that installs market packages also owns them. A host
    // that supplies `extensionsRoot` builds from source instead and keeps the
    // snapshot path: those artifacts are not published anywhere to install from.
    ...(installation
      ? { installation }
      : { snapshot: { contract: 'ofm-native-mechanism/1', packages: snapshotPackages } }),
    trustedProviders,
    trustedOperations,
    trustedPackages, permissionGrants,
    trustedPackageIds: selected.map(row => row.id),
    nativeCapabilities: CANDIDATE_CAPABILITIES,
    authHost: { browser: { async open(value) {
      const url = new URL(typeof value === 'string' ? value : value.url)
      if (url.protocol !== 'https:' || url.username || url.password || !snapshotPackages.some(item => item.manifest.permissions.network.includes(url.origin)) && !trustedProviders.some(row => row.networkGrants.includes(url.origin))) throw Object.assign(new Error('NATIVE_AUTH_URL_INVALID'), { code: 'NATIVE_AUTH_URL_INVALID' })
      return (auth.browser ?? openExternal)(url.href)
    } }, ...(auth.presentation ? { presentation: auth.presentation } : {}) },
    bindAuthAuthority(authority) { credentialAuthority = authority },
    bindUsageReadModel(port) { if (typeof port?.query !== 'function') throw new TypeError('usage read model required'); usageReadModel = port },
    initialize,
    async reconcileBuiltins(installed) {
      const active = new Map(installed.map(row => [row.manifest.id, row]))
      for (const binding of [...trustedPackages]) {
        const { packageId } = binding
        const current = active.get(packageId)
        if (binding.artifactDigest === current?.artifactDigest) continue
        for (const rows of [trustedPackages, trustedProviders, trustedOperations, initializers]) {
          for (let i = rows.length - 1; i >= 0; i--) if (rows[i].packageId === packageId) rows.splice(i, 1)
        }
        const index = snapshotPackages.findIndex(item => item.manifest.id === packageId)
        if (index !== -1) snapshotPackages.splice(index, 1)
        delete permissionGrants[packageId]
        importSelections.delete(packageId)
        const cleanup = cleanupsByPackage.get(packageId)
        if (cleanup) {
          await cleanup().catch(() => {})
          cleanupsByPackage.delete(packageId)
          const cleanupIndex = cleanups.indexOf(cleanup)
          if (cleanupIndex !== -1) cleanups.splice(cleanupIndex, 1)
        }
        // A pin or explicit rollback can keep the previous reviewed adapter.
        // Unknown/removed overlays retain their state without host privileges.
        const upgrade = builtinUpgrade(installation)
        const candidate = packageId === 'trae' && upgrade
          ? builtinUpgradeCandidates(upgrade).find(row => row.artifactDigest === current?.artifactDigest)
          : undefined
        if (!candidate) continue
        const root = path.join(dataDir, 'native-installation', 'artifacts', candidate.artifactDigest)
        const checked = verifyArtifact(root, { expectedDigest: candidate.artifactDigest })
        await bindPackage({ id: packageId, root, checked })
      }
      if (builtinSource) {
        for (const [packageId, artifactDigest] of builtinArtifacts) {
          if (active.get(packageId)?.artifactDigest !== artifactDigest) continue
          if (trustedPackages.some(row => row.packageId === packageId && row.artifactDigest === artifactDigest)) continue
          const root = path.join(dataDir, 'native-installation', 'artifacts', artifactDigest)
          const checked = verifyArtifact(root, { expectedDigest: artifactDigest })
          await bindPackage({ id: packageId, root, checked })
        }
      }
    },
    selectImport({ packageId, kind, value }) {
      const selected = importSelections.get(packageId)?.[kind]
      if (!selected || !record(value) || Buffer.byteLength(JSON.stringify(value)) > 192 * 1024) throw Object.assign(new Error('NATIVE_IMPORT_SELECTION_INVALID'), { code: 'NATIVE_IMPORT_SELECTION_INVALID' })
      const now = Date.now()
      for (const [key, read] of Object.entries(selected)) if (read.expiresAt && read.expiresAt <= now) delete selected[key]
      if (Object.keys(selected).length >= 16) throw Object.assign(new Error('NATIVE_IMPORT_SELECTION_LIMIT'), { code: 'NATIVE_IMPORT_SELECTION_LIMIT' })
      const selection = crypto.randomUUID(), expiresAt = now + 15 * 60 * 1000, snapshot = structuredClone(value)
      const read = async () => { if (Date.now() >= expiresAt) throw Object.assign(new Error('NATIVE_AUTH_IMPORT_SELECTION_REQUIRED'), { code: 'NATIVE_AUTH_IMPORT_SELECTION_REQUIRED' }); return structuredClone(snapshot) }
      read.expiresAt = expiresAt; selected[selection] = read
      return { selection, expiresAt, source: 'uploaded-json' }
    },
    close: async () => { for (const close of cleanups.reverse()) await close?.().catch?.(() => {}); importSelections.clear() },
  }
}

