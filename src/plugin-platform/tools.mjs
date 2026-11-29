import { assertContract } from '../../packages/plugin-sdk/src/index.mjs'
import { bounded, checkSchema, currentContribution, exactObject, jsonResult, localId, permit, requireThat, scopeView, toolFailure } from '../agent-runtime/core/guards.mjs'

/** Trusted adapters construct scope from authenticated state, never request JSON. */
export class NativeTools {
  constructor({ runtime } = {}) { requireThat(runtime?.invoke && runtime?.registry, 'RUNTIME_REQUIRED'); this.runtime = runtime }
  list(scope) {
    scopeView(scope)
    return this.runtime.registry.list({ kind: 'tools' }).filter(row => {
      try { permit(scope, row.packageId, row.descriptor.permissions, row.descriptor.accountRequired); currentContribution(this.runtime, row.packageId, 'tools', row.id); return true } catch { return false }
    }).map(row => ({ name: `${row.packageId}/${row.id}`, packageId: row.packageId, id: row.id, version: row.version, descriptor: structuredClone(assertContract('ToolDescriptor', row.descriptor)) })).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
  }
  async call({ name, input, scope, context = {}, signal, timeoutMs } = {}) {
    try {
      scopeView(scope)
      requireThat(typeof name === 'string', 'TOOL_NOT_FOUND')
      const found = this.list(scope).find(row => row.name === name)
      requireThat(found, 'TOOL_NOT_FOUND')
      const { row } = currentContribution(this.runtime, found.packageId, 'tools', found.id)
      const policy = this.runtime.describe(found.packageId).manifest.extensions?.toolTimeouts
      const declared = policy?.[found.id] ?? policy?.default
      const maximum = Number.isSafeInteger(declared) && declared >= 1 && declared <= 120000 ? declared : 300000
      timeoutMs ??= maximum === 300000 ? 5000 : maximum
      requireThat(Number.isSafeInteger(timeoutMs) && timeoutMs >= 1 && timeoutMs <= maximum, 'INVALID_TIMEOUT')
      const accountRef = permit(scope, found.packageId, row.descriptor.permissions, row.descriptor.accountRequired)
      exactObject(context, ['sessionId', 'turnId', 'toolId'])
      requireThat(Object.values(context).every(localId), 'INVALID_INPUT')
      checkSchema(row.descriptor.inputSchema, input, 'INVALID_TOOL_INPUT')
      const result = await bounded(activeSignal => this.runtime.invoke({ packageId: found.packageId, kind: 'tools', id: found.id, method: 'call', input: { input, context }, accountRef, signal: activeSignal, timeoutMs }), { signal, timeoutMs })
      await jsonResult(result, 'INVALID_TOOL_OUTPUT')
      if (row.descriptor.outputSchema) checkSchema(row.descriptor.outputSchema, result, 'INVALID_TOOL_OUTPUT')
      return { isError: false, result }
    } catch (error) { return toolFailure(error) }
  }
}
