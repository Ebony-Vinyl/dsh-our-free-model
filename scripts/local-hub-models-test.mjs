import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { createRequire, stripTypeScriptTypes } from 'node:module'
import { runInNewContext } from 'node:vm'
import { fileURLToPath, pathToFileURL } from 'node:url'
import os from 'node:os'
import { removeOwned } from '../src/plugin-platform/helpers/filesystem.mjs'

const require = createRequire(new URL('../packages/standalone/package.json', import.meta.url))
let build, createElement, renderToStaticMarkup
try {
  ({ build } = require('esbuild'))
  ;({ createElement } = require('react'))
  ;({ renderToStaticMarkup } = require('react-dom/server'))
} catch {
  console.log('skip local-hub-models-ui: React is not installed in the offline job (standalone-frontend covers it)')
  process.exit(0)
}
const frontend = new URL('../packages/standalone/frontend/local-hub/', import.meta.url)
test('Studio repairs an incomplete cold-start snapshot on an idle SSE connection only when needed', async () => {
  const source = await readFile(new URL('state.tsx', frontend), 'utf8')
  const start = source.indexOf('function HubProvider(')
  const end = source.indexOf('  const run = useCallback', start)
  assert.ok(start >= 0 && end > start)
  const mount = stripTypeScriptTypes(source.slice(start, end) + '\n}\nHubProvider')
  for (const initialFailure of [true, false]) {
    const calls = { status: 0, capabilities: 0, jobs: 0 }
    const connected = Promise.withResolvers()
    let cleanup, streamSignal, timer
    const provider = runInNewContext(mount, {
      AbortController, setTimeout, clearTimeout,
      useState: initial => [initial, () => {}], useRef: current => ({ current }),
      useCallback: callback => callback, useEffect: effect => { cleanup = effect() },
      hubFailure: () => 'unavailable',
      hubApi: {
        async status() { calls.status++; return { modules: [] } },
        async capabilities() {
          calls.capabilities++
          // The first call is the readiness probe. Fail the first snapshot,
          // not the probe (a generic 503 there intentionally stops startup).
          if (initialFailure && calls.capabilities === 2) throw Object.assign(new Error('cold start'), { status: 503 })
          return { capabilities: [{ id: 'vision' }] }
        },
        async jobs() { calls.jobs++; return { jobs: [] } },
      },
      hubStream: async () => ({}),
      readEventStream: (_, signal) => new Promise(resolve => {
        streamSignal = signal
        connected.resolve()
        signal.addEventListener('abort', resolve, { once: true })
      }),
    })
    provider({ host: {} })
    try {
      await Promise.race([
        connected.promise,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('Studio did not connect to the idle stream')), 2000)
        }),
      ])
      const expected = initialFailure ? 2 : 1
      assert.deepEqual(calls, { status: expected, capabilities: 1 + expected, jobs: expected })
    } finally {
      clearTimeout(timer)
      cleanup()
    }
    assert.ok(streamSignal.aborted)
  }
})
const reasons = ['UNIFIED_MEMORY_SINGLE_BUDGET', 'MOE_EXPERT_OFFLOAD_UNCALIBRATED', 'GPU_FULL_OFFLOAD_DOES_NOT_FIT_CPU_ESTIMATE_USED',
  'MEMORY_ESTIMATE_UNCALIBRATED_4K_ONE_SLOT', 'ENGINE_LOAD_CHECK_REQUIRED', 'CONTEXT_EXCEEDS_MODEL_LIMIT', 'RAM_AVAILABLE_UNKNOWN',
  'INSUFFICIENT_AVAILABLE_RAM', 'BELOW_CATALOG_RAM_PROFILE', 'DISK_AVAILABLE_UNKNOWN', 'INSUFFICIENT_DISK_HEADROOM', 'INSUFFICIENT_VRAM']

test('Models fit reasons render localized labels with raw codes only in closed diagnostic details', async () => {
  const temp = path.resolve(os.tmpdir()), root = await mkdtemp(path.join(temp, 'lh-models-ui-'))
  const originalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  try {
    const bundle = await build({ entryPoints: [fileURLToPath(new URL('fit-reasons.tsx', frontend))], bundle: true, format: 'esm', platform: 'node',
      jsx: 'automatic', write: false, define: { 'process.env.NODE_ENV': '"production"' } })
    const file = path.join(root, 'fit-reasons.mjs')
    await writeFile(file, bundle.outputFiles[0].text)
    const all = [...reasons, 'FUTURE_INTERNAL_REASON_' + 'X'.repeat(180), '__proto__']
    for (const locale of ['zh', 'en']) {
      Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: key => key === 'ofm-lang' ? locale : null } })
      const { FitReasons } = await import(pathToFileURL(file).href + `?locale=${locale}`)
      const html = renderToStaticMarkup(createElement(FitReasons, { reasons: all }))
      const [visible, debug] = html.split('<details')
      assert.ok(debug, 'diagnostic details must remain available')
      assert.doesNotMatch(debug.split('>')[0], /\bopen(?:=|\s|$)/)
      for (const code of all) { assert.ok(!visible.includes(code)); assert.ok(debug.includes(code)) }
      assert.doesNotMatch(visible, /lh\.models\./)
      assert.equal((visible.match(/<li>/g) ?? []).length, all.length)
      assert.match(visible, locale === 'zh' ? /内存预算按 4K 上下文/ : /Memory is estimated for 4K context/)
      assert.match(visible, locale === 'zh' ? /另有适配条件需要确认/ : /Another fit condition needs review/)
    }
  } finally {
    if (originalStorage) Object.defineProperty(globalThis, 'localStorage', originalStorage)
    else delete globalThis.localStorage
    await removeOwned(temp, root)
  }
})

test('Models grid, warning content and diagnostic codes can shrink and wrap within their columns', async () => {
  const css = await readFile(new URL('studio.css', frontend), 'utf8')
  assert.match(css, /\.lh-model-layout > \*[^}]*min-width:\s*0/)
  assert.match(css, /\.lh-notice > :not\(svg\)[^}]*min-width:\s*0[^}]*overflow-wrap:\s*anywhere/)
  assert.match(css, /\.lh-code-list li[^}]*max-width:\s*100%[^}]*overflow-wrap:\s*anywhere/)
  assert.match(css, /\.lh-table-scroll[^}]*min-width:\s*0[^}]*max-width:\s*100%[^}]*overflow-x:\s*auto/)
  const models = await readFile(new URL('pages/models.tsx', frontend), 'utf8')
  assert.match(models, /<FitReasons reasons=\{row\.fit\.reasons\}/)
})
