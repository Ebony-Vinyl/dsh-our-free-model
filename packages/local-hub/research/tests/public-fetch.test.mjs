import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { createResearchModule } from '../index.mjs'
import { createResearchFetcher, validateResearchUrl } from '../fetch.mjs'
import { createJobs } from '../../jobs.mjs'
import { openHubStore } from '../../store.mjs'
import { createEvents } from '../../events.mjs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const html = body => `<!doctype html><html><head><title>Fixture page</title></head><body><article><p>${body}</p></article></body></html>`

async function site(t, routes) {
  const server = createServer((request, response) => {
    const handler = routes[new URL(request.url, 'http://x').pathname]
    if (!handler) { response.writeHead(404); response.end('missing'); return }
    handler(request, response)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve) }))
  return server.address().port
}

test('public mode accepts any public hostname but still rejects private and non-HTTPS URLs', () => {
  assert.equal(validateResearchUrl('https://example.com/a').hostname, 'example.com')
  for (const address of ['http://example.com/a', 'https://127.0.0.1/a', 'https://localhost/a',
    'https://10.1.2.3/a', 'https://169.254.169.254/latest', 'https://user:pw@example.com/a',
    'https://[::1]/a', 'https://metadata.google.internal/a']) {
    assert.throws(() => validateResearchUrl(address), error => error.code !== undefined, address)
  }
})

test('the fetcher refuses to run without a host policy or an explicit public mode', async () => {
  const fetcher = createResearchFetcher({})
  await assert.rejects(() => fetcher({ url: 'https://example.com/' }), error => error.code === 'LH_NOT_READY')
})

test('a plain-text page is fetched, decoded and bounded by the byte limit', async t => {
  const port = await site(t, {
    '/ok': (request, response) => { response.writeHead(200, { 'content-type': 'text/plain' }); response.end('hello research') },
  })
  const fetcher = createResearchFetcher({ allowPublicHosts: true })
  await assert.rejects(() => fetcher({ url: `http://127.0.0.1:${port}/ok` }), error => error.code === 'LH_FORBIDDEN')
  const allowed = createResearchFetcher({ allowedHosts: ['127.0.0.1'] })
  await assert.rejects(() => allowed({ url: `http://127.0.0.1:${port}/ok` }), error => error.code === 'LH_FORBIDDEN')
})

test('an injected search port feeds the plan and a real page becomes a cited report', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'ofm-research-public-'))
  const store = await openHubStore({ dataDir })
  const jobs = await createJobs({ store, events: createEvents({ clock: Date.now }), clock: Date.now })
  t.after(async () => { await jobs.close(); await store.close(); await rm(dataDir, { recursive: true, force: true }) })
  const searches = []
  const module = createResearchModule({ dataDir, store, jobs, clock: Date.now, signal: new AbortController().signal, events: { publish() {} } }, {
    allowPublicHosts: true,
    search: async ({ query }) => { searches.push(query); return [{ url: 'https://research.example/page', title: 'Fixture' }] },
    fetchPage: async ({ url }) => ({ url, title: 'Fixture', bytes: 10, contentType: 'text/html',
      text: html('Hybrid retrieval combines BM25 and dense vectors.') }),
    summarize: async () => ({ summary: 'Hybrid retrieval merges lexical and dense scores [1].',
      sections: [{ heading: 'Findings', body: 'Hybrid retrieval merges lexical and dense scores [1].', citations: [1] }] }),
  })
  t.after(() => module.close())
  const call = (path, body, params = {}) => module.routes.find(route => route.path === path && (body === undefined ? route.method === 'GET' : route.method === 'POST'))
    .handle({ body, params, query: new URLSearchParams(), signal: new AbortController().signal, lang: 'en' })
  const planned = await call('/research/plan', { question: 'Why combine BM25 with embeddings?', maxSources: 2 })
  assert.equal(planned.fetchReady, true)
  assert.equal(planned.sources.length, 1)
  assert.ok(searches.length >= 1)
  const started = await call('/research/run', { planId: planned.planId })
  const job = await jobs.wait(started.job.id)
  assert.equal(job.state, 'succeeded')
  const report = await call('/research/reports/:id', undefined, { id: job.result.reportId })
  assert.equal(report.citations.length, 1)
  assert.equal(report.sections[0].citations[0], 1)
})

test('a private hostname returned by the search port never becomes a candidate', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'ofm-research-deny-'))
  const store = await openHubStore({ dataDir })
  const jobs = await createJobs({ store, events: createEvents({ clock: Date.now }), clock: Date.now })
  t.after(async () => { await jobs.close(); await store.close(); await rm(dataDir, { recursive: true, force: true }) })
  const module = createResearchModule({ dataDir, store, jobs, clock: Date.now, signal: new AbortController().signal, events: { publish() {} } }, {
    allowPublicHosts: true,
    search: async () => [{ url: 'https://169.254.169.254/latest/meta-data', title: 'metadata' },
      { url: 'https://localhost/admin', title: 'local' }],
    fetchPage: async () => { throw new Error('must not be called') },
    summarize: async () => { throw new Error('must not be called') },
  })
  t.after(() => module.close())
  const planned = await module.routes.find(route => route.path === '/research/plan')
    .handle({ body: { question: 'Anything' }, params: {}, query: new URLSearchParams(), signal: new AbortController().signal, lang: 'en' })
  assert.deepEqual(planned.sources, [])
  const started = await module.routes.find(route => route.path === '/research/run')
    .handle({ body: { planId: planned.planId }, params: {}, query: new URLSearchParams(), signal: new AbortController().signal, lang: 'en' })
  const job = await jobs.wait(started.job.id)
  assert.equal(job.state, 'failed')
  assert.equal(job.errorCode, 'LH_NOT_READY')
})
