import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const requireStandalone = createRequire(path.join(root, 'packages/standalone/package.json'))
const React = requireStandalone('react')
const { renderToStaticMarkup } = requireStandalone('react-dom/server')
const page = path.join(root, 'packages/standalone/frontend/local-hub/pages/settings.tsx')
const scratch = fs.mkdtempSync(path.join(root, 'packages/standalone', '.bun-ui-fixture-'))
const output = path.join(scratch, 'settings.cjs')
const require = createRequire(import.meta.url)

const componentMock = `
const React = require('react')
export function Heading({ page }) { return React.createElement('h1', null, page) }
export function EngineList() { return React.createElement('div', null, 'engine list') }
export function Notice({ children, error }) { return React.createElement('div', { role: error ? 'alert' : 'note' }, children) }
export function ResourceState({ resource, missing }) { return resource.error ? React.createElement('div', { role: 'alert' }, resource.error) : missing ? React.createElement('div', null, 'module unavailable') : resource.loading ? React.createElement('div', null, 'loading') : null }
export function Time() { return React.createElement('time', null, 'time') }
export function Confirm({ title, children }) { return React.createElement('div', null, title, children) }
export function bytes(value) { return value == null ? '—' : String(value) + ' B' }
export function JobProgress({ job }) { return React.createElement('progress', { max: job.progress?.total ?? 1, value: job.progress?.done ?? 0 }) }
`
const stateMock = `
export function useHub() { return globalThis.__bunUiHub }
export function useHubResource(path) { return path ? globalThis.__bunUiResources[path] ?? { loading: false, error: '', reload() {} } : { loading: false, error: '', reload() {} } }
`
const apiMock = `
export const hubApi = { cancel: async () => ({ job: {} }) }
export const hubRequest = async () => ({})
export const acceptedJob = async value => value
`
const uiMock = `
const React = require('react')
export function Badge({ children }) { return React.createElement('span', { className: 'badge' }, children) }
export function Button({ children, disabled, onClick, ...props }) { return React.createElement('button', { disabled, onClick, ...props }, children) }
export function Card({ children, ...props }) { return React.createElement('section', props, children) }
`
const emptyDialog = `export function WorkbenchDialog() { return null }`

function resource(data) { return { data, loading: false, error: '', reload() {} } }
function runtimeStatus({ state = 'ready', withSystem = true, errorCode } = {}) {
  return {
    version: '1.4.5', platform: { os: 'win32', arch: 'x64' },
    asset: { name: 'bun-windows-x64.zip', sha256: 'a'.repeat(64), sizeBytes: 54_437_990, maxSizeBytes: 128 * 1024 * 1024 },
    managed: { state, version: state === 'not-installed' ? null : '1.4.5', path: state === 'ready' ? 'runtime/bun/1.4.5/bun.exe' : null,
      sha256: 'a'.repeat(64), installedAt: state === 'ready' ? '2026-12-12T00:00:00.000Z' : null, ...(errorCode ? { errorCode } : {}) },
    system: { available: withSystem, version: null, path: withSystem ? 'bun.exe (system discovery)' : null },
  }
}

try {
  await build({
    entryPoints: [page], bundle: true, platform: 'node', format: 'cjs', outfile: output,
    external: ['react', 'lucide-react'],
    plugins: [{
      name: 'bun-settings-ui-test-mocks',
      setup(api) {
        api.onResolve({ filter: /^\.\.\/components$/ }, () => ({ path: 'components', namespace: 'bun-ui-mock' }))
        api.onResolve({ filter: /^\.\.\/state$/ }, () => ({ path: 'state', namespace: 'bun-ui-mock' }))
        api.onResolve({ filter: /^\.\.\/api$/ }, () => ({ path: 'api', namespace: 'bun-ui-mock' }))
        api.onResolve({ filter: /^\.\.\/policy$/ }, () => ({ path: 'policy', namespace: 'bun-ui-mock' }))
        api.onResolve({ filter: /^\.\.\/\.\.\/components\/ui$/ }, () => ({ path: 'ui', namespace: 'bun-ui-mock' }))
        api.onResolve({ filter: /^\.\.\/\.\.\/components\/workbench-dialog$/ }, () => ({ path: 'dialog', namespace: 'bun-ui-mock' }))
        api.onResolve({ filter: /\.txt\?raw$/ }, () => ({ path: 'raw-text', namespace: 'bun-ui-mock' }))
        api.onLoad({ filter: /.*/, namespace: 'bun-ui-mock' }, args => {
          const contents = args.path === 'components' ? componentMock
            : args.path === 'state' ? stateMock
              : args.path === 'api' ? apiMock
                : args.path === 'policy' ? `export const capabilityState = () => 'hidden'`
                  : args.path === 'ui' ? uiMock
                    : args.path === 'dialog' ? emptyDialog
                      : 'export default ""'
          return { contents, loader: 'js' }
        })
      },
    }],
  })
  const Settings = require(output).default
  const makeHub = jobs => ({
    status: { modules: ['bun-runtime', 'hardware-catalog-downloads'].map(id => ({ id })), engines: [] },
    jobs, pending: '', module: id => ['bun-runtime', 'hardware-catalog-downloads'].includes(id),
    capability: () => undefined, run() {}, addJob() {},
  })
  const render = (status, jobs = []) => {
    globalThis.__bunUiHub = makeHub(jobs)
    globalThis.__bunUiResources = {
      '/runtime/bun/status': resource(status),
      '/catalog': resource({ engines: [] }),
      '/model-location': resource({ location: { label: 'Local', availableBytes: 100, changeSupported: false } }),
    }
    return renderToStaticMarkup(React.createElement(Settings, {}))
  }

  const installed = render(runtimeStatus())
  assert.match(installed, /data-testid="bun-runtime-card"/)
  assert.match(installed, /运行环境 \/ Bun/)
  assert.match(installed, /1\.4\.5/)
  assert.match(installed, /runtime\/bun\/1\.4\.5\/bun\.exe/)
  assert.match(installed, /bun\.exe \(system discovery\)/)
  assert.match(installed, /安装 \/ 修复 \/ 更新 Bun/)
  assert.match(installed, /移除 OFM 托管版本/)
  assert.match(installed, /不修改系统 PATH/)

  const activeJob = render(runtimeStatus({ state: 'not-installed', withSystem: false }), [{
    id: 'bun-job', kind: 'runtime/bun/install', state: 'running', phase: 'download',
    progress: { done: 25, total: 100, unit: 'bytes' }, createdAt: '2026-12-12T00:00:00.000Z', updatedAt: '2026-12-12T00:00:01.000Z',
  }])
  assert.match(activeJob, /Bun 管理任务/)
  assert.match(activeJob, /<progress/)
  assert.match(activeJob, /取消 Bun 任务/)
  assert.doesNotMatch(activeJob, /移除 OFM 托管版本/)

  const unavailable = render(runtimeStatus({ state: 'unavailable', errorCode: 'LH_STORAGE_UNSAFE' }), [{
    id: 'bun-failed', kind: 'runtime/bun/install', state: 'failed', phase: 'failed', progress: null,
    errorCode: 'LH_STORAGE_UNSAFE', createdAt: '2026-12-12T00:00:00.000Z', updatedAt: '2026-12-12T00:00:01.000Z',
  }])
  assert.match(unavailable, /原因代码/)
  assert.match(unavailable, /LH_STORAGE_UNSAFE/)
  assert.match(unavailable, /最近一次任务失败/)
  console.log('PASS Local Studio Bun settings card states, controls and progress')
} finally {
  delete globalThis.__bunUiHub
  delete globalThis.__bunUiResources
  fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
}
