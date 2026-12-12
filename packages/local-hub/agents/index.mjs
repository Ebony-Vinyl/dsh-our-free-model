import { AGENT_DESCRIPTORS } from './descriptors.mjs'
import { createAgentInstaller } from './installer.mjs'
import { LocalHubError, assertKeys, publicJson } from '../contracts.mjs'

const internalErrors = new Set(['CONFIG_CAS_CONFLICT', 'CONFIG_OWNERSHIP_CONFLICT', 'CONFIG_RECOVERY_REQUIRED', 'CONFIG_MALFORMED', 'CONFIG_UNSUPPORTED_SYNTAX', 'CONFIG_UNSUPPORTED_FORMAT', 'CONFIG_PREVIEW_EXPIRED', 'AGENT_NOT_AUTOMATIC', 'WORKBENCH_LIBRARY_SELECTION_REQUIRED', 'HOOK_VERSION_NOT_VERIFIED', 'PROVIDER_FACADE_NOT_SUPPORTED', 'CONFIG_BUSY', 'CONFIG_RECEIPT_NOT_FOUND', 'CONFIG_INVALID_PATCH', 'NOT_READY'])
function mapError(error) {
  if (error instanceof LocalHubError) return error
  const code = error?.code
  if (code === 'NOT_READY' || code === 'WORKBENCH_LIBRARY_SELECTION_REQUIRED') return new LocalHubError('LH_NOT_READY', 503)
  if (['CONFIG_CAS_CONFLICT', 'CONFIG_OWNERSHIP_CONFLICT', 'CONFIG_BUSY', 'CONFIG_RECOVERY_REQUIRED', 'CONFIG_PREVIEW_EXPIRED'].includes(code)) return new LocalHubError('LH_BUSY', 409)
  if (['CONFIG_UNSUPPORTED_FORMAT', 'CONFIG_UNSUPPORTED_SYNTAX', 'HOOK_VERSION_NOT_VERIFIED', 'PROVIDER_FACADE_NOT_SUPPORTED', 'AGENT_NOT_AUTOMATIC'].includes(code)) return new LocalHubError('LH_NOT_SUPPORTED', 400)
  if (code === 'CONFIG_INVALID_PATCH') return new LocalHubError('LH_INVALID_INPUT', 400)
  return new LocalHubError('LH_OPERATION_FAILED', 500)
}
const flag = value => value === true ? true : value === false ? false : null
const safeReason = value => typeof value === 'string' && /^[A-Z][A-Z0-9_]{0,100}$/.test(value) ? value : 'NOT_VERIFIED'
const agentId = value => { if (typeof value !== 'string' || !/^[a-z][a-z0-9-]{1,60}$/.test(value)) throw new LocalHubError('LH_INVALID_INPUT'); return value }

/** B0 injects ctx.agents with the existing workbench + explicitly authorized
 * native config targets. Factory construction never reads native user config. */
export function createAgentsModule(ctx) {
  const port = ctx.agents ?? null, lastErrors = new Map(), state = new Map()
  let closed = false
  const installer = createAgentInstaller(ctx, { resolveTarget: port?.resolveTarget, bridge: ctx.mcp, workbench: port?.workbench, library: port?.library })
  function status() {
    return { mouth: { state: ctx.voice?.speak && ctx.mcp ? 'experimental' : 'not-ready', evidence: 'TESTED', backendReady: Boolean(ctx.voice?.speak), enabled: Boolean(ctx.mcp) },
      eyes: { state: ctx.vision?.describe && ctx.mcp ? 'experimental' : 'not-ready', evidence: 'TESTED', backendReady: Boolean(ctx.vision?.describe), enabled: Boolean(ctx.mcp), imageConsent: false, screenConsent: false, clipboardConsent: false, cloudConsent: false } }
  }
  async function detected() {
    if (closed) throw new LocalHubError('LH_CLOSED', 503)
    let source
    try {
      source = typeof port?.detect === 'function' ? await port.detect() : AGENT_DESCRIPTORS.map(row => ({ ...row, detected: null }))
    } catch {
      // Detection must never take the whole Local Hub status down. An
      // unreadable/unsafe home simply means "unknown" for every client.
      source = AGENT_DESCRIPTORS.map(row => ({ ...row, detected: null, reason: 'DETECTION_UNAVAILABLE' }))
    }
    const agents = source.map(row => {
      const id = agentId(row.agentId), descriptor = AGENT_DESCRIPTORS.find(item => item.agentId === id)
      const capabilities = row.capabilities ?? descriptor?.capabilities ?? {}
      return { agentId: id, name: descriptor?.name ?? (id.startsWith('workbench-') ? `OFM ${id.slice(10)}` : id),
        detected: flag(row.detected), ...(typeof row.version === 'string' && /^\d+(?:\.\d+){1,3}(?:[-+][a-zA-Z0-9.-]+)?$/.test(row.version) ? { version: row.version } : {}),
        configPaths: Object.keys(row.configPaths ?? {}).filter(key => ['mcp', 'hooks', 'instructions'].includes(key)).map(kind => ({ kind, target: `selected-${kind}-config` })),
        capabilities: { mcp: flag(capabilities.mcp), hooks: flag(capabilities.hooks), instructions: flag(capabilities.instructions), providerBaseUrl: flag(capabilities.providerBaseUrl) },
        mode: ['AUTO', 'SEMI', 'MANUAL'].includes(row.mode) ? row.mode : 'MANUAL', reason: safeReason(row.reason),
        state: state.get(id) ?? (row.detected === true ? 'detected' : row.detected === false ? 'not-found' : 'unknown'),
        evidence: 'TESTED', experimental: true, activation: ['needs-trust', 'new-session', 'manual'].includes(row.activation) ? row.activation : 'manual',
        canPreview: row.mode === 'AUTO' && row.detected === true && Boolean(ctx.mcp && port?.resolveTarget) && (!row.clientId || Boolean(port.library?.planAgentResources && port.library?.applyAgentResources && port.library?.rollbackAgentResources)), lastError: lastErrors.get(id) ?? null }
    })
    return publicJson({ agents, ...status() })
  }
  async function run(id, operation) {
    try { const result = await operation(); lastErrors.delete(id); return result }
    catch (error) { lastErrors.set(id, internalErrors.has(error?.code) ? error.code : 'OPERATION_FAILED'); throw mapError(error) }
  }
  const routes = [
    { method: 'GET', path: '/agents', handle: detected },
    { method: 'POST', path: '/agents/plan', bodyKeys: ['agentId', 'mouth', 'eyes', 'instructions', 'provider', 'hooks'], handle: async ({ body }) => {
      const id = agentId(body.agentId), { agentId: ignored, ...options } = body
      const result = await run(id, () => installer.preview(id, options)); state.set(id, 'preview'); return result
    } },
    { method: 'POST', path: '/agents/apply', bodyKeys: ['planId'], handle: ({ body }) => {
      if (typeof body.planId !== 'string' || !/^[a-f0-9-]{36}$/.test(body.planId)) throw new LocalHubError('LH_INVALID_INPUT')
      let id; try { id = installer.plannedAgent(body.planId) } catch (error) { throw mapError(error) }
      return { job: ctx.jobs.run({ kind: 'agents.install', phase: 'config-commit' }, async job => {
        const result = await run(id, () => installer.apply(body.planId, job)); state.set(result.agentId, result.state); return result
      }) }
    } },
    { method: 'POST', path: '/agents/rollback', bodyKeys: ['agentId'], handle: ({ body }) => {
      const id = agentId(body.agentId)
      return { job: ctx.jobs.run({ kind: 'agents.rollback', phase: 'revoke' }, async job => { const result = await run(id, () => installer.rollback(id, job)); state.set(id, result.state); return result }) }
    } },
    { method: 'POST', path: '/agents/test', bodyKeys: ['agentId'], handle: async ({ body, signal }) => {
      const id = agentId(body.agentId)
      if (typeof ctx.mcp?.testAgent !== 'function') throw new LocalHubError('LH_NOT_READY', 503)
      const result = await run(id, () => ctx.mcp.testAgent({ agentId: id, signal }))
      return { agentId: id, state: ['needs-trust', 'not-ready', 'verified-tools'].includes(result.state) ? result.state : 'not-ready',
        toolsVerified: result.toolsVerified === true, mouth: result.mouth === true, eyes: result.eyes === true, experimental: true }
    } },
    { method: 'GET', path: '/agents/journal', handle: async () => ({ entries: await installer.journal() }) },
  ].map(route => ({ ...route, handle: async input => {
    if (closed) throw new LocalHubError('LH_CLOSED', 503)
    if (input?.body) assertKeys(input.body, route.bodyKeys ?? [])
    try { return publicJson(await route.handle(input)) } catch (error) { throw mapError(error) }
  } }))
  return { id: 'agents', routes, engines: [], capabilities: [
    { id: 'agents.mouth', state: 'experimental', evidence: { level: 'TESTED' } },
    { id: 'agents.eyes', state: 'experimental', evidence: { level: 'TESTED' } },
    { id: 'agents.install', state: 'experimental', evidence: { level: 'TESTED' } },
  ], snapshot: async () => ({ agents: (await detected()).agents, ...status() }), async close() { if (closed) return; closed = true; installer.close() } }
}
