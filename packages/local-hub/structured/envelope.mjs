import { LocalHubError, isRecord } from '../contracts.mjs'
import { validateStructuredSchema } from './schema.mjs'

export const REQUEST_KEYS = Object.freeze(['model', 'task', 'schema', 'context', 'predict', 'output'])
export const BODY_KEYS = Object.freeze([...REQUEST_KEYS, 'metadata', 'inference'])

function validationError(errors) {
  const error = new LocalHubError('LH_INVALID_INPUT', 400)
  error.errors = errors
  return error
}

export function validateStructuredEnvelope(input) {
  const errors = []
  if (!isRecord(input)) errors.push({ path: '$', code: 'LH_INVALID_INPUT', message: 'A structured prediction envelope is required' })
  else {
    for (const key of Object.keys(input)) {
      if (!BODY_KEYS.includes(key)) errors.push({ path: key, code: 'LH_INVALID_INPUT', message: 'Unknown envelope field' })
    }
    for (const key of ['metadata', 'inference']) {
      if (Object.hasOwn(input, key) && !isRecord(input[key])) errors.push({ path: key, code: 'LH_INVALID_INPUT', message: 'Expected an object' })
    }
    errors.push(...validateStructuredSchema(input))
  }
  if (errors.length) return { valid: false, errors, normalized: null }
  let normalized
  try {
    normalized = structuredClone(Object.fromEntries(BODY_KEYS.filter(key => Object.hasOwn(input, key)).map(key => [key, input[key]])))
    JSON.stringify(normalized, (key, value) => {
      if (value === undefined || typeof value === 'bigint' || typeof value === 'function' || typeof value === 'symbol' || typeof value === 'number' && !Number.isFinite(value)) throw new LocalHubError('LH_INVALID_INPUT')
      return value
    })
  } catch {
    return { valid: false, errors: [{ path: '$', code: 'LH_INVALID_INPUT', message: 'The envelope must contain JSON data' }], normalized: null }
  }
  return { valid: true, errors: [], normalized }
}

export function createStructuredEnvelope(input) {
  const result = validateStructuredEnvelope(input)
  if (!result.valid) throw validationError(result.errors)
  return result.normalized
}
