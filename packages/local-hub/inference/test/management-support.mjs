import { createServer } from 'node:http'
import { once } from 'node:events'
import { createHubApi, API_PREFIX } from '../../api.mjs'
import { createJobs } from '../../jobs.mjs'
import { createRegistry } from '../../registry.mjs'
import { createLlmModule } from '../index.mjs'

export const frames = [
  { choices: [{ delta: { role: 'assistant' } }] },
  { choices: [{ delta: { content: 'Hello ' } }] },
  { choices: [{ delta: { content: 'world' }, finish_reason: 'stop' }] },
  { choices: [], usage: { prompt_tokens: 20, completion_tokens: 2, total_tokens: 22 }, timings: { prompt_n: 20, prompt_ms: 4, predicted_n: 2, predicted_ms: 10 } },
]
export const sse = (rows = frames, done = true) => new Response(rows.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('') + (done ? 'data: [DONE]\n\n' : ''), { headers: { 'content-type': 'text/event-stream' } })
export function memoryStore() {
  const values = new Map()
  return { values, dataDir: 'fixture-only', read: async (area, name, fallback) => structuredClone(values.get(area + name) ?? fallback),
    write: async (area, name, value) => { values.set(area + name, structuredClone(value)) }, close: async () => {} }
}
export function runtime({ fetch = async () => sse(), notReady = false, effectiveConfig = { context: 4096, cacheTypeK: 'f16', cacheTypeV: 'f16', slots: 4 }, benchmarkOptions = {} } = {}) {
  const model = { id: 'tiny', installed: true, modelPath: '/private/tiny.gguf', files: [{ name: 'tiny.gguf', sha256: 'a'.repeat(64), size: 100 }], quant: 'Q4_K_M', templateSha256: 'b'.repeat(64), tokenizerSha256: 'c'.repeat(64) }
  const captured = [], leases = { active: 0, released: 0, aborted: 0 }
  const engine = { describe: () => ({ id: 'llamacpp', displayName: 'Fixture engine', kinds: ['llm'], codeLicense: 'MIT', distribution: 'external', platforms: [] }),
    status: () => ({ state: 'running', version: 'fixture', backend: 'cpu' }), install() {}, verify() {}, start() {}, stop() {}, health() {}, models() {},
    metrics() {}, slots() {}, logTail() {}, withConnection() {}, close: async () => {} }
  const router = { snapshot: () => ({ state: 'loaded', modelId: 'tiny' }), close: async () => {},
    async withModel(id, callback, { signal } = {}) {
      if (notReady) { const { LocalHubError } = await import('../../contracts.mjs'); throw new LocalHubError('LH_NOT_READY', 503) }
      leases.active++
      try { return await callback({ baseUrl: 'http://127.0.0.1:59999', headers: { authorization: 'Bearer fixture-private-token' } }, { model, modelId: id, signal, vision: false, loadMs: 12, effectiveConfig }) }
      finally { leases.active--; leases.released++; if (signal?.aborted) leases.aborted++ }
    } }
  return { model, engine, router, captured, leases,
    ports: { network: { loopbackFetch: async (url, init) => { captured.push({ url, init }); return fetch(url, init) } }, hardware: { snapshot: async () => ({ os: 'win32', arch: 'x64', cpu: { model: 'fixture CPU' }, devices: [] }) } },
    options: { engine, router, getModel: async () => model, listModels: async () => [model], benchmarkOptions } }
}
export async function managementFixture(options = {}) {
  const fixture = runtime(options), controller = new AbortController(), store = memoryStore(), jobs = await createJobs({ store })
  const ctx = { signal: controller.signal, store, jobs, ...fixture.ports }
  let module
  const registry = await createRegistry(ctx, { factories: [ctx => { module = createLlmModule(ctx, fixture.options); return module }] })
  const api = createHubApi({ ctx, registry, status: () => ({ state: 'ready' }) })
  const server = createServer((req, res) => {
    const session = req.headers['x-fixture-session']
    void api(req, res, { authenticated: session !== 'none', privileged: session === 'privileged' }).catch(error => { res.destroy(error) })
  })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  const call = (path, body, { headers = {}, signal, method = body === undefined ? 'GET' : 'POST' } = {}) => fetch(`http://127.0.0.1:${server.address().port}${API_PREFIX}${path}`, {
    method, headers: { 'x-fixture-session': 'privileged', 'x-ofm-lang': 'en', ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body), signal: signal ?? AbortSignal.timeout(10000),
  })
  return { ...fixture, ctx, module, store, call, async close() { controller.abort(); await jobs.close(); await registry.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) } }
}
