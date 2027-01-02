/**
 * Interactive browser mechanism harness: the actual Plugins React component
 * and actual standalone management/session/runtime, with a signed loopback
 * registry. Bundles only in memory; never changes shipped web/build files.
 * This is NOT live-market acceptance. Run with Node, then open the printed URL.
 * POST /test/fault {kind:'artifact'|'history'|'refresh'} arms one real HTTP fault.
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { stableStringify } from '../src/updater.js'

const root = fileURLToPath(new URL('..', import.meta.url))
const require = createRequire(new URL('../packages/standalone/package.json', import.meta.url))
const { build } = require('esbuild')
const files = new Map()
const requests = []
let artifactFault = false
let historyFault = false
let refreshFault = false
let service
let proxy
let registry
let signature
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-version-browser-'))
const market = http.createServer((req, res) => {
  if (req.url === '/registry.json') return res.end(JSON.stringify(registry))
  if (req.url === '/registry.sig') return res.end(signature)
  const bytes = files.get(req.url)
  if (!bytes) { res.writeHead(404); return res.end() }
  if (artifactFault) { artifactFault = false; return res.end('tampered artifact') }
  res.end(bytes)
})
await new Promise(resolve => market.listen(0, '127.0.0.1', resolve))
const origin = `http://127.0.0.1:${market.address().port}`
const file = (id, version) => {
  const body = `export default { onRequest(ctx, body) { return { ...body, version: '${version}' } } }\n`
  const name = `/${id}/${version}/main.mjs`
  files.set(name, body)
  return { path: 'main.mjs', url: origin + name, size: body.length, sha256: crypto.createHash('sha256').update(body).digest('hex') }
}
const manifest = (id, version) => ({
  schemaVersion: 1, id, name: id === 'version-demo' ? 'Version Demo' : 'Pinned Peer', version,
  type: 'enhancement', main: 'main.mjs', permissions: { network: [], secrets: [], storage: false },
  hooks: ['onRequest'], description: '签名回环版本维护机制验证，不代表真实市场制品。',
})
registry = { schemaVersion: 1, generatedAt: '2026-11-28T00:00:00Z', plugins: ['version-demo', 'version-peer'].map(id => ({
  ...manifest(id, '2.0.0'), main: file(id, '2.0.0'), summary: '签名回环版本维护机制检查',
  versions: ['1.5.0', '1.0.0', '0.5.0'].map(version => ({
    version, manifest: { ...manifest(id, version), ...(version === '0.5.0' ? { minHost: '99.0.0' } : {}) }, files: [file(id, version)],
  })),
})) }
const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519')
signature = crypto.sign(null, Buffer.from(stableStringify(registry)), privateKey).toString('base64')
process.env.OFM_EXTENSIONS_REGISTRY = origin + '/registry.json'
process.env.OFM_EXTENSIONS_PUBLIC_KEY = publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
process.env.OFM_TEST_UPSTREAM = '1'
const { startStandalone } = await import('../packages/standalone/service.mjs')

try {
  service = await startStandalone({ dataDir, port: 0, refresh: false, nativeCandidate: false, logger: { warn() {}, info() {} } })
  let seedCookie = ''
  const seed = async (suffix, body) => {
    const response = await fetch(service.url + '/api/management' + suffix, {
      method: 'POST', headers: { origin: service.url, cookie: seedCookie, 'content-type': 'application/json' }, body: JSON.stringify(body),
    })
    if (response.headers.get('set-cookie')) seedCookie = response.headers.get('set-cookie').split(';')[0]
    if (!response.ok) throw new Error(await response.text())
  }
  await seed('/session', { bootstrapToken: new URLSearchParams(new URL(service.managementUrl).hash.slice(1)).get('login') })
  await seed('/plugins/install', { id: 'version-peer', version: '1.0.0' })
  await seed('/plugins/pin', { id: 'version-peer', version: '1.0.0' })

  const result = await build({
    stdin: { contents: `import React from 'react'; import {createRoot} from 'react-dom/client'; import {Plugins} from './plugins'; import './plugins.css';
const request = async (path, body, timeout = 30000) => { const response = await fetch('/api/management' + path, {method: body === undefined ? 'GET' : 'POST', headers: body === undefined ? {} : {'content-type':'application/json'}, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(timeout)}); const value = await response.json(); if (!response.ok) throw new Error(value.error || 'HTTP ' + response.status); return value };
const host = {request, refresh: async () => { await request('/summary') }, saveSettings: async body => (await request('/settings', body)).settings, navigate() {}};
(async () => { const token = new URLSearchParams(location.hash.slice(1)).get('login'); history.replaceState(null, '', '/'); if(token) await request('/session', {bootstrapToken:token}); createRoot(document.getElementById('root')).render(<><h2>签名回环机制测试（非真实市场验收）</h2><Plugins summary={{version:'test'}} host={host} active /></>) })().catch(error => document.getElementById('root').textContent=error.message);`,
      resolveDir: path.join(root, 'packages/standalone/frontend'), sourcefile: 'version-management-harness.tsx', loader: 'tsx',
    },
    bundle: true, write: false, outdir: 'memory', format: 'esm', jsx: 'automatic', minify: false, logLevel: 'silent',
  })
  const js = result.outputFiles.find(file => file.path.endsWith('.js')).contents
  const css = Buffer.concat([fs.readFileSync(path.join(root, 'packages/standalone/web/app.css')), result.outputFiles.find(file => file.path.endsWith('.css')).contents])
  proxy = http.createServer(async (req, res) => {
    if (req.url === '/test/fault' && req.method === 'POST') {
      let raw = ''; for await (const chunk of req) raw += chunk
      const { kind } = JSON.parse(raw)
      if (kind === 'artifact') artifactFault = true
      if (kind === 'history') historyFault = true
      if (kind === 'refresh') refreshFault = true
      res.setHeader('content-type', 'application/json'); return res.end('{"ok":true}')
    }
    if (req.url === '/test/requests') { res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify(requests)) }
    if (req.url?.startsWith('/api/management')) {
      requests.push({ method: req.method, path: req.url })
      if (req.url.startsWith('/api/management/plugins/history') && historyFault) { historyFault = false; res.writeHead(503, {'content-type':'application/json'}); return res.end('{"error":"history temporarily unavailable"}') }
      if (req.url === '/api/management/plugins' && refreshFault) { refreshFault = false; res.writeHead(503, {'content-type':'application/json'}); return res.end('{"error":"snapshot refresh temporarily unavailable"}') }
      const target = new URL(service.url)
      const forwarded = http.request({ hostname: target.hostname, port: target.port, path: req.url, method: req.method,
        headers: { ...req.headers, host: target.host, origin: service.url, referer: service.url + '/' } }, response => {
        res.writeHead(response.statusCode, response.headers); response.pipe(res)
      })
      forwarded.on('error', error => { res.writeHead(502); res.end(JSON.stringify({error:error.message})) })
      req.pipe(forwarded); return
    }
    if (req.url === '/test.js') { res.setHeader('content-type', 'text/javascript'); return res.end(js) }
    if (req.url === '/test.css') { res.setHeader('content-type', 'text/css'); return res.end(css) }
    res.setHeader('content-type', 'text/html; charset=utf-8')
    res.end('<!doctype html><html lang="zh-CN"><head><title>OFM Version Management Mechanism</title><link rel="stylesheet" href="/test.css"></head><body><div id="root"></div><script type="module" src="/test.js"></script></body></html>')
  })
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${proxy.address().port}/${new URL(service.createManagementBootstrap()).hash}`
  console.log(JSON.stringify({ url, dataDir, note: 'Actual React + management, signed loopback only; no shipped assets changed.' }))
  await new Promise(resolve => { process.once('SIGINT', resolve); process.once('SIGTERM', resolve) })
} finally {
  if (proxy) { proxy.closeAllConnections(); await new Promise(resolve => proxy.close(resolve)) }
  await service?.close()
  market.closeAllConnections(); await new Promise(resolve => market.close(resolve))
  fs.rmSync(dataDir, { recursive: true, force: true })
}
