import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import zlib from 'node:zlib'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
let DatabaseSync = null
try {
  ({ DatabaseSync } = require('node:sqlite'))
} catch { /* SQLite adapters turn off gracefully when the host Node omits node:sqlite. */ }

export const HOUR_MS = 3_600_000
export const ACTIVE_WINDOW_MS = 10 * 60_000
export const DEFAULT_WINDOW_HOURS = 72
export const MAX_WINDOW_HOURS = 24 * 30
export const DEFAULT_LIMIT = 120
export const MAX_LIMIT = 300
export const MAX_SCAN_FILES = 120
export const MAX_FILE_BYTES = 48 * 1024 * 1024
export const MAX_PROMPT = 4000
export const MAX_PREVIEW = 600
export const MAX_TOOLS = 8
export const MAX_HINT = 80
export const MAX_NAME = 80
export const SCAN_CACHE_MS = 5000
export const UNKNOWN_PROJECT = Object.freeze({ id: 'unknown', name: 'Unknown' })
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
const MAX_ZSTD_OFFSETS = 16_384
const MAX_ZSTD_ATTEMPTS = 32_768
const TOOL_HINT_KEYS = ['description', 'cmd', 'command', 'path', 'file_path', 'filePath', 'file', 'query', 'pattern', 'url', 'target', 'expression', 'prompt', 'message']
const PATH_RE = /^(?:[A-Za-z]:[\\/]|\\\\|\/|[^<>|:*?"\r\n]+[\\/])/
const CONTROL_TEXT_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g

export const AGENT_META = Object.freeze({
  codex: { name: 'Codex', kind: 'cli' },
  claude: { name: 'Claude Code', kind: 'cli' },
  gemini: { name: 'Gemini', kind: 'cli' },
  qwen: { name: 'Qwen Code', kind: 'cli' },
  dsh: { name: 'DSH', kind: 'cli' },
  zcode: { name: 'ZCode', kind: 'cli' },
  opencode: { name: 'OpenCode', kind: 'cli' },
  qoder: { name: 'Qoder', kind: 'ide' },
  trae: { name: 'Trae', kind: 'ide' },
  cursor: { name: 'Cursor', kind: 'ide' },
  windsurf: { name: 'Windsurf', kind: 'ide' },
  kiro: { name: 'Kiro', kind: 'ide' },
  code: { name: 'VS Code', kind: 'ide' },
  cline: { name: 'Cline', kind: 'extension' },
  roo: { name: 'Roo Code', kind: 'extension' },
  kilo: { name: 'Kilo Code', kind: 'extension' },
  zed: { name: 'Zed', kind: 'ide' },
  antigravity: { name: 'Antigravity', kind: 'cli' },
  generic: { name: 'Agent', kind: 'generic' },
  runtime: { name: 'Client', kind: 'runtime' },
})

export const CLIENT_TO_AGENT = Object.freeze({
  codex: 'codex',
  'codex-desktop': 'codex',
  claude: 'claude',
  gemini: 'gemini',
  qwen: 'qwen',
  dsh: 'dsh',
  zcode: 'zcode',
  opencode: 'opencode',
  qoder: 'qoder',
  'qoder-cn': 'qoder',
  trae: 'trae',
  cursor: 'cursor',
  windsurf: 'windsurf',
  kiro: 'kiro',
  code: 'code',
  cline: 'cline',
  roo: 'roo',
  kilo: 'kilo',
  zed: 'zed',
})

export const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)
export const numberOrZero = value => Number.isFinite(value) && value >= 0 ? value : 0

export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

export function sanitizeText(value, max) {
  const text = String(value ?? '').replace(CONTROL_TEXT_RE, '')
  return text.length > max ? text.slice(0, max) : text
}

export function squash(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim()
}

export function clip(value, max) {
  const text = squash(String(value ?? '').replace(CONTROL_TEXT_RE, ''))
  return text.length > max ? `${text.slice(0, Math.max(0, max - 1)).trimEnd()}…` : text
}

export function clipHint(value) {
  const line = String(value ?? '').split(/\r?\n/).find(row => row.trim()) ?? ''
  return clip(line, MAX_HINT)
}

export function cleanMarkdown(value, max = MAX_PREVIEW) {
  let text = String(value ?? '')
  text = text.replace(/```[\s\S]*?```/g, ' ')
  text = text.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
  text = text.replace(/^[ \t]*#{1,6}[ \t]+/gm, '')
  text = text.replace(/^[ \t]*[-*+][ \t]+/gm, '')
  text = text.replace(/^[ \t]*\d+[.)][ \t]+/gm, '')
  text = text.replace(/[`*_~>]+/g, ' ')
  return clip(text, max)
}

export function firstMeaningfulLine(value, max = MAX_NAME) {
  const lines = String(value ?? '').split(/\r?\n/)
  for (let line of lines) {
    line = line.replace(/^[ \t]*(?:#{1,6}|[-*+]|\d+[.)])[ \t]+/, '').replace(/^[>*\s]+/, '').trim()
    if (line.length >= 2) return clip(line, max)
  }
  return ''
}

function stripTagBlocks(text, tag) {
  return text.replace(new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}>`, 'gi'), ' ')
}

function extractTagContents(text, tag) {
  const match = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i').exec(text)
  return match ? match[1] : ''
}

export function stripPromptWrappers(value) {
  let text = String(value ?? '')
  const instruction = extractTagContents(text, 'user_instruction')
  if (instruction.trim()) return instruction
  text = text.replace(/^# AGENTS\.md instructions[^\n]*\n?/i, '')
  text = stripTagBlocks(text, 'INSTRUCTIONS')
  for (const tag of ['environment_context', 'permissions instructions', 'skills_instructions', 'system-reminder', 'workspace_context', 'command-name', 'local-command-caveat']) {
    text = stripTagBlocks(text, tag)
  }
  return text.trim()
}

export function extractTaskPayload(value) {
  const text = String(value ?? '').trim()
  if (!/^Message Type:/i.test(text)) return text
  const payload = /(?:^|\n)Payload:\s*\n?([\s\S]*)$/i.exec(text)
  return payload ? payload[1].trim() : text
}

export function parseTime(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value <= 0 ? 0 : value < 1e12 ? Math.round(value * 1000) : Math.round(value)
  }
  if (typeof value !== 'string' || !value.trim()) return 0
  const numeric = Number(value)
  if (Number.isFinite(numeric) && numeric > 0) return numeric < 1e12 ? Math.round(numeric * 1000) : Math.round(numeric)
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : 0
}

export function parseJsonArg(value) {
  if (isRecord(value)) return value
  if (typeof value !== 'string') return null
  try {
    const parsed = JSON.parse(value)
    return isRecord(parsed) ? parsed : null
  } catch {
    return null
  }
}

export function basenameHint(value) {
  const text = squash(value)
  const trimmed = text.replace(/[\\/]+$/, '')
  const parts = trimmed.split(/[\\/]/).filter(Boolean)
  return parts.at(-1) ?? text
}

export function toolHint(name, input) {
  const tool = String(name ?? '')
  if (typeof input === 'string') {
    if (/apply_patch|patch/i.test(tool)) {
      const file = /^\*\*\* (?:Add|Update|Delete) File:\s*(.+)$/m.exec(input)
      if (file) return clipHint(basenameHint(file[1]))
    }
    const parsed = parseJsonArg(input)
    if (parsed) return toolHint(tool, parsed)
    return clipHint(input)
  }
  if (!isRecord(input)) return ''
  for (const key of TOOL_HINT_KEYS) {
    const value = input[key]
    if (typeof value !== 'string' || !value.trim()) continue
    const text = squash(value)
    if (key === 'path' || key === 'file_path' || key === 'filePath' || key === 'file' || PATH_RE.test(text)) {
      return clipHint(basenameHint(text))
    }
    return clipHint(text)
  }
  if (Array.isArray(input.argv)) return clipHint(input.argv.join(' '))
  if (Array.isArray(input.command)) return clipHint(input.command.join(' '))
  if (typeof input.command === 'string') return clipHint(input.command)
  return ''
}

export function normalizeTokens(raw) {
  if (!isRecord(raw)) return null
  const input = numberOrZero(raw.input_tokens ?? raw.inputTokens ?? raw.input)
  const output = numberOrZero(raw.output_tokens ?? raw.outputTokens ?? raw.output)
  const reasoning = numberOrZero(raw.reasoning_output_tokens ?? raw.reasoning_tokens ?? raw.reasoningTokens ?? raw.reasoning)
  const cached = numberOrZero(raw.cached_input_tokens ?? raw.cache_read_input_tokens ?? raw.cacheReadTokens ?? raw.cacheRead ?? raw.cached)
  const reported = numberOrZero(raw.total_tokens ?? raw.totalTokens ?? raw.computed_total_tokens ?? raw.provider_total_tokens ?? raw.total)
  if (!input && !output && !reasoning && !cached && !reported) return null
  return { input, output, reasoning, cached, total: Math.max(reported, input + output) }
}

export function addTokens(current, raw) {
  if (!isRecord(raw)) return current
  const input = numberOrZero(raw.input_tokens ?? raw.inputTokens ?? raw.input)
  const output = numberOrZero(raw.output_tokens ?? raw.outputTokens ?? raw.output)
  const reasoning = numberOrZero(raw.reasoning_output_tokens ?? raw.reasoning_tokens ?? raw.reasoningTokens ?? raw.reasoning)
  const cached = numberOrZero(raw.cached_input_tokens ?? raw.cache_read_input_tokens ?? raw.cacheReadTokens ?? raw.cacheRead ?? raw.cached)
  const reported = numberOrZero(raw.total_tokens ?? raw.totalTokens ?? raw.computed_total_tokens ?? raw.total)
  if (!input && !output && !reasoning && !cached && !reported) return current
  const total = Math.max(reported, input + output)
  if (!current) return { input, output, reasoning, cached, total }
  return {
    input: current.input + input,
    output: current.output + output,
    reasoning: current.reasoning + reasoning,
    cached: current.cached + cached,
    total: current.total + total,
  }
}

export function emptyCounts() {
  return { total: 0, subagents: 0, running: 0, waiting: 0, failed: 0, done: 0, interrupted: 0, idle: 0 }
}

export function addCounts(counts, node) {
  counts.total++
  if (node.role === 'subagent') counts.subagents++
  if (Object.hasOwn(counts, node.status)) counts[node.status]++
  return counts
}

export function contentText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const part of content) {
    if (typeof part === 'string') parts.push(part)
    else if (isRecord(part) && typeof part.text === 'string' && ['input_text', 'output_text', 'text'].includes(part.type ?? 'text')) parts.push(part.text)
  }
  return parts.join('\n\n')
}

export function toolStatusFromOutput(output) {
  if (isRecord(output)) {
    if (output.isError === true || output.is_error === true || output.error) return 'error'
    return 'done'
  }
  if (typeof output === 'string') {
    const trimmed = output.trim()
    if (/^\s*\{/.test(trimmed)) {
      const parsed = parseJsonArg(trimmed)
      if (parsed && (parsed.isError === true || parsed.is_error === true || Boolean(parsed.error) || parsed.ok === false)) return 'error'
      if (parsed && parsed.ok === true) return 'done'
    }
    if (/^(error|failed|exception)\b/i.test(trimmed)) return 'error'
  }
  return 'done'
}

/** Reject Windows UNC/device paths before any filesystem probe can reach SMB. */
export function isLocalSessionPath(value, platform = process.platform) {
  if (typeof value !== 'string' || !value || value.includes('\0')) return false
  if (platform !== 'win32') return true
  return !/^[\\/]{2}/.test(value) && !/^[\\/]\?\?[\\/]/.test(value)
}

export function projectIdentity(cwd, cache) {
  if (!cwd || typeof cwd !== 'string' || cwd.startsWith('opaque:') || !isLocalSessionPath(cwd)) return UNKNOWN_PROJECT
  const normalized = path.resolve(cwd)
  if (cache.has(normalized)) return cache.get(normalized)
  let root = normalized
  let cursor = normalized
  for (let depth = 0; depth < 10; depth++) {
    if (fs.existsSync(path.join(cursor, '.git'))) {
      root = cursor
      break
    }
    const parent = path.dirname(cursor)
    if (parent === cursor) break
    cursor = parent
  }
  let canonical = root
  try { canonical = fs.realpathSync(root) } catch { /* Keep the resolved path when it no longer exists. */ }
  const name = path.basename(canonical) || canonical.split(/[\\/]/).filter(Boolean).at(-1) || 'Workspace'
  // Windows paths are case-insensitive by default. On POSIX systems two
  // directories that differ only by case are distinct projects and must not
  // share one graph identity.
  const identityKey = process.platform === 'win32' ? canonical.toLowerCase() : canonical
  const identity = { id: crypto.createHash('sha1').update(identityKey).digest('hex').slice(0, 16), name }
  cache.set(normalized, identity)
  return identity
}

export function projectForNode(node, cache) {
  if (node.projectKey) {
    if (String(node.projectKey).startsWith('opaque:')) {
      return {
        id: crypto.createHash('sha1').update(String(node.projectKey)).digest('hex').slice(0, 16),
        name: node.projectName || node.projectKey.slice(7, 13) || 'Workspace',
      }
    }
    return projectIdentity(String(node.projectKey), cache)
  }
  if (node.projectName) {
    return {
      id: crypto.createHash('sha1').update(String(node.projectName)).digest('hex').slice(0, 16),
      name: node.projectName,
    }
  }
  return UNKNOWN_PROJECT
}

const compareWorstFirst = (left, right) => left.mtimeMs - right.mtimeMs || right.file.localeCompare(left.file)

function offerCandidate(heap, candidate, limit) {
  if (limit <= 0) return
  if (heap.length < limit) {
    heap.push(candidate)
    let index = heap.length - 1
    while (index > 0) {
      const parent = (index - 1) >> 1
      if (compareWorstFirst(heap[index], heap[parent]) >= 0) break
      const current = heap[index]
      heap[index] = heap[parent]
      heap[parent] = current
      index = parent
    }
    return
  }
  if (compareWorstFirst(candidate, heap[0]) <= 0) return
  heap[0] = candidate
  let index = 0
  while (true) {
    const left = index * 2 + 1
    const right = left + 1
    let worst = index
    if (left < heap.length && compareWorstFirst(heap[left], heap[worst]) < 0) worst = left
    if (right < heap.length && compareWorstFirst(heap[right], heap[worst]) < 0) worst = right
    if (worst === index) break
    const current = heap[index]
    heap[index] = heap[worst]
    heap[worst] = current
    index = worst
  }
}

export function walkFiles(root, matcher, out = [], depth = 0, maxFiles = MAX_SCAN_FILES * 8) {
  const limit = Number.isFinite(maxFiles) ? Math.max(0, Math.floor(maxFiles)) : MAX_SCAN_FILES * 8
  const remaining = limit - out.length
  if (remaining <= 0 || depth > 8) return out
  const best = []
  const visit = (directory, level) => {
    let handle
    try { handle = fs.opendirSync(directory) } catch { return }
    try {
      while (true) {
        let entry
        try { entry = handle.readSync() } catch { break }
        if (!entry) break
        const file = path.join(directory, entry.name)
        if (entry.isDirectory()) {
          if (level < 8) visit(file, level + 1)
          continue
        }
        if (!entry.isFile() || !matcher(entry.name)) continue
        let stat
        try { stat = fs.statSync(file) } catch { continue }
        if (stat.isFile()) offerCandidate(best, { file, mtimeMs: stat.mtimeMs }, remaining)
      }
    } finally {
      try { handle.closeSync() } catch {}
    }
  }
  visit(root, depth)
  best.sort(compareWorstFirst).reverse()
  for (const row of best) out.push(row.file)
  return out
}

function listRootFiles(root) {
  const rows = []
  for (const file of walkFiles(root, () => true, [], 0, MAX_SCAN_FILES * 8)) {
    let stat
    try { stat = fs.statSync(file) } catch { continue }
    if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_FILE_BYTES) continue
    rows.push({ path: file, mtimeMs: stat.mtimeMs, size: stat.size })
  }
  return rows
}

function refreshHotFiles(rows, now) {
  const cutoff = now - 5 * 60_000
  const newest = [...rows].sort((left, right) => right.mtimeMs - left.mtimeMs).slice(0, 6)
  const hot = new Set(newest.map(row => row.path))
  for (const row of rows) if (row.mtimeMs >= cutoff) hot.add(row.path)
  for (const file of hot) {
    const row = rows.find(entry => entry.path === file)
    if (!row) continue
    try {
      const stat = fs.statSync(file)
      row.mtimeMs = stat.mtimeMs
      row.size = stat.size
    } catch { /* deleted files are filtered by mtime later */ }
  }
  return rows
}

export function collectRecentFiles(roots, matcher, { windowHours, limit, now, cap: maxCap = MAX_SCAN_FILES, minFiles = 40, fileListCache } = {}) {
  const seen = new Set()
  const rows = []
  for (const root of roots) {
    if (!root) continue
    const listed = fileListCache
      ? refreshHotFiles(fileListCache.get(root, now, () => listRootFiles(root)), now)
      : listRootFiles(root)
    for (const row of listed) {
      if (!Number.isFinite(row.size) || row.size <= 0 || row.size > MAX_FILE_BYTES) continue
      if (!matcher(path.basename(row.path))) continue
      const resolved = path.resolve(row.path)
      if (seen.has(resolved)) continue
      seen.add(resolved)
      rows.push({ path: resolved, mtimeMs: row.mtimeMs, size: row.size })
    }
  }
  rows.sort((left, right) => right.mtimeMs - left.mtimeMs)
  const cutoff = now - (windowHours ?? DEFAULT_WINDOW_HOURS) * HOUR_MS
  const fresh = rows.filter(row => row.mtimeMs >= cutoff)
  const minimum = Math.max(1, Math.min(maxCap, minFiles))
  const cap = Math.min(maxCap, Math.max(minimum, Math.min(200, Math.ceil((limit ?? DEFAULT_LIMIT) * 1.5))))
  if (fresh.length > 0) return fresh.slice(0, cap)
  return rows.slice(0, Math.min(cap, 12))
}

export function decompressZstdFrames(buffer) {
  if (typeof zlib.zstdDecompressSync !== 'function' || !Buffer.isBuffer(buffer) || !buffer.length) return null
  if (buffer.length > MAX_FILE_BYTES) return null
  const maxOutput = MAX_FILE_BYTES
  if (buffer.length >= 4 && !buffer.subarray(0, 4).equals(ZSTD_MAGIC)) {
    try { return zlib.zstdDecompressSync(buffer, { maxOutputLength: maxOutput }) } catch { return null }
  }
  const offsets = []
  let from = 0
  while (from <= buffer.length - 4) {
    const index = buffer.indexOf(ZSTD_MAGIC, from)
    if (index < 0) break
    offsets.push(index)
    if (offsets.length > MAX_ZSTD_OFFSETS) return null
    from = index + 4
  }
  if (!offsets.length) return null
  const chunks = []
  let total = 0
  let index = 0
  let frames = 0
  let attempts = 0
  while (index < offsets.length && frames < 24_000) {
    let matched = false
    for (let next = index + 1; next <= offsets.length; next++) {
      const start = offsets[index]
      const end = next < offsets.length ? offsets[next] : buffer.length
      if (end <= start) continue
      if (++attempts > MAX_ZSTD_ATTEMPTS) return null
      try {
        const output = zlib.zstdDecompressSync(buffer.subarray(start, end), { maxOutputLength: Math.max(1, maxOutput - total) })
        chunks.push(output)
        total += output.length
        if (total > maxOutput) return null
        frames++
        index = next
        matched = true
        break
      } catch { /* The magic may occur inside a compressed frame; extend the slice. */ }
      if (next - index > 64) break
    }
    if (!matched) index++
  }
  if (!chunks.length || total === 0) return null
  return Buffer.concat(chunks).toString('utf8')
}

export function readSessionText(file) {
  try {
    const stat = fs.statSync(file)
    if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_FILE_BYTES) return null
  } catch { return null }
  let buffer
  try { buffer = fs.readFileSync(file) } catch { return null }
  if (buffer.length > MAX_FILE_BYTES) return null
  if (/\.zst(?:d)?$/i.test(file)) return decompressZstdFrames(buffer)
  return buffer.toString('utf8')
}

function hasActiveStatus(value) {
  if (Array.isArray(value)) return value.some(hasActiveStatus)
  if (value === null || typeof value !== 'object') return false
  if (typeof value.id === 'string' && typeof value.role === 'string') {
    return value.status === 'running' || value.status === 'waiting'
  }
  return hasActiveStatus(value.node)
}

export function makeFileCache(limit = 2000) {
  const cache = new Map()
  return {
    parse(file, mtimeMs, size, parseFn, nowMs = null) {
      const now = Number.isFinite(nowMs) ? nowMs : null
      const hit = cache.get(file)
      if (hit && hit.mtimeMs === mtimeMs && hit.size === size
        && (now === null || hit.expiresAt === null || now < hit.expiresAt)) return hit.value
      const value = parseFn()
      const expiresAt = hasActiveStatus(value) && Number.isFinite(mtimeMs) && mtimeMs > 0
        ? Math.floor(mtimeMs + ACTIVE_WINDOW_MS) + 1
        : null
      cache.set(file, { mtimeMs, size, value, expiresAt })
      if (cache.size > limit) cache.delete(cache.keys().next().value)
      return value
    },
  }
}

export function makeFileListCache(ttlMs = 3000) {
  const cache = new Map()
  return {
    get(key, now, load) {
      const hit = cache.get(key)
      if (hit && now - hit.at >= 0 && now - hit.at < ttlMs) return hit.value
      const value = load()
      cache.set(key, { at: now, value })
      if (cache.size > 128) cache.delete(cache.keys().next().value)
      return value
    },
  }
}

export function readJsonFile(file, maxBytes = 2 * 1024 * 1024) {
  try {
    const stat = fs.statSync(file)
    if (!stat.isFile() || stat.size > maxBytes) return null
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

export function openSqlite(file) {
  if (!DatabaseSync || !file) return null
  try {
    if (!fs.existsSync(file)) return null
    const db = new DatabaseSync(file, { readOnly: true })
    return db
  } catch {
    return null
  }
}

export function safeAll(db, sql, ...params) {
  try { return db.prepare(sql).all(...params) } catch { return [] }
}

export function safeGet(db, sql, ...params) {
  try { return db.prepare(sql).get(...params) } catch { return undefined }
}

export function closeQuietly(db) {
  try { db?.close?.() } catch { /* ignore */ }
}

export function sqliteTables(db) {
  return safeAll(db, "select name from sqlite_master where type='table'").map(row => String(row.name))
}

export function normalizeAgentNode(raw, fallback) {
  const identifier = (value, max) => sanitizeText(String(value ?? ''), max).trim()
  const source = identifier(raw.source || fallback.source || 'unknown', 64) || 'unknown'
  const status = ['running', 'waiting', 'done', 'failed', 'interrupted', 'idle'].includes(raw.status) ? raw.status : 'done'
  return {
    id: identifier(raw.id, 300),
    parentId: raw.parentId ? identifier(raw.parentId, 300) : null,
    rootId: identifier(raw.rootId || raw.parentId || raw.id, 300),
    projectKey: raw.projectKey ? identifier(raw.projectKey, 4096) : '',
    ...(raw.projectName ? { projectName: identifier(raw.projectName, 120) } : {}),
    name: clip(raw.name || raw.agentName || fallback.agentName || 'Session', MAX_NAME),
    role: raw.role === 'subagent' ? 'subagent' : 'main',
    agentType: clip(raw.agentType || (raw.role === 'subagent' ? 'subagent' : 'main'), 64),
    ...(raw.nickname ? { nickname: clip(raw.nickname, 64) } : {}),
    ...(raw.agentPath ? { agentPath: sanitizeText(raw.agentPath, 160) } : {}),
    source,
    agent: identifier(raw.agent || fallback.agent || source, 64),
    agentName: clip(raw.agentName || fallback.agentName || source, 120),
    capability: raw.capability === 'runtime' ? 'runtime' : 'sessions',
    model: clip(raw.model || 'unknown', 200),
    status,
    activity: isRecord(raw.activity)
      ? {
        ...(typeof raw.activity.kind === 'string' ? { kind: sanitizeText(raw.activity.kind, 32).trim() } : {}),
        ...(typeof raw.activity.tool === 'string' ? { tool: clip(raw.activity.tool, 64) } : {}),
        ...(typeof raw.activity.hint === 'string' ? { hint: clipHint(raw.activity.hint) } : {}),
        ...(typeof raw.activity.label === 'string' ? { label: clip(raw.activity.label, 160) } : {}),
        ...(Number.isFinite(raw.activity.at) ? { at: raw.activity.at } : {}),
      }
      : { kind: 'idle' },
    prompt: sanitizeText(raw.prompt ?? '', MAX_PROMPT),
    preview: cleanMarkdown(raw.preview ?? '', MAX_PREVIEW),
    startedAt: Number.isFinite(raw.startedAt) ? raw.startedAt : null,
    endedAt: Number.isFinite(raw.endedAt) ? raw.endedAt : null,
    durationMs: Number.isFinite(raw.durationMs) ? raw.durationMs : null,
    tokens: raw.tokens ? normalizeTokens(raw.tokens) : null,
    tools: Array.isArray(raw.tools) ? raw.tools.slice(-MAX_TOOLS).map(tool => ({
      name: clip(tool?.name || 'tool', 64),
      ...(tool?.hint ? { hint: clipHint(tool.hint) } : {}),
      status: ['running', 'error', 'done'].includes(tool?.status) ? tool.status : 'done',
      ...(Number.isFinite(tool?.at) ? { at: tool.at } : {}),
    })) : [],
    toolCount: Number.isFinite(raw.toolCount) ? Math.max(0, raw.toolCount) : 0,
    depth: Number.isInteger(raw.depth) ? Math.max(0, raw.depth) : 0,
    updatedAt: Number.isFinite(raw.updatedAt) ? raw.updatedAt : Date.now(),
  }
}
