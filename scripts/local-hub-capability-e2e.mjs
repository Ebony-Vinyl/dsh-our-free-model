import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { once } from 'node:events'
import { createLocalHub } from '../packages/local-hub/index.mjs'
import { startForwardServer, generateKey } from '../src/forward.js'
import { createEmbeddingsForward } from '../packages/standalone/embeddings-forward.mjs'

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

async function embeddingsUpstream() {
  const calls = []
  const server = http.createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    calls.push({ url: req.url, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) })
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ object: 'list', data: [{ object: 'embedding', index: 0, embedding: [0.1, 0.2, 0.3] }], model: 'nvidia/nemotron-3.5-embed-1b' }))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return { server, calls, origin: `http://127.0.0.1:${server.address().port}` }
}

async function main() {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ofm-cap-e2e-'))
  const hub = await createLocalHub({ dataDir })
  const { server, port } = await mountHub(hub)
  const upstream = await embeddingsUpstream()
  const key = generateKey()
  let forward
  try {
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
    assert.equal(classify.status, 503, classify.text)
    assert.equal(classify.json.error.details?.reason, 'MODEL_NOT_INJECTED')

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
      embeddings: async (body, { signal }) => {
        const response = await fetch(`${upstream.origin}/embeddings`, { method: 'POST', body: JSON.stringify(body), signal })
        return { status: response.status, headers: response.headers, text: await response.text() }
      },
      log: () => {},
    })
    const emb = await request(forward.port, 'POST', '/v1/embeddings', { model: 'nvidia_nim/nvidia/nemotron-3.5-embed-1b', input: 'hello' },
      { authorization: `Bearer ${key}` })
    assert.equal(emb.status, 200, emb.text)
    assert.equal(emb.json.data[0].embedding.length, 3)
    // This stub forwards the body verbatim; provider-id stripping is covered by
    // the production adapter in packages/standalone/embeddings-forward.mjs.
    assert.equal(upstream.calls[0].body.model, 'nvidia_nim/nvidia/nemotron-3.5-embed-1b')

    const denied = await request(forward.port, 'POST', '/v1/embeddings', { model: 'nvidia_nim/nvidia/nemotron-3.5-embed-1b', input: 'hello' })
    assert.equal(denied.status, 401, denied.text)

    console.log('capability e2e: 11 checks passed')
  } finally {
    await forward?.close().catch(() => {})
    upstream.server.closeAllConnections()
    await new Promise(resolve => upstream.server.close(resolve))
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
    await hub.close()
    await fs.rm(dataDir, { recursive: true, force: true })
  }
}

main().catch(error => { console.error(error); process.exitCode = 1 })
