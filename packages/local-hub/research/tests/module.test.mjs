import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { createRegistry } from '../../registry.mjs'
import { createJobs } from '../../jobs.mjs'
import { createEvents } from '../../events.mjs'
import { API_PREFIX, createHubApi } from '../../api.mjs'
import { createResearchModule } from '../index.mjs'

async function listen(server) {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  return `http://127.0.0.1:${server.address().port}`
}
async function stop(server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) }

async function setup(t, { ports = true, hosts = true, failures = 0, count = 3, invalidCitations = false, pauseSummary = false } = {}) {
  const fetched = [], searched = [], summarized = [], phases = []
  let notifySummary
  const summaryStarted = new Promise(resolve => { notifySummary = resolve })
  const events = createEvents(), controller = new AbortController()
  events.subscribe(event => { if (event.data?.phase) phases.push(event.data.phase) })
  const jobs = await createJobs({ events })
  const upstream = createServer(async (req, res) => {
    if (req.url.startsWith('/article')) {
      const source = Number(new URL(req.url, 'http://localhost').searchParams.get('source'))
      fetched.push({ source, method: req.method, cookie: req.headers.cookie, authorization: req.headers.authorization })
      if (source < failures) { res.writeHead(503); return res.end('unavailable') }
      res.writeHead(200, { 'content-type': 'text/html' })
      return res.end(`<html><head><title>Evidence ${source}</title></head><body><nav>UNTRUSTED_NAV</nav><script>UNTRUSTED_SCRIPT</script><p>${`Finding ${source} from measured evidence. `.repeat(110)}</p><footer>UNTRUSTED_FOOTER</footer></body></html>`)
    }
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const input = JSON.parse(Buffer.concat(chunks))
    res.writeHead(200, { 'content-type': 'application/json' })
    if (req.url === '/search') {
      searched.push(input)
      return res.end(JSON.stringify([{ url: 'https://evil-example.com/stolen', title: 'Denied suffix' },
        ...Array.from({ length: count }, (_, position) => ({ url: `https://example.com/article-${position}`, title: `Evidence ${position}`, snippet: 'Search snippet' }))]))
    }
    summarized.push(input)
    notifySummary()
    if (pauseSummary) return
    const indices = [...new Set(input.passages.map(passage => passage.citationIndex))]
    res.end(JSON.stringify({ summary: 'Measured evidence supports the findings.', sections: [{ heading: 'Evidence', body: invalidCitations ? 'Unsupported [99].' : `Measured findings ${indices.map(index => `[${index}]`).join(' ')}.`, citations: invalidCitations ? [99] : indices }] }))
  })
  const upstreamUrl = await listen(upstream)
  const send = async (path, input, signal) => {
    const response = await fetch(`${upstreamUrl}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input), signal })
    return response.json()
  }
  const ctx = { signal: controller.signal, jobs, events }
  const module = createResearchModule(ctx, { model: 'local/research-test', ...(hosts ? { allowedHosts: ['EXAMPLE.com'] } : {}), ...(ports ? {
    search: ({ query, signal }) => send('/search', { query }, signal),
    fetchPage: async ({ url, signal }) => {
      const source = Number(new URL(url).pathname.split('-').at(-1))
      const response = await fetch(`${upstreamUrl}/article?source=${source}`, { signal })
      if (!response.ok) throw new Error('helper unavailable')
      const text = await response.text()
      return { url, title: '', text, contentType: response.headers.get('content-type'), bytes: Buffer.byteLength(text) }
    },
    summarize: ({ question, passages, signal }) => send('/summarize', { question, passages }, signal),
  } : {}) })
  const registry = await createRegistry(ctx, { factories: [() => module] })
  const api = createHubApi({ ctx, registry, status: registry.snapshot })
  const management = createServer((req, res) => { api(req, res, { authenticated: true, privileged: true }).catch(() => res.destroy()) })
  const managementUrl = await listen(management)
  t.after(async () => { await registry.close(); await jobs.close(); events.close(); await stop(management); await stop(upstream) })
  const request = async (path, body, method = 'POST') => {
    const response = await fetch(`${managementUrl}${API_PREFIX}/research${path}`, { method, headers: { 'content-type': 'application/json' }, ...(method === 'GET' ? {} : { body: JSON.stringify(body) }) })
    return { status: response.status, body: await response.json() }
  }
  return { request, jobs, module, registry, fetched, searched, summarized, phases, summaryStarted }
}

test('real HTTP search, fetch and summary ports produce a cited report through jobs and management routes', async t => {
  const environment = await setup(t)
  const planned = await environment.request('/plan', { question: 'What does the evidence show?', maxSources: 2 })
  assert.equal(planned.status, 200)
  assert.equal(planned.body.fetchReady, true)
  assert.equal(planned.body.sources.length, 2)
  assert.ok(planned.body.sources.every(source => source.host === 'example.com'))
  const started = await environment.request('/run', { planId: planned.body.planId })
  assert.equal(started.status, 200)
  assert.equal(started.body.job.kind, 'research.run')
  const job = await environment.jobs.wait(started.body.job.id)
  assert.equal(job.state, 'succeeded')
  const result = await environment.request(`/reports/${job.result.reportId}`, null, 'GET')
  assert.equal(result.status, 200)
  assert.equal(result.body.model, 'local/research-test')
  assert.deepEqual(result.body.sections[0].citations, [1, 2])
  assert.deepEqual(result.body.citations.map(value => value.index), [1, 2])
  assert.match(result.body.citations[0].excerpt, /Finding 0/)
  assert.equal(result.body.sources[0].title, 'Evidence 0')
  assert.equal(environment.fetched.length, 2)
  assert.ok(environment.fetched.every(value => value.method === 'GET' && !value.cookie && !value.authorization))
  assert.doesNotMatch(JSON.stringify(environment.summarized), /UNTRUSTED|<html>|<script>/)
  assert.ok(environment.summarized[0].passages.every(passage => passage.text.length <= 1200 && passage.paragraphStart === 1))
  for (const phase of ['plan', 'fetch', 'summarize', 'compose']) assert.ok(environment.phases.includes(phase), phase)
  const listed = await environment.request('/reports', null, 'GET')
  assert.equal(listed.body.reports[0].sourceCount, 2)
  assert.equal(listed.body.reports[0].status, 'complete')
  assert.deepEqual(environment.registry.capabilities().map(value => [value.id, value.state, value.evidence.level]), [['research.plan', 'experimental', 'TESTED'], ['research.fetch', 'experimental', 'TESTED'], ['research.report', 'experimental', 'TESTED']])
})

test('planning remains available without ports or a host allowlist and run returns 503', async t => {
  for (const settings of [{ ports: false }, { hosts: false }]) {
    const environment = await setup(t, settings)
    const planned = await environment.request('/plan', { question: 'Plan this question' })
    assert.equal(planned.status, 200)
    assert.equal(planned.body.fetchReady, false)
    assert.ok(planned.body.subqueries.length >= 2)
    if (settings.hosts === false) {
      assert.equal(planned.body.reason, 'RESEARCH_HOSTS_NOT_INJECTED')
      assert.equal(environment.searched.length, 0)
    }
    const result = await environment.request('/run', { planId: planned.body.planId })
    assert.equal(result.status, 503)
    assert.equal(result.body.error.code, 'LH_NOT_READY')
    assert.ok(result.body.error.details.reason)
    assert.equal(environment.jobs.list().length, 0)
  }
})

test('limits total sources to 12 and fetch attempts to 24 while tolerating unreadable sources', async t => {
  const environment = await setup(t, { count: 40, failures: 14 })
  const planned = await environment.request('/plan', { question: 'Find evidence', maxSources: 12 })
  assert.equal(planned.body.sources.length, 12)
  const started = await environment.request('/run', { planId: planned.body.planId })
  const job = await environment.jobs.wait(started.body.job.id)
  assert.equal(job.state, 'succeeded')
  assert.equal(environment.fetched.length, 24)
  assert.equal(job.result.sourceCount, 10)
  assert.equal(environment.summarized[0].passages.filter(passage => passage.citationIndex === 1).length <= 8, true)
})

test('invalid citations fail the job and never publish a report', async t => {
  const environment = await setup(t, { invalidCitations: true })
  const planned = await environment.request('/plan', { question: 'Verify cited claims' })
  const started = await environment.request('/run', { planId: planned.body.planId })
  const job = await environment.jobs.wait(started.body.job.id)
  assert.equal(job.state, 'failed')
  assert.equal(job.errorCode, 'LH_OPERATION_FAILED')
  assert.deepEqual((await environment.request('/reports', null, 'GET')).body, { reports: [] })
})

test('source count remains capped at 12 when more readable candidates exist', async t => {
  const environment = await setup(t, { count: 40 })
  const planned = await environment.request('/plan', { question: 'Compare all sources', maxSources: 12 })
  const started = await environment.request('/run', { planId: planned.body.planId })
  const job = await environment.jobs.wait(started.body.job.id)
  assert.equal(job.state, 'succeeded')
  assert.equal(job.result.sourceCount, 12)
  assert.equal(environment.fetched.length, 12)
})

test('job cancellation interrupts a live summary request and leaves no partial report', async t => {
  const environment = await setup(t, { pauseSummary: true })
  const planned = await environment.request('/plan', { question: 'Cancel during summary' })
  const started = await environment.request('/run', { planId: planned.body.planId })
  await environment.summaryStarted
  environment.jobs.cancel(started.body.job.id)
  const job = await environment.jobs.wait(started.body.job.id)
  assert.equal(job.state, 'cancelled')
  assert.equal(job.errorCode, 'LH_CANCELLED')
  assert.deepEqual((await environment.request('/reports', null, 'GET')).body, { reports: [] })
})

test('module close cancels its live jobs, waits for completion and rejects further requests', async t => {
  const environment = await setup(t, { pauseSummary: true })
  const planned = await environment.request('/plan', { question: 'Close during summary' })
  const started = await environment.request('/run', { planId: planned.body.planId })
  await environment.summaryStarted
  await environment.module.close()
  await environment.module.close()
  assert.equal(environment.jobs.get(started.body.job.id).state, 'cancelled')
  assert.equal(environment.module.snapshot().state, 'closed')
  assert.equal((await environment.request('/reports', null, 'GET')).body.error.code, 'LH_CLOSED')
})
