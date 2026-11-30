import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { createTransport, readJson } from './transport/index.mjs'
import { createAdapterKit } from './adapters/index.mjs'

const fail = code => { throw Object.assign(new Error(code), { code }) }
const PAGE_PORTS = Object.freeze({
  'page-agent-console': 'agentConsole', 'page-free-tokens': 'freeTokensReadModel',
  'page-harnessweight': 'harnessReadModel', 'page-model-quota': 'quotaReadModel',
  'page-usage-board': 'usageBoardReadModel', 'page-window-warmup': 'warmup',
})
const STRICT_AUTH = new Set(['catpaw', 'cloudflare-workers-ai', 'gcp-ai', 'inkstone', 'nous', 'openai-decisions'])
const NATIVE_AGENT = new Set(['agent-chatcut', 'agent-lorca', 'agent-meowcode', 'agent-pine', 'agent-uebox', 'agent-wave', 'agent-zycode'])

// Only reviewed host services receive this port. Private headers are injected
// after the plugin-plan fence, and never exposed as a worker capability.
async function privateFetch(packageId, origins, url, options = {}, hostNetwork = {}) {
  const transport = createTransport({ ...hostNetwork, allowedOrigins: origins, signers: { host: draft => ({ ...draft, headers: { ...draft.headers, ...options.headers } }) } })
  let response
  try {
    response = await transport.request({ requestId: crypto.randomUUID(), transport: 'http', url, method: options.method ?? 'GET',
      ...(typeof options.body === 'string' || options.body instanceof Uint8Array ? {} : options.body === undefined ? {} : { body: options.body }) },
    { packageId, permissions: { network: origins }, requirements: { signer: 'host' }, signal: options.signal,
      ...(typeof options.body === 'string' || options.body instanceof Uint8Array ? { bodyBytes: typeof options.body === 'string' ? Buffer.from(options.body) : options.body } : {}),
      maxRedirects: 0, timeoutMs: options.timeoutMs ?? 30000, retry: { maxAttempts: 1 },
      trustedAcceptedStatuses: [400, 401, 402, 403, 404, 405, 408, 409, 413, 415, 422, 429, 500, 502, 503, 504] })
    const body = response.body
    return { ...response, body: (async function* () { try { yield* body } finally { await response.cancel(); await transport.shutdown() } })(),
      cancel: async () => { await response.cancel(); await transport.shutdown() } }
  } catch (error) { await transport.shutdown(); throw error }
}

/** Private composition ports. Function-valued integrations are supplied by the
 * embedding host, never accepted from package config or an HTTP/RPC body.
 * Optional native applications remain explicitly unavailable until configured;
 * no successful receipt or account is synthesized to make activation succeed. */
export function productionFactoryOptions({ packageId, manifest, common, transportOptions = {}, directory, integrations = {}, helpers = {} }) {
  const {
    network: commonNetwork,
    environment: commonEnvironment,
    resolveNetwork: commonResolveNetwork,
    ...packageCommon
  } = common
  const hostNetwork = {
    network: transportOptions.network ?? commonNetwork,
    environment: transportOptions.environment ?? commonEnvironment,
    resolveNetwork: transportOptions.resolveNetwork ?? commonResolveNetwork,
  }
  const integrationOptions = integrations[packageId] ?? {}
  if (!integrationOptions || typeof integrationOptions !== 'object' || Array.isArray(integrationOptions)) fail('NATIVE_HOST_PORTS_INVALID')
  const clock = common.clock, authPorts = common.authPorts
  const httpOrigins = manifest.permissions.network.filter(origin => {
    try {
      const parsed = new URL(origin)
      return ['http:', 'https:'].includes(parsed.protocol) && parsed.origin === origin && !parsed.username && !parsed.password
    } catch { return false }
  })
  const delegate = (group, method) => (...args) => {
    const port = configured[group] ?? integrations[group]
    if (typeof port?.[method] !== 'function') fail(`NATIVE_${group.replace(/[^A-Za-z]/g, '_').toUpperCase()}_NOT_READY`)
    return port[method](...args)
  }
  const scopedFetch = async (url, options = {}) => {
    const target = new URL(url)
    if (!manifest.permissions.network.includes(target.origin) || !httpOrigins.includes(target.origin)) fail('NATIVE_NETWORK_GRANT_REQUIRED')
    return privateFetch(packageId, httpOrigins, target.href, options, hostNetwork)
  }
  // This wrapper receives only the same manifest-scoped fetch capability used
  // by reviewed host ports; adapters cannot add origins to the host grant.
  const adapters = common.adapters ?? createAdapterKit({ fetch: scopedFetch, allowedOrigins: httpOrigins, now: clock })
  const configured = { ...integrationOptions }
  // Adapter HTTP is a broad request capability. Only the generic factory path
  // receives it; specialized factories keep their narrower auth/page/agent
  // ports and cannot shadow this trusted kit through integration options.
  delete configured.adapters
  const requestJson = (plan, options) => authPorts.bootstrapJson(plan, options)
  if (STRICT_AUTH.has(packageId)) return { configuration: common.configuration, authPorts, clock, randomId: crypto.randomUUID, ...configured }
  if (packageId.startsWith('agent-')) {
    const native = Object.fromEntries(['snapshot', 'gateway', 'apply', 'commit', 'execute'].map(method => [method, delegate('nativeConfiguration', method)]))
    return {
      ...configured,
      authorize: (request, context) => {
        if (request?.packageId !== packageId || !manifest.contributes.agents.some(row => row.permissions.includes(request.permission))) return false
        const authorize = configured.authorize ?? integrations.authorize
        return typeof authorize === 'function' ? authorize(request, context) : false
      },
      configuration: configured.configuration ?? (NATIVE_AGENT.has(packageId) ? common.configuration : native),
      ...(NATIVE_AGENT.has(packageId) ? { native: configured.native ?? native } : {}),
    }
  }
  if (PAGE_PORTS[packageId]) {
    const name = PAGE_PORTS[packageId]
    return { [name]: { query: delegate(name, 'query') }, ...configured }
  }
  if (packageId === 'aws-bedrock-sso') return { clock, awsSso: { authorize: delegate('awsSso', 'authorize'), credentialsFor: delegate('awsSso', 'credentialsFor') }, ...configured }
  if (packageId === 'aws-quick') return { authPorts, clock, webSocket: { open: delegate('webSocket', 'open') }, ...configured }
  if (packageId === 'deepaicode') {
    const file = path.join(directory, 'device.json')
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
    let id
    try { const stat = fs.lstatSync(file); if (!stat.isFile() || stat.isSymbolicLink()) fail('NATIVE_DEVICE_FILE_UNSAFE'); id = JSON.parse(fs.readFileSync(file)).id }
    catch (error) { if (error.code !== 'ENOENT') throw error; id = crypto.randomUUID(); fs.writeFileSync(file, JSON.stringify({ id }), { flag: 'wx', mode: 0o600 }) }
    if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id)) fail('NATIVE_DEVICE_FILE_INVALID')
    return { configuration: common.configuration, clock, deviceIdentity: () => id, randomId: () => crypto.randomBytes(16).toString('hex'), ...configured }
  }
  if (packageId === 'teleagent') return { clock, randomId: crypto.randomUUID, ...configured }
  if (packageId === 'providers-hub') return { requestJson, withCredential: authPorts.withCredential, ...configured }
  if (packageId === 'middleware-deja') return {
    config: common.configuration, projectRoot: configured.projectRoot ?? directory,
    runHelper: (prepared, options) => {
      const run = configured.runHelper ?? helpers.runHelper
      if (typeof run !== 'function') fail('NATIVE_HELPER_NOT_READY')
      return run(packageId, prepared, options)
    }, ...configured,
  }
  if (packageId === 'middleware-plugin') return { config: common.configuration, approvedOrigins: common.approvedOrigins,
    request: async (plan, options) => { const response = await scopedFetch(plan.url, { ...plan, signal: options?.signal }); try { return { status: response.status, body: await readJson(response.body, { maxJsonBytes: 1024 * 1024 }) } } finally { await response.cancel() } }, ...configured }
  if (packageId === 'tools-comfyui-link') {
    const raw = common.configuration.connections ?? {}
    const connections = typeof raw === 'string' ? JSON.parse(raw || '{}') : raw
    return { configuration: { connections }, fetch: scopedFetch,
      configurationPort: { readToken: delegate('configurationSecrets', 'readToken') }, ...configured }
  }
  if (packageId === 'tools-websearch') return { useContextTransport: true, ...configured }
  if (packageId === 'sap-aicore') return { authPorts, clock, sapPort: {
    exchange: delegate('sapPort', 'exchange'), discover: delegate('sapPort', 'discover'), requestStream: delegate('sapPort', 'requestStream'),
  }, ...configured }
  return { ...packageCommon, ...configured, adapters }
}

/** Hostless PowerContext uses its reviewed request contract, not a fabricated
 * host.mjs factory. Network and capture still obey its explicit opt-in policy. */
export function powerContextHost(protocol, { configuration, approvedOrigins, origin = 'unknown', service }) {
  const options = protocol.validateOptions(configuration)
  const allowed = new Set(approvedOrigins)
  if (options) {
    const url = new URL(options.serverUrl)
    if (['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)) allowed.add(url.origin)
    if (!allowed.has(url.origin)) fail('NATIVE_NETWORK_GRANT_REQUIRED')
  }
  const bridge = service ?? { contract: protocol.CONTRACT, async request(raw) {
    const target = new URL(raw.url)
    if (!options || target.origin !== new URL(options.serverUrl).origin) fail('POWERCONTEXT_ROUTE_DENIED')
    const response = await privateFetch(protocol.PACKAGE_ID, [...allowed], target.href, { ...raw, timeoutMs: options.requestTimeoutMs })
    try { return { status: response.status, body: response.status >= 400 ? null : await readJson(response.body, { maxJsonBytes: 65536 }) } }
    finally { await response.cancel() }
  } }
  const handlers = protocol.createPowerContextHandlers({ config: configuration, service: bridge, origin })
  return { services: { hooks: { handle: (event, context, contribution) => {
    const handler = handlers[contribution.id]
    if (!handler) fail('POWERCONTEXT_HANDLER_NOT_FOUND')
    return handler.handle(event, context)
  } } } }
}
