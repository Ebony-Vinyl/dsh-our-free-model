import { assertContract, sortHooks } from '../../packages/plugin-sdk/src/index.mjs'
import { bounded, canonical, currentContribution, exactObject, fault, jsonResult, permit, requireThat, scopeView } from '../agent-runtime/core/guards.mjs'

const rejections = new WeakSet()
function rejectRequest(value) {
  requireThat(value && Number.isInteger(value.status) && value.status >= 400 && value.status <= 599 && typeof value.message === 'string' && value.message.length > 0 && value.message.length <= 1024 && !/[\u0000-\u001f\u007f]/.test(value.message), 'INVALID_HOOK_REJECTION')
  const error = Object.assign(new Error(value.message), { code: 'HOOK_REJECTED', statusCode: value.status })
  rejections.add(error); throw error
}

export class HookHost {
  constructor({ runtime } = {}) { requireThat(runtime?.invoke && runtime?.registry, 'RUNTIME_REQUIRED'); this.runtime = runtime }
  async dispatch(event, { scope, signal, timeoutMs, hookNames, hostContext } = {}) {
    scopeView(scope); assertContract('HostEvent', event)
    if (event.accountRef) requireThat(canonical(event.accountRef) === canonical(scope.accountRef), 'ACCOUNT_SCOPE_MISMATCH')
    if (hookNames !== undefined) requireThat(Array.isArray(hookNames) && hookNames.every(name => typeof name === 'string'), 'INVALID_HOOK_SELECTION')
    const rows = this.runtime.registry.list().filter(row => ['hooks', 'enhancements'].includes(row.kind) && row.descriptor.event === event.type && (!hookNames || hookNames.includes(`${row.packageId}/${row.id}`))).filter(row => {
      try {
        permit(scope, row.packageId, ['hooks'])
        if (['stream', 'cleanup'].includes(hostContext?.phase)) return this.runtime.describe(row.packageId).manifest.extensions?.hookPhases?.[row.id]?.includes(hostContext.phase) === true
        return true
      } catch { return false }
    })
    const ordering = sortHooks(rows.map(row => row.descriptor)), remaining = [...rows]
    const ordered = ordering.map(descriptor => remaining.splice(remaining.findIndex(row => row.descriptor === descriptor), 1)[0])
    let current = structuredClone(event), cancelled = false
    const outcomes = []
    for (const row of ordered) {
      if (signal?.aborted) throw fault('CANCELLED')
      try {
        const { installed } = currentContribution(this.runtime, row.packageId, row.kind, row.id)
        const declared = installed.manifest.extensions?.hookTimeouts?.[row.id]
        const hasBudget = Number.isSafeInteger(declared) && declared >= 1 && declared <= 120000
        const maximum = hasBudget ? declared : 300000
        const budget = timeoutMs ?? (hasBudget ? declared : 5000)
        requireThat(Number.isSafeInteger(budget) && budget >= 1 && budget <= maximum, 'INVALID_TIMEOUT')
        const accountRef = permit(scope, row.packageId, ['hooks'])
        const result = await bounded(activeSignal => this.runtime.invoke({ packageId: row.packageId, kind: row.kind, id: row.id, method: 'handle', input: current, accountRef, signal: activeSignal, timeoutMs: budget, hostContext: { ...hostContext, reject: rejectRequest } }), { signal, timeoutMs: budget })
        await jsonResult(result, 'INVALID_HOOK_RESULT'); exactObject(result, ['payload', 'cancel'], 'INVALID_HOOK_RESULT')
        requireThat(result.cancel === undefined || typeof result.cancel === 'boolean', 'INVALID_HOOK_RESULT')
        if (Object.hasOwn(result, 'payload')) current = { ...current, payload: result.payload }
        outcomes.push({ packageId: row.packageId, id: row.id, status: 'applied' })
        if (result.cancel === true && row.descriptor.cancellable) { cancelled = true; break }
      } catch (error) {
        if (rejections.has(error)) throw error
        if (signal?.aborted || error.code === 'CANCELLED') throw fault('CANCELLED')
        outcomes.push({ packageId: row.packageId, id: row.id, status: 'error', code: 'HOOK_EXECUTION_FAILED' })
        if (row.descriptor.errorPolicy !== 'fail-open') throw Object.assign(fault('HOOK_FAILED_CLOSED'), { outcomes })
      }
    }
    return { event: current, cancelled, outcomes }
  }
}
