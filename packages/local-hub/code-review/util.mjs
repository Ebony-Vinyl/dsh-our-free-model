import { assertKeys, isRecord } from '../contracts.mjs'
import { invalid } from './errors.mjs'

export const LIMITS = Object.freeze({
  path: 1024,
  text: 16000,
  summary: 4000,
  body: 6000,
  message: 4000,
  findingBody: 6000,
  findings: 120,
  replies: 12,
  reply: 500,
  diff: 200000,
  files: 100,
  fileDiff: 60000,
  totalDiff: 240000,
  outputBytes: 32 * 1024 * 1024,
  reviews: 200,
  reviewsPerBranch: 10,
  workspaces: 64,
})

const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/
const WINDOWS_PATH = /[a-z]:\\[^\s"'`<>|]*/gi
const LOOPBACK_URL = /https?:\/\/(?:localhost|127\.\d{1,3}\.\d{1,3}\.\d{1,3}|\[::1\])(?::\d+)?[^\s)"'<>]*/gi

export function safeText(value, max = 4000, { allowNewlines = true } = {}) {
  if (typeof value !== 'string') return ''
  let text = value
    .replace(/\r\n?/g, '\n')
    .replace(CONTROL, '')
    .replace(LOOPBACK_URL, '[local-url]')
    .replace(WINDOWS_PATH, '[local-path]')
  if (!allowNewlines) text = text.replace(/\n+/g, ' ')
  return text.length > max ? text.slice(0, max) : text
}

export function oneLine(value, max = 200) {
  return safeText(value, max, { allowNewlines: false }).trim()
}

export function optionalText(value, max, name = 'text', { allowEmpty = false } = {}) {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value.length > max || CONTROL.test(value)) invalid(`INVALID_${name.toUpperCase()}`)
  if (!allowEmpty && !value.trim()) invalid(`INVALID_${name.toUpperCase()}`)
  return value
}

export function requireText(value, max, name = 'text') {
  const result = optionalText(value, max, name)
  if (result === undefined) invalid(`INVALID_${name.toUpperCase()}`)
  return result
}

export function nonEmptyRecord(value, keys, name = 'INPUT') {
  try {
    return assertKeys(value, keys)
  } catch {
    invalid(`INVALID_${name}`)
  }
}

export const isObject = value => isRecord(value)

export function normalizeRelativePath(value) {
  if (typeof value !== 'string') return 'General'
  let text = value.trim().replace(/\\/g, '/')
  text = text.replace(/^[a-zA-Z]:\//, '').replace(/^\.\/+/, '').replace(/^\/+/, '')
  if (text.includes('\0') || text.split('/').some(part => part === '..')) return 'General'
  return text.length > 0 ? text.slice(0, 400) : 'General'
}

export function cleanFinding(finding) {
  if (!isRecord(finding)) return null
  const severity = normalizeSeverity(finding.severity)
  const line = Number.isSafeInteger(finding.line) && finding.line > 0 ? finding.line : null
  const title = oneLine(finding.title ?? 'Review finding', 240) || 'Review finding'
  const body = safeText(typeof finding.body === 'string' ? finding.body : typeof finding.comment === 'string' ? finding.comment : '', LIMITS.findingBody)
  const file = normalizeRelativePath(finding.file ?? finding.fileName ?? 'General')
  const category = oneLine(finding.category ?? 'Potential Issue', 80) || 'Potential Issue'
  const id = typeof finding.id === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(finding.id) ? finding.id : null
  const codegenInstructions = typeof finding.codegenInstructions === 'string'
    ? safeText(finding.codegenInstructions, 4000) : ''
  return {
    ...(id ? { id } : {}),
    file,
    line,
    severity,
    category,
    title,
    body,
    ...(codegenInstructions ? { codegenInstructions } : {}),
    resolved: finding.resolved === true,
    ignored: finding.ignored === true,
    ...(typeof finding.url === 'string' && /^https?:\/\//i.test(finding.url) ? { url: safeText(finding.url, 2000) } : {}),
    replies: Array.isArray(finding.replies)
      ? finding.replies.slice(0, LIMITS.replies).map(reply => safeText(typeof reply === 'string' ? reply : String(reply ?? ''), LIMITS.reply))
      : [],
  }
}

export function normalizeSeverity(value) {
  const raw = String(value ?? '').trim().toLowerCase()
  if (raw.startsWith('crit') || raw === 'blocker' || raw === 'p0' || raw === 'p1') return 'Critical'
  if (raw.startsWith('maj') || raw === 'high' || raw === 'error' || raw === 'p2') return 'Major'
  if (raw.startsWith('min') || raw === 'medium' || raw === 'warning' || raw === 'p3') return 'Minor'
  if (raw.startsWith('nit')) return 'Nitpick'
  if (raw.startsWith('triv')) return 'Info'
  return 'Info'
}

export function jsonFromModel(text) {
  if (typeof text !== 'string') return null
  const trimmed = text.trim()
  const fenced = /^```(?:json)?\s*\n?([\s\S]*?)\n?```$/i.exec(trimmed)
  const candidates = fenced ? [fenced[1].trim(), trimmed] : [trimmed]
  for (const candidate of candidates) {
    try {
      const value = JSON.parse(candidate)
      if (isRecord(value)) return value
    } catch { /* try the next candidate */ }
    for (let start = candidate.indexOf('{'); start >= 0; start = candidate.indexOf('{', start + 1)) {
      let depth = 0, inString = false, escaped = false
      for (let index = start; index < candidate.length; index++) {
        const char = candidate[index]
        if (inString) {
          if (escaped) escaped = false
          else if (char === '\\') escaped = true
          else if (char === '"') inString = false
          continue
        }
        if (char === '"') inString = true
        else if (char === '{') depth += 1
        else if (char === '}') {
          depth -= 1
          if (depth === 0) {
            try {
              const value = JSON.parse(candidate.slice(start, index + 1))
              if (isRecord(value)) return value
            } catch { /* try a later object */ }
            break
          }
        }
      }
    }
  }
  return null
}

export function queryString(query, key, fallback = undefined) {
  const value = query?.get?.(key)
  return value === null || value === undefined ? fallback : String(value)
}

export function optionalPositiveInt(value, max, name = 'number') {
  if (value === undefined || value === null || value === '') return undefined
  const number = typeof value === 'number' ? value : Number(value)
  if (!Number.isSafeInteger(number) || number < 1 || number > max) invalid(`INVALID_${name.toUpperCase()}`)
  return number
}

export function isLoopbackHost(host) {
  const name = String(host ?? '').toLowerCase().replace(/^\[|\]$/g, '').replace(/:\d+$/, '')
  return name === 'localhost' || name === '127.0.0.1' || name === '::1' || name.endsWith('.localhost')
}

export function clampNumber(value, min, max) {
  return Math.min(max, Math.max(min, value))
}

export function isoFrom(ms) {
  const date = new Date(Number.isFinite(ms) ? ms : Date.now())
  return Number.isFinite(date.getTime()) ? date.toISOString() : new Date(0).toISOString()
}

export function safeErrorText(error, max = 300) {
  if (!error) return ''
  const raw = typeof error === 'string' ? error : String(error.stderr || error.message || error.code || '')
  const lines = raw.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  const clipped = (lines[0] ?? 'command failed').slice(0, max)
  return safeText(clipped, max, { allowNewlines: false })
}
