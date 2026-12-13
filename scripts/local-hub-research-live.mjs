import { createResearchModule } from '../packages/local-hub/research/index.mjs'
import { createResearchFetcher } from '../packages/local-hub/research/fetch.mjs'
import { createWebSearchPort } from '../packages/local-hub/shared/web-search.mjs'
import { createJobs } from '../packages/local-hub/jobs.mjs'
import { openHubStore } from '../packages/local-hub/store.mjs'
import { createEvents } from '../packages/local-hub/events.mjs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dataDir = await mkdtemp(join(tmpdir(), 'ofm-research-'))
const store = await openHubStore({ dataDir })
const jobs = await createJobs({ store, events: createEvents({ clock: Date.now }), clock: Date.now })
const ctx = { dataDir, store, jobs, events: createEvents({ clock: Date.now }), clock: Date.now, signal: new AbortController().signal, logger: { warn() {} } }

const module = createResearchModule(ctx, {
  search: createWebSearchPort(),
  fetchPage: createResearchFetcher({ allowPublicHosts: true }),
  allowPublicHosts: true,
  summarize: async ({ passages }) => ({
    summary: `Collected ${passages.length} passages [1].`,
    sections: [{ heading: 'Findings', body: `The first source reports details [1].`, citations: [1] }],
  }),
})
const call = (path, body, params = {}) => module.routes.find(route => route.path === path && (body === undefined ? route.method === 'GET' : route.method === 'POST'))
  .handle({ body, params, query: new URLSearchParams(), signal: new AbortController().signal, lang: 'en' })

const planned = await call('/research/plan', { question: 'What is the NVIDIA Nemotron 3 Ultra model?', maxSources: 3 })
console.log('plan sources', planned.sources.length, planned.fetchReady)
const started = await call('/research/run', { planId: planned.planId })
const job = await jobs.wait(started.job.id)
console.log('job', job.state, job.result ?? job.errorCode)
if (job.result) {
  const report = await call('/research/reports/:id', undefined, { id: job.result.reportId })
  console.log('citations', report.citations.length, 'sections', report.sections.length)
  console.log('summary:', report.summary.slice(0, 200))
  console.log('hosts', [...new Set(report.sources.map(source => source.host))].join(', '))
}
await module.close()
await jobs.close()
await store.close()
await rm(dataDir, { recursive: true, force: true })
