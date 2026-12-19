import { LocalHubError, assertId, assertKeys, isRecord, publicJson } from '../contracts.mjs'
import { createResearchPlan, MAX_FETCH_PAGES } from './plan.mjs'
import { normalizeResearchHosts, validateResearchUrl, MAX_PAGE_BYTES, FETCH_TIMEOUT_MS } from './fetch.mjs'
import { extractResearchPage } from './extract.mjs'
import { composeResearchReport } from './report.mjs'

const failure = (reason, code = 'LH_OPERATION_FAILED', status = 502, stage) => new LocalHubError(code, status, undefined, { reason, ...(stage ? { stage } : {}) })

export function createResearchModule(ctx, options = {}) {
  if (!isRecord(options) || ['search', 'fetchPage', 'summarize'].some(key => options[key] !== undefined && typeof options[key] !== 'function')
    || options.model !== undefined && options.model !== null && (typeof options.model !== 'string' || !/^[\w./:-]{1,160}$/.test(options.model))) throw failure('RESEARCH_OPTIONS_INVALID', 'LH_INVALID_INPUT', 400)
  const allowedHosts = normalizeResearchHosts(options.allowedHosts)
  // Public-web mode keeps every private-address, credential and TLS check in
  // validateResearchUrl; only the static hostname allowlist is lifted.
  const publicHosts = allowedHosts === undefined && options.allowPublicHosts === true
  const plans = new Map(), reports = new Map(), active = new Set(), jobIds = new Set()
  const controller = new AbortController()
  let closed = false, closing = null
  const capabilities = ['research.plan', 'research.fetch', 'research.report'].map(id => ({ id, state: 'experimental', evidence: { level: 'TESTED' } }))
  const readinessReason = () => !allowedHosts?.length && !publicHosts ? 'RESEARCH_HOSTS_NOT_INJECTED' : !options.fetchPage ? 'RESEARCH_FETCH_NOT_INJECTED'
    : !options.search ? 'RESEARCH_SEARCH_NOT_INJECTED' : !options.summarize ? 'RESEARCH_SUMMARIZE_NOT_INJECTED' : null
  function open(signal) {
    if (closed || ctx.signal?.aborted) throw failure('RESEARCH_CLOSED', 'LH_CLOSED', 503)
    if (signal?.aborted) throw failure('RESEARCH_CANCELLED', 'LH_CANCELLED', 499)
  }
  async function invoke(port, input, signal, stage, timeoutMs = 60000) {
    const timeout = AbortSignal.timeout(timeoutMs)
    const combined = AbortSignal.any([signal, timeout])
    let abort
    const interrupted = new Promise((_, reject) => {
      abort = () => reject(failure(timeout.aborted && !signal.aborted ? 'RESEARCH_PORT_TIMEOUT' : 'RESEARCH_CANCELLED', timeout.aborted && !signal.aborted ? 'LH_OPERATION_FAILED' : 'LH_CANCELLED', timeout.aborted && !signal.aborted ? 504 : 499, stage))
      combined.addEventListener('abort', abort, { once: true })
    })
    try {
      combined.throwIfAborted()
      const result = await Promise.race([Promise.resolve().then(() => port({ ...input, signal: combined })), interrupted])
      open(signal)
      return result
    } catch (error) {
      open(signal)
      if (error instanceof LocalHubError) throw error
      throw failure('RESEARCH_PORT_FAILED', 'LH_OPERATION_FAILED', 502, stage)
    } finally { combined.removeEventListener('abort', abort) }
  }
  function guarded(action) {
    return input => {
      const signal = AbortSignal.any([controller.signal, ...[ctx.signal, input?.signal].filter(Boolean)])
      const operation = (async () => {
        try { open(signal); return publicJson(await action(input ?? {}, signal)) }
        catch (error) {
          open(signal)
          if (error instanceof LocalHubError) throw error
          throw failure('RESEARCH_OPERATION_FAILED')
        }
      })()
      active.add(operation)
      operation.then(() => active.delete(operation), () => active.delete(operation))
      return operation
    }
  }
  function sourceRow(value) {
    if (!isRecord(value) || typeof value.title !== 'string' || value.title.length > 1000) return null
    try {
      const target = validateResearchUrl(value.url, { allowedHosts })
      return { url: target.href, title: value.title.slice(0, 300), host: target.hostname.toLowerCase() }
    } catch (error) {
      if (error instanceof LocalHubError) return null
      throw error
    }
  }
  async function candidatesFor(plan, signal) {
    const candidates = [], seen = new Set()
    if (!options.search || !allowedHosts?.length && !publicHosts) return candidates
    for (const query of plan.subqueries) {
      const values = await invoke(options.search, { query: query.query }, signal, 'plan')
      if (!Array.isArray(values)) throw failure('RESEARCH_SEARCH_INVALID', 'LH_OPERATION_FAILED', 502, 'plan')
      for (const value of values.slice(0, MAX_FETCH_PAGES * 4)) {
        const row = sourceRow(value)
        if (row && !seen.has(row.url)) { seen.add(row.url); candidates.push(row) }
        if (candidates.length === MAX_FETCH_PAGES) break
      }
      if (candidates.length === MAX_FETCH_PAGES) break
    }
    return candidates
  }
  function remember(map, key, value, limit) {
    map.set(key, value)
    while (map.size > limit) map.delete(map.keys().next().value)
  }
  async function execute(plan, job) {
    const signal = AbortSignal.any([controller.signal, ...[ctx.signal, job.signal].filter(Boolean)])
    try {
      open(signal)
      job.update({ phase: 'plan', progress: { done: 0, total: 4, unit: 'stages' } })
      const candidates = plan.candidates.length ? plan.candidates : await candidatesFor(plan, signal)
      if (!candidates.length) throw failure('RESEARCH_NO_SOURCES', 'LH_NOT_READY', 503, 'plan')
      job.update({ phase: 'fetch', progress: { done: 1, total: 4, unit: 'stages' } })
      const sources = [], passages = [], visited = new Set()
      let attempts = 0
      for (const source of candidates) {
        if (sources.length >= plan.maxSources || attempts >= MAX_FETCH_PAGES) break
        open(signal)
        attempts++
        try {
          const target = validateResearchUrl(source.url, { allowedHosts })
          const page = await invoke(options.fetchPage, { url: target.href }, signal, 'fetch', FETCH_TIMEOUT_MS)
          if (!isRecord(page) || typeof page.url !== 'string' || typeof page.text !== 'string' || typeof page.title !== 'string'
            || !Number.isSafeInteger(page.bytes) || page.bytes < 0 || typeof page.contentType !== 'string') throw failure('RESEARCH_PAGE_INVALID', 'LH_OPERATION_FAILED', 502, 'fetch')
          const returned = validateResearchUrl(page.url, { allowedHosts })
          if (returned.origin !== target.origin) throw failure('RESEARCH_REDIRECT_CROSS_ORIGIN', 'LH_FORBIDDEN', 403, 'fetch')
          if (page.bytes > MAX_PAGE_BYTES || Buffer.byteLength(page.text) > MAX_PAGE_BYTES) throw failure('RESEARCH_PAGE_TOO_LARGE', 'LH_BODY_TOO_LARGE', 413, 'fetch')
          if (!/^(?:text\/html|application\/xhtml\+xml|text\/plain)(?:;|$)/i.test(page.contentType)) throw failure('RESEARCH_CONTENT_TYPE_DENIED', 'LH_UNSUPPORTED_MEDIA_TYPE', 415, 'fetch')
          if (visited.has(returned.href)) continue
          const extracted = extractResearchPage({ ...page, url: returned.href })
          if (!extracted.passages.length) continue
          visited.add(returned.href)
          const index = sources.length + 1
          sources.push({ url: returned.href, title: extracted.title || source.title, host: returned.hostname.toLowerCase(), excerpt: extracted.passages[0].text.slice(0, 500) })
          passages.push(...extracted.passages.slice(0, 8).map(passage => ({ ...passage, citationIndex: index, url: returned.href, title: extracted.title || source.title })))
        } catch (error) {
          open(signal)
          if (!(error instanceof LocalHubError)) throw failure('RESEARCH_FETCH_FAILED', 'LH_OPERATION_FAILED', 502, 'fetch')
          job.log('RESEARCH_SOURCE_SKIPPED')
        }
      }
      if (!sources.length) throw failure('RESEARCH_NO_READABLE_SOURCES', 'LH_OPERATION_FAILED', 502, 'fetch')
      job.update({ phase: 'summarize', progress: { done: 2, total: 4, unit: 'stages' } })
      const summary = await invoke(options.summarize, { question: plan.question, passages }, signal, 'summarize')
      if (!isRecord(summary)) throw failure('RESEARCH_SUMMARY_INVALID', 'LH_OPERATION_FAILED', 502, 'summarize')
      job.update({ phase: 'compose', progress: { done: 3, total: 4, unit: 'stages' } })
      const report = composeResearchReport({ question: plan.question, summary: summary.summary, sections: summary.sections, sources,
        model: options.model ?? 'host-injected', createdAt: new Date(ctx.clock?.() ?? Date.now()).toISOString() })
      open(signal)
      remember(reports, report.id, report, 50)
      job.evidence({ level: 'TESTED' })
      return { reportId: report.id, sourceCount: report.sources.length, citationCount: report.citations.length }
    } catch (error) {
      open(signal)
      if (error instanceof LocalHubError) throw error
      throw failure('RESEARCH_RUN_FAILED')
    } finally { jobIds.delete(job.id) }
  }
  return {
    id: 'research', engines: [], capabilities,
    routes: [
      { method: 'POST', path: '/research/plan', bodyKeys: ['question', 'maxSources'], handle: guarded(async ({ body }, signal) => {
        const plan = createResearchPlan(body)
        const candidates = await candidatesFor(plan, signal)
        plan.sources = candidates.slice(0, plan.maxSources)
        remember(plans, plan.planId, { ...plan, candidates }, 100)
        const reason = readinessReason()
        return { planId: plan.planId, question: plan.question, subqueries: plan.subqueries, sources: plan.sources, fetchReady: !reason, ...(reason ? { reason } : {}) }
      }) },
      { method: 'POST', path: '/research/run', bodyKeys: ['planId'], handle: guarded(({ body }) => {
        assertKeys(body, ['planId']); assertId(body.planId)
        const plan = plans.get(body.planId)
        if (!plan) throw failure('RESEARCH_PLAN_NOT_FOUND', 'LH_NOT_FOUND', 404)
        const reason = readinessReason()
        if (reason) throw failure(reason, 'LH_NOT_READY', 503)
        if (typeof ctx.jobs?.run !== 'function') throw failure('RESEARCH_JOBS_NOT_INJECTED', 'LH_NOT_READY', 503)
        const job = ctx.jobs.run({ kind: 'research.run', phase: 'plan' }, context => execute(plan, context))
        jobIds.add(job.id)
        return { job }
      }) },
      { method: 'GET', path: '/research/reports', handle: guarded(() => ({ reports: [...reports.values()].reverse().map(report => ({ id: report.id,
        question: report.question.slice(0, 200), createdAt: report.createdAt, status: 'complete', sourceCount: report.sources.length, citationCount: report.citations.length })) })) },
      { method: 'GET', path: '/research/reports/:id', handle: guarded(({ params }) => {
        assertId(params?.id)
        const report = reports.get(params.id)
        if (!report) throw failure('RESEARCH_REPORT_NOT_FOUND', 'LH_NOT_FOUND', 404)
        return report
      }) },
    ],
    snapshot: () => ({ state: closed ? 'closed' : readinessReason() ? 'not-ready' : 'ready', fetchReady: !closed && !readinessReason(),
      reportCount: reports.size, model: options.model ?? 'host-injected', ...(readinessReason() ? { reason: readinessReason() } : {}) }),
    close() {
      if (closing) return closing
      closed = true
      controller.abort()
      for (const id of jobIds) ctx.jobs?.cancel?.(id)
      closing = Promise.allSettled([...active, ...[...jobIds].map(id => ctx.jobs?.wait?.(id))]).then(() => { plans.clear() })
      return closing
    },
  }
}
