export function zcodeSignal(body) {
  let value
  try { value = JSON.parse(body) } catch { value = body }
  if (typeof value === 'number' || typeof value === 'string') {
    const message = String(value).replace(/(?:^|\s)(?:log_?id|request_?id|trace_?id|token)\s*[:=].*$/is, '')
    return { code: message.match(/\b(1002|1005|1113|3007|3008|3009|3010|3012)\b/)?.[1] ?? '', message }
  }
  const code = value?.error?.code ?? value?.code
  const message = [value?.message, value?.msg, value?.error, value?.error?.message, value?.error?.msg]
    .filter(v => typeof v === 'string').join('\n')
  return { code: ['number', 'string'].includes(typeof code) ? String(code) : '', message }
}

export function startSuspended(status, body) {
  const { code, message } = zcodeSignal(body)
  if (status !== 405 && code !== '3012') return false
  return message.split(/[.!?;。！？；\n]+/).some(clause => {
    if (/\b(?:unsuspended|lifted|restored|not|never|no|isn't|wasn't|won't|cannot|may|might|could|if)\b|解除|解封|恢复正常|(?:没有|未|并非|无|不会).*(?:封禁|停用|违规|代理到非)/i.test(clause)) return false
    return /\b(?:suspended|misuse[ds]?|misusing|non[- ]zcode client)\b|违规|(?:已被|已经|已|被)(?:停用|封禁)|代理到非\s*zcode/i.test(clause)
  })
}

export const unavailableStatus = JSON.stringify({ status: 503, code: 'UPSTREAM_UNAVAILABLE' })

export function isEmptyAcknowledgment(status, body) {
  if (status !== 200 || body === null || typeof body !== 'object' || Array.isArray(body)) return false
  if (body.code !== 0 && body.code !== '0') return false
  if (body.error && typeof body.error === 'object' && Object.values(body.error).some(v => v != null && v !== '')) return false
  const hasResult = value => {
    if (value === null || value === undefined || value === '') return false
    if (Array.isArray(value)) return value.some(hasResult)
    if (typeof value === 'object') {
      return Object.entries(value).some(([key, child]) => {
        if (['code', 'status', 'success', 'request_id', 'requestId', 'trace_id', 'traceId', 'timestamp'].includes(key)) return false
        if (key === 'logid') return value !== body || !['number', 'string'].includes(typeof child)
        if (['msg', 'message'].includes(key) && typeof child === 'string') return false
        return hasResult(child)
      })
    }
    return typeof value !== 'string' || value.trim().length > 0
  }
  return !hasResult(body)
}
