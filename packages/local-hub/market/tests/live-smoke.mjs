// Explicit opt-in metadata smoke. No weights, tokens, uploads or other hosts.
import * as fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'
import { createHfClient } from '../hf.mjs'
import { normalizeModel, normalizeFiles, normalizeDetail, facets, downloadPlan } from '../normalize.mjs'

const args = process.argv.slice(2), outputAt = args.indexOf('--evidence'), output = outputAt >= 0 ? args[outputAt + 1] : null
if (!output || !path.isAbsolute(output) || !args.includes('--live')) throw new Error('Explicit --live --evidence <absolute-owned-directory> required')
const repo = 'Qwen/Qwen2.5-0.5B-Instruct-GGUF', startedAt = new Date().toISOString(), requests = [], captured = []
const network = { fetch: async (address, init) => {
  const target = new URL(address)
  assert.equal(target.origin, 'https://hf-mirror.com'); assert.equal(init.method, 'GET'); assert.equal(init.redirect, 'manual')
  assert.equal(new Headers(init.headers).get('authorization'), null)
  assert.ok(target.pathname.startsWith('/api/models') || target.pathname.startsWith(`/${repo}/raw/`))
  requests.push({ at: new Date().toISOString(), host: target.hostname, path: target.pathname, query: target.search, purpose: 'read-only market metadata smoke' })
  const response = await fetch(target, init)
  // Public upstream data only, bounded before storing any response.
  if (response.ok) {
    const chunks = []; let size = 0
    for await (const chunk of response.body ?? []) { size += chunk.byteLength; assert.ok(size <= 2 * 1024 ** 2); chunks.push(Buffer.from(chunk)) }
    const bytes = Buffer.concat(chunks, size)
    captured.push({ path: target.pathname, bytes, sha256: createHash('sha256').update(bytes).digest('hex') })
    return new Response(bytes, { status: response.status, headers: response.headers })
  }
  return response
} }
const client = await createHfClient({ network, origins: ['https://hf-mirror.com'], retries: 1, timeoutMs: 20_000 })
await fs.mkdir(output, { recursive: true })
try {
  const search = await client.search({ q: 'qwen', limit: 30 }), models = search.data.map(normalizeModel)
  assert.ok(models.length > 0)
  const raw = await client.detail(repo), revision = raw.data.sha
  const tree = await client.tree(repo, revision), files = normalizeFiles(tree.data)
  const readme = await client.readme(repo, revision), detail = normalizeDetail(raw.data, { readme: readme.data, truncated: readme.truncated })
  const facetRows = facets(models), plan = downloadPlan(detail, files, { quant: 'Q2_K' })
  const file = plan.files.find(file => file.name.toLowerCase().endsWith('q2_k.gguf'))
  assert.equal(file.size, 415182688)
  assert.equal(file.sha256, '9ee36184e616dfc76df4f5dd66f908dbde6979524ae36e6cefb67f532f798cb8')
  assert.ok(readme.data.length > 0); assert.ok(facetRows.tags.length > 0)
  if (args.includes('--capture-fixtures')) {
    const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures'); await fs.mkdir(fixtures, { recursive: true })
    for (const [name, value] of [['search-qwen.json', search.data], ['qwen-detail.json', raw.data], ['qwen-tree.json', tree.data], ['qwen-readme.json', { markdown: readme.data }]]) await fs.writeFile(path.join(fixtures, name), JSON.stringify(value, null, 2) + '\n')
    await fs.writeFile(path.join(fixtures, 'PROVENANCE.json'), JSON.stringify({ startedAt, host: 'hf-mirror.com', repo, revision, requests, responses: captured.map(({ bytes, ...row }) => ({ ...row, bytes: bytes.length })) }, null, 2) + '\n')
  }
  for (const [i, row] of captured.entries()) await fs.writeFile(path.join(output, `response-${i + 1}${row.path.endsWith('README.md') ? '.md' : '.json'}`), row.bytes)
  const evidence = { state: 'PASS', startedAt, endedAt: new Date().toISOString(), command: 'node packages/local-hub/market/tests/live-smoke.mjs --live --capture-fixtures --evidence <owned evidence directory>',
    host: 'hf-mirror.com', weightsDownloaded: false, tokenUsed: false, repo, revision,
    searchCount: models.length, fileCount: files.length, readmeBytes: Buffer.byteLength(readme.data), readmeTruncated: readme.truncated, facets: facetRows,
    q2k: { name: file.name, size: file.size, sha256: file.sha256 }, requests, responses: captured.map(({ bytes, ...row }) => ({ ...row, bytes: bytes.length })) }
  await fs.writeFile(path.join(output, 'live-smoke.json'), JSON.stringify(evidence, null, 2) + '\n')
  console.log(JSON.stringify({ state: evidence.state, repo, revision, searchCount: models.length, fileCount: files.length, readmeBytes: evidence.readmeBytes, q2kBytes: file.size, weightsDownloaded: false }))
} catch (error) {
  await fs.writeFile(path.join(output, 'live-smoke-failure.json'), JSON.stringify({ state: 'FAIL', startedAt, code: error.code ?? 'SMOKE_ASSERTION_FAILED', requests }, null, 2) + '\n')
  throw error
} finally { await client.close() }
