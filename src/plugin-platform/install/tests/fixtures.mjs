// Synthetic mechanism fixtures. Actual F06 builder/verifier, F07 signed local
// HTTP source and F02 workers are used; no production keys or upstream claims.
import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import crypto from 'node:crypto'
import assert from 'node:assert/strict'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { openSources } from '../../sources/index.mjs'
import { NativeRuntime } from '../../runtime.mjs'
import { openInstallStore } from '../index.mjs'
import { CONTRIBUTION_KINDS, OPERATION_KINDS } from '../../../../packages/plugin-sdk/src/index.mjs'
import { minimalManifest, fullManifest } from '../../../../packages/plugin-sdk/src/vectors.mjs'

export const repo = fileURLToPath(new URL('../../../../', import.meta.url))
const extensions = process.env.OFM_EXTENSIONS_ROOT ? path.resolve(process.env.OFM_EXTENSIONS_ROOT) : path.resolve(repo, '../ofm-extensions')
export const { buildPackage, verifyArtifact } = await import(pathToFileURL(path.join(extensions, 'scripts/artifact-lib/index.mjs')).href)
const { buildNativeRegistry, nativeRegistrySigningBytes } = await import(pathToFileURL(path.join(extensions, 'scripts/artifact-lib/native-registry.mjs')).href)
export const host = { manifestVersions: [3], providerApis: [3], providerApiVersion: '3.0.0', hostVersion: '2.9.1', platform: 'win32-x64', contributionKinds: [...CONTRIBUTION_KINDS], operationKinds: [...OPERATION_KINDS], capabilities: [], runtimeDependencies: [] }
export const code = expected => error => { assert.equal(error.code, expected); return true }
export const invoke = (runtime, id = 'fixture-package', method = 'echo', input = null) => runtime.invoke({ packageId: id, kind: 'providers', id, method, input, timeoutMs: 1500 })
export const source = `export function createPlugin(ctx){return {providers:{[ctx.packageId]:{echo(input){return {version:ctx.version,input}},wait(){return new Promise(()=>{})}}}}}`
export function write(file, bytes) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, bytes) }
export function mixedManifest(id) {
  const value = structuredClone(fullManifest)
  value.id = id; value.permissions = { network: [], secrets: [], storage: false }; value.requires = []
  value.contributes.providers[0].id = id
  value.contributes.channels = [{ ...structuredClone(minimalManifest.contributes.providers[0]), id: 'fixture-channel' }]
  value.contributes.enhancements = [{ ...value.contributes.hooks[0], id: 'enhance' }]
  value.contributes.panels = [{ ...value.contributes.pages[0], id: 'panel' }]
  value.contributes.menus = [{ id: 'open-settings', title: 'Settings', targetPage: 'settings' }]
  return value
}
export const mixedSource = `export function createPlugin(ctx){return {providers:{[ctx.packageId]:{echo(){return ctx.version},wait(){return new Promise(()=>{})}}},channels:{'fixture-channel':{echo(){return 'channel'}}},enhancements:{enhance:{run(){return 'enhance'}}},tools:{search:{run(){return 'tool'}}},hooks:{audit:{run(){return 'hook'}}},agents:{assistant:{run(){return 'agent'}}},pages:{settings:{'config.get'(){return {value:'page'}}}}}}`

export async function fixture(t, packages = [{ version: '1.0.0' }, { version: '2.0.0' }]) {
  const workspace = path.resolve(repo, '.verify/F08-agent/work')
  fs.mkdirSync(workspace, { recursive: true })
  const root = fs.mkdtempSync(path.join(workspace, 'txn-')), artifactsRoot = path.join(root, 'artifacts')
  const built = [], catalogs = [], stores = [], runtimes = [], routes = new Map(), hits = []
  const add = options => {
    const { id = 'fixture-package', version = '1.0.0', install, manifest: patch = {}, main = source, extra = {} } = options
    const directory = path.join(root, 'sources', crypto.randomUUID().slice(0, 8), id)
    const manifest = { ...structuredClone(minimalManifest), id, version, permissions: { network: [], secrets: [], storage: false }, contributes: { providers: [{ ...structuredClone(minimalManifest.contributes.providers[0]), id }] }, ...patch }
    if (install) manifest.extensions = { ...manifest.extensions, 'ofm.install': install }
    const files = { 'main.mjs': main, ...(manifest.files.includes('ui/index.html') ? { 'ui/index.html': '<!doctype html><title>F08 fixture</title>' } : {}), ...extra, LICENSE: 'MIT License - F08 synthetic fixture only.\n' }
    for (const [file, bytes] of Object.entries(files)) write(path.join(directory, file), bytes)
    write(path.join(directory, 'ofm-plugin.json'), JSON.stringify(manifest))
    write(path.join(directory, 'ofm-build.json'), JSON.stringify({ schemaVersion: 1, files: ['ofm-plugin.json', 'ofm-build.json', ...Object.keys(files)], licenseFiles: ['LICENSE'], noticeFiles: [] }))
    const result = buildPackage({ sourceDirectory: directory, artifactsRoot }); built.push(result); return result
  }
  for (const pkg of packages) add(pkg)
  const keys = crypto.generateKeyPairSync('ed25519')
  let document = buildNativeRegistry({ artifactsRoot, outputFile: path.join(root, 'index.json') }).document
  const setDocument = value => { document = value; routes.set('/one/index.json', Buffer.from(JSON.stringify(value))); routes.set('/one/index.sig', Buffer.from(crypto.sign(null, nativeRegistrySigningBytes(value), keys.privateKey).toString('base64'))) }
  setDocument(document)
  const server = http.createServer(async (request, response) => {
    try {
      const pathname = new URL(request.url, 'http://fixture.invalid').pathname; hits.push(pathname)
      const route = routes.get(pathname)
      if (typeof route === 'function') { await route(request, response); return }
      if (route !== undefined) { response.end(route); return }
      if (pathname.startsWith('/one/artifacts/')) {
        const file = path.resolve(artifactsRoot, ...pathname.slice('/one/artifacts/'.length).split('/')), relative = path.relative(artifactsRoot, file)
        if (relative && !relative.startsWith('..') && !path.isAbsolute(relative) && fs.existsSync(file) && fs.lstatSync(file).isFile()) { response.end(fs.readFileSync(file)); return }
      }
      response.writeHead(404); response.end()
    } catch { response.destroy() }
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  const sourceConfig = { id: 'fixture-source', authority: 'fixture-authority', priority: 10, format: 'native', kind: 'url', mirrors: [{ id: 'fixture-mirror', indexUrl: `${base}/one/index.json`, signatureUrl: `${base}/one/index.sig`, artifactBaseUrl: `${base}/one/artifacts/`, allowedUrls: [`${base}/one/`] }] }
  const trust = { authorities: [{ id: 'fixture-authority', keys: [{ id: 'fixture-key', spki: keys.publicKey.export({ format: 'der', type: 'spki' }).toString('base64') }] }] }, grants = [{ sourceId: 'fixture-source', enabled: true }]
  const catalogOptions = { directory: path.join(root, 'cache'), sources: [sourceConfig], trust, grants, network: { proxy: null }, environment: {}, limits: { timeoutMs: 1500 } }
  const catalog = await openSources(catalogOptions); catalogs.push(catalog)
  const open = async (options = {}) => {
    const runtime = options.runtime ?? new NativeRuntime({ host, idleTimeoutMs: 100, activationTimeoutMs: 1500, rpcTimeoutMs: 2000 }); runtimes.push(runtime)
    const store = await openInstallStore({ directory: path.join(root, 'store'), sources: catalog, runtime, verifyArtifact, ...options }); stores.push(store)
    return { store, runtime }
  }
  t.after(async () => {
    for (const store of stores.reverse()) await store.close().catch(() => {})
    for (const runtime of runtimes) await runtime.shutdown().catch(() => {})
    for (const catalog of catalogs) await catalog.close()
    await new Promise(resolve => { server.closeAllConnections(); server.close(resolve) })
    const checked = path.resolve(root); assert.equal(path.dirname(checked), workspace); assert.ok(path.basename(checked).startsWith('txn-'))
    fs.rmSync(checked, { recursive: true, force: true, maxRetries: 10, retryDelay: 40 })
  })
  return { root, artifactsRoot, built, catalog, catalogOptions, open, add, routes, hits, get document() { return document }, setDocument, sourceConfig, trust, grants, base }
}

export function sourcePort(catalog, overrides = {}) {
  return Object.assign(Object.fromEntries(['versions', 'resolve', 'fetchArtifact', 'release'].map(name => [name, catalog[name].bind(catalog)])), overrides)
}
