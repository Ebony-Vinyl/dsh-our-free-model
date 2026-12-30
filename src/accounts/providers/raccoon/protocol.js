/**
 * Wire rules shared by the native and bundled Raccoon adapters.
 */

const CREDITS_SHORT_CODE = '1000007'
// Match complete messages and the known recharge template. A substring could be
// a request field, a negative statement, or an unrelated mention of the balance.
const BALANCE_MESSAGE = /^(?:\[1000007\]\s*)?(?:(?:您的)?(?:账户|账号)?(?:积分(?:余额)?|余额)不足(?:[，,]\s*请充值后重试)?|insufficient[_\s]+(?:points|balance|credits))[。.!！]?(?:\s*\[1000007\])?$/i

/** @param {unknown} value @returns {Record<string, unknown> | undefined} */
function asRaccoonRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? /** @type {Record<string, unknown>} */ (value)
    : undefined
}

/** @param {unknown} value */
function readRaccoonScalarCode(value) {
  return typeof value === 'string' || typeof value === 'number' ? String(value).trim() : undefined
}

/** @param {string} text @returns {unknown} */
function parseRaccoonErrorBody(text) {
  try { return JSON.parse(text) } catch { return text }
}

/** @param {unknown} value */
function readRaccoonQuotaSignals(value) {
  const payload = typeof value === 'string' ? parseRaccoonErrorBody(value) : value
  const root = asRaccoonRecord(payload)
  const error = asRaccoonRecord(root?.error)
  const codes = [root?.code, error?.code].map(readRaccoonScalarCode)
  const messages = typeof payload === 'string' ? [payload] : [root?.message, root?.msg, error?.message, error?.msg]
  const balanceMessages = messages
    .filter(message => typeof message === 'string')
    .filter(message => BALANCE_MESSAGE.test(message.trim()))
  return {
    paymentRequired: codes.includes('402'),
    creditsShort: codes.includes(CREDITS_SHORT_CODE) || balanceMessages.some(message => message.includes('积分余额不足')),
    balanceMessage: balanceMessages.length > 0,
  }
}

/** @param {unknown} value */
export function isRaccoonQuotaError(value) {
  const { paymentRequired, creditsShort, balanceMessage } = readRaccoonQuotaSignals(value)
  return paymentRequired || creditsShort || balanceMessage
}

/** @param {string} message */
export function hasRaccoonBalanceMessage(message) {
  return readRaccoonQuotaSignals(message).balanceMessage
}

/**
 * Prioritize HTTP status over the error body. Keep the older business 402 rule
 * on client errors and accept credits-short codes/text only on HTTP 400/402.
 * @param {number} status
 * @param {string} body
 * @returns {'credits-short' | 'quota' | undefined}
 */
export function raccoonHttpQuota(status, body) {
  if (status < 400 || status >= 500 || status === 401 || status === 403 || status === 429) return undefined
  const { paymentRequired, creditsShort, balanceMessage } = readRaccoonQuotaSignals(body)
  if ((status === 400 || status === 402) && creditsShort) return 'credits-short'
  if (status === 402 || paymentRequired || (status === 400 && balanceMessage)) return 'quota'
}

const OBJECT_SCHEMA_KEYS = new Set([
  'description', 'title', '$comment', 'default', 'examples', 'readOnly', 'writeOnly', 'deprecated',
  'type', 'properties', 'required', 'additionalProperties',
])

/**
 * Raccoon needs an object shape for argument-less tools (#2768). Keep any
 * unrecognized constraint, reference, or non-object type as supplied.
 * @param {unknown} parameters
 * @returns {unknown}
 */
export function normalizeRaccoonToolParameters(parameters) {
  const schema = asRaccoonRecord(parameters)
  if (schema === undefined) return parameters
  const prototype = Object.getPrototypeOf(schema)
  if (prototype !== Object.prototype && prototype !== null) return parameters
  if (Reflect.ownKeys(schema).some(key => typeof key !== 'string' || !OBJECT_SCHEMA_KEYS.has(key))) return parameters

  const hasType = Object.hasOwn(schema, 'type')
  const hasProperties = Object.hasOwn(schema, 'properties')
  const hasRequired = Object.hasOwn(schema, 'required')
  if (hasType && (schema.type !== 'object' || hasProperties)) return parameters
  if (hasProperties && asRaccoonRecord(schema.properties) === undefined) return parameters
  if (hasRequired && (!Array.isArray(schema.required) || schema.required.some(key => typeof key !== 'string'))) return parameters
  if (Object.hasOwn(schema, 'additionalProperties') && !hasType && !hasProperties && !hasRequired) return parameters

  return {
    type: 'object',
    ...schema,
    ...(hasProperties ? {} : { properties: {} }),
  }
}
