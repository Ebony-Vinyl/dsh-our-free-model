import { randomUUID } from 'node:crypto'
import {
  CodeReviewError, invalid, notFound, reviewError,
} from './errors.mjs'
import {
  LIMITS, cleanFinding, isoFrom, jsonFromModel,
  oneLine, relativeFindingPath, safeText,
} from './util.mjs'

const SCOPES = new Set(['all', 'committed', 'uncommitted', 'gitlab'])
const ENGINES = new Set(['coderabbit', 'ofm'])
const STATUSES = new Set(['complete', 'incomplete', 'no_changes', 'failed'])

export function normalizeFindings(raw, { workspacePath = null, idPrefix = 'local' } = {}) {
  if (!Array.isArray(raw)) return []
  const result = []
  const seen = new Set()
  for (const item of raw.slice(0, LIMITS.findings)) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue
    const candidate = { ...item }
    if (candidate.file !== undefined || candidate.fileName !== undefined) {
      candidate.file = relativeFindingPath(candidate.file ?? candidate.fileName, workspacePath)
    }
    const cleaned = cleanFinding(candidate, { workspacePath })
    if (!cleaned) continue
    let id = cleaned.id
    if (!id || seen.has(id)) id = `${idPrefix}-${result.length}`
    while (seen.has(id)) id = `${idPrefix}-${result.length}-${seen.size}`
    seen.add(id)
    result.push({ ...cleaned, id })
  }
  return result
}

export function computeStats(findings) {
  const bySeverity = { critical: 0, major: 0, minor: 0, info: 0, nitpick: 0 }
  let open = 0, resolved = 0, ignored = 0
  for (const finding of findings) {
    const key = String(finding.severity ?? 'Info').toLowerCase()
    if (Object.hasOwn(bySeverity, key)) bySeverity[key] += 1
    if (finding.ignored) ignored += 1
    else if (finding.resolved) resolved += 1
    else open += 1
  }
  return { total: findings.length, open, resolved, ignored, bySeverity }
}

export function parseCoderabbitStream(output, { failed = false, workspacePath = null } = {}) {
  const findings = []
  const textOptions = workspacePath ? { localPaths: [workspacePath] } : {}
  let complete = null
  let errorMessage = ''
  let findingEvents = 0
  for (const line of String(output ?? '').split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('{')) continue
    let event
    try { event = JSON.parse(trimmed) } catch { continue }
    if (!event || typeof event !== 'object' || Array.isArray(event)) continue
    if (event.type === 'complete') complete = event
    else if (event.type === 'error') errorMessage = safeText(String(event.message ?? 'Review failed'), 1000, { ...textOptions, allowNewlines: false })
    else if (event.type === 'finding') {
      findingEvents += 1
      if (findings.length >= LIMITS.findings) continue
      const body = [event.comment, event.codegenInstructions].filter(value => typeof value === 'string' && value.trim()).join('\n\n')
      findings.push({
        file: event.fileName ?? event.file ?? 'General',
        line: event.startLine ?? event.line ?? null,
        severity: event.severity ?? 'info',
        category: event.category ?? 'Potential Issue',
        title: event.title ?? 'Review finding',
        body,
        codegenInstructions: typeof event.codegenInstructions === 'string' ? event.codegenInstructions : '',
        resolved: false,
        ignored: false,
        replies: [],
      })
    }
  }
  const completeStatus = String(complete?.status ?? '').toLowerCase()
  const incomplete = failed || Boolean(errorMessage) || !complete || /fail|incomplete|partial|error/.test(completeStatus)
  const status = incomplete ? 'incomplete'
    : completeStatus === 'review_skipped' ? 'no_changes'
      : 'complete'
  const summary = safeText(errorMessage || String(complete?.message ?? complete?.summary ?? ''), LIMITS.summary, textOptions)
  const normalized = normalizeFindings(findings, { workspacePath })
  const omittedFindings = Math.max(0, findingEvents - normalized.length)
  return {
    status, summary, findings: normalized, stats: computeStats(normalized),
    ...(omittedFindings > 0 ? { omittedFindings, truncated: true } : {}),
  }
}

export function reviewFromOfmPayload(payload, { workspacePath = null } = {}) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    reviewError('OPERATION_FAILED', 'INVALID_MODEL_RESPONSE')
  }
  if (payload.findings !== undefined && !Array.isArray(payload.findings)) {
    reviewError('OPERATION_FAILED', 'INVALID_MODEL_RESPONSE')
  }
  const findings = normalizeFindings(payload.findings ?? [], { workspacePath })
  const summary = safeText(typeof payload.summary === 'string' ? payload.summary : '', LIMITS.summary,
    workspacePath ? { localPaths: [workspacePath] } : {})
  return { status: 'complete', summary, findings, stats: computeStats(findings) }
}

export function reviewFromModelText(text, options = {}) {
  const payload = jsonFromModel(text)
  if (!payload) reviewError('OPERATION_FAILED', 'INVALID_MODEL_RESPONSE')
  return reviewFromOfmPayload(payload, options)
}

export function buildReviewRecord({
  id = randomUUID(), workspaceId = null, workspaceName = 'Workspace', branch = 'unknown',
  scope = 'all', base = null, engine = 'coderabbit', status = 'complete', summary = '',
  findings = [], omittedFindings = 0, truncated = false, startedAt, completedAt, date,
}) {
  if (!SCOPES.has(scope)) invalid('INVALID_SCOPE')
  if (!ENGINES.has(engine)) invalid('INVALID_ENGINE')
  if (!STATUSES.has(status)) invalid('INVALID_STATUS')
  const cleaned = normalizeFindings(findings)
  const omitted = Number.isSafeInteger(omittedFindings) && omittedFindings > 0 ? omittedFindings : 0
  const end = isoFrom(completedAt ?? Date.now())
  return {
    id,
    workspaceId: workspaceId ?? null,
    workspaceName: oneLine(workspaceName, 120) || 'Workspace',
    branch: oneLine(branch, 200) || 'unknown',
    scope,
    base: base ? oneLine(base, 200) : null,
    engine,
    status,
    summary: safeText(summary, LIMITS.summary),
    findings: cleaned,
    stats: computeStats(cleaned),
    ...(omitted ? { omittedFindings: omitted } : {}),
    ...(truncated === true || omitted > 0 ? { truncated: true } : {}),
    date: isoFrom(date ?? completedAt ?? Date.now()),
    startedAt: isoFrom(startedAt ?? completedAt ?? Date.now()),
    completedAt: end,
  }
}

export function summarizeReview(review) {
  return {
    id: review.id,
    workspaceId: review.workspaceId ?? null,
    workspaceName: review.workspaceName,
    branch: review.branch,
    scope: review.scope,
    base: review.base,
    engine: review.engine,
    status: review.status,
    summary: safeText(review.summary ?? '', 600),
    stats: review.stats,
    findingCount: review.findings.length,
    date: review.date,
    startedAt: review.startedAt,
    completedAt: review.completedAt,
  }
}

export function validReview(review) {
  return review && typeof review === 'object' && !Array.isArray(review)
    && typeof review.id === 'string' && /^[a-zA-Z0-9_-]{8,100}$/.test(review.id)
    && SCOPES.has(review.scope) && ENGINES.has(review.engine) && STATUSES.has(review.status)
    && Array.isArray(review.findings)
}

export function applyIgnoreFindings(review, findingId, ignored) {
  if (typeof findingId !== 'string' || !findingId) invalid('INVALID_FINDING')
  const finding = review.findings.find(item => item.id === findingId)
  if (!finding) notFound('FINDING_NOT_FOUND')
  finding.ignored = ignored === true
  review.stats = computeStats(review.findings)
  return review
}

export function reviewStore(store, clock = Date.now) {
  if (!store || typeof store.read !== 'function' || typeof store.write !== 'function') {
    throw new CodeReviewError('STORAGE_FAILED', 'STORE_UNAVAILABLE')
  }
  let pending = Promise.resolve()
  let cache = null
  const MAX_STORE_BYTES = 6 * 1024 * 1024
  const fallback = () => ({ version: 1, reviews: [] })
  async function load() {
    if (cache) return cache
    let doc
    try {
      doc = await store.read('code-review', 'reviews.json', fallback())
    } catch {
      throw new CodeReviewError('STORAGE_FAILED', 'REVIEW_STORE_READ_FAILED')
    }
    if (!doc || doc.version !== 1 || !Array.isArray(doc.reviews)) {
      throw new CodeReviewError('STORAGE_FAILED', 'INVALID_REVIEW_STORE')
    }
    cache = { version: 1, reviews: structuredClone(doc.reviews.filter(validReview)) }
    return cache
  }
  async function persist(doc) {
    try {
      await store.write('code-review', 'reviews.json', doc)
    } catch {
      throw new CodeReviewError('STORAGE_FAILED', 'REVIEW_STORE_WRITE_FAILED')
    }
  }
  function trimToBytes(doc) {
    while (doc.reviews.length > 1 && Buffer.byteLength(JSON.stringify(doc)) > MAX_STORE_BYTES) doc.reviews.pop()
    return doc
  }
  function serial(operation) {
    const next = pending.then(operation)
    pending = next.catch(() => {})
    return next
  }
  return {
    async add(review) {
      return serial(async () => {
        const doc = structuredClone(await load())
        doc.reviews.unshift(structuredClone(review))
        doc.reviews = doc.reviews.slice(0, LIMITS.reviews)
        const counts = new Map()
        doc.reviews = doc.reviews.filter(row => {
          const key = `${row.workspaceId ?? ''}::${row.branch ?? ''}`
          const count = (counts.get(key) ?? 0) + 1
          counts.set(key, count)
          return count <= LIMITS.reviewsPerBranch
        })
        trimToBytes(doc)
        await persist(doc)
        cache = doc
        return structuredClone(review)
      })
    },
    async get(id) {
      const doc = await load()
      const review = doc.reviews.find(row => row.id === id)
      if (!review) notFound('REVIEW_NOT_FOUND')
      return structuredClone(review)
    },
    async list({ workspaceId, branch, limit = 20 } = {}) {
      const doc = await load()
      let rows = doc.reviews
      if (workspaceId) rows = rows.filter(row => row.workspaceId === workspaceId)
      if (branch) rows = rows.filter(row => row.branch === branch)
      return rows.slice(0, limit).map(summarizeReview)
    },
    async mutate(id, fn) {
      return serial(async () => {
        const doc = structuredClone(await load())
        const index = doc.reviews.findIndex(row => row.id === id)
        if (index < 0) notFound('REVIEW_NOT_FOUND')
        const updated = fn(structuredClone(doc.reviews[index]))
        doc.reviews[index] = updated
        trimToBytes(doc)
        await persist(doc)
        cache = doc
        return structuredClone(updated)
      })
    },
    async count() {
      return (await load()).reviews.length
    },
    async close() {
      await pending
    },
  }
}
