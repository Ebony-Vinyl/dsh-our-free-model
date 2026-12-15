import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs/promises'
import path from 'node:path'
import { once } from 'node:events'
import { createLocalHub } from '../packages/local-hub/index.mjs'
import { startForwardServer, generateKey } from '../src/forward.js'
import { createEmbeddingsForward } from '../packages/standalone/embeddings-forward.mjs'
import { buildAggregateCatalog, setNvidiaAccessReader } from '../src/aggregate.js'
import { createNvidiaHostPorts } from '../packages/local-hub/shared/nvidia-ports.mjs'
import { createRetrievalModule } from '../packages/local-hub/retrieval/index.mjs'
import { createGuardModule } from '../packages/local-hub/guard/index.mjs'
import { createStructuredModule } from '../packages/local-hub/structured/index.mjs'
import { createRouterModule } from '../packages/local-hub/router/index.mjs'
import { createReviewModule } from '../packages/local-hub/review/index.mjs'
import { createResearchModule } from '../packages/local-hub/research/index.mjs'
import { createVisionManagement } from '../packages/local-hub/vision/management.mjs'
import { png } from '../packages/local-hub/vision/test-image.mjs'

const PREFIX = '/api/management/local-hub'

function request(port, method, target, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body))
    const req = http.request({ host: '127.0.0.1', port, method, path: target,
      headers: { ...(payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {}), ...headers } }, res => {
      const chunks = []
      res.on('data', chunk => chunks.push(chunk))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let json
        try { json = text === '' ? null : JSON.parse(text) } catch { json = null }
        resolve({ status: res.statusCode, headers: res.headers, text, json })
      })
    })
    req.on('error', reject)
    if (payload) req.write(payload)
    req.end()
  })
}

async function mountHub(hub) {
  const server = http.createServer(async (req, res) => {
    try {
      const handled = await hub.handleRequest(req, res, { privileged: true, authenticated: true })
      if (!handled) { res.writeHead(404); res.end('{}') }
    } catch (error) {
      if (!res.headersSent) { res.writeHead(500, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { code: error?.code ?? 'LH_OPERATION_FAILED' } })) }
      else res.destroy()
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return { server, port: server.address().port }
}

async function capabilityUpstream() {
  const calls = []
  const server = http.createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    calls.push({ url: req.url, body })
    res.writeHead(200, { 'content-type': 'application/json' })
    if (req.url.endsWith('/embeddings')) {
      const inputs = Array.isArray(body.input) ? body.input : [body.input]
      res.end(JSON.stringify({ object: 'list', data: inputs.map((_, index) => ({ object: 'embedding', index,
        embedding: new Array(2048).fill(0.25) })), model: body.model }))
      return
    }
    const prompt = body.messages.map(message => typeof message.content === 'string' ? message.content
      : message.content.map(part => part.text ?? '').join(' ')).join('\n')
    let content
    if (body.model.includes('content-safety')) content = 'User Safety: safe'
    else if (prompt.includes('difficulty')) content = JSON.stringify({ score: 0.82, band: 'hard', reasons: ['multi-step proof'] })
    else if (prompt.includes('independent answer judge')) content = JSON.stringify({ criteria: [
      { id: 'correctness', score: 0.9, reason: 'accurate' }, { id: 'completeness', score: 0.8, reason: 'complete' },
      { id: 'clarity', score: 0.85, reason: 'clear' }], score: 0.86, verdict: 'pass' })
    else if (prompt.includes('research report section')) content = JSON.stringify({ summary: 'OFM unifies model access [1].',
      sections: [{ heading: 'Findings', body: 'OFM provides an OpenAI compatible gateway [1].', citations: [1] }] })
    else if (body.messages.some(message => Array.isArray(message.content))) content = 'A single red pixel.'
    else if (prompt.includes('Choose exactly one option')) content = JSON.stringify({ choice: 'allow', confidence: 0.93, reason: 'benign' })
    else content = 'OFM is a local model gateway [1].'
    res.end(JSON.stringify({ model: body.model, usage: { prompt_tokens: 9, completion_tokens: 4, total_tokens: 13 },
      choices: [{ message: { content }, finish_reason: 'stop' }] }))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return { server, calls, origin: `http://127.0.0.1:${server.address().port}` }
}

async function main() {
  const dataDir = await fs.mkdtemp(path.join(import.meta.dirname, '.ofm-cap-e2e-'))
  const upstream = await capabilityUpstream()
  const aggregate = () => ({ enabled: true, providers: { nvidia_nim: {
    enabled: true, apiKey: 'capability-fixture-key', baseUrl: `${upstream.origin}/v1`,
  } } })
  const nvidiaAccess = () => ({ available: true, mode: 'worker', authorized: true, starred: true, checkedAt: Date.now() })
  const releaseNvidiaAccess = setNvidiaAccessReader(nvidiaAccess)
  const ports = createNvidiaHostPorts({ aggregate })
  // Search and source content use fixtures; report generation uses the real
  // NVIDIA host port against the loopback provider.
  const sourceUrl = 'https://research.example/ofm'
  const factories = [ctx => createRetrievalModule(ctx, ports), ctx => createGuardModule(ctx, ports), createStructuredModule,
    ctx => createRouterModule(ctx, ports), ctx => createReviewModule(ctx, ports), ctx => createVisionManagement(ctx, ports),
    ctx => createResearchModule(ctx, { ...ports, allowedHosts: ['research.example'],
      search: async () => [{ title: 'OFM gateway', url: sourceUrl }],
      fetchPage: async () => ({ url: sourceUrl, title: 'OFM gateway', contentType: 'text/plain',
        text: 'OFM is a local model gateway. It unifies provider models behind an OpenAI compatible interface.', bytes: 128 }) })]
  const key = generateKey()
  let forward, hub, server
  try {
    hub = await createLocalHub({ dataDir, factories, ports: { providers: { nvidiaAggregate: aggregate, nvidiaAccess } } })
    const mounted = await mountHub(hub)
    server = mounted.server
    const { port } = mounted
    const created = await request(port, 'POST', `${PREFIX}/rag/documents`, {
      id: 'doc-1', title: 'OFM 网关说明', sourceUri: 'https://example.com/ofm',
      text: 'OFM 是一个本地模型网关。它把多个渠道的模型统一到 OpenAI 兼容接口。网关支持 chat、responses 与 messages 三种协议。',
      metadata: { lang: 'zh' },
    })
    assert.equal(created.status, 200, created.text)
    assert.ok(created.json.document?.chunkCount >= 1, created.text)
    assert.ok(Array.isArray(created.json.chunks) && created.json.chunks.length >= 1, created.text)

    const search = await request(port, 'POST', `${PREFIX}/rag/search`, { query: '统一到 OpenAI 兼容接口', topK: 5 })
    assert.equal(search.status, 200, search.text)
    assert.ok(search.json.results.length >= 1, 'search must return at least one chunk')
    const citation = search.json.results[0].citation
    assert.equal(citation.documentId, 'doc-1')
    assert.equal(typeof citation.charStart, 'number')

    const docs = await request(port, 'GET', `${PREFIX}/rag/documents`)
    assert.equal(docs.status, 200, docs.text)
    assert.equal(docs.json.documents[0].id, 'doc-1')

    const policies = await request(port, 'GET', `${PREFIX}/guard/policies`)
    assert.equal(policies.status, 200, policies.text)
    assert.ok(policies.json.policies.length >= 1)

    const classify = await request(port, 'POST', `${PREFIX}/guard/classify`, { text: 'hello', stage: 'input' })
    assert.equal(classify.status, 200, classify.text)
    assert.ok(upstream.calls.some(call => call.body.model.includes('content-safety')))

    const planned = await request(port, 'POST', `${PREFIX}/router/plan`, { prompt: 'Prove the sum of the first n odd numbers is n squared.' })
    assert.equal(planned.status, 200, planned.text)
    const executed = await request(port, 'POST', `${PREFIX}/router/execute`, { planId: planned.json.planId })
    assert.equal(executed.status, 200, executed.text)
    assert.match(executed.json.answer, /local model gateway/)

    const reviewed = await request(port, 'POST', `${PREFIX}/review/run`, { task: 'Explain OFM.', answer: 'A local model gateway.', rubricId: 'correctness' })
    assert.equal(reviewed.status, 200, reviewed.text)
    assert.equal(reviewed.json.verdict, 'pass')
    const decided = await request(port, 'POST', `${PREFIX}/guard/decide`, { input: 'hello', options: ['allow', 'block'] })
    assert.equal(decided.status, 200, decided.text)
    assert.equal(decided.json.decision, 'allow')
    assert.equal(decided.json.model, upstream.calls.at(-1).body.model)
    assert.deepEqual(upstream.calls.filter(call => call.url.endsWith('/embeddings')).map(call => call.body.input_type), ['passage', 'query'])

    const described = await request(port, 'POST', `${PREFIX}/vision/describe`, { imageBase64: png().toString('base64'), mime: 'image/png' })
    assert.equal(described.status, 200, described.text)
    assert.equal(described.json.description, 'A single red pixel.')

    const researchPlan = await request(port, 'POST', `${PREFIX}/research/plan`, { question: 'What is OFM?' })
    assert.equal(researchPlan.status, 200, researchPlan.text)
    const researchRun = await request(port, 'POST', `${PREFIX}/research/run`, { planId: researchPlan.json.planId })
    assert.equal(researchRun.status, 200, researchRun.text)
    const researchJob = await hub.ctx.jobs.wait(researchRun.json.job.id)
    assert.equal(researchJob.state, 'succeeded', JSON.stringify(researchJob))
    const report = await request(port, 'GET', `${PREFIX}/research/reports/${researchJob.result.reportId}`)
    assert.equal(report.status, 200, report.text)
    assert.match(report.json.summary, /\[1\]/)

    const answer = await request(port, 'POST', `${PREFIX}/rag/answer`, { query: 'OpenAI 兼容接口', topK: 5 })
    assert.equal(answer.status, 200, answer.text)
    assert.match(answer.json.answer, /\[1\]/)
    assert.ok(upstream.calls.some(call => call.url.endsWith('/embeddings')))

    const models = await request(port, 'GET', `${PREFIX}/structured/models`)
    assert.equal(models.status, 200, models.text)
    assert.equal(models.json.models.every(row => row.verified === false), true)

    const validate = await request(port, 'POST', `${PREFIX}/structured/validate`, {
      model: 'kumo-relational',
      task: 'binary_classification',
      schema: { instance_table: { columns: { id: { dtype: 'int64' }, label: { dtype: 'bool' }, anchor_time: { dtype: 'timestamp[us]' } } },
        events: { columns: { id: { dtype: 'int64' }, account_id: { dtype: 'int64' } } } },
      context: { instance_table: { format: 'arrays', columns: ['id', 'label', 'anchor_time'], rows: [[1, false, '2026-01-01T00:00:00Z'], [2, true, '2026-01-02T00:00:00Z']] },
        events: { format: 'arrays', columns: ['id', 'account_id'], rows: [[1, 1], [2, 2]] } },
      predict: { instance_table: { format: 'arrays', columns: ['id', 'label', 'anchor_time'], rows: [[3, false, '2026-01-03T00:00:00Z']] } },
      output: { fields: ['prediction'] },
    })
    assert.equal(validate.status, 200, validate.text)
    assert.equal(validate.json.valid, true, validate.text)

    const predict = await request(port, 'POST', `${PREFIX}/structured/predict`, {
      model: 'kumo-relational',
      task: 'binary_classification',
      schema: { instance_table: { columns: { id: { dtype: 'int64' }, label: { dtype: 'bool' }, anchor_time: { dtype: 'timestamp[us]' } } },
        events: { columns: { id: { dtype: 'int64' }, account_id: { dtype: 'int64' } } } },
      context: { instance_table: { format: 'arrays', columns: ['id', 'label', 'anchor_time'], rows: [[1, false, '2026-01-01T00:00:00Z'], [2, true, '2026-01-02T00:00:00Z']] },
        events: { format: 'arrays', columns: ['id', 'account_id'], rows: [[1, 1], [2, 2]] } },
      predict: { instance_table: { format: 'arrays', columns: ['id', 'label', 'anchor_time'], rows: [[3, false, '2026-01-03T00:00:00Z']] } },
      output: { fields: ['prediction'] },
    })
    assert.equal(predict.status, 503, predict.text)
    assert.equal(predict.json.error.details?.verified, false)

    forward = await startForwardServer({
      config: () => ({ host: '127.0.0.1', port: 0, enabled: true, key }),
      complete: async () => { throw new Error('not used') },
      modelRows: () => [{ id: 'nvidia_nim/nvidia/nemotron-3.5-embed-1b', object: 'model' }],
      embeddings: createEmbeddingsForward({ aggregate, catalog: () => buildAggregateCatalog(aggregate()) }),
      log: () => {},
    })
    const beforeForward = upstream.calls.length
    const emb = await request(forward.port, 'POST', '/v1/embeddings', { model: 'nvidia_nim/nvidia/nemotron-3.5-embed-1b', input: 'hello' },
      { authorization: `Bearer ${key}` })
    assert.equal(emb.status, 200, emb.text)
    assert.equal(emb.json.data[0].embedding.length, 2048)
    assert.equal(upstream.calls[beforeForward].body.model, 'nvidia/nemotron-3.5-embed-1b')

    const denied = await request(forward.port, 'POST', '/v1/embeddings', { model: 'nvidia_nim/nvidia/nemotron-3.5-embed-1b', input: 'hello' })
    assert.equal(denied.status, 401, denied.text)

    console.log('capability e2e: router/review/guard/research/vision/retrieval and embeddings passed')
  } finally {
    await forward?.close().catch(() => {})
    upstream.server.closeAllConnections()
    await new Promise(resolve => upstream.server.close(resolve))
    server?.closeAllConnections()
    if (server) await new Promise(resolve => server.close(resolve))
    await hub?.close()
    releaseNvidiaAccess()
    await fs.rm(dataDir, { recursive: true, force: true })
  }
}

main().catch(error => { console.error(error); process.exitCode = 1 })
