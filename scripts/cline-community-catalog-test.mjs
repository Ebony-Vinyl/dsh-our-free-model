import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)
async function load(file) {
  const out = await build({ entryPoints: [`vendor/channel-pack/src/${file}.ts`], bundle: true, platform: 'node', format: 'cjs', write: false, packages: 'external' })
  const module = { exports: {} }
  new Function('module', 'exports', 'require', out.outputFiles[0].text)(module, module.exports, require)
  return module.exports
}
const { loadClineModels, parseClineRecommendedModels, hasClineRemoteModels } = await load('cline-models')
const { CLINE } = await load('cline-product')
const recommended = { free: ['cline-free/example'], recommended: [{ modelId: 'vendor/example', displayName: 'Example' }, { id: 'vendor/explicit-free', free: true }], clinePass: [{ id: 'cline-pass/paid' }, { id: 'cline-pass/vision-one' }, { id: 'cline-pass/conflict-one' }, { id: 'cline-pass/other-conflict' }] }
const parsed = parseClineRecommendedModels({ data: recommended })
assert.equal(parsed.free[0]?.id, 'cline-free/example', 'string model entries are recognized')
assert.equal(parsed.recommended[0]?.id, 'vendor/example', 'modelId entries are recognized')
const cloud = { data: [{ id: 'vendor/example', context_length: '262144', architecture: { input_modalities: ['text', 'image'] }, top_provider: { max_completion_tokens: 100000 } }, { id: 'vendor/paid-only', display_name: 'Paid only', top_provider: { context_length: 200000 }, input_modalities: ['text'] }, { id: 'vendor/vision-one', input_modalities: ['text', 'image'] }, { id: 'vendor/vision-one:batch', input_modalities: ['text', 'image'] }, { id: 'vendor/conflict-one', input_modalities: ['text'] }, { id: 'other/conflict-one', input_modalities: ['text', 'image'] }, { id: 'a/other-conflict', input_modalities: ['text', 'image'] }, { id: 'b/other-conflict', input_modalities: ['text', 'image', 'audio'] }] }
const calls = []
const fetcher = async url => {
  calls.push(String(url))
  if (String(url).endsWith('/recommended-models')) return Response.json({ data: recommended })
  if (String(url).endsWith('/ai/cline/models')) return Response.json(cloud)
  if (String(url).endsWith('/api/v1/models')) return Response.json({ data: [{ id: 'vendor/legacy' }] })
  throw new Error('unexpected fixture request')
}
const result = await loadClineModels(CLINE, { credential: { access_token: 'fixture' }, fetcher })
assert.ok(calls.some(url => url.endsWith('/ai/cline/models')), 'cloud catalog must be requested')
const model = result.models.find(m => m.id === 'vendor/example')
assert.equal(model.contextWindow, 262144)
assert.equal(model.supportsImage, true)
assert.equal(model.maxTokens, undefined, 'cloud reply limit must not consume context budget')
assert.equal(model.isFree, false)
const paid = result.models.find(m => m.id === 'vendor/paid-only')
assert.equal(paid.contextWindow, 200000)
assert.equal(paid.supportsImage, false)
assert.equal(paid.isFree, false)
assert.ok(result.models.some(m => m.id === 'vendor/legacy'), 'legacy authenticated list remains available')
assert.ok(result.models.find(m => m.id === 'cline-free/example').isFree)
assert.ok(result.models.find(m => m.id === 'vendor/explicit-free').isFree, 'explicit free flag in recommended feed is honored')
assert.equal(result.models.find(m => m.id === 'cline-pass/vision-one').supportsImage, true, 'matching model variants agree on image support')
assert.equal(result.models.find(m => m.id === 'cline-pass/conflict-one').supportsImage, undefined, 'conflicting model variants do not imply image support')
assert.equal(result.models.find(m => m.id === 'cline-pass/other-conflict').supportsImage, undefined, 'different modalities do not establish identity')
const offline = await loadClineModels(CLINE, { fetcher: async () => new Response('{}', { status: 503 }) })
assert.ok(offline.models.some(m => CLINE.fallbackModels.some(f => f.id === m.id)), 'retain legacy fallback if both public endpoints fail')
const partial = await loadClineModels(CLINE, { fetcher: async url => String(url).endsWith('/ai/cline/models') ? Response.json(cloud.data) : new Response('{}', { status: 503 }) })
assert.ok(partial.models.some(m => CLINE.fallbackModels.some(f => f.id === m.id)), 'cloud alone must not prove legacy models were removed')
assert.equal(partial.models.find(m => m.id === 'vendor/example').contextWindow, 262144)
assert.equal(partial.warnings.length, 1)
assert.equal(hasClineRemoteModels(partial.remote), false, 'cloud alone must not cache an incomplete recommended feed indefinitely')
let cloudSignal
const fastStart = Date.now()
const keepAlive = setTimeout(() => {}, 5000)
const slowCloud = await loadClineModels(CLINE, { fetcher: async (url, init) => {
  if (String(url).endsWith('/recommended-models')) return Response.json({ data: recommended })
  if (String(url).endsWith('/ai/cline/models')) {
    cloudSignal = init.signal
    await new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true }))
  }
  throw new Error('unexpected fixture request')
} })
clearTimeout(keepAlive)
assert.ok(cloudSignal.aborted)
assert.ok(Date.now() - fastStart < 5000, 'optional cloud metadata must not delay the recommended list for 20 seconds')
assert.ok(slowCloud.models.some(m => m.id === 'cline-free/example'))
console.log('ok Cline: cloud capability metadata and legacy sources')
