const DETAIL_SUFFIX = /(?:^|\s+)(?:log_?id|request_?id|trace_?id|(?:access_?)?token)\s*[:=].*$/is
const CODE_IN_MESSAGE = /(?<![\w.-])\d{4}(?![\w-]|\.\d)/g
const UNSUPPORTED_CLIENT = 'Unsupported client. Please use the official ZCode client.'

/** @param {unknown} value @returns {Record<string, unknown> | undefined} */
function objectFields(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? /** @type {Record<string, unknown>} */ (value)
    : undefined
}

/** @param {string} message */
function withoutDetailSuffix(message) {
  return message.trim().replace(DETAIL_SUFFIX, '')
}

/** @param {string} body */
function readPlainTextError(body) {
  const message = withoutDetailSuffix(body)
  return {
    code: undefined,
    messages: [message],
    codes: new Set(message.match(CODE_IN_MESSAGE) ?? []),
    plainText: true,
  }
}

/**
 * Read only business code and message fields in a JSON reply. A non-JSON
 * gateway reply can still carry the same codes and phrases in plain text.
 * @param {string} body
 */
export function readZcodeErrorBody(body) {
  let value
  try {
    value = JSON.parse(body)
  } catch {
    return readPlainTextError(body)
  }
  if (typeof value === 'string') return readPlainTextError(value)
  if (typeof value === 'number') return readPlainTextError(body)

  const fields = objectFields(value)
  const error = objectFields(fields?.error)
  const code = fields?.code ?? error?.code
  if ((code === 3012 || code === '3012') && fields?.msg === UNSUPPORTED_CLIENT) {
    return { code, messages: [UNSUPPORTED_CLIENT], codes: new Set(['3012']), plainText: false }
  }
  const messages = [fields?.msg, fields?.message, error?.message, fields?.error]
    .filter(message => typeof message === 'string')
    .map(withoutDetailSuffix)
  const codes = new Set(messages.flatMap(message => message.match(CODE_IN_MESSAGE) ?? []))
  for (const candidate of [fields?.code, error?.code]) {
    if (typeof candidate === 'number' || typeof candidate === 'string') codes.add(String(candidate))
  }
  return { code, messages, codes, plainText: false }
}

const SUSPENSION_MESSAGES = [
  /^(?:your )?start plan (?:(?:is|was|has been) )?suspended(?: due to (?:unusual activity|misuse))?[.!]?$/i,
  /^(?:你的\s*)?start plan\s*已(?:被)?(?:暂停|停用|封禁)[。！.!]?$/i,
  // English and Chinese replies recorded in Magpie ZCode 0.1.85 (017442d0).
  /^your account has been suspended for misusing the start plan(?:, such as proxying it to non-zcode clients)?\.?(?: please contact support if you believe this is a mistake\.)?$/i,
  /^你的\s*start plan\s*因违规使用（例如将其代理到非zcode客户端）[。.]?$/i,
]

/** @param {string} message */
function isSuspensionMessage(message) {
  return SUSPENSION_MESSAGES.some(pattern => pattern.test(message))
}

/** @param {number} status @param {string} body */
export function isZcodeStartPlanSuspended(status, body) {
  if (status < 400 || typeof body !== 'string') return false
  const text = body.trim()
  if (!text || text.startsWith('<')) return false
  const { code, messages, plainText } = readZcodeErrorBody(text)
  if (plainText) {
    // Magpie 0.1.85 also records the gateway reply in this plain-text form.
    const summary = /^405 code 3012 (.+)$/i.exec(text)
    return status === 405 && summary !== null && isSuspensionMessage(withoutDetailSuffix(summary[1]))
  }
  if (code !== 3012 && code !== '3012') return false
  if (messages.includes(UNSUPPORTED_CLIENT)) return false
  return messages.some(isSuspensionMessage)
}
