import { CONTRACT_SCHEMAS } from './spec.mjs'

export class ContractValidationError extends TypeError {
  constructor(contract, issues) {
    super(`${contract}: ${issues.map(issue => `${issue.path}: ${issue.message}`).join('; ')}`)
    this.name = 'ContractValidationError'
    this.code = 'CONTRACT_INVALID'
    this.contract = contract
    this.issues = issues
  }
}

const own = (value, key) => Object.prototype.hasOwnProperty.call(value, key)
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b)

/** Validate the JSON Schema vocabulary emitted by this SDK, without mutation.
 * This is deliberately not advertised as an arbitrary JSON Schema engine.
 */
export function validateSchema(schema, value, { definitions = CONTRACT_SCHEMAS, path = '$' } = {}) {
  // Enforce JSON structure and a bounded traversal before following recursive
  // schema unions. This also prevents cycles hiding inside JsonValue anyOf.
  const seen = new WeakSet()
  let nodes = 0
  const preflight = (input, at, depth) => {
    if (++nodes > 20000 || depth > 64) return [{ path: at, message: 'JSON contract exceeds depth/node budget' }]
    if (input === null || ['string', 'boolean'].includes(typeof input) || typeof input === 'number' && Number.isFinite(input)) return []
    if (typeof input !== 'object') return [{ path: at, message: 'value is not JSON' }]
    if (seen.has(input)) return [{ path: at, message: 'cycles are not JSON' }]
    if (!Array.isArray(input) && ![Object.prototype, null].includes(Object.getPrototypeOf(input))) return [{ path: at, message: 'JSON objects must be plain objects' }]
    seen.add(input)
    for (const [key, child] of Object.entries(input)) {
      const issues = preflight(child, `${at}.${key}`, depth + 1)
      if (issues.length) { seen.delete(input); return issues }
    }
    seen.delete(input)
    return []
  }
  const jsonIssues = preflight(value, path, 0)
  if (jsonIssues.length) return jsonIssues
  const active = new WeakSet()
  // Nested anyOf/oneOf DAGs revisit the same (rule, input) pair exponentially
  // many times (#1391). Cache by identity and store paths relative to `at`, so
  // a shared sub-object still reports the property it was reached through.
  const memo = new WeakMap()
  const budgetExceeded = {}
  let visits = 0
  const rebase = (issues, from, to) => {
    const out = []
    for (const issue of issues) {
      const p = issue.path
      const suffix = p === from ? '' : p.startsWith(from + '.') || p.startsWith(from + '[') ? p.slice(from.length) : null
      if (suffix === null) return null
      out.push({ path: to + suffix, message: issue.message })
    }
    return out
  }
  const visit = (rule, input, at) => {
    // Defensive work budget for adversarial schema graphs; preflight already
    // bounds the value's node count and depth.
    if (++visits > 250000) throw budgetExceeded
    if (!active.has(input)) {
      const cacheable = rule !== null && typeof rule === 'object' && input !== null && typeof input === 'object'
      if (cacheable) {
        let byInput = memo.get(rule)
        if (byInput?.has(input)) {
          const cached = byInput.get(input)
          const rebased = rebase(cached.issues, cached.base, at)
          if (rebased !== null) return rebased
        }
        const result = visitInner(rule, input, at)
        if (!byInput) { byInput = new WeakMap(); memo.set(rule, byInput) }
        // Store the offset-free shape when at === path root, plus the base length
        // to rebase on hits. Keep the exact path strings for same-base hits.
        byInput.set(input, { base: at, issues: result })
        return result
      }
    }
    return visitInner(rule, input, at)
  }
  const visitInner = (rule, input, at) => {
    if (rule === true) return []
    if (rule === false) return [{ path: at, message: 'value is forbidden' }]
    if (rule.$ref) {
      const prefix = '#/$defs/'
      if (!rule.$ref.startsWith(prefix) || !own(definitions, rule.$ref.slice(prefix.length))) {
        return [{ path: at, message: `unresolved schema reference ${rule.$ref}` }]
      }
      return visit(definitions[rule.$ref.slice(prefix.length)], input, at)
    }
    const issues = []
    const fail = message => issues.push({ path: at, message })
    if (own(rule, 'const') && !equal(input, rule.const)) fail(`expected ${JSON.stringify(rule.const)}`)
    if (rule.enum && !rule.enum.some(item => equal(item, input))) fail(`expected one of ${rule.enum.join(', ')}`)
    if (rule.anyOf && !rule.anyOf.some(branch => visit(branch, input, at).length === 0)) fail('does not match any allowed variant')
    if (rule.not && visit(rule.not, input, at).length === 0) fail('matches a forbidden variant')
    if (rule.oneOf && rule.oneOf.filter(branch => visit(branch, input, at).length === 0).length !== 1) fail('must match exactly one variant')
    if (rule.allOf) for (const branch of rule.allOf) issues.push(...visit(branch, input, at))
    if (rule.if) {
      const branch = visit(rule.if, input, at).length === 0 ? rule.then : rule.else
      if (branch) issues.push(...visit(branch, input, at))
    }
    if (rule.type) {
      const valid = rule.type === 'null' ? input === null
        : rule.type === 'object' ? isObject(input)
          : rule.type === 'array' ? Array.isArray(input)
            : rule.type === 'integer' ? Number.isSafeInteger(input)
              : rule.type === 'number' ? typeof input === 'number' && Number.isFinite(input)
                : typeof input === rule.type
      if (!valid) { fail(`expected ${rule.type}`); return issues }
    }
    if (typeof input === 'string') {
      const length = [...input].length
      if (rule.minLength !== undefined && length < rule.minLength) fail(`needs at least ${rule.minLength} characters`)
      if (rule.maxLength !== undefined && length > rule.maxLength) fail(`exceeds ${rule.maxLength} characters`)
      if (rule.pattern && !new RegExp(rule.pattern).test(input)) fail(`does not match ${rule.pattern}`)
    }
    if (typeof input === 'number') {
      if (!Number.isFinite(input)) fail('must be finite')
      if (rule.minimum !== undefined && input < rule.minimum) fail(`must be >= ${rule.minimum}`)
      if (rule.maximum !== undefined && input > rule.maximum) fail(`must be <= ${rule.maximum}`)
    }
    if (input !== null && typeof input === 'object' && (rule.type === 'object' || rule.type === 'array')) {
      if (active.has(input)) { fail('cycles are not JSON'); return issues }
      active.add(input)
      if (Array.isArray(input)) {
        if (rule.minItems !== undefined && input.length < rule.minItems) fail(`needs at least ${rule.minItems} items`)
        if (rule.maxItems !== undefined && input.length > rule.maxItems) fail(`exceeds ${rule.maxItems} items`)
        if (rule.uniqueItems && new Set(input.map(item => JSON.stringify(item))).size !== input.length) fail('items must be unique')
        if (rule.items) for (let i = 0; i < input.length; i++) issues.push(...visit(rule.items, input[i], `${at}[${i}]`))
      } else {
        if (rule.minProperties !== undefined && Object.keys(input).length < rule.minProperties) fail(`needs at least ${rule.minProperties} properties`)
        for (const key of rule.required ?? []) if (!own(input, key)) issues.push({ path: `${at}.${key}`, message: 'is required' })
        for (const key of Object.keys(input)) {
          const next = rule.properties && own(rule.properties, key) ? rule.properties[key] : undefined
          if (next) issues.push(...visit(next, input[key], `${at}.${key}`))
          else if (rule.additionalProperties === false) issues.push({ path: `${at}.${key}`, message: 'unknown field; use an explicit extensions field where available' })
          else if (isObject(rule.additionalProperties)) issues.push(...visit(rule.additionalProperties, input[key], `${at}.${key}`))
        }
      }
      active.delete(input)
    } else if (isObject(input)) {
      // Conditionals can constrain properties/required without repeating type.
      for (const key of rule.required ?? []) if (!own(input, key)) issues.push({ path: `${at}.${key}`, message: 'is required' })
      for (const [key, child] of Object.entries(rule.properties ?? {})) if (own(input, key)) issues.push(...visit(child, input[key], `${at}.${key}`))
    }
    return issues
  }
  try {
    return visit(schema, value, path)
  } catch (error) {
    if (error !== budgetExceeded) throw error
    return [{ path, message: 'schema validation exceeds the work budget' }]
  }
}

export function validateContract(name, value) {
  if (!own(CONTRACT_SCHEMAS, name)) throw new TypeError(`unknown contract ${name}`)
  const issues = validateSchema(CONTRACT_SCHEMAS[name], value)
  return { ok: issues.length === 0, issues }
}

export function assertContract(name, value) {
  const { ok, issues } = validateContract(name, value)
  if (!ok) throw new ContractValidationError(name, issues)
  return value
}
