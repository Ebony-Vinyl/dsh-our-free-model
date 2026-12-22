const FORBIDDEN = new Set(['__proto__', 'prototype', 'constructor'])
const PATH = /^[A-Za-z_$][A-Za-z0-9_$]*(?:(?:\.[A-Za-z_$][A-Za-z0-9_$]*)|(?:\[\d+\]))*$/

const exprError = (reason = 'EXPRESSION_INVALID') => {
  const error = new Error(reason)
  error.code = 'WORKFLOW_INVALID_EXPRESSION'
  error.reason = reason
  return error
}

export function resolvePath(context, path) {
  if (typeof path !== 'string' || !PATH.test(path)) throw exprError('PATH_INVALID')
  const segments = []
  for (const part of path.split('.')) {
    const match = /^([A-Za-z_$][A-Za-z0-9_$]*)((?:\[\d+\])*)$/.exec(part)
    if (!match) throw exprError('PATH_INVALID')
    if (FORBIDDEN.has(match[1])) throw exprError('PATH_FORBIDDEN')
    segments.push(match[1])
    for (const index of match[2].matchAll(/\[(\d+)\]/g)) segments.push(Number(index[1]))
  }
  let current = context
  for (const key of segments) {
    if (current === null || current === undefined) return undefined
    if (typeof key === 'number') {
      if (!Array.isArray(current) || key >= current.length) return undefined
      current = current[key]
    } else {
      if (typeof current !== 'object' || FORBIDDEN.has(key) || !Object.hasOwn(current, key)) return undefined
      current = current[key]
    }
  }
  return current
}

function splitFilters(input) {
  const parts = []
  let quote = null, depth = 0, start = 0
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]
    if (quote) {
      if (ch === '\\') i++
      else if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") quote = ch
    else if (ch === '(') depth++
    else if (ch === ')') depth--
    else if (ch === '|' && depth === 0 && input[i + 1] !== '|') {
      parts.push(input.slice(start, i))
      start = i + 1
    }
  }
  parts.push(input.slice(start))
  return parts.map(part => part.trim())
}

function parseLiteral(value) {
  const trimmed = value.trim()
  if (trimmed.length >= 2 && ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'")))) {
    const quote = trimmed[0], body = trimmed.slice(1, -1)
    if (quote === '"') {
      try { return { literal: JSON.parse(trimmed) } } catch { throw exprError('STRING_INVALID') }
    }
    return { literal: body.replace(/\\(['\\])/g, '$1') }
  }
  if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) return { literal: Number(trimmed) }
  if (trimmed === 'true') return { literal: true }
  if (trimmed === 'false') return { literal: false }
  if (trimmed === 'null') return { literal: null }
  return null
}

const FILTERS = {
  json: value => JSON.stringify(value ?? null),
  text: value => value === undefined || value === null ? '' : typeof value === 'string' ? value : typeof value === 'object' ? JSON.stringify(value) : String(value),
  upper: value => String(value ?? '').toUpperCase(),
  lower: value => String(value ?? '').toLowerCase(),
  trim: value => String(value ?? '').trim(),
  length: value => Array.isArray(value) || typeof value === 'string' ? value.length : value && typeof value === 'object' ? Object.keys(value).length : 0,
}

function applyFilter(value, spec) {
  const match = /^([a-z][a-z0-9_]*)(?:\(([\s\S]*)\))?$/.exec(spec)
  if (!match) throw exprError('FILTER_UNKNOWN')
  if (match[1] === 'default') {
    if (match[2] === undefined || value !== undefined && value !== null && value !== '') return value
    const fallback = parseLiteral(match[2])
    if (!fallback) throw exprError('FILTER_ARGUMENT')
    return fallback.literal
  }
  if (!Object.hasOwn(FILTERS, match[1])) throw exprError('FILTER_UNKNOWN')
  let result = FILTERS[match[1]](value)
  if (match[1] === 'text' && match[2] !== undefined) {
    const fallback = parseLiteral(match[2])
    if (!fallback) throw exprError('FILTER_ARGUMENT')
    result = result === '' ? String(fallback.literal ?? '') : result
  }
  return result
}

function evaluateTemplateExpression(input, context) {
  const parts = splitFilters(input)
  const head = parts[0]
  if (!head) throw exprError('EXPRESSION_EMPTY')
  const literal = parseLiteral(head)
  let value = literal ? literal.literal : resolvePath(context, head)
  for (const filter of parts.slice(1)) value = applyFilter(value, filter)
  return value
}

const stringify = value => {
  if (value === undefined || value === null) return ''
  if (typeof value === 'string') return value
  if (typeof value === 'object') { try { return JSON.stringify(value) } catch { return '' } }
  return String(value)
}

/** Render `{{ path | filter }}` placeholders. A template that is a single
 * placeholder preserves the raw value type (object/array/number/boolean). */
export function renderTemplate(template, context = {}) {
  if (typeof template !== 'string') return template
  const tokens = []
  let i = 0, text = ''
  const flushText = () => { if (text) { tokens.push({ type: 'text', value: text }); text = '' } }
  while (i < template.length) {
    if (template[i] === '\\' && template.slice(i + 1, i + 3) === '{{') { text += '{{'; i += 3; continue }
    if (template.slice(i, i + 2) === '{{') {
      const end = template.indexOf('}}', i + 2)
      if (end < 0) throw exprError('TEMPLATE_UNCLOSED')
      flushText()
      tokens.push({ type: 'expr', value: template.slice(i + 2, end).trim() })
      i = end + 2
      continue
    }
    text += template[i]
    i++
  }
  flushText()
  if (tokens.length === 1 && tokens[0].type === 'expr') return evaluateTemplateExpression(tokens[0].value, context)
  let output = ''
  for (const token of tokens) {
    if (token.type === 'text') output += token.value
    else output += stringify(evaluateTemplateExpression(token.value, context))
    if (output.length > 1024 * 1024) throw exprError('TEMPLATE_TOO_LARGE')
  }
  return output
}

export function renderObject(value, context) {
  if (typeof value === 'string') return renderTemplate(value, context)
  if (Array.isArray(value)) return value.map(item => renderObject(item, context))
  if (value && typeof value === 'object') {
    const result = {}
    for (const [key, item] of Object.entries(value)) {
      if (FORBIDDEN.has(key)) throw exprError('PATH_FORBIDDEN')
      result[key] = renderObject(item, context)
    }
    return result
  }
  return value
}

// ── condition / value expression language ───────────────────────────────────

const KEYWORDS = new Set(['true', 'false', 'null', 'and', 'or', 'not'])
const FUNCTIONS = new Set(['contains', 'startsWith', 'endsWith', 'length', 'empty', 'exists', 'number', 'string', 'lower', 'upper'])

export function tokenize(source) {
  if (typeof source !== 'string' || source.length > 8000) throw exprError('EXPRESSION_TOO_LARGE')
  const tokens = []
  let i = 0
  while (i < source.length) {
    const ch = source[i]
    if (/\s/.test(ch)) { i++; continue }
    if (ch === '"' || ch === "'") {
      const quote = ch
      let value = ''
      i++
      while (i < source.length && source[i] !== quote) {
        if (source[i] === '\\') {
          i++
          const esc = source[i]
          value += esc === 'n' ? '\n' : esc === 't' ? '\t' : esc === 'r' ? '\r' : esc ?? ''
        } else value += source[i]
        i++
      }
      if (source[i] !== quote) throw exprError('STRING_UNCLOSED')
      i++
      tokens.push({ type: 'literal', value })
      continue
    }
    if (/[0-9]/.test(ch) || (ch === '.' && /[0-9]/.test(source[i + 1] ?? ''))) {
      const match = /^\d*\.?\d+(?:[eE][+-]?\d+)?/.exec(source.slice(i))
      tokens.push({ type: 'literal', value: Number(match[0]) })
      i += match[0].length
      continue
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i
      while (j < source.length && /[A-Za-z0-9_$.\[\]]/.test(source[j])) j++
      const word = source.slice(i, j)
      if (['and', 'or', 'not'].includes(word)) tokens.push({ type: 'op', value: word })
      else if (word === 'true' || word === 'false' || word === 'null') tokens.push({ type: 'literal', value: word === 'true' ? true : word === 'false' ? false : null })
      else if (FUNCTIONS.has(word) && source[j] === '(') tokens.push({ type: 'function', value: word })
      else if (KEYWORDS.has(word)) tokens.push({ type: 'op', value: word })
      else tokens.push({ type: 'path', value: word })
      i = j
      continue
    }
    const three = source.slice(i, i + 3)
    if (three === '===' || three === '!==') { tokens.push({ type: 'op', value: three }); i += 3; continue }
    const two = source.slice(i, i + 2)
    if (['==', '!=', '>=', '<=', '&&', '||'].includes(two)) { tokens.push({ type: 'op', value: two }); i += 2; continue }
    if ('()+-*/%<>!,|'.includes(ch)) { tokens.push({ type: 'op', value: ch }); i++; continue }
    throw exprError('CHARACTER_INVALID')
  }
  return tokens
}

function parse(source) {
  const tokens = tokenize(source)
  let index = 0
  const peek = () => tokens[index]
  const take = value => {
    const token = tokens[index]
    if (!token || (value !== undefined && token.value !== value)) throw exprError('SYNTAX')
    index++
    return token
  }
  const isOp = (...values) => { const token = peek(); return token?.type === 'op' && values.includes(token.value) }

  function primary() {
    const token = peek()
    if (!token) throw exprError('UNEXPECTED_END')
    if (token.type === 'literal') { index++; return { type: 'literal', value: token.value } }
    if (token.type === 'path') { index++; return { type: 'path', value: token.value } }
    if (token.type === 'function') {
      index++; take('(')
      const args = []
      if (!isOp(')')) {
        for (;;) {
          args.push(orExpr())
          if (!isOp(',')) break
          take(',')
        }
      }
      take(')')
      return { type: 'call', name: token.value, args }
    }
    if (isOp('(')) { take('('); const node = orExpr(); take(')'); return node }
    throw exprError('UNEXPECTED_TOKEN')
  }
  function unary() {
    if (isOp('!', 'not', '-')) {
      const op = take().value
      return { type: 'unary', op, value: unary() }
    }
    return primary()
  }
  function multiplicative() {
    let left = unary()
    while (isOp('*', '/', '%')) left = { type: 'binary', op: take().value, left, right: unary() }
    return left
  }
  function additive() {
    let left = multiplicative()
    while (isOp('+', '-')) left = { type: 'binary', op: take().value, left, right: multiplicative() }
    return left
  }
  function comparison() {
    let left = additive()
    while (isOp('>', '>=', '<', '<=')) left = { type: 'binary', op: take().value, left, right: additive() }
    return left
  }
  function equality() {
    let left = comparison()
    while (isOp('==', '!=', '===', '!==')) left = { type: 'binary', op: take().value, left, right: comparison() }
    return left
  }
  function andExpr() {
    let left = equality()
    while (isOp('&&', 'and')) { take(); left = { type: 'binary', op: '&&', left, right: equality() } }
    return left
  }
  function orExpr() {
    let left = andExpr()
    while (isOp('||', 'or')) { take(); left = { type: 'binary', op: '||', left, right: andExpr() } }
    return left
  }
  const root = orExpr()
  if (index !== tokens.length) throw exprError('TRAILING_TOKENS')
  return root
}

const numeric = value => typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value)) ? Number(value) : NaN
const truthy = value => Boolean(value)

function evaluate(node, context) {
  switch (node.type) {
    case 'literal': return node.value
    case 'path': return resolvePath(context, node.value)
    case 'unary': {
      const value = evaluate(node.value, context)
      if (node.op === '!') return !truthy(value)
      if (node.op === 'not') return !truthy(value)
      return -numeric(value)
    }
    case 'call': {
      const args = node.args.map(arg => evaluate(arg, context))
      switch (node.name) {
        case 'contains': return typeof args[0] === 'string' ? args[0].includes(String(args[1] ?? '')) : Array.isArray(args[0]) ? args[0].some(item => item === args[1] || String(item) === String(args[1])) : false
        case 'startsWith': return typeof args[0] === 'string' && args[0].startsWith(String(args[1] ?? ''))
        case 'endsWith': return typeof args[0] === 'string' && args[0].endsWith(String(args[1] ?? ''))
        case 'length': return args[0] === null || args[0] === undefined ? 0 : typeof args[0] === 'string' || Array.isArray(args[0]) ? args[0].length : typeof args[0] === 'object' ? Object.keys(args[0]).length : 0
        case 'empty': return args[0] === null || args[0] === undefined || args[0] === '' || Array.isArray(args[0]) && args[0].length === 0 || typeof args[0] === 'object' && !Array.isArray(args[0]) && Object.keys(args[0]).length === 0
        case 'exists': return args[0] !== undefined && args[0] !== null
        case 'number': { const value = numeric(args[0]); if (!Number.isFinite(value)) throw exprError('NUMBER_INVALID'); return value }
        case 'string': return args[0] === undefined || args[0] === null ? '' : String(args[0])
        case 'lower': return String(args[0] ?? '').toLowerCase()
        case 'upper': return String(args[0] ?? '').toUpperCase()
        default: throw exprError('FUNCTION_UNKNOWN')
      }
    }
    case 'binary': {
      if (node.op === '&&') { const left = evaluate(node.left, context); return truthy(left) ? evaluate(node.right, context) : left }
      if (node.op === '||') { const left = evaluate(node.left, context); return truthy(left) ? left : evaluate(node.right, context) }
      const left = evaluate(node.left, context), right = evaluate(node.right, context)
      switch (node.op) {
        case '==': return left == right // eslint-disable-line eqeqeq
        case '!=': return left != right // eslint-disable-line eqeqeq
        case '===': return left === right
        case '!==': return left !== right
        case '>': { const a = numeric(left), b = numeric(right); return Number.isFinite(a) && Number.isFinite(b) ? a > b : String(left) > String(right) }
        case '>=': { const a = numeric(left), b = numeric(right); return Number.isFinite(a) && Number.isFinite(b) ? a >= b : String(left) >= String(right) }
        case '<': { const a = numeric(left), b = numeric(right); return Number.isFinite(a) && Number.isFinite(b) ? a < b : String(left) < String(right) }
        case '<=': { const a = numeric(left), b = numeric(right); return Number.isFinite(a) && Number.isFinite(b) ? a <= b : String(left) <= String(right) }
        case '+': {
          if (typeof left === 'string' || typeof right === 'string') return String(left ?? '') + String(right ?? '')
          const a = numeric(left), b = numeric(right)
          if (!Number.isFinite(a) || !Number.isFinite(b)) throw exprError('NUMBER_INVALID')
          return a + b
        }
        case '-': { const a = numeric(left), b = numeric(right); if (!Number.isFinite(a) || !Number.isFinite(b)) throw exprError('NUMBER_INVALID'); return a - b }
        case '*': { const a = numeric(left), b = numeric(right); if (!Number.isFinite(a) || !Number.isFinite(b)) throw exprError('NUMBER_INVALID'); return a * b }
        case '/': { const a = numeric(left), b = numeric(right); if (!Number.isFinite(a) || !Number.isFinite(b) || b === 0) throw exprError('DIVISION_INVALID'); return a / b }
        case '%': { const a = numeric(left), b = numeric(right); if (!Number.isFinite(a) || !Number.isFinite(b) || b === 0) throw exprError('DIVISION_INVALID'); return a % b }
        default: throw exprError('OPERATOR_UNKNOWN')
      }
    }
    default: throw exprError('NODE_INVALID')
  }
}

/** Compile once, evaluate many times. Throws WORKFLOW_INVALID_EXPRESSION. */
export function compileExpression(source) {
  const tree = parse(source)
  return {
    evaluate(context) { return evaluate(tree, context) },
    condition(context) { return truthy(evaluate(tree, context)) },
  }
}

export function evaluateCondition(source, context = {}) {
  return compileExpression(source).condition(context)
}

export function evaluateValue(source, context = {}) {
  return compileExpression(source).evaluate(context)
}
