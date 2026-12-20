import path from 'node:path'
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
const KNOWN_PATH_START = /(?:(?<![A-Za-z0-9_.\/\\-])file:\/\/(?=[^\s])|(?<![A-Za-z0-9_.\/\\-])[A-Za-z]:[\\/]|(?<![A-Za-z0-9_.:\/\\-])\\\\[^\\\s]+\\[^\\\s]+|(?<![A-Za-z0-9_.:\/\\-])\/\/[^\/\s]+\/[^\/\s]+|(?<![A-Za-z0-9_.\/\\-])\/(?:Users|home|private|var|tmp|opt|Volumes|mnt|srv|root|usr|etc|Library|Applications|System|work|workspace|media|run)\/)/gi
const PATH_BOUNDARY_WORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'been', 'being', 'but', 'by', 'can', 'could', 'did',
  'do', 'does', 'for', 'from', 'had', 'has', 'have', 'how', 'if', 'in', 'into', 'is', 'may', 'might',
  'must', 'no', 'not', 'of', 'on', 'onto', 'or', 'should', 'than', 'that', 'the', 'then', 'there',
  'this', 'those', 'to', 'via', 'was', 'were', 'what', 'when', 'where', 'which', 'while', 'who',
  'why', 'will', 'with', 'without', 'would', 'yes',
])
const PATH_TRAILING_BOUNDARIES = new Set([
  'as', 'at', 'but', 'by', 'for', 'from', 'how', 'if', 'in', 'into', 'on', 'onto', 'than',
  'that', 'then', 'to', 'via', 'when', 'where', 'which', 'while', 'who', 'why', 'with', 'without',
])
const PATH_INCOMPLETE_SEGMENTS = new Set([
  'a', 'an', 'its', 'local', 'my', 'new', 'old', 'our', 'private', 'public', 'remote', 'shared',
  'the', 'their', 'your',
])
const PATH_PROSE_AUXILIARIES = new Set([
  'am', 'appear', 'appears', 'are', 'be', 'been', 'being', 'can', 'could', 'did', 'do', 'does',
  'had', 'has', 'have', 'is', 'may', 'might', 'must', 'seem', 'seems', 'shall', 'should', 'was',
  'were', 'will', 'would',
])
const PATH_JOINERS = new Set(['and', 'or', 'for', 'the', 'a', 'an', 'of', '&'])
const POSIX_FILE_PATH = /(?<![A-Za-z0-9_.:/-])\/(?:[A-Za-z0-9._-]+\/){2,}[A-Za-z0-9._-]+\.[A-Za-z0-9_-]+/g
const LOOPBACK_URL = /https?:\/\/(?:localhost|127\.\d{1,3}\.\d{1,3}\.\d{1,3}|\[::1\])(?::\d+)?[^\s)"'<>]*/gi

function pathPattern(value) {
  let pattern = ''
  for (const character of value) {
    if (character === '/' || character === '\\') pattern += '[\\\\/]'
    else pattern += /[.*+?^${}()|[\]\\]/.test(character) ? `\\${character}` : character
  }
  return pattern
}

const PATH_TOKEN_END = /[\s。，；：！？（）［］｛｝「」『』【】《》〈〉]/
const PATH_TRAILING_PUNCTUATION = new Set(['.', ',', ';', ':', '!', '?', ')', ']', '}', '>', '"', "'", '`'])

function readPathChunk(text, from) {
  let start = from
  while (start < text.length && (text[start] === ' ' || text[start] === '\t')) start += 1
  if (start >= text.length || text[start] === '\n' || text[start] === '\r') return null
  if (PATH_TOKEN_END.test(text[start])) return { start, end: start, hardStop: true, empty: true }
  let end = start
  while (end < text.length && !PATH_TOKEN_END.test(text[end])) end += 1
  return {
    start,
    end,
    hardStop: end < text.length && /[。，；：！？（）［］｛｝「」『』【】《》〈〉]/.test(text[end]),
  }
}

const COUNTED_DELIMITERS = new Set(['(', ')', '[', ']', '{', '}', '"', "'", '`'])
const OPENING_DELIMITER = new Map([[')', '('], [']', '['], ['}', '{']])
const QUOTE_DELIMITERS = new Set(['"', "'", '`'])

function delimiterCounts(text, start, end) {
  const counts = new Map()
  for (let index = start; index < end; index += 1) {
    const character = text[index]
    if (COUNTED_DELIMITERS.has(character)) counts.set(character, (counts.get(character) || 0) + 1)
  }
  return counts
}

function unmatchedClosingDelimiter(character, counts) {
  const remaining = Math.max(0, (counts.get(character) || 0) - 1)
  counts.set(character, remaining)
  if (character === '>') return true
  const opener = OPENING_DELIMITER.get(character)
  if (opener) return (counts.get(opener) || 0) <= remaining
  if (QUOTE_DELIMITERS.has(character)) return remaining % 2 === 0
  return false
}

function trimPathToken(text, pathStart, token) {
  if (token.empty) return token
  let coreEnd = token.end
  let hardStop = token.hardStop
  if (coreEnd <= token.start || !PATH_TRAILING_PUNCTUATION.has(text[coreEnd - 1])) {
    return { ...token, coreEnd, hardStop }
  }
  const counts = delimiterCounts(text, pathStart, token.end)
  while (coreEnd > token.start && PATH_TRAILING_PUNCTUATION.has(text[coreEnd - 1])) {
    const character = text[coreEnd - 1]
    const closing = character === ')' || character === ']' || character === '}' || character === '>'
      || QUOTE_DELIMITERS.has(character)
    if (closing && !unmatchedClosingDelimiter(character, counts)) break
    coreEnd -= 1
    hardStop = true
  }
  return { ...token, coreEnd, hardStop }
}

function pathTokenInfo(text, pathStart, token) {
  if (!token || token.empty) return token
  const clean = text.slice(token.start, token.coreEnd)
  const segments = clean.split(/[\\/]/).filter(Boolean)
  const lastSegment = segments.at(-1) ?? ''
  const lastWord = lastSegment.replace(/^\(+/, '').replace(/\)+$/, '')
  const firstSegment = segments[0] ?? ''
  const pathSegments = firstSegment.toLowerCase() === 'file:' ? segments.slice(1) : segments
  return {
    ...token,
    clean,
    cleanLower: clean.toLowerCase(),
    hasSlash: /[\\/]/.test(clean),
    hasExtension: /^[^.].*\.[A-Za-z0-9_-]{1,16}$/.test(lastSegment),
    endsWithSlash: /[\\/]$/.test(clean),
    startsUpperCase: /^[A-Z]/.test(clean.replace(/^\(+/, '')),
    isParenthetical: /^\([^()]+\)$/.test(clean) && !/[\\/]/.test(clean),
    isSimpleWord: /^[A-Za-z][A-Za-z'-]*$/.test(clean),
    isJoiner: PATH_JOINERS.has(clean),
    isBoundary: PATH_BOUNDARY_WORDS.has(clean.toLowerCase()),
    lastWord,
    isAllCaps: lastWord.length > 1 && lastWord === lastWord.toUpperCase() && /[A-Z]/.test(lastWord),
    lastWordCapitalized: /^[A-Z]/.test(lastWord),
    lastWordLower: lastWord.toLowerCase(),
    firstSegmentCapitalized: /^[A-Z]/.test(firstSegment),
    segmentCount: pathSegments.length,
  }
}

function nextPathToken(text, from, pathStart) {
  const chunk = readPathChunk(text, from)
  if (!chunk || chunk.empty) return chunk
  return pathTokenInfo(text, pathStart, trimPathToken(text, pathStart, chunk))
}

function isTrailingBoundary(token) {
  return Boolean(token && !token.empty && token.isBoundary && PATH_TRAILING_BOUNDARIES.has(token.cleanLower))
}

function isTerminalTrailingBoundary(token, afterToken) {
  return isTrailingBoundary(token) && Boolean(token.hardStop || !afterToken || afterToken.empty)
}

function pathContinuationAfter(after, afterAfter) {
  if (!after || after.empty) return false
  if (after.hasSlash || after.hasExtension) return true
  if (isTerminalTrailingBoundary(after, afterAfter)) return true
  if (after.isParenthetical) return !afterAfter || afterAfter.empty || isTerminalTrailingBoundary(afterAfter, null)
  return Boolean(after.isSimpleWord && afterAfter && isTerminalTrailingBoundary(afterAfter, null))
}

function openSegmentContinuation(after, afterAfter) {
  return pathContinuationAfter(after, afterAfter)
    || Boolean(after && !after.empty && (
      after.hardStop || (after.isSimpleWord && afterAfter && isTerminalTrailingBoundary(afterAfter, null))
    ))
}

function isProseAuxiliary(token) {
  return Boolean(token && !token.empty && token.isSimpleWord && PATH_PROSE_AUXILIARIES.has(token.cleanLower))
}

function startsProseClause(after, afterAfter) {
  return isProseAuxiliary(after)
    || Boolean(after && after.isSimpleWord && !after.isBoundary && isProseAuxiliary(afterAfter))
}

function shouldContinueAfterJoiner(current, joiner, after, afterAfter) {
  if (!after || after.empty) return false
  if (after.hasSlash) return current.lastWordCapitalized && after.firstSegmentCapitalized
  if (after.hasExtension) return true
  if (!['and', 'of', 'or', '&'].includes(joiner.cleanLower)) return false
  if (!current.lastWordCapitalized) return false
  if (after.startsUpperCase) return !startsProseClause(afterAfter, null)
  return joiner.cleanLower === 'and' && after.isSimpleWord && !after.isBoundary
    && Boolean(afterAfter && isTrailingBoundary(afterAfter))
}

function shouldContinuePath(current, next, after, afterAfter, joinerBase, openSegment) {
  if (!next || next.empty) return false
  if (current.hasExtension && !current.endsWithSlash) return false
  if (next.isJoiner) return shouldContinueAfterJoiner(current, next, after, afterAfter)
  if (next.isBoundary) return false
  if (next.isParenthetical) {
    if (!after || after.empty) return Boolean(next.hardStop)
    return pathContinuationAfter(after, afterAfter)
  }
  if (next.hasSlash || next.hasExtension) return true
  if (next.startsUpperCase) {
    if (current.previousWasJoiner || PATH_INCOMPLETE_SEGMENTS.has(current.lastWordLower)) return true
    return current.lastWordCapitalized && pathContinuationAfter(after, afterAfter)
      || Boolean(current.lastWordCapitalized && !next.isAllCaps && current.segmentCount <= 2)
      || Boolean(current.lastWordCapitalized && !next.isAllCaps && !startsProseClause(after, afterAfter)
        && (!after || after.empty || isTrailingBoundary(after)))
  }
  if (!next.isSimpleWord) return false
  if (joinerBase) return true
  if (PATH_INCOMPLETE_SEGMENTS.has(current.lastWordLower)) return true
  if (isTerminalTrailingBoundary(after, afterAfter)) return true
  return Boolean(openSegment && (next.hardStop || pathContinuationAfter(after, afterAfter)))
}

function scanPathEnd(text, start) {
  let current = nextPathToken(text, start, start)
  if (!current || current.empty) return start
  let end = current.coreEnd
  let previousWasJoiner = false
  let joinerBase = false
  let openSegment = false
  while (true) {
    if (current.hasExtension && !current.endsWithSlash) break
    if (current.hardStop) break
    const next = nextPathToken(text, end, start)
    if (!next || next.empty) break
    const after = nextPathToken(text, next.end, start)
    const afterAfter = after && !after.empty ? nextPathToken(text, after.end, start) : null
    if (!shouldContinuePath({ ...current, previousWasJoiner }, next, after, afterAfter, joinerBase, openSegment)) break
    if (next.isJoiner) {
      joinerBase = current.lastWordCapitalized
      previousWasJoiner = true
      openSegment = false
    } else {
      if (next.hasSlash || next.hasExtension || next.isParenthetical) openSegment = false
      else if (joinerBase) openSegment = false
      else if (PATH_INCOMPLETE_SEGMENTS.has(current.lastWordLower) || openSegment) {
        openSegment = openSegmentContinuation(after, afterAfter)
      } else openSegment = false
      previousWasJoiner = false
      joinerBase = false
    }
    current = next
    end = current.coreEnd
  }
  return end
}

function redactKnownPaths(text) {
  const pattern = new RegExp(KNOWN_PATH_START.source, 'gi')
  let cursor = 0
  let output = ''
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
    if (match.index < cursor) continue
    const start = match.index
    const end = Math.max(start + 1, scanPathEnd(text, start))
    output += text.slice(cursor, start) + '[local-path]'
    cursor = end
    pattern.lastIndex = end
  }
  return output + text.slice(cursor)
}

export function safeText(value, max = 4000, { allowNewlines = true, localPaths = [] } = {}) {
  if (typeof value !== 'string') return ''
  let text = value.replace(/\r\n?/g, '\n')
  for (const raw of Array.isArray(localPaths) ? localPaths : []) {
    const local = typeof raw === 'string' ? raw.trim() : ''
    if (local.length < 3 || local === '/' || /^[A-Za-z]:[\\/]*$/.test(local)) continue
    text = text.replace(new RegExp(pathPattern(local), 'gi'), '[local-path]')
  }
  text = text
    .replace(CONTROL, '')
    .replace(LOOPBACK_URL, '[local-url]')
  text = redactKnownPaths(text)
  text = text.replace(POSIX_FILE_PATH, '[local-path]')
  if (!allowNewlines) text = text.replace(/\n+/g, ' ')
  return text.length > max ? text.slice(0, max) : text
}

export function oneLine(value, max = 200, options = {}) {
  return safeText(value, max, { ...options, allowNewlines: false }).trim()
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

export function relativeFindingPath(fileName, workspacePath = null) {
  if (typeof fileName !== 'string' || !fileName.trim()) return 'General'
  const normalized = fileName.trim().replace(/\\/g, '/')
  if (workspacePath && (path.isAbsolute(fileName) || /^[a-zA-Z]:[\\/]/.test(fileName))) {
    try {
      const relative = path.relative(workspacePath, path.resolve(fileName)).replace(/\\/g, '/')
      if (relative && !relative.startsWith('..') && !path.isAbsolute(relative)) return normalizeRelativePath(relative)
    } catch { /* fall through to the basename */ }
    return normalizeRelativePath(path.posix.basename(normalized))
  }
  return normalizeRelativePath(normalized)
}

export function cleanFinding(finding, { workspacePath = null } = {}) {
  if (!isRecord(finding)) return null
  const options = workspacePath ? { localPaths: [workspacePath] } : {}
  const severity = normalizeSeverity(finding.severity)
  const line = Number.isSafeInteger(finding.line) && finding.line > 0 ? finding.line : null
  const title = oneLine(finding.title ?? 'Review finding', 240, options) || 'Review finding'
  const body = safeText(typeof finding.body === 'string' ? finding.body : typeof finding.comment === 'string' ? finding.comment : '', LIMITS.findingBody, options)
  const file = relativeFindingPath(finding.file ?? finding.fileName ?? 'General', workspacePath)
  const category = oneLine(finding.category ?? 'Potential Issue', 80, options) || 'Potential Issue'
  const id = typeof finding.id === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(finding.id) ? finding.id : null
  const codegenInstructions = typeof finding.codegenInstructions === 'string'
    ? safeText(finding.codegenInstructions, 4000, options) : ''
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
    ...(typeof finding.url === 'string' && /^https?:\/\//i.test(finding.url) ? { url: safeText(finding.url, 2000, options) } : {}),
    replies: Array.isArray(finding.replies)
      ? finding.replies.slice(0, LIMITS.replies).map(reply => safeText(typeof reply === 'string' ? reply : String(reply ?? ''), LIMITS.reply, options))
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

function hostParts(value) {
  if (value.startsWith('[')) {
    const end = value.indexOf(']')
    if (end < 0) return { hostname: value, port: '' }
    return { hostname: value.slice(1, end), port: value.slice(end + 1) }
  }
  const colon = value.lastIndexOf(':')
  if (colon > 0 && value.indexOf(':') === colon) {
    return { hostname: value.slice(0, colon), port: value.slice(colon) }
  }
  return { hostname: value, port: '' }
}

/** Canonical lowercase host with an optional port and no trailing hostname dots. */
export function canonicalHost(raw) {
  const value = String(raw ?? '').trim().toLowerCase()
  if (!value) return ''
  if (value.startsWith('[')) {
    const end = value.indexOf(']')
    if (end < 0) return value
    const hostname = value.slice(1, end).replace(/\.+$/, '')
    return `[${hostname}]${value.slice(end + 1)}`
  }
  const { hostname, port } = hostParts(value)
  return `${hostname.replace(/\.+$/, '')}${port}`
}

function ipv4Number(part) {
  if (/^0x[0-9a-f]+$/i.test(part)) return Number.parseInt(part.slice(2), 16)
  if (/^0[0-7]+$/.test(part)) return Number.parseInt(part, 8)
  if (/^(?:0|[1-9]\d*)$/.test(part)) return Number(part)
  return null
}

function legacyIPv4(host) {
  const parts = host.split('.')
  if (parts.length < 1 || parts.length > 4 || parts.some(part => !part)) return null
  const numbers = parts.map(ipv4Number)
  if (numbers.some(number => number === null || !Number.isSafeInteger(number) || number < 0)) return null
  const last = numbers.pop()
  if (numbers.some(number => number >= 256) || last >= 256 ** (5 - parts.length)) return null
  let value = last
  for (let index = 0; index < numbers.length; index += 1) {
    value += numbers[index] * 2 ** (8 * (3 - index))
  }
  return value
}

/**
 * Reject DNS names, shorthand IPv4 and IPv6 forms that resolve to loopback.
 * Ports, brackets and trailing hostname dots are normalized before checking.
 */
export function isLoopbackHost(host) {
  const canonical = canonicalHost(host)
  if (!canonical) return false
  const name = hostParts(canonical).hostname.replace(/\.+$/, '')
  if (name === 'localhost' || name.endsWith('.localhost')) return true
  const ipv4 = legacyIPv4(name)
  if (ipv4 !== null && (ipv4 >>> 24) === 127) return true
  if (!name.includes(':')) return false
  try {
    const normalized = new URL(`http://[${name.replace(/%.*$/, '')}]/`).hostname.slice(1, -1)
    if (normalized === '::1') return true
    if (/^::(?:ffff:)?7f[0-9a-f]{2}:[0-9a-f]{1,4}$/.test(normalized)) return true
  } catch { /* not an IPv6 literal */ }
  return false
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
