import { LocalHubError } from '../contracts.mjs'

const USAGE_KEYS = ['prompt_tokens', 'completion_tokens', 'total_tokens', 'input_tokens', 'output_tokens']
const cleanUsage = usage => {
  if (!usage || typeof usage !== 'object') return undefined
  const result = {}
  for (const key of USAGE_KEYS) if (Number.isSafeInteger(usage[key]) && usage[key] >= 0) result[key] = usage[key]
  return Object.keys(result).length ? result : undefined
}

function modelRows(runtime) {
  try {
    return runtime.publicModelRows().map(row => ({
      id: String(row.id), contextWindow: Number.isFinite(row.context_window) ? row.context_window : Number.isFinite(row.contextWindow) ? row.contextWindow : null,
      ...(Number.isFinite(row.max_output_tokens ?? row.maxOutput) ? { maxOutput: row.max_output_tokens ?? row.maxOutput } : {}),
      ...(typeof (row.x_ofm_effort_default ?? row.effortDefault) === 'string' ? { effortDefault: row.x_ofm_effort_default ?? row.effortDefault } : {}),
      ...(typeof row.reasoning === 'boolean' ? { reasoning: row.reasoning } : {}),
      efforts: Array.isArray(row.x_ofm_efforts ?? row.efforts) ? (row.x_ofm_efforts ?? row.efforts).filter(value => typeof value === 'string').slice(0, 16) : [],
    })).filter(row => row.id)
  } catch { return [] }
}

/** Host-private ports that let Local Hub modules reuse the full OFM model
 * runtime and installed extension tools without copying credentials or routing. */
export function createRuntimeHostPorts({ runtime, candidate, candidateReady } = {}) {
  async function candidateOrNull(timeoutMs = 1500) {
    if (candidate) return candidate
    if (!candidateReady || typeof candidateReady.then !== 'function') return null
    return Promise.race([
      candidateReady.catch(() => null),
      new Promise(resolve => { const timer = setTimeout(() => resolve(null), timeoutMs); timer.unref?.() }),
    ])
  }

  async function models() {
    return runtime ? modelRows(runtime) : []
  }

  async function chat(request, onChunk) {
    if (!runtime?.complete) throw new LocalHubError('LH_NOT_READY', 503, undefined, { reason: 'MODEL_RUNTIME_UNAVAILABLE' })
    if (typeof request?.model !== 'string' || !request.model) throw new LocalHubError('LH_INVALID_INPUT', 400, undefined, { reason: 'MODEL_REQUIRED' })
    const messages = Array.isArray(request.messages) ? request.messages : []
    if (!messages.length) throw new LocalHubError('LH_INVALID_INPUT', 400, undefined, { reason: 'MESSAGES_REQUIRED' })
    const maxTokens = request.maxTokens ?? request.max_tokens
    const openAi = {
      messages,
      ...(Array.isArray(request.tools) && request.tools.length ? { tools: request.tools } : {}),
      ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
      ...(maxTokens !== undefined ? { max_tokens: maxTokens } : {}),
    }
    let outcome
    try {
      outcome = await runtime.complete({
        model: request.model,
        openAi,
        chat: true,
        ...(maxTokens !== undefined ? { maxTokens } : {}),
        ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
        ...(request.reasoningEffort !== undefined ? { reasoningEffort: request.reasoningEffort } : {}),
        ...(request.toolChoice !== undefined ? { toolChoice: request.toolChoice } : {}),
        signal: request.signal,
      }, chunk => {
        if (typeof onChunk !== 'function') return
        if (chunk?.type === 'text-delta' && typeof chunk.text === 'string' && chunk.text) onChunk({ type: 'text-delta', text: chunk.text })
      })
    } catch (error) {
      if (request.signal?.aborted || error?.name === 'AbortError' || error?.code === 'LH_CANCELLED') {
        throw new LocalHubError('LH_CANCELLED', 499)
      }
      throw new LocalHubError('LH_OPERATION_FAILED', 502, undefined, { reason: 'MODEL_FAILED' })
    }
    if (outcome?.error != null || outcome?.failure != null) {
      if (request.signal?.aborted || outcome?.failure?.code === 'ABORTED') {
        throw new LocalHubError('LH_CANCELLED', 499)
      }
      throw new LocalHubError('LH_OPERATION_FAILED', 502, undefined, { reason: 'MODEL_FAILED' })
    }
    const toolCalls = Array.isArray(outcome?.toolCalls) ? outcome.toolCalls.map(call => ({
      id: typeof call.id === 'string' && call.id ? call.id : '',
      name: String(call.name ?? ''),
      arguments: typeof call.arguments === 'string' ? call.arguments : JSON.stringify(call.arguments ?? {}),
    })).filter(call => call.name) : []
    return {
      text: typeof outcome?.text === 'string' ? outcome.text : '',
      ...(typeof outcome?.reasoning === 'string' && outcome.reasoning ? { reasoning: outcome.reasoning } : {}),
      ...(toolCalls.length ? { toolCalls } : {}),
      ...(cleanUsage(outcome?.usage) ? { usage: cleanUsage(outcome.usage) } : {}),
    }
  }

  async function listTools() {
    const host = await candidateOrNull()
    if (!host || typeof host.dispatch !== 'function') return []
    let packages = []
    try { packages = host.status?.()?.packages ?? [] } catch { packages = [] }
    const rows = []
    for (const pkg of packages.slice(0, 80)) {
      if (!pkg?.id || pkg.state === 'disabled') continue
      try {
        const list = await host.dispatch({ method: 'tools.list', packageId: pkg.id, params: {} })
        for (const row of Array.isArray(list) ? list : []) {
          if (!row || typeof row.name !== 'string' || !row.name) continue
          rows.push({
            name: row.name, packageId: pkg.id,
            description: typeof row.descriptor?.description === 'string' ? row.descriptor.description.slice(0, 2000) : '',
            inputSchema: row.descriptor?.inputSchema && typeof row.descriptor.inputSchema === 'object'
              ? row.descriptor.inputSchema : { type: 'object', properties: {} },
          })
          if (rows.length >= 256) return rows
        }
      } catch { /* A package without tools or with a disabled scope is skipped. */ }
    }
    return rows
  }

  async function callTool({ name, input, signal, timeoutMs } = {}) {
    if (typeof name !== 'string' || !name.includes('/')) {
      return { isError: true, error: { code: 'TOOL_UNAVAILABLE', message: 'Unknown tool.' } }
    }
    const host = await candidateOrNull(5000)
    if (!host || typeof host.dispatch !== 'function') {
      return { isError: true, error: { code: 'TOOL_UNAVAILABLE', message: 'Tool host is not ready.' } }
    }
    const packageId = name.slice(0, name.lastIndexOf('/'))
    if (!packageId) return { isError: true, error: { code: 'TOOL_UNAVAILABLE', message: 'Unknown tool.' } }
    try {
      const result = await host.dispatch({
        method: 'tools.call', packageId, params: { name, input: input ?? {}, timeoutMs: Number.isSafeInteger(timeoutMs) ? timeoutMs : 60000 },
      }, { signal })
      if (result && typeof result === 'object' && typeof result.isError === 'boolean') return result
      return { isError: false, result: result ?? null }
    } catch (error) {
      if (signal?.aborted) throw new LocalHubError('LH_CANCELLED', 499)
      return { isError: true, error: { code: 'TOOL_FAILED', message: 'Tool execution failed.' } }
    }
  }

  return Object.freeze({
    runtime: Object.freeze({ models, chat }),
    tools: Object.freeze({ list: listTools, call: callTool }),
  })
}
