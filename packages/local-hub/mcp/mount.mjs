import fs from 'node:fs/promises'
import path from 'node:path'
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { protectDirectory, plain, writeAtomic } from '../../../src/plugin-platform/helpers/filesystem.mjs'
import { createMouthServer } from './mouth/index.mjs'
import { createEyesServer } from './eyes/index.mjs'
import { createSpokenHandler } from '../agents/spoken.mjs'
import { toolError } from './service.mjs'

const PREFIX = '/api/local-hub-agents/'
const safeId = value => typeof value === 'string' && /^[a-z][a-z0-9-]{1,60}$/.test(value)
const capability = () => randomBytes(32).toString('base64url')
const equalToken = (input, expected) => typeof input === 'string' && input.length === expected.length && timingSafeEqual(Buffer.from(input), Buffer.from(expected))
const reply = (res, status, value = {}) => { res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(value)) }

/** No listener: B0 mounts this handler on the existing loopback service. Every
 * MCP service and hook gets a distinct revocable capability, never forwardKey. */
export function createAgentMcpMount(ctx, { origin, resolvePolicy = async () => ({}) } = {}) {
  const records = new Map(), pending = new Map(), stateDir = path.join(ctx.dataDir, 'agent-journal', 'bindings')
  let closed = false
  function bindingPath(agentId) { if (!safeId(agentId)) throw toolError('INVALID_INPUT'); return path.join(stateDir, agentId, 'binding.json') }
  async function checkedOrigin() {
    if (typeof origin !== 'function') throw toolError('NOT_READY')
    const address = new URL(await origin())
    if (address.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(address.hostname) || address.username || address.password || address.search || address.hash || address.pathname !== '/') throw toolError('NOT_READY')
    return address.origin
  }
  async function load(agentId) {
    const file = bindingPath(agentId)
    let cursor = ctx.dataDir
    await plain(cursor, { directory: true })
    for (const piece of path.relative(ctx.dataDir, path.dirname(file)).split(path.sep)) {
      cursor = path.join(cursor, piece)
      if (!(await plain(cursor, { directory: true, missing: true }))) return null
    }
    const stat = await plain(file, { missing: true })
    if (!stat) return null
    if (stat.size > 8192) throw toolError('NOT_READY')
    const descriptor = JSON.parse(await fs.readFile(file, 'utf8'))
    if (descriptor?.schemaVersion !== 1 || descriptor.agentId !== agentId || !/^[a-f0-9-]{36}$/.test(descriptor.instanceId ?? '') || !descriptor.services || typeof descriptor.services !== 'object' || Array.isArray(descriptor.services) || !descriptor.hook) throw toolError('NOT_READY')
    const base = await checkedOrigin()
    for (const [service, row] of [...Object.entries(descriptor.services), ['hook', descriptor.hook]]) {
      if (!['mouth', 'eyes', 'hook'].includes(service) || !/^[A-Za-z0-9_-]{43}$/.test(row?.capability ?? '') || row.address !== `${base}${PREFIX}${descriptor.instanceId}/${service}`) throw toolError('NOT_READY')
    }
    return descriptor
  }
  async function instantiate(descriptor) {
    const policy = await resolvePolicy({ agentId: descriptor.agentId })
    const record = { descriptor, services: new Map(), spoken: createSpokenHandler(ctx, { instanceId: descriptor.instanceId, summaryConsent: policy.spokenSummary === true }) }
    for (const service of Object.keys(descriptor.services)) {
      const authenticate = async req => {
        if (closed || !records.has(descriptor.instanceId)) return null
        const value = req.headers.authorization
        if (!equalToken(value, `Bearer ${descriptor.services[service].capability}`)) return null
        return { principal: descriptor.instanceId, scope: record.services.get(service).scope }
      }
      record.services.set(service, service === 'mouth' ? createMouthServer(ctx, { instanceId: descriptor.instanceId, authenticate })
        : createEyesServer(ctx, { instanceId: descriptor.instanceId, authenticate, policy,
          captureScreen: policy.captureScreen, readClipboard: policy.readClipboard }))
    }
    records.set(descriptor.instanceId, record)
    return record
  }
  async function activate({ agentId, services, signal } = {}) {
    if (closed) throw toolError('NOT_READY')
    if (!safeId(agentId) || !Array.isArray(services) || services.some(value => !['mouth', 'eyes'].includes(value)) || new Set(services).size !== services.length) throw toolError('INVALID_INPUT')
    if (pending.has(agentId)) throw toolError('NOT_READY')
    const operation = (async () => {
      await plain(path.join(ctx.dataDir, 'agent-journal'), { directory: true, missing: true })
      await protectDirectory(path.join(ctx.dataDir, 'agent-journal'))
      await plain(stateDir, { directory: true, missing: true })
      await protectDirectory(stateDir)
      const targetDirectory = path.dirname(bindingPath(agentId))
      await plain(targetDirectory, { directory: true, missing: true })
      const directory = await protectDirectory(targetDirectory), base = await checkedOrigin()
      let previous = await load(agentId)
      const before = previous ? structuredClone(previous) : null
      signal?.throwIfAborted()
      if (!previous) previous = { schemaVersion: 1, agentId, instanceId: randomUUID(), services: {}, hook: null }
      const descriptor = { ...previous, services: {} }
      for (const service of services) descriptor.services[service] = previous.services[service] ?? { address: `${base}${PREFIX}${descriptor.instanceId}/${service}`, capability: capability() }
      descriptor.hook ??= { address: `${base}${PREFIX}${descriptor.instanceId}/hook`, capability: capability() }
      await writeAtomic(directory, 'binding.json', descriptor)
      const current = records.get(descriptor.instanceId)
      if (current) { await Promise.allSettled([...current.services.values()].map(server => server.close())); await current.spoken.close(); records.delete(descriptor.instanceId) }
      try { await instantiate(descriptor) }
      catch (error) { if (before) await writeAtomic(directory, 'binding.json', before); else await fs.unlink(bindingPath(agentId)).catch(() => {}); throw error }
      return { instanceId: descriptor.instanceId }
    })()
    pending.set(agentId, operation)
    try { return await operation } finally { pending.delete(agentId) }
  }
  async function revoke({ agentId }) {
    if (!safeId(agentId)) throw toolError('INVALID_INPUT')
    const descriptor = await load(agentId)
    if (!descriptor) return
    const record = records.get(descriptor.instanceId); records.delete(descriptor.instanceId)
    if (record) { await record.spoken.close(); await Promise.allSettled([...record.services.values()].map(server => server.close())) }
    await fs.unlink(bindingPath(agentId))
  }
  async function restorePrivateBindings() {
    // Never follow a redirected journal. A stale or unsafe saved binding must
    // remain inactive without preventing unrelated bindings or OFM from starting.
    const warn = () => ctx.logger?.warn?.('LH_AGENT_BINDING_SKIPPED')
    let agentIds
    try {
      for (const dir of [path.dirname(stateDir), stateDir]) {
        if (!await plain(dir, { directory: true, missing: true })) return
      }
      agentIds = await fs.readdir(stateDir)
    } catch (error) {
      if (!['HELPER_STORAGE_UNSAFE', 'EACCES', 'EPERM', 'ENOENT'].includes(error.code)) throw error
      return warn()
    }
    for (const agentId of agentIds) {
      if (!safeId(agentId)) { warn(); continue }
      let descriptor
      try { descriptor = await load(agentId) }
      catch (error) {
        if (!(error instanceof SyntaxError) && !['NOT_READY', 'HELPER_STORAGE_UNSAFE', 'EACCES', 'EPERM', 'ENOENT'].includes(error.code)) throw error
        warn(); continue
      }
      if (descriptor) await instantiate(descriptor)
    }
  }
  async function handle(req, res) {
    let url; try { url = new URL(req.url, 'http://127.0.0.1') } catch { return false }
    if (!url.pathname.startsWith(PREFIX)) return false
    try {
      const base = new URL(await checkedOrigin()), remote = req.socket?.remoteAddress
      if (closed || !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(remote) || req.headers.host !== base.host || req.headers.origin !== undefined || url.search) { reply(res, 403); return true }
      const match = /^\/api\/local-hub-agents\/([a-f0-9-]{36})\/(mouth|eyes|hook)$/.exec(url.pathname)
      const record = match && records.get(match[1])
      if (!record) { reply(res, 404); return true }
      if (match[2] !== 'hook') {
        const service = record.services.get(match[2])
        if (!service) reply(res, 404)
        else await service.host.handle(req, res)
        return true
      }
      if (!equalToken(req.headers.authorization, `Bearer ${record.descriptor.hook.capability}`)) { reply(res, 401); return true }
      if (req.method !== 'POST') { reply(res, 405); return true }
      if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] ?? '')) { reply(res, 415); return true }
      const declared = req.headers['content-length']
      if (declared && (!/^\d+$/.test(declared) || Number(declared) > 64 * 1024)) { reply(res, 413); req.resume(); return true }
      let size = 0; const parts = []
      for await (const bytes of req) { size += bytes.length; if (size > 64 * 1024) { reply(res, 413); return true }; parts.push(bytes) }
      const body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(parts)))
      if (!body || Object.keys(body).some(key => !['agent', 'event'].includes(key)) || !['claude', 'codex'].includes(body.agent)) { reply(res, 400); return true }
      // An async observation cannot block the agent. No text/audio enters logs.
      const complete = body.agent === 'claude' ? body.event?.hook_event_name : body.event?.type
      const event = complete && typeof body.event === 'object' && !Array.isArray(body.event) ? body.event : null
      if (!event) { reply(res, 400); return true }
      void record.spoken.handle(body.agent, event).catch(() => {})
      reply(res, 202, { queued: true }); return true
    } catch { if (!res.headersSent) reply(res, 503, { code: 'NOT_READY' }); else res.destroy(); return true }
  }
  async function testAgent({ agentId }) {
    const descriptor = await load(agentId), record = descriptor && records.get(descriptor.instanceId)
    return { agentId, state: record ? 'needs-trust' : 'not-ready', toolsVerified: false,
      mouth: Boolean(record?.services.has('mouth') && ctx.voice?.speak), eyes: Boolean(record?.services.has('eyes') && ctx.vision?.describe) }
  }
  return { handle, describeBinding: async ({ agentId }) => bindingPath(agentId), gatewayOrigin: checkedOrigin, activate, revoke, testAgent, restorePrivateBindings,
    async close() { if (closed) return; closed = true; await Promise.allSettled([...pending.values()]); for (const record of records.values()) { await record.spoken.close(); await Promise.allSettled([...record.services.values()].map(service => service.close())) }; records.clear() } }
}
