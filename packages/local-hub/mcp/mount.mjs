import fs from 'node:fs/promises'
import path from 'node:path'
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { protectDirectory, plain, writeAtomic } from '../../../src/plugin-platform/helpers/filesystem.mjs'
import { createMouthServer } from './mouth/index.mjs'
import { createEyesServer } from './eyes/index.mjs'
import { createWorkflowsServer } from './workflows/index.mjs'
import { createSpokenHandler } from '../agents/spoken.mjs'
import { toolError } from './service.mjs'

const PREFIX = '/api/local-hub-agents/'
const SERVICES = ['mouth', 'eyes', 'workflows']
/** The agents installer owns only the speech/vision services. Other features
 * (for example ofm-workflows) share the same revocable binding and survive an
 * unrelated apply or rollback. */
const AGENT_SERVICES = ['mouth', 'eyes']
const LOOPBACK_HOSTS = ['127.0.0.1', '[::1]']
const safeId = value => typeof value === 'string' && /^[a-z][a-z0-9-]{1,60}$/.test(value)
const capability = () => randomBytes(32).toString('base64url')
const equalToken = (input, expected) => typeof input === 'string' && input.length === expected.length && timingSafeEqual(Buffer.from(input), Buffer.from(expected))
const reply = (res, status, value = {}) => { res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(value)) }
function validStoredAddress(value, instanceId, service) {
  if (typeof value !== 'string') return false
  let address
  try { address = new URL(value) } catch { return false }
  const port = address.port === '' ? 80 : Number(address.port)
  return address.protocol === 'http:' && LOOPBACK_HOSTS.includes(address.hostname)
    && !address.username && !address.password && !address.search && !address.hash
    && Number.isInteger(port) && port >= 1 && port <= 65535
    && address.pathname === `${PREFIX}${instanceId}/${service}`
}

/** No listener: B0 mounts this handler on the existing loopback service. Every
 * MCP service and hook gets a distinct revocable capability, never forwardKey. */
export function createAgentMcpMount(ctx, { origin, resolvePolicy = async () => ({}), protect = protectDirectory } = {}) {
  if (typeof protect !== 'function') throw toolError('INVALID_INPUT')
  const records = new Map(), pending = new Map(), stateDir = path.join(ctx.dataDir, 'agent-journal', 'bindings')
  let closed = false
  function bindingPath(agentId) { if (!safeId(agentId)) throw toolError('INVALID_INPUT'); return path.join(stateDir, agentId, 'binding.json') }
  async function checkedOrigin() {
    if (typeof origin !== 'function') throw toolError('NOT_READY')
    const address = new URL(await origin())
    if (address.protocol !== 'http:' || !LOOPBACK_HOSTS.includes(address.hostname) || address.username || address.password || address.search || address.hash || address.pathname !== '/') throw toolError('NOT_READY')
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
    if (descriptor?.schemaVersion !== 1 || descriptor.agentId !== agentId || !/^[a-f0-9-]{36}$/.test(descriptor.instanceId ?? '')
      || !descriptor.services || typeof descriptor.services !== 'object' || Array.isArray(descriptor.services) || !descriptor.hook) throw toolError('NOT_READY')
    const base = await checkedOrigin()
    let migrated = false
    for (const [service, row] of [...Object.entries(descriptor.services), ['hook', descriptor.hook]]) {
      if (![...SERVICES, 'hook'].includes(service) || !row || typeof row !== 'object' || Array.isArray(row)
        || !/^[A-Za-z0-9_-]{43}$/.test(row.capability ?? '') || !validStoredAddress(row.address, descriptor.instanceId, service)) throw toolError('NOT_READY')
      const address = `${base}${PREFIX}${descriptor.instanceId}/${service}`
      if (row.address !== address) {
        row.address = address
        migrated = true
      }
    }
    return { descriptor, migrated }
  }
  async function instantiate(descriptor) {
    const policy = await resolvePolicy({ agentId: descriptor.agentId })
    let record
    try {
      record = { descriptor, services: new Map(), spoken: createSpokenHandler(ctx, { instanceId: descriptor.instanceId, summaryConsent: policy.spokenSummary === true }) }
      for (const service of Object.keys(descriptor.services)) {
        const authenticate = async req => {
          if (closed || records.get(descriptor.instanceId) !== record) return null
          const value = req.headers.authorization
          if (!equalToken(value, `Bearer ${descriptor.services[service].capability}`)) return null
          return { principal: descriptor.instanceId, scope: record.services.get(service).scope }
        }
        record.services.set(service, service === 'mouth' ? createMouthServer(ctx, { instanceId: descriptor.instanceId, authenticate })
          : service === 'eyes' ? createEyesServer(ctx, { instanceId: descriptor.instanceId, authenticate, policy,
            captureScreen: policy.captureScreen, readClipboard: policy.readClipboard })
            : createWorkflowsServer(ctx, { instanceId: descriptor.instanceId, authenticate }))
      }
      records.set(descriptor.instanceId, record)
      return record
    } catch (error) {
      if (record) {
        await Promise.allSettled([...record.services.values()].map(server => server.close()))
        await record.spoken.close().catch(() => {})
      }
      throw error
    }
  }
  async function mutateBinding(agentId, mutate, { signal, create = true } = {}) {
    if (closed) throw toolError('NOT_READY')
    if (!safeId(agentId)) throw toolError('INVALID_INPUT')
    if (pending.has(agentId)) throw toolError('NOT_READY')
    const operation = (async () => {
      await plain(path.join(ctx.dataDir, 'agent-journal'), { directory: true, missing: true })
      await protect(path.join(ctx.dataDir, 'agent-journal'))
      await plain(stateDir, { directory: true, missing: true })
      await protect(stateDir)
      const targetDirectory = path.dirname(bindingPath(agentId))
      await plain(targetDirectory, { directory: true, missing: true })
      const directory = await protect(targetDirectory), base = await checkedOrigin()
      const loaded = await load(agentId)
      let previous = loaded?.descriptor ?? null
      const migrated = loaded?.migrated === true
      const before = previous ? structuredClone(previous) : null
      signal?.throwIfAborted()
      if (!previous) {
        if (!create) return null
        previous = { schemaVersion: 1, agentId, instanceId: randomUUID(), services: {}, hook: null }
      }
      const descriptor = mutate(structuredClone(previous), base)
      descriptor.hook ??= { address: `${base}${PREFIX}${descriptor.instanceId}/hook`, capability: capability() }
      signal?.throwIfAborted()
      const changed = !before || JSON.stringify(descriptor) !== JSON.stringify(before)
      const needsWrite = changed || migrated
      const current = records.get(descriptor.instanceId)
      if (!needsWrite && current) return { instanceId: descriptor.instanceId }
      if (needsWrite) await writeAtomic(directory, 'binding.json', descriptor)
      if (!current || needsWrite) {
        try {
          await instantiate(descriptor)
        } catch (error) {
          if (needsWrite) {
            if (before) await writeAtomic(directory, 'binding.json', before).catch(() => {})
            else await fs.unlink(bindingPath(agentId)).catch(() => {})
          }
          throw error
        }
        if (current) {
          await Promise.allSettled([...current.services.values()].map(server => server.close()))
          await current.spoken.close().catch(() => {})
        }
      }
      return { instanceId: descriptor.instanceId }
    })()
    pending.set(agentId, operation)
    try { return await operation } finally { pending.delete(agentId) }
  }
  async function activate({ agentId, services, signal } = {}) {
    if (!safeId(agentId) || !Array.isArray(services) || services.some(value => !SERVICES.includes(value)) || new Set(services).size !== services.length) throw toolError('INVALID_INPUT')
    return mutateBinding(agentId, (previous, base) => {
      const next = {}
      for (const [service, row] of Object.entries(previous.services)) {
        if (!AGENT_SERVICES.includes(service) || services.includes(service)) next[service] = row
      }
      for (const service of services) {
        next[service] ??= { address: `${base}${PREFIX}${previous.instanceId}/${service}`, capability: capability() }
      }
      return { ...previous, services: next }
    }, { signal })
  }
  async function ensureService({ agentId, service, signal } = {}) {
    if (!safeId(agentId) || !SERVICES.includes(service)) throw toolError('INVALID_INPUT')
    let added = false
    const result = await mutateBinding(agentId, (previous, base) => {
      if (previous.services[service]) return previous
      added = true
      return { ...previous, services: { ...previous.services, [service]: { address: `${base}${PREFIX}${previous.instanceId}/${service}`, capability: capability() } } }
    }, { signal })
    return { ...(result ?? {}), changed: added, added }
  }
  async function removeService({ agentId, service } = {}) {
    if (!safeId(agentId) || !SERVICES.includes(service)) throw toolError('INVALID_INPUT')
    let removed = false
    const result = await mutateBinding(agentId, previous => {
      if (!previous.services[service]) return previous
      removed = true
      const services = { ...previous.services }
      delete services[service]
      return { ...previous, services }
    }, { create: false })
    if (!result) return null
    return { ...result, changed: removed, removed }
  }
  async function revoke({ agentId, services } = {}) {
    if (!safeId(agentId)) throw toolError('INVALID_INPUT')
    if (services !== undefined && (!Array.isArray(services) || !services.length
      || services.some(value => !SERVICES.includes(value)) || new Set(services).size !== services.length)) throw toolError('INVALID_INPUT')
    const loaded = await load(agentId)
    if (!loaded) return
    const { descriptor } = loaded
    if (services && Object.keys(descriptor.services).some(service => !services.includes(service))) {
      await mutateBinding(agentId, previous => ({
        ...previous,
        services: Object.fromEntries(Object.entries(previous.services).filter(([service]) => !services.includes(service))),
      }), { create: false })
      return
    }
    const record = records.get(descriptor.instanceId); records.delete(descriptor.instanceId)
    if (record) {
      await Promise.allSettled([record.spoken.close(), ...[...record.services.values()].map(server => server.close())])
    }
    await fs.unlink(bindingPath(agentId))
  }
  async function restorePrivateBindings(signal) {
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
      signal?.throwIfAborted()
      if (!safeId(agentId)) { warn(); continue }
      let loaded
      try {
        loaded = await load(agentId)
        if (!loaded) continue
        // Only activate a migrated binding once its new address is durable.
        if (loaded.migrated) {
          const directory = await protect(path.dirname(bindingPath(agentId)), { signal })
          signal?.throwIfAborted()
          await writeAtomic(directory, 'binding.json', loaded.descriptor)
        }
      } catch (error) {
        if (!(error instanceof SyntaxError) && ![
          'NOT_READY', 'HELPER_STORAGE_UNSAFE', 'HELPER_STORAGE_FAILED', 'HELPER_FILE_BOUNDARY',
          'EACCES', 'EPERM', 'EROFS', 'EBUSY', 'ENOENT', 'ENOTDIR',
        ].includes(error?.code)) throw error
        warn(); continue
      }
      signal?.throwIfAborted()
      await instantiate(loaded.descriptor)
    }
  }
  async function handle(req, res) {
    let url; try { url = new URL(req.url, 'http://127.0.0.1') } catch { return false }
    if (!url.pathname.startsWith(PREFIX)) return false
    try {
      const base = new URL(await checkedOrigin()), remote = req.socket?.remoteAddress
      if (closed || !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(remote) || req.headers.host !== base.host || req.headers.origin !== undefined || url.search) { reply(res, 403); return true }
      const match = /^\/api\/local-hub-agents\/([a-f0-9-]{36})\/(mouth|eyes|workflows|hook)$/.exec(url.pathname)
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
    const loaded = await load(agentId), record = loaded && records.get(loaded.descriptor.instanceId)
    return { agentId, state: record ? 'needs-trust' : 'not-ready', toolsVerified: false,
      mouth: Boolean(record?.services.has('mouth') && ctx.voice?.speak), eyes: Boolean(record?.services.has('eyes') && ctx.vision?.describe),
      workflows: Boolean(record?.services.has('workflows') && ctx.shared?.get?.('workflows')) }
  }
  return { handle, describeBinding: async ({ agentId }) => bindingPath(agentId), gatewayOrigin: checkedOrigin, activate, ensureService, removeService, revoke, testAgent, restorePrivateBindings,
    async close() { if (closed) return; closed = true; await Promise.allSettled([...pending.values()]); for (const record of records.values()) { await record.spoken.close(); await Promise.allSettled([...record.services.values()].map(service => service.close())) }; records.clear() } }
}
