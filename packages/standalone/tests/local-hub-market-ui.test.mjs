// Explicit focused suite; B0 owns registration in scripts/test-all.mjs.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createRequire } from 'node:module'
import { mkdtemp, rm } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const require = createRequire(new URL('../package.json', import.meta.url))
const { build } = require('esbuild'), React = require('react'), { renderToStaticMarkup } = require('react-dom/server')
const source = fileURLToPath(new URL('../frontend/local-hub/market/', import.meta.url))
const scratch = await mkdtemp(path.join(process.env.TEMP ?? process.env.TMP ?? process.cwd(), 'ofm-market-ui-'))
const output = path.join(scratch, 'ui.cjs')
await build({ stdin: { contents: `export * from './model'; export * from './markdown'; export { MarketCard } from './index'; export { MarketFiles } from './detail'; export { marketApi } from './api'; export { marketFailure } from './hooks'`, resolveDir: source, loader: 'tsx' }, outfile: output, bundle: true, platform: 'node', format: 'cjs', jsx: 'automatic', loader: { '.css': 'empty' }, logLevel: 'silent', plugins: [{ name: 'one-react', setup(builder) { builder.onResolve({ filter: /^react(?:-dom)?(?:\/.*)?$/ }, args => ({ path: require.resolve(args.path), external: true })) } }] })
const ui = require(output)
const render = (component, props) => renderToStaticMarkup(React.createElement(component, props))
const model = { id: 'owner/model', author: 'owner', name: 'model', downloads: null, likes: 0, trendingScore: null, pipelineTag: null, library: null, tags: ['gguf', 'license:mit', 'base_model:owner/base'], license: 'mit', commercialOk: null, gated: 'manual', lastModified: null, createdAt: null, usedStorage: null }
const plan = { id: model.id, revision: 'a'.repeat(40), files: [{ name: 'model-Q4_K_M.gguf', size: 100, sha256: 'b'.repeat(64), isLfs: true, quant: 'Q4_K_M', kind: 'weights', urls: [], redirectHosts: [] }], totalBytes: 100, warnings: ['MARKET_UNTRUSTED', 'LICENSE_NOT_VERIFIED'], license: 'mit', commercialOk: null, gated: false, stale: false }
try {
  await test('search retains filters, encoded query, sort and opaque cursor without sending commercial as an unsupported key', () => {
    const filters = { ...ui.initialFilters, q: ' qwen & vision ', sort: 'downloads', task: 'image-text-to-text', library: 'transformers', format: 'gguf', license: 'mit', commercial: 'unknown', gated: 'true' }
    const url = new URL(ui.searchPath(filters, 'cursor+/='), 'http://127.0.0.1')
    assert.equal(url.searchParams.get('q'), 'qwen & vision'); assert.equal(url.searchParams.get('sort'), 'downloads')
    assert.equal(url.searchParams.get('filter'), 'gguf'); assert.equal(url.searchParams.get('cursor'), 'cursor+/=')
    for (const key of ['task', 'library', 'license', 'gated']) assert.equal(url.searchParams.get(key), filters[key])
    assert.equal(url.searchParams.has('commercial'), false)
  })
  await test('commercial yes/no/unknown remain distinct and result list is capped at 30', () => {
    const rows = [{ ...model, commercialOk: true }, { ...model, commercialOk: false }, model]
    assert.equal(ui.visibleModels(rows, 'yes')[0].commercialOk, true)
    assert.equal(ui.visibleModels(rows, 'no')[0].commercialOk, false)
    assert.equal(ui.visibleModels(rows, 'unknown')[0].commercialOk, null)
    assert.equal(ui.visibleModels(Array(100).fill(model), '').length, 30)
  })
  await test('cards render real zero separately from unknown, gated token and key tags with escaped identifiers', () => {
    const html = render(ui.MarketCard, { model: { ...model, id: 'owner/<script>' }, onOpen() {} })
    assert.match(html, /owner\/&lt;script&gt;/); assert.doesNotMatch(html, /<script>/)
    assert.match(html, /需要 HF Token/); assert.match(html, /base_model:owner\/base/)
    assert.match(html, />0<\/span>/); assert.match(html, /—/)
  })
  await test('README renders only safe basic markup and never loads images or creates HTML/script/iframe nodes', () => {
    const text = '# Model\n\n**bold** and `code`\n\n- one\n- two\n\n<script>alert(1)</script>\n<iframe src="https://bad.invalid"></iframe>\n\n![remote](https://bad.invalid/a.png)\n[unsafe](javascript:alert%281%29)\n[safe](https://hf-mirror.com/owner/model)'
    const html = render(ui.SafeMarkdown, { text, repo: model.id, revision: plan.revision })
    assert.match(html, /<strong>bold<\/strong>/); assert.match(html, /<code>code<\/code>/); assert.match(html, /<ul>/)
    assert.match(html, /&lt;script&gt;/); assert.doesNotMatch(html, /<(?:script|iframe|img)\b/)
    assert.doesNotMatch(html, /href="javascript:/); assert.match(html, /rel="noopener noreferrer"/)
    assert.equal(ui.readmeLink('file:///etc/passwd', model.id, plan.revision), null)
    assert.equal(ui.readmeLink('https://user:password@hf-mirror.com/', model.id, plan.revision), null)
    assert.equal(ui.markdownLines('x'.repeat(70000)).truncated, true)
  })
  await test('files expose quant, size, short upstream SHA-256, LFS and kind while bounding the DOM', () => {
    const files = Array.from({ length: 130 }, (_, index) => ({ path: `model-${index}-Q4_K_M.gguf`, size: index ? 10 : null, sha256: index ? 'b'.repeat(64) : null, type: 'file', isLfs: Boolean(index), quant: 'Q4_K_M', kind: 'weights' }))
    const html = render(ui.MarketFiles, { files, selected: [], onChange() {} })
    assert.equal((html.match(/type="checkbox"/g) ?? []).length, 40)
    assert.match(html, /Q4_K_M/); assert.match(html, /bbbbbbbbbbbb/); assert.match(html, /部分文件大小未知/)
    assert.deepEqual(ui.totalFileBytes(files), { known: 1290, unknown: true })
  })
  await test('plan/download admission denies absent consent, stale plans, missing projectors, low disk and missing gated token', () => {
    assert.equal(ui.canDownloadPlan(plan, false, true), false)
    assert.equal(ui.canDownloadPlan(plan, true, true), true)
    assert.equal(ui.canDownloadPlan(plan, true, false), false)
    assert.equal(ui.canDownloadPlan({ ...plan, stale: true }, true, true), false)
    assert.equal(ui.canDownloadPlan({ ...plan, warnings: ['PROJECTOR_SELECTION_REQUIRED'] }, true, true), false)
    assert.equal(ui.canDownloadPlan(plan, true, true, 99), false)
    assert.equal(ui.canDownloadPlan(plan, true, true, null, false), false)
    assert.equal(ui.canDownloadPlan({ ...plan, files: [{ ...plan.files[0], kind: 'config' }] }, true, true), false)
    assert.equal(ui.ggufPlan(plan), true)
    assert.equal(ui.ggufPlan({ ...plan, files: [{ ...plan.files[0], name: 'model.safetensors' }] }), false)
  })
  await test('selection sends explicit shard representative plus chosen projector and never browser-derived URLs', () => {
    const selected = ui.selection(model.id, ['model-00001-of-00002.gguf', 'model-00001-of-00002.gguf'], 'mmproj.gguf')
    assert.deepEqual(selected, { id: model.id, fileNames: ['model-00001-of-00002.gguf', 'mmproj.gguf'] })
    assert.equal(ui.needsToken(null), false); assert.equal(ui.needsToken('auto'), true)
  })
  await test('management adapter encodes repository path, previews before explicit download, and supports JSON DELETE', async () => {
    const original = globalThis.fetch, seen = []
    globalThis.fetch = async (url, options) => {
      seen.push({ url, method: options.method, body: options.body && JSON.parse(options.body) })
      return Response.json(url.endsWith('/download') ? { jobId: 'fixture-job' } : url.includes('/download-plan') ? plan : url.includes('/token') ? { configured: options.method !== 'DELETE' } : { removed: 'import' })
    }
    const controller = new AbortController()
    try {
      await ui.marketApi.detail(model.id, controller.signal)
      assert.match(seen.at(-1).url, /models\/owner%2Fmodel$/)
      const chosen = ui.selection(model.id, [plan.files[0].name])
      await ui.marketApi.plan(chosen, controller.signal)
      assert.equal(seen.filter(item => item.url.endsWith('/download')).length, 0)
      await ui.marketApi.download(chosen, controller.signal)
      assert.equal(seen.at(-1).body.acknowledgeLicense, true)
      await ui.marketApi.remove('market-fixture', controller.signal)
      assert.equal(seen.at(-1).method, 'DELETE'); assert.deepEqual(seen.at(-1).body, {})
      await ui.marketApi.clearToken(controller.signal); assert.equal(seen.at(-1).method, 'DELETE')
    } finally { globalThis.fetch = original }
  })
  await test('gated denial and token failures expose safe error codes without echoing secret or raw server messages', async () => {
    const original = globalThis.fetch
    globalThis.fetch = async () => Response.json({ error: { code: 'LH_FORBIDDEN', message: 'hf_fixture_do_not_echo' } }, { status: 403 })
    try {
      await assert.rejects(ui.marketApi.token('hf_fixture_do_not_echo', new AbortController().signal), error => {
        assert.doesNotMatch(ui.marketFailure(error), /hf_fixture/); assert.match(ui.marketFailure(error), /LH_FORBIDDEN/); return true
      })
    } finally { globalThis.fetch = original }
  })
  await test('README stream is bounded to 64 KiB and preserves stale/truncated response flags', async () => {
    const original = globalThis.fetch
    globalThis.fetch = async () => new Response('x'.repeat(70000), { headers: { 'content-type': 'text/markdown; charset=utf-8', 'x-ofm-stale': 'true' } })
    try { const result = await ui.marketApi.readme(model.id, new AbortController().signal); assert.equal(result.text.length, 65536); assert.equal(result.stale, true); assert.equal(result.truncated, true) }
    finally { globalThis.fetch = original }
  })
} finally {
  const intended = path.resolve(process.env.TEMP ?? process.env.TMP ?? process.cwd())
  assert.ok(path.resolve(scratch).startsWith(intended + path.sep) && path.basename(scratch).startsWith('ofm-market-ui-'))
  await rm(scratch, { recursive: true, force: true })
}
