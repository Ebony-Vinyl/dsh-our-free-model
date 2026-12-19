// Host-private F25 integration. Adapters are reviewed in-process functions bound
// to an installed artifact; they are never loaded from HTTP JSON.
import { accountKey, assertContract } from '../../packages/plugin-sdk/src/index.mjs'
import { exactObject, requireThat, scopeView } from '../agent-runtime/core/guards.mjs'
import { openOperations } from './operations/index.mjs'
import { createMcpHost } from './mcp/index.mjs'

export const RESOURCE_RESPONSE = Symbol('OFM candidate resource response')

export async function openCandidateOperations({ directory, runtime, transport, tools, registrations = [], permissionGrants = {}, trustedMcp, checkProvider, checkAccount, transportOptions, prepareAccount, serviceContext, prepareRequest }) {
  const grants = new Map(Object.entries(permissionGrants).map(([packageId, permissions]) => [packageId, scopeView({ packageIds: [packageId], permissions }).permissions]))
  const bindings = new Map()
  let closed = false, mcp
  function scopeFor(packageId, providerId, ref) {
    assertContract('AccountRef', ref)
    requireThat(ref.packageId === packageId && ref.providerId === providerId, 'CANDIDATE_ACCOUNT_SCOPE_DENIED')
    return scopeView({ packageIds: [packageId], permissions: grants.get(packageId) ?? [], accountRef: ref })
  }
  const operations = await openOperations({ directory, transport, authorize: ({ action, accountRef, kind }, scope) => {
    if (closed || !scope?.accountRef || accountKey(scope.accountRef) !== accountKey(accountRef)) return false
    const permission = action.startsWith('resource.') ? 'resources' : 'operations'
    if (!scope.permissions.includes(permission)) return false
    // Cleanup of retained bytes never invokes a provider or reacquires secrets.
    if (action === 'resource.remove') return true
    const provider = checkProvider(accountRef.packageId, accountRef.providerId)
    checkAccount(accountRef)
    return provider.descriptor.operationKinds.includes(kind) && bindings.get(JSON.stringify([accountRef.packageId, accountRef.providerId])) === provider.installed.artifactDigest
  } })
  try {
    for (const registration of registrations) {
      const { packageId, providerId, artifactDigest, kinds, adapter, async: asynchronous = false } = registration
      // A disabled package may be enabled later. Register only after its
      // artifact matches. Every operation still requires an enabled provider.
      const provider = checkProvider(packageId, providerId, 'use', true), key = JSON.stringify([packageId, providerId])
      requireThat(!bindings.has(key) && provider.installed.artifactDigest === artifactDigest && artifactDigest && Array.isArray(kinds) && kinds.every(kind => provider.descriptor.operationKinds.includes(kind)), 'CANDIDATE_ADAPTER_IDENTITY_MISMATCH')
      bindings.set(key, artifactDigest)
      const wrapped = {}
      for (const method of ['create', 'get', 'cancel', 'result']) if (typeof adapter?.[method] === 'function') wrapped[method] = async (value, context) => {
        const summary = prepareAccount ? await prepareAccount(context.accountRef, context.signal, `operations.${method}`) : checkAccount(context.accountRef)
        const bound = raw => {
          assertContract('PreparedRequest', raw)
          if (raw.credentialRef) requireThat(raw.credentialRef.id === summary.credential.id && raw.credentialRef.revision === summary.credential.revision, 'CANDIDATE_REQUEST_BINDING_MISMATCH')
          return raw
        }
        const fixed = transportOptions(context.accountRef, summary)
        // A public result URL may deliberately omit credentials. Credential
        // injection is enabled only by that exact account-bound plan reference.
        const controlled = raw => {
          const plan = bound(raw), trusted = prepareRequest?.(context.accountRef, plan)
          return { plan: trusted?.prepared ?? plan, options: { ...fixed, credentialBindings: plan.credentialRef ? trusted?.credentialBindings ?? fixed.credentialBindings : [], ...(trusted?.requirements ? { requirements: trusted.requirements } : {}), trustedHttpVersion: trusted?.profile.httpVersion ?? '1.1', trustedPrivateQuery: trusted?.profile.privateQuery === true, signal: context.signal } }
        }
        return adapter[method](value, Object.freeze({ ...(serviceContext?.(context.accountRef, summary, context.signal) ?? {}), ...context, credentialRef: structuredClone(summary.credential),
          request: raw => { const { plan, options } = controlled(raw); return transport.request(plan, options) },
          requestJson: raw => { const { plan, options } = controlled(raw); return transport.requestJson(plan, options) },
          download: spec => {
            exactObject(spec, ['plan', 'mimeType', 'expiresAt', 'expectedSha256', 'byteLength', 'options'])
            if (spec.options !== undefined) {
              exactObject(spec.options, ['timeoutMs', 'maxRedirects', 'retry'])
              requireThat(spec.options.timeoutMs === undefined || Number.isSafeInteger(spec.options.timeoutMs) && spec.options.timeoutMs > 0 && spec.options.timeoutMs <= 120000, 'CANDIDATE_INVALID_PARAMS')
              requireThat(spec.options.maxRedirects === undefined || spec.options.maxRedirects === 0, 'CANDIDATE_INVALID_PARAMS')
            }
            const { plan, options } = controlled(spec.plan)
            return context.download({ ...spec, plan, options: { ...(spec.options ?? {}), ...options, maxRedirects: 0, retry: { maxAttempts: 1 } } })
          },
        }))
      }
      operations.register({ packageId, providerId, version: provider.installed.manifest.version, kinds, async: asynchronous, adapter: wrapped })
    }
    if (trustedMcp) {
      requireThat(typeof trustedMcp.authenticate === 'function', 'CANDIDATE_MCP_AUTHORITY_REQUIRED')
      mcp = createMcpHost({ tools, resources: operations.resources, allowedOrigins: trustedMcp.allowedOrigins ?? [],
        authenticate: async req => {
          if (closed) return null
          const identity = await trustedMcp.authenticate(req)
          if (!identity) return null
          const scope = scopeView(identity.scope)
          for (const packageId of scope.packageIds) {
            const installed = runtime.describe(packageId)
            requireThat(installed.enabled && scope.permissions.every(permission => grants.get(packageId)?.includes(permission)), 'CANDIDATE_MCP_SCOPE_DENIED')
          }
          if (scope.accountRef) checkAccount(scope.accountRef)
          return { principal: identity.principal, scope }
        },
      })
    }
    async function dispatch({ method, packageId, providerId, params }, { signal } = {}) {
      requireThat(!closed, 'CANDIDATE_CLOSED')
      if (method === 'operations.create' || method === 'operations.execute') {
        exactObject(params, ['request'])
        assertContract('RequestEnvelope', params.request)
        const scope = scopeFor(packageId, providerId, params.request.accountRef)
        requireThat(scope.permissions.includes('operations'), 'CANDIDATE_PERMISSION_DENIED')
        await prepareAccount?.(params.request.accountRef, signal, method)
        return operations[method.split('.')[1]](params.request, { scope, signal })
      }
      if (['operations.get', 'operations.watch', 'operations.cancel', 'operations.result'].includes(method)) {
        exactObject(params, ['jobId', 'accountRef', 'refresh', 'timeoutMs'])
        const scope = scopeFor(packageId, providerId, params.accountRef)
        // The operation store checks ownership before the adapter prepares an
        // account. Looking up caller-supplied accounts first leaks their existence
        // and bypasses the operation's uniform scope-denied response.
        return operations[method.split('.')[1]](params.jobId, { scope, signal, refresh: params.refresh, timeoutMs: params.timeoutMs })
      }
      if (method === 'resources.list') {
        exactObject(params, ['accountRef'])
        return operations.resources.list({ scope: scopeFor(packageId, providerId, params.accountRef) })
      }
      if (method === 'resources.read' || method === 'resources.remove') {
        exactObject(params, ['id', 'accountRef'])
        const options = { scope: scopeFor(packageId, providerId, params.accountRef), signal }
        if (method === 'resources.remove') return operations.resources.remove(params.id, options)
        const response = await operations.resources.read(params.id, options)
        return { [RESOURCE_RESPONSE]: true, response }
      }
      requireThat(false, 'CANDIDATE_METHOD_NOT_READY')
    }
    return { dispatch, resources: operations.resources,
      status: () => ({ ...operations.stats(), resources: operations.resources.stats(), mcp: mcp ? { enabled: true, ...mcp.stats() } : { enabled: false } }),
      async serveMcp(req, res) {
        if (!mcp || closed) { res.writeHead(503, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end('{"error":"CANDIDATE_MCP_NOT_READY"}'); return }
        return mcp.handle(req, res)
      },
      async close() { if (closed) return; closed = true; await mcp?.close(); await operations.close() },
    }
  } catch (error) { await mcp?.close(); await operations.close(); throw error }
}
