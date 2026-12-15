import { readAggregateJson, redactJsonText, requireNvidiaStar, resolveProvider } from '../../../src/aggregate.js'
import { egressFetch } from '../../../src/egress.js'
import { fail, isRecord } from '../contracts.mjs'
import { HOSTED_ENDPOINTS } from './index.mjs'

// A custom OpenAI-compatible gateway's key must never be sent to NVIDIA.
export function structuredHost(providers, send = egressFetch) {
  if (typeof providers?.nvidiaAggregate !== 'function' || typeof providers.nvidiaAccess !== 'function') return {}
  return { async invoke(request, { signal }) {
    if (!isRecord(request.task) || !Object.hasOwn(HOSTED_ENDPOINTS, request.model)) fail('LH_INVALID_INPUT', 400)
    try { await requireNvidiaStar('nvidia_nim', providers.nvidiaAccess) }
    catch { fail('LH_FORBIDDEN', 403, { reason: 'NVIDIA_NIM_STAR_REQUIRED' }) }
    const config = providers.nvidiaAggregate()
    let resolved
    try { resolved = resolveProvider(config, 'nvidia_nim') }
    catch { fail('LH_NOT_READY', 503, { reason: 'NVIDIA_NIM_SETUP' }) }
    if (config?.enabled === false || resolved.baseUrl !== resolved.provider.baseUrl) {
      fail('LH_NOT_READY', 503, { reason: 'NVIDIA_NIM_SETUP' })
    }
    const response = await send(HOSTED_ENDPOINTS[request.model], {
      method: 'POST', redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(75000)]),
      headers: { authorization: 'Bearer ' + resolved.apiKey, accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify(request),
    })
    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      if (response.status === 429) fail('LH_RATE_LIMITED', 429)
      if ([401, 403].includes(response.status)) fail('LH_FORBIDDEN', 403, { reason: 'NVIDIA_NIM_ACCESS' })
      if ([400, 422].includes(response.status)) fail('LH_INVALID_INPUT', 400)
      fail('LH_OPERATION_FAILED', 502)
    }
    const text = redactJsonText(await readAggregateJson(response), resolved.apiKey)
    if (!text) fail('LH_OPERATION_FAILED', 502)
    const value = JSON.parse(text)
    if (value?.model && value.model !== request.model && value.model !== 'nvidia/' + request.model) fail('LH_OPERATION_FAILED', 502)
    return value
  } }
}
